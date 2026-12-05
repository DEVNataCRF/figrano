'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseStaffCommand, createStaffCommands, phoneKey, numberKeys } = require('../src/main/robo/equipe');

test('lê o comando da equipe em texto e por extenso (como vem do áudio)', () => {
  assert.deepEqual(parseStaffCommand('pedido 1 saiu'), { action: 'out', numbers: [1] });
  assert.deepEqual(parseStaffCommand('Pedidos 2 e 3 saíram'), { action: 'out', numbers: [2, 3] });
  assert.deepEqual(parseStaffCommand('o pedido um, dois saiu para entrega'), { action: 'out', numbers: [1, 2] });
  assert.deepEqual(parseStaffCommand('Pedido #4 entregue'), { action: 'done', numbers: [4] });
  assert.deepEqual(parseStaffCommand('entreguei o três'), { action: 'done', numbers: [3] });
  assert.equal(parseStaffCommand('boa noite'), null);
  assert.equal(parseStaffCommand('saiu'), null);
});

test('compara números de WhatsApp pelos últimos 8 dígitos', () => {
  assert.equal(phoneKey('5528999869125'), phoneKey('(28) 99986-9125'));
  assert.deepEqual(numberKeys('28999869125\n(28) 99979-6895'), ['99869125', '99796895']);
});

test('motoboy: "saiu" leva o entregador; "entregue" conclui; pedido que não existe avisa', async () => {
  const calls = [];
  const orders = [
    { id: 'a', number: 1, status: 'PREPARING', mode: 'DELIVERY' },
    { id: 'b', number: 2, status: 'OUT_FOR_DELIVERY', mode: 'DELIVERY' },
    { id: 'c', number: 3, status: 'PREPARING', mode: 'PICKUP' },
  ];
  const handle = createStaffCommands({
    orders: () => orders,
    setStatus: async (id, status, courierId) => { calls.push([id, status, courierId]); },
    activeCouriers: () => [{ id: 'm1' }, { id: 'm2' }],
  });
  const saiu = await handle({ text: 'pedido 1 e 3 saiu', courier: { id: 'm1' } });
  assert.deepEqual(calls, [['a', 'OUT_FOR_DELIVERY', 'm1'], ['c', 'READY_FOR_PICKUP', null]]);
  assert.match(saiu, /#1 saiu para entrega/);
  assert.match(saiu, /#3 pronto para retirada/);
  assert.match(saiu, /cliente já foi avisado/);
  const entregue = await handle({ text: 'pedido 2 entregue', courier: null });
  assert.deepEqual(calls.at(-1), ['b', 'DONE', null]);
  assert.match(entregue, /#2 entregue/);
  assert.match(await handle({ text: 'pedido 9 saiu', courier: null }), /#9: não achei/);
  assert.match(await handle({ text: 'oi, tudo bem?', courier: null }), /pedido 1 saiu/);
});

test('a Sil mandando "saiu" com um entregador só: o pedido vai com ele', async () => {
  const calls = [];
  const handle = createStaffCommands({
    orders: () => [{ id: 'a', number: 5, status: 'PREPARING', mode: 'DELIVERY' }],
    setStatus: async (...args) => { calls.push(args); },
    activeCouriers: () => [{ id: 'unico' }],
  });
  await handle({ text: 'pedido cinco saiu', courier: null });
  assert.deepEqual(calls, [['a', 'OUT_FOR_DELIVERY', 'unico']]);
});

test('a Sil esgota e devolve item do cardápio pelo WhatsApp; entregador não', async () => {
  const calls = [];
  const items = [{ id: 'b', name: 'Batata frita' }, { id: 'c', name: 'Batata com cheddar e bacon' }, { id: 'm1', name: '10 mini-churros' }, { id: 'm2', name: '25 mini-churros' }];
  const handle = createStaffCommands({ orders: () => [], setStatus: async () => {}, menuItems: () => items, setSoldOut: async (id, v) => { calls.push([id, v]); } });
  let reply = await handle({ text: 'Acabou a batata frita, retirar do site como esgotado', owner: true });
  assert.deepEqual(calls, [['b', true]]);
  assert.match(reply, /esgotado[\s\S]*Batata frita/);
  reply = await handle({ text: 'voltou a batata frita', owner: true });
  assert.deepEqual(calls.at(-1), ['b', false]);
  reply = await handle({ text: 'esgotou o mini churros', owner: true });
  assert.equal(calls.length, 4);
  assert.match(reply, /10 mini-churros[\s\S]*25 mini-churros/);
  reply = await handle({ text: 'acabou o pastel', owner: true });
  assert.match(reply, /Não achei "pastel"/);
  assert.equal(calls.length, 4);
  reply = await handle({ text: 'acabou a batata frita', owner: false });
  assert.equal(calls.length, 4);
});

test('"acabou de sair" é saída de pedido, não item esgotado (áudio real da Sil, 05/12)', async () => {
  assert.deepEqual(parseStaffCommand('O pedido 8, 9, 10 e 11 acabou de sair.'), { action: 'out', numbers: [8, 9, 10, 11] });
  assert.deepEqual(parseStaffCommand('pedido oito vai sair agora'), { action: 'out', numbers: [8] });
  assert.deepEqual(parseStaffCommand('o 12 está a caminho'), { action: 'out', numbers: [12] });
  const calls = [];
  const orders = [8, 9, 10, 11].map((n) => ({ id: `p${n}`, number: n, status: 'PREPARING', mode: 'DELIVERY' }));
  const handle = createStaffCommands({
    orders: () => orders,
    setStatus: async (...args) => { calls.push(args); },
    menuItems: () => [{ id: 'b', name: 'Batata frita' }],
    setSoldOut: async () => { throw new Error('não devia esgotar nada'); },
  });
  const reply = await handle({ text: 'O pedido 8, 9, 10 e 11 acabou de sair.', owner: true });
  assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['p8', 'OUT_FOR_DELIVERY'], ['p9', 'OUT_FOR_DELIVERY'], ['p10', 'OUT_FOR_DELIVERY'], ['p11', 'OUT_FOR_DELIVERY']]);
  assert.match(reply, /#8 saiu para entrega[\s\S]*#11 saiu para entrega/);
  // "acabou a batata" continua esgotando
  const calls2 = [];
  const h2 = createStaffCommands({ orders: () => [], setStatus: async () => {}, menuItems: () => [{ id: 'b', name: 'Batata frita' }], setSoldOut: async (id, v) => { calls2.push([id, v]); } });
  await h2({ text: 'acabou a batata frita', owner: true });
  assert.deepEqual(calls2, [['b', true]]);
});

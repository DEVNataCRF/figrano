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

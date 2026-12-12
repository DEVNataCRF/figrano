'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pedidosSemEntregue, textoLembrete, criarRelogio } = require('../src/main/lembrete-entrega');

// Horário da Sil: quinta a domingo, 19:00 às 23:00
const semana = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, { closed: ![0, 4, 5, 6].includes(d), open: '19:00', close: '23:00' }]));
const sexta = (hhmm) => new Date(`2026-12-11T${hhmm}:00`);

test('avisa uma vez na virada para fechada (23:00), não antes nem depois', () => {
  const tick = criarRelogio(() => semana);
  assert.equal(tick(sexta('22:58')), false);
  assert.equal(tick(sexta('22:59')), false);
  assert.equal(tick(sexta('23:00')), true);
  assert.equal(tick(sexta('23:01')), false);
  assert.equal(tick(sexta('23:30')), false);
});

test('PC ligado depois das 23:00 não avisa', () => {
  const tick = criarRelogio(() => semana);
  assert.equal(tick(sexta('23:10')), false);
  assert.equal(tick(sexta('23:11')), false);
});

test('dia fechado não avisa', () => {
  const tick = criarRelogio(() => semana);
  const segunda = (hhmm) => new Date(`2026-12-14T${hhmm}:00`);
  assert.equal(tick(segunda('22:59')), false);
  assert.equal(tick(segunda('23:00')), false);
});

test('só conta pedido que saiu ou ficou pronto e não foi marcado', () => {
  const orders = [
    { number: 7, status: 'OUT_FOR_DELIVERY' },
    { number: 3, status: 'OUT_FOR_DELIVERY' },
    { number: 4, status: 'READY_FOR_PICKUP' },
    { number: 1, status: 'DONE' },
    { number: 2, status: 'CANCELED' },
    { number: 5, status: 'PREPARING' },
  ];
  assert.deepEqual(pedidosSemEntregue(orders).map((o) => o.number), [7, 3, 4]);
});

test('texto no plural, em ordem, e nada quando está tudo entregue', () => {
  const aviso = textoLembrete([{ number: 7 }, { number: 3 }, { number: 10 }]);
  assert.equal(aviso.title, '3 pedidos ainda não foram marcados como entregues');
  assert.equal(aviso.body, 'Pedidos #3, #7, #10. Abra Pedidos e marque como entregue.');
  assert.equal(textoLembrete([{ number: 2 }]).title, '1 pedido ainda não foi marcado como entregue');
  assert.equal(textoLembrete([]), null);
});

test('lista longa resume o resto', () => {
  const muitos = Array.from({ length: 11 }, (_, i) => ({ number: i + 1 }));
  assert.match(textoLembrete(muitos).body, /^Pedidos #1, #2, #3, #4, #5, #6, #7, #8 e mais 3\./);
});

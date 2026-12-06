'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { quotesToNotify, quoteAlert, MAX_AGE_MS } = require('../src/main/robo/orcamentos');

const NOW = new Date('2026-12-06T23:40:00Z').getTime();
const natal = {
  id: 'q1',
  protocol: 'ORC-2026-0001',
  status: 'NEW',
  createdAt: '2026-12-06T22:36:21.419Z',
  customer: { name: 'Cliente Teste', phoneWhatsapp: '5528999990000' },
  requestedEventDate: '2026-12-24T03:00:00.000Z',
  requestedEventTime: '20:20',
  guestCount: 15,
  deliveryType: 'PICKUP',
  eventAddressSnapshot: 'Retirada no local',
  estimatedTotal: 235,
  customerNotes: 'Encomenda de Natal (Ceia de Natal)',
  requiredDepositAmount: 117.5,
  items: [{ nameSnapshot: 'Ceia de Natal', quantity: 1, productId: 'p-natal' }],
};

test('avisa só orçamento novo, ainda não avisado e recente, do mais antigo ao mais novo', () => {
  const quotes = [
    { ...natal, id: 'b', createdAt: '2026-12-06T23:00:00Z' },
    natal,
    { ...natal, id: 'respondido', status: 'SENT' },
    { ...natal, id: 'ja-avisado' },
    { ...natal, id: 'velho', createdAt: new Date(NOW - MAX_AGE_MS - 1000).toISOString() },
  ];
  assert.deepEqual(quotesToNotify(quotes, ['ja-avisado'], NOW).map((q) => q.id), ['q1', 'b']);
  assert.deepEqual(quotesToNotify(null, null, NOW), []);
});

test('mensagem tem protocolo, cliente, data, pessoas, retirada, valor, recado e onde responder', () => {
  const text = quoteAlert(natal, { ownerName: 'Sil' });
  assert.match(text, /^🎉 Sil, chegou um orçamento de buffet: \*ORC-2026-0001\*/);
  assert.match(text, /Cliente Teste · \(28\) 99999-0000/);
  assert.match(text, /24\/12 às 20:20 · 15 pessoas/);
  assert.match(text, /Retirada na loja/);
  assert.match(text, /1x Ceia de Natal/);
  assert.match(text, /R\$ 235,00/);
  assert.match(text, /Encomenda de Natal/);
  assert.match(text, /Buffet → Orçamentos/);
});

test('sem nome de quem atende e com entrega no endereço do evento', () => {
  const text = quoteAlert({ ...natal, deliveryType: 'DELIVERY', eventAddressSnapshot: 'Rua A, 10 - Centro', customerNotes: '' }, {});
  assert.match(text, /^🎉 Chegou um orçamento/);
  assert.match(text, /📍 Rua A, 10 - Centro/);
  assert.doesNotMatch(text, /📝/);
});

test('encomenda de Natal: outro título, entrada e manda confirmar em Buffet → Natal (não proposta)', () => {
  const text = quoteAlert(natal, { ownerName: 'Sil', natalIds: ['p-natal'] });
  assert.match(text, /^🎄 Sil, chegou uma encomenda de Natal: \*ORC-2026-0001\*/);
  assert.match(text, /Total: R\$ 235,00 · entrada: R\$ 117,50/);
  assert.match(text, /Buffet → Natal/);
  assert.doesNotMatch(text, /proposta/);
});

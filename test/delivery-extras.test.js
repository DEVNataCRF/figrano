'use strict';

// Visita de 01/12: esgotado, taxa única com exceções (R$ 2 + Horto R$ 4), tempos separados, entregador.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/main/store');
const { BotEngine } = require('../src/main/robo/engine');
const { answerFaq } = require('../src/main/robo/respostas');
const { menuText } = require('../src/main/robo/format');
const { forecastOf, etaRanges, receiptData } = require('../src/main/comanda-dados');

const OPEN_TIME = new Date(2026, 10, 18, 20, 0);
const EXCECOES = [{ name: 'Horto', fee: 4 }, { name: 'Manoel Monteiro Torres', fee: 4 }];

function setup() {
  const store = new Store(null);
  store.updateSettings('store', { name: 'Sabores', deliveryFee: 2, neighborhoods: EXCECOES, servesOtherNeighborhoods: true, payments: ['Pix'] });
  const cat = store.saveCategory({ name: 'Salgados' });
  store.saveItem(cat.id, { name: 'Coxinha', price: 3.5 });
  const engine = new BotEngine({ store, now: () => OPEN_TIME });
  const say = (text) => engine.handle({ chatId: '5528999000001@c.us', name: 'Ana', type: 'chat', text });
  return { store, say };
}

test('exceções: bairro fora da lista paga a taxa única; Horto paga R$ 4', async () => {
  const { say } = setup();
  let out = await say('quero 10 coxinhas pra entregar na rua das flores 120, pago no pix');
  assert.match(out.replies.join('\n'), /Qual é o bairro\? A taxa é R\$ 2,00, exceto: Horto \(R\$ 4,00\)/);
  out = await say('Centro');
  assert.match(out.replies.join('\n'), /Entrega: R\$ 2,00[\s\S]*Total: R\$ 37,00/);
});

test('exceções: bairro da lista no endereço usa a taxa dele', async () => {
  const { say } = setup();
  const out = await say('quero 10 coxinhas pra entregar na rua x 10, horto, pago no pix');
  assert.match(out.replies.join('\n'), /Entrega: R\$ 4,00[\s\S]*Total: R\$ 39,00/);
});

test('respostas de taxa com exceções', () => {
  const store = { delivery: true, deliveryFee: 2, neighborhoods: EXCECOES, servesOtherNeighborhoods: true, payments: [] };
  assert.match(answerFaq('qual a taxa de entrega?', { store, items: [], link: null }), /R\$ 2,00, exceto: Horto/);
  assert.match(answerFaq('vcs entregam em são pedro?', { store, items: [], link: null }), /Entregamos sim!/);
});

test('esgotado: aparece no cardápio e não entra no carrinho', () => {
  const items = [{ number: 1, category: 'Salgados', name: 'Coxinha', price: 3.5, available: false }];
  assert.match(menuText(items), /1\. Coxinha - \*esgotado\*/);
});

test('tempos separados na comanda e na resposta de tempo', () => {
  const eta = etaRanges({ prepMinutes: 60, deliveryMaxMinutes: 70, pickupMinutes: 45, pickupMaxMinutes: 60 });
  const base = { acceptedAt: '2026-12-02T20:00:00Z' };
  assert.equal(forecastOf({ ...base, mode: 'delivery' }, 60, eta).label, 'Sair até 18:00 · chega até 18:10');
  assert.equal(forecastOf({ ...base, mode: 'pickup' }, 60, eta).label, 'Retirada prevista: 17:45');
  const store = { delivery: true, pickup: true, eta, payments: [] };
  assert.match(answerFaq('quanto tempo demora?', { store, items: [], link: null }), /entrega leva de 60 a 70 minutos e a retirada fica pronta em 45 a 60 minutos/);
});

test('comanda de entrega mostra o entregador', () => {
  const data = receiptData({ number: 7, mode: 'delivery', items: [], total: 10, courier: { name: 'Paulo' } }, {});
  assert.equal(data.courier, 'Paulo');
});

const { giftQuestion, parseGiftChoice } = require('../src/main/robo/brinde');
const OPCOES = ['Refrigerante 1,5 L', '10 mini churros'];

test('brinde: pergunta e entende a resposta', () => {
  assert.match(giftQuestion({ number: 100, gift: { milestone: 100, options: OPCOES } }), /pedido é o de número 100[\s\S]*\*1\* - Refrigerante 1,5 L\n\*2\* - 10 mini churros/);
  assert.match(giftQuestion({ number: 101, gift: { milestone: 100, options: OPCOES } }), /pedido #101 ganhou o brinde do pedido 100/);
  assert.equal(parseGiftChoice('2', OPCOES), '10 mini churros');
  assert.equal(parseGiftChoice('opção 1', OPCOES), 'Refrigerante 1,5 L');
  assert.equal(parseGiftChoice('quero os churros', OPCOES), '10 mini churros');
  assert.equal(parseGiftChoice('refri', OPCOES), 'Refrigerante 1,5 L');
  assert.equal(parseGiftChoice('3', OPCOES), null);
  assert.equal(parseGiftChoice('boa noite', OPCOES), null);
});

test('brinde: robô grava a escolha; já escolhido no site, não intercepta', async () => {
  const store = new Store(null);
  store.updateSettings('bot', { status: 'active' });
  const chosen = [];
  let open = true;
  const engine = new BotEngine({ store, now: () => OPEN_TIME, onGift: async (id, c) => { chosen.push([id, c]); }, giftOpen: () => open });
  const chatId = '5528999000009@c.us';
  store.setPendingGift(chatId, { orderId: 'o1', number: 100, options: OPCOES });
  let out = await engine.handle({ chatId, name: 'Ana', type: 'chat', text: '2' });
  assert.deepEqual(chosen, [['o1', '10 mini churros']]);
  assert.match(out.replies[0], /brinde do pedido #100 vai ser: \*10 mini churros\*/);
  assert.equal(store.pendingGift(chatId), null);
  store.setPendingGift(chatId, { orderId: 'o2', number: 200, options: OPCOES });
  open = false;
  out = await engine.handle({ chatId, name: 'Ana', type: 'chat', text: '1' });
  assert.equal(chosen.length, 1);
  assert.equal(store.pendingGift(chatId), null);
});

test('promoção: sem promoção diz com franqueza e lembra do brinde do pedido 100, 200...', () => {
  const link = 'https://pedidos.test';
  const comBrinde = { gift: { enabled: true, every: 100, options: ['10 mini churros', 'Coca 1,5L'] } };
  for (const pergunta of ['tem promoção de porção?', 'tem algum desconto?', 'Tem cupom?', 'qual a oferta de hoje']) {
    const r = answerFaq(pergunta, { store: comBrinde, items: [], link });
    assert.match(r, /Promoção ativa no momento a gente não tem/, pergunta);
    assert.match(r, /pedido 100, 200, 300… ganha um brinde à escolha \(10 mini churros ou Coca 1,5L\)/, pergunta);
    assert.match(r, /https:\/\/pedidos\.test$/, pergunta);
  }
  const semBrinde = answerFaq('tem promoção?', { store: { gift: { enabled: false, every: 100, options: [] } }, items: [], link });
  assert.equal(semBrinde, 'Promoção ativa no momento a gente não tem. Mas vale dar uma olhada no cardápio: https://pedidos.test');
  assert.doesNotMatch(semBrinde, /brinde/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../src/main/store');
const { BotEngine, parseSelection, parseMoney, phoneFromChatId } = require('../src/main/robo/engine');
const { isOpen } = require('../src/main/robo/format');

const CHAT = '5511999990000@c.us';
// Quarta-feira, 20:00: dentro do horário padrão (18:00 às 23:00).
const OPEN_TIME = new Date(2026, 10, 18, 20, 0);
// Segunda-feira: dia fechado no padrão.
const CLOSED_TIME = new Date(2026, 10, 16, 20, 0);

function setup({ now = OPEN_TIME, ai = null } = {}) {
  const store = new Store(null);
  store.updateSettings('store', { name: 'Cantina Teste', deliveryFee: 5, address: 'Rua A, 10' });
  const pizzas = store.saveCategory({ name: 'Pizzas' });
  store.saveItem(pizzas.id, { name: 'Calabresa', price: 40 });
  store.saveItem(pizzas.id, { name: 'Marguerita', price: 42, description: 'Molho, muçarela e manjericão' });
  const drinks = store.saveCategory({ name: 'Bebidas' });
  store.saveItem(drinks.id, { name: 'Refrigerante lata', price: 6 });
  store.saveItem(drinks.id, { name: 'Suco esgotado', price: 9, available: false });
  let current = now;
  const engine = new BotEngine({ store, ai, now: () => current });
  const say = (text, extra = {}) => engine.handle({ chatId: CHAT, name: 'Ana Souza', type: 'chat', text, ...extra });
  return { store, engine, say, setNow: (d) => { current = d; } };
}

test('parseSelection entende números, quantidades e listas', () => {
  assert.deepEqual(parseSelection('3'), [{ qty: 1, number: 3 }]);
  assert.deepEqual(parseSelection('2x3'), [{ qty: 2, number: 3 }]);
  assert.deepEqual(parseSelection('2 x 1, 3 e 1x2'), [
    { qty: 2, number: 1 }, { qty: 1, number: 3 }, { qty: 1, number: 2 },
  ]);
  assert.equal(parseSelection('quero uma pizza'), null);
  assert.equal(parseSelection(''), null);
});

test('parseMoney lê valores com vírgula e R$', () => {
  assert.equal(parseMoney('R$ 50,00'), 50);
  assert.equal(parseMoney('troco pra 100'), 100);
  assert.equal(parseMoney('não'), null);
});

test('isOpen trata horário que passa da meia-noite', () => {
  const hours = { 5: { closed: false, open: '18:00', close: '02:00' }, 6: { closed: true } };
  assert.equal(isOpen(hours, new Date(2026, 10, 20, 23, 30)), true); // sexta 23:30
  assert.equal(isOpen(hours, new Date(2026, 10, 21, 1, 0)), true); // sábado 01:00, turno de sexta
  assert.equal(isOpen(hours, new Date(2026, 10, 21, 3, 0)), false);
  assert.equal(isOpen(hours, new Date(2026, 10, 20, 12, 0)), false);
});

test('saudação mostra o menu de opções com o primeiro nome', async () => {
  const { say } = setup();
  const { replies } = await say('oi');
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Olá, Ana!/);
  assert.match(replies[0], /Cantina Teste/);
  assert.match(replies[0], /5\. Falar com atendente/);
});

test('cardápio numera só itens disponíveis', async () => {
  const { say } = setup();
  const { replies } = await say('cardápio');
  assert.match(replies[0], /1\. Calabresa - R\$ 40,00/);
  assert.match(replies[0], /3\. Refrigerante lata/);
  assert.doesNotMatch(replies[0], /Suco esgotado/);
});

test('pedido completo com entrega e troco cria o pedido', async () => {
  const { say, store } = setup();
  await say('1');
  let out = await say('2x1, 3');
  assert.match(out.replies[0], /2x Calabresa · R\$ 80,00/);
  assert.match(out.replies[0], /Subtotal: R\$ 86,00/);

  out = await say('fechar');
  assert.match(out.replies[0], /1\. Entrega/);
  out = await say('1');
  assert.match(out.replies[0], /endereço/i);
  out = await say('Rua das Flores, 123, Centro');
  assert.match(out.replies[0], /Como vai ser o pagamento/);
  out = await say('3'); // Dinheiro
  assert.match(out.replies[0], /troco/i);
  out = await say('100');
  assert.match(out.replies[0], /troco para R\$ 100,00/);
  assert.match(out.replies[0], /\*Total: R\$ 91,00\*/);

  out = await say('1');
  assert.match(out.replies[0], /Pedido #1 recebido/);
  assert.equal(out.effects[0].type, 'order_created');

  const order = store.orders[0];
  assert.equal(order.total, 91);
  assert.equal(order.fee, 5);
  assert.equal(order.mode, 'delivery');
  assert.equal(order.address, 'Rua das Flores, 123, Centro');
  assert.equal(order.payment, 'Dinheiro');
  assert.equal(order.changeFor, 100);
  assert.equal(order.customer.phone, '5511999990000');
  assert.equal(order.items.length, 2);
});

test('retirada não cobra taxa nem pede endereço', async () => {
  const { say, store } = setup();
  await say('cardapio');
  await say('2');
  await say('fechar');
  let out = await say('retirada');
  assert.match(out.replies[0], /Como vai ser o pagamento/);
  out = await say('pix');
  assert.match(out.replies[0], /Retirada na loja/);
  await say('sim');
  assert.equal(store.orders[0].fee, 0);
  assert.equal(store.orders[0].total, 42);
  assert.equal(store.orders[0].payment, 'Pix');
});

test('item inexistente é avisado sem quebrar o carrinho', async () => {
  const { say } = setup();
  await say('1');
  const out = await say('9');
  assert.match(out.replies[0], /Não encontrei o item 9/);
  assert.match(out.replies[0], /carrinho está vazio/i);
});

test('pedido mínimo bloqueia o fechamento', async () => {
  const { say, store } = setup();
  store.updateSettings('store', { minOrder: 50 });
  await say('1');
  await say('3');
  const out = await say('fechar');
  assert.match(out.replies[0], /pedido mínimo é R\$ 50,00/);
});

test('loja fechada avisa uma vez e não abre pedido', async () => {
  const { say, store } = setup({ now: CLOSED_TIME });
  let out = await say('cardapio');
  assert.match(out.replies[0], /agora estamos fechados/);
  out = await say('pedido');
  assert.equal(out.replies.length, 0, 'não repete o aviso logo em seguida');
  assert.equal(store.orders.length, 0);
});

test('cancelar no meio zera o pedido', async () => {
  const { say, engine } = setup();
  await say('1');
  await say('1');
  await say('fechar');
  const out = await say('cancelar');
  assert.match(out.replies[0], /cancelei por aqui/);
  assert.equal(engine.session(CHAT).state, 'idle');
  assert.equal(engine.session(CHAT).cart.length, 0);
});

test('pedir atendente registra o chamado e pausa a conversa', async () => {
  const { say, store } = setup();
  const out = await say('quero falar com um atendente');
  assert.match(out.replies[0], /vou chamar (a |alguém da loja)/);
  assert.equal(out.effects[0].type, 'handoff');
  assert.equal(store.handoffs.length, 1);
  assert.equal(store.isPaused(CHAT, OPEN_TIME.getTime()), true);

  const silent = await say('oi');
  assert.equal(silent.replies.length, 0, 'conversa pausada não recebe resposta do robô');
});

test('robô em "só avisos" ou desligado não responde', async () => {
  const { say, store } = setup();
  store.updateSettings('bot', { status: 'alerts' });
  assert.equal((await say('oi')).replies.length, 0);
  store.updateSettings('bot', { status: 'inactive' });
  assert.equal((await say('oi')).replies.length, 0);
});

test('status do pedido informa o último pedido do cliente', async () => {
  const { say, store } = setup();
  assert.match((await say('status')).replies[0], /Não encontrei pedido seu/);
  const order = store.createOrder({
    customer: { chatId: CHAT, name: 'Ana' }, items: [{ name: 'Calabresa', qty: 1, price: 40 }], mode: 'pickup', payment: 'Pix',
  });
  store.setOrderStatus(order.id, 'preparing');
  assert.match((await say('cadê meu pedido')).replies[0], /#1: \*em produção\*/);
});

test('mensagem do botão "Continuar no WhatsApp" do site responde o status, mesmo com IA ligada', async () => {
  const ai = { available: () => true, reply: async () => { throw new Error('não devia chamar a IA'); } };
  const { say, store } = setup({ ai });
  const order = store.createOrder({
    customer: { chatId: CHAT, name: 'Ana' }, items: [{ name: 'Calabresa', qty: 1, price: 40 }], mode: 'pickup', payment: 'Pix',
  });
  store.setOrderStatus(order.id, 'preparing');
  const { replies } = await say(`Oi! Acabei de fazer o pedido #${order.number} pelo site. Pode me avisar por aqui?`);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /#1: \*em produção\*/);
});

test('pausa expira sozinha', () => {
  const { store } = setup();
  const t0 = 1_000_000;
  store.pauseChat(CHAT, '15m', t0);
  assert.equal(store.isPaused(CHAT, t0 + 14 * 60e3), true);
  assert.equal(store.isPaused(CHAT, t0 + 16 * 60e3), false);
  store.pauseChat(CHAT, 'indefinite', t0);
  assert.equal(store.isPaused(CHAT, t0 + 10 * 365 * 24 * 60 * 60e3), true);
  assert.equal(store.resumeChat(CHAT), true);
  assert.equal(store.isPaused(CHAT, t0), false);
});

test('áudio recebe pedido para escrever', async () => {
  const { say } = setup();
  const out = await say('', { type: 'ptt' });
  assert.match(out.replies[0], /não consegui entender esse áudio/);
});

test('localização vira endereço na etapa de entrega', async () => {
  const { say, engine } = setup();
  await say('1');
  await say('1');
  await say('fechar');
  await say('entrega');
  await say('', { type: 'location', location: { lat: -23.5, lng: -46.6 } });
  assert.match(engine.session(CHAT).address, /maps\.google\.com\/\?q=-23\.5,-46\.6/);
});

test('mensagem livre vai para a IA quando disponível e cai nas regras se ela falhar', async () => {
  const calls = [];
  const ai = {
    available: () => true,
    reply: async ({ text }) => { calls.push(text); return ['Temos sim!']; },
  };
  const { say } = setup({ ai });
  let out = await say('me indica alguma coisa boa pra um lanche da tarde');
  assert.deepEqual(out.replies, ['Temos sim!']);
  assert.equal(calls.length, 1);

  ai.reply = async () => { throw new Error('sem rede'); };
  out = await say('e pra criança, o que você indica por aí?');
  assert.equal(out.effects[0].type, 'ai_error');
  assert.match(out.replies[0], /passar sua mensagem para a equipe/);
});

test('conversa @lid usa o telefone informado pelo WhatsApp, não o número interno', async () => {
  const { store, engine } = setup();
  const LID = '266318204903671@lid';
  const say = (text) => engine.handle({ chatId: LID, phone: '5528998826841', name: 'Rui', type: 'chat', text });
  for (const text of ['1', '1', 'fechar', '2', '1', '1']) await say(text);
  assert.equal(store.orders.length, 1);
  assert.equal(store.orders[0].customer.chatId, LID);
  assert.equal(store.orders[0].customer.phone, '5528998826841');

  await say('quero falar com atendente');
  assert.equal(store.handoffs[0].phone, '5528998826841');
});

test('conversa @lid sem telefone conhecido fica sem telefone em vez de um número errado', async () => {
  const { store, engine } = setup();
  await engine.handle({ chatId: '999@lid', name: 'Sem número', type: 'chat', text: 'atendente' });
  assert.equal(store.handoffs[0].phone, '');
  assert.equal(phoneFromChatId('5511999990000@c.us'), '5511999990000');
  assert.equal(phoneFromChatId('266318204903671@lid'), '');
});

test('Natal: com a temporada aberta, manda o link da seção de Natal (palavra inteira)', async () => {
  const store = new Store(null);
  store.updateSettings('store', { name: 'Cantina Teste', deliveryFee: 5, address: 'Rua A, 10' });
  let link = 'http://buffet.test/natal';
  const engine = new BotEngine({ store, now: () => OPEN_TIME, natalLink: () => link });
  const say = (text) => engine.handle({ chatId: CHAT, name: 'Ana Souza', type: 'chat', text });

  const first = await say('Vocês fazem ceia de Natal?');
  assert.match(first.replies.join('\n'), /encomenda de Natal/);
  assert.ok(first.replies.join('\n').includes('http://buffet.test/natal'));
  const again = await say('e o chester, quanto é?');
  assert.equal(again.replies.length, 1);
  assert.match(again.replies[0], /^O cardápio e a encomenda de Natal ficam aqui/);

  // "Natália" não é Natal; temporada fechada = segue o fluxo normal
  const name = await say('Oi, aqui é a Natália');
  assert.ok(!name.replies.join('\n').includes('buffet.test/natal'));
  link = '';
  const closed = await say('tem ceia de natal?');
  assert.ok(!closed.replies.join('\n').includes('buffet.test/natal'));
});

test('Natal: a resposta lembra das vasilhas etiquetadas e da entrada de 50%', async () => {
  const store = new Store(null);
  const engine = new BotEngine({ store, now: () => OPEN_TIME, natalLink: () => 'http://buffet.test/natal' });
  const out = await engine.handle({ chatId: CHAT, name: 'Ana', type: 'chat', text: 'quero encomendar a ceia de natal' });
  const text = out.replies.join('\n');
  assert.match(text, /vasilhas ETIQUETADAS com o seu nome/);
  assert.match(text, /50% de entrada/);
});

test('acompanhamento completo: itens, entrega, previsão em horário, troco e total', () => {
  const { orderStatusText } = require('../src/main/robo/engine');
  const created = Date.parse('2026-12-04T22:00:00Z'); // 19:00 em Brasília
  const order = {
    number: 7, status: 'preparing', mode: 'delivery', address: 'Rua Zulmira Matos, 33 - Centro',
    items: [{ qty: 2, name: '25 salgadinhos' }, { qty: 1, name: 'Sem Parar' }],
    payment: 'Dinheiro', changeFor: 100, total: 94, createdAt: created, acceptedAt: new Date(created + 5 * 60e3).toISOString(), delayMinutes: 10,
  };
  const store = { eta: { delivery: { min: 40, max: 50 }, pickup: { min: 20, max: 30 } } };
  const text = orderStatusText(order, store, 'http://site.test/pedido', created + 10 * 60e3);
  assert.match(text, /^Pedido #7: \*em produção\* 👩‍🍳/);
  assert.match(text, /2x 25 salgadinhos\n1x Sem Parar/);
  assert.match(text, /🛵 Entrega: Rua Zulmira Matos, 33 - Centro/);
  assert.match(text, /🕒 Previsão: entre 19:55 e 20:05/); // aceite 19:05 + atraso 10 + 40/50 min
  assert.match(text, /💳 Dinheiro \(troco para R\$ 100,00\)/);
  assert.match(text, /\*Total: R\$ 94,00\*\n\nAcompanhe ao vivo: http:\/\/site\.test\/pedido$/);
  // Entregue: só a linha do status (sem repetir itens nem previsão)
  assert.equal(orderStatusText({ ...order, status: 'done' }, store, null), 'Pedido #7: *entregue* 🎉');
  // Previsão que já passou não aparece
  assert.doesNotMatch(orderStatusText(order, store, null, created + 3 * 3600e3), /Previsão/);
});

test('saudação lembra o último pedido entregue (e não quebra sem ele)', async () => {
  const { say, store } = setup();
  let consultas = 0;
  store.pastOrderOf = async () => {
    consultas += 1;
    return { number: 2960, createdAt: '2026-11-28T22:00:00Z', items: [{ name: 'Sem Parar', quantity: 1 }, { name: 'Coca-Cola 1,5L', quantity: 1 }] };
  };
  const first = (await say('boa noite')).replies[0];
  assert.match(first, /Da última vez \(28\/11\) você levou 1x Sem Parar e 1x Coca-Cola 1,5L 😋/);
  await say('oi');
  assert.equal(consultas, 1, 'consulta no máximo 1x por hora');

  const other = setup();
  other.store.pastOrderOf = async () => { throw new Error('sem internet'); };
  const reply = (await other.say('oi')).replies[0];
  assert.match(reply, /atendimento/);
  assert.doesNotMatch(reply, /Da última vez/);
});

test('"tem promoção de porção?" chega na resposta de promoção (não vira cardápio nem IA)', async () => {
  const { say } = setup();
  const reply = (await say('tem promoção de porção?')).replies[0];
  assert.match(reply, /Promoção ativa no momento a gente não tem/);
});

test('robô desligado responde só aos números de teste', () => {
  const { robotAnswers } = require('../src/main/robo/engine');
  const bot = { status: 'inactive', testNumbers: '(28) 99917-0001\n28 9 8888-7777' };
  assert.equal(robotAnswers(bot, { phone: '5528999170001', chatId: 'x@lid' }), true);
  assert.equal(robotAnswers(bot, { chatId: '552888887777@c.us' }), true);
  assert.equal(robotAnswers(bot, { phone: '5528999990000' }), false);
  assert.equal(robotAnswers({ status: 'inactive', testNumbers: '' }, { phone: '5528999170001' }), false);
  assert.equal(robotAnswers({ status: 'active' }, { phone: '1' }), true);
  assert.equal(robotAnswers({ status: 'alerts', testNumbers: '28999170001' }, { phone: '5528999170001' }), true);
});

test('delivery desligado: a mensagem de fechado mostra o horário da semana', () => {
  const { hoursText } = require('../src/main/robo/format');
  const week = { 0: { open: '18:00', close: '23:30' }, 1: { closed: true }, 2: { closed: true }, 3: { closed: true }, 4: { open: '18:00', close: '23:30' }, 5: { open: '18:00', close: '23:30' }, 6: { open: '18:00', close: '23:30' } };
  assert.equal(hoursText(week), 'Quinta a domingo: 18:00 às 23:30');
});

test('conversa da Lara: Pix na maquininha, sem repetir a saudação e "chamar a Sil"', async () => {
  const { store, say } = setup();
  store.updateSettings('store', { ownerName: 'Sil', payOnDelivery: true, payments: ['Pix', 'Dinheiro', 'Cartão'] });
  const first = await say('Ei Silvana, boa noite');
  assert.match(first.replies[0], /Que bom ter você por aqui/);
  const pix = await say('Eu fiz um pedido agora e eu gostaria de pagar em pix, lá no site não tinha essa opção');
  assert.match(pix.replies[0], /Pix é feito na maquininha/);
  const chave = await say('Voce consegue me mandar a chave?');
  assert.match(chave.replies[0], /sem precisar de chave/);
  const outra = await say('minha filha que vai receber, tudo bem?');
  assert.doesNotMatch(outra.replies.join('\n'), /Que bom ter você por aqui/);
  assert.match(outra.replies[0], /passar sua mensagem para a Sil/);
  assert.ok(outra.effects.some((e) => e.type === 'question_for_sil'));
  const oi = await say('oi');
  assert.match(oi.replies[0], /Oi de novo/);
  const atendente = await say('5');
  assert.match(atendente.replies[0], /vou chamar a Sil/);
});

test('"ok", "obrigada" e emoji não recebem resposta; "?" vai para a Sil', async () => {
  const { store, say } = setup();
  store.updateSettings('store', { ownerName: 'Sil' });
  await say('oi');
  for (const ack of ['Ok', 'obrigada!', 'Ah ok', '👍', 'valeu']) {
    const out = await say(ack);
    assert.equal(out.replies.length, 0, ack);
  }
  await say('sabe se a minha filha pode buscar?');
  const q = await say('?');
  assert.ok(q.effects.some((e) => e.type === 'question_for_sil' && /buscar/.test(e.text)));
});

test('cliente com pedido em andamento: pedido de mudança vai para a Sil, sem saudação', async () => {
  const { store, engine } = setup();
  store.updateSettings('store', { ownerName: 'Sil' });
  store.lastOrderOf = () => ({ number: 7, status: 'preparing' });
  const out = await engine.handle({ chatId: '5528999990001@c.us', name: 'Yass', type: 'chat', text: 'Vcs podem adicionar mais um molho de Maionese' });
  assert.doesNotMatch(out.replies.join('\n'), /Que bom ter você por aqui/);
  assert.match(out.replies[0], /passar sua mensagem para a Sil/);
  assert.ok(out.effects.some((e) => e.type === 'question_for_sil'));
});

test('áudio da família (assunto que não é pedido) vai para a Sil, sem saudação', async () => {
  const { store, say } = setup();
  store.updateSettings('store', { ownerName: 'Sil' });
  const out = await say('mãe, chega mais cedo hoje que eu preciso sair com o carro');
  assert.doesNotMatch(out.replies.join('\n'), /Que bom ter você por aqui/);
  assert.match(out.replies[0], /passar sua mensagem para a Sil/);
  assert.ok(out.effects.some((e) => e.type === 'question_for_sil' && /mais cedo/.test(e.text)));
});

test('mensagem curta da família (3 palavras) também vai para a Sil', async () => {
  const { store, say } = setup();
  store.updateSettings('store', { ownerName: 'Sil' });
  const out = await say('mãe me liga');
  assert.match(out.replies[0], /passar sua mensagem para a Sil/);
  const oi = await setup().say('oi tudo bem');
  assert.match(oi.replies[0], /Que bom ter você por aqui/);
});

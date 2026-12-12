'use strict';

const {
  app, BrowserWindow, ipcMain, Menu, Tray, Notification, nativeImage, safeStorage, shell, protocol,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { Store } = require('./store');
const { BotEngine, robotAnswers } = require('./robo/engine');
const { createStaffCommands, phoneKey, numberKeys } = require('./robo/equipe');
const { quotesToNotify, quoteAlert } = require('./robo/orcamentos');
const { AiResponder } = require('./ia/ai');
const { menuText, money, isOpen } = require('./robo/format');
const { statusAviso, reviewRequest, receivedMessage, awaitingPixMessage, pixConfirmedMessage, delayMessage } = require('./robo/avisos');
const { createAutoAccept } = require('./auto-accept');
const { handoffGreeting } = require('./robo/saudacao');
const { giftQuestion } = require('./robo/brinde');
const { SerialQueue, SendQueue } = require('./queues');
const { WhatsApp } = require('./whatsapp');
const { iconPng, alertDotPng } = require('./icon');
/** Ícone da loja (src/main/marca-loja.png, o "Si" amarelo da Sil); sem o arquivo, o "F" desenhado. */
const MARCA_LOJA = path.join(__dirname, 'marca-loja.png');
function appIcon(size) {
  try {
    const img = nativeImage.createFromPath(MARCA_LOJA);
    if (!img.isEmpty()) return img.resize({ width: size, height: size, quality: 'best' });
  } catch { /* usa o desenho */ }
  return nativeImage.createFromBuffer(iconPng(size));
}
const QRCode = require('qrcode');
const { renderReceipt, renderNatalList, customerKind, KINDS, paperOf, pageHeightMicrons } = require('./comanda');
const { DOTS_PER_MM, rasterFromBgra, isThermalPrinter, sendRaw } = require('./escpos');
const { mapsUrl, etaRanges, paymentInstructions, displayPhone } = require('./comanda-dados');
const { exampleOrder } = require('./comanda-exemplo');
const { startUpdater } = require('./updater');
const { Platform } = require('./platform');
const { ImageStore } = require('./images');
const { transcribeAudio, fixAudioText, buildAudioHint } = require('./transcricao');
const { Diagnostico } = require('./diagnostico');

const PROBE = process.argv.includes('--probe');
// Os dois modos de teste usam uma pasta de dados temporária e não tocam nos dados reais.
const SMOKE = process.argv.includes('--smoke') || PROBE;
// --send-test=<telefone>: roda o app normal com os dados reais e, ao conectar,
// envia uma mensagem de teste ao número e registra no console o que chegar.
const SEND_TEST = (process.argv.find((arg) => arg.startsWith('--send-test=')) || '').slice('--send-test='.length);
// --test-log: só registra no console o que chega, sem enviar nada.
const TEST_LOG = Boolean(SEND_TEST) || process.argv.includes('--test-log');
const TOP_BAR_COLOR = '#FFFFFF';
const TOP_BAR_HEIGHT = 56;
const MESSAGE_TYPES = new Set(['chat', 'image', 'ptt', 'audio', 'location']);
const STALE_MESSAGE_SECONDS = 120; // ignora histórico que o WhatsApp sincroniza ao conectar
const MENU_RESEND_MS = 30e3; // "Enviar cardápio" de novo para a mesma conversa só depois de 30 s
const menuSentAt = new Map();

if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'figrano-smoke-')));

// Diagnóstico: log do dia em <userData>/logs e relatório para a API (erros, tempos, estado)
const diag = new Diagnostico({ dir: SMOKE ? null : path.join(app.getPath('userData'), 'logs'), versao: app.getVersion() });
diag.capturarConsole();
process.on('uncaughtException', (error) => console.error('[falha geral]', error));
process.on('unhandledRejection', (error) => console.error('[falha geral] promessa sem tratamento:', error));
console.log(`[figrano] iniciado, versão ${app.getVersion()}`);

let win = null;
let tray = null;
let store = null;
let engine = null;
let ai = null;
let whatsapp = null;
let sendQueue = null;
let quitting = false;
let lastAiError = '';
let updater = null;
let platform = null;
let botStore = null;
let images = null;

// Fotos do cardápio aparecem no painel por figrano-img://<hash>.
protocol.registerSchemesAsPrivileged([
  { scheme: 'figrano-img', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  // Painel embutido no instalador: app://panel/index.html (origem própria, liberada no CORS da API)
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

/** Pasta do painel embutido: no instalador fica em resources/panel; no código, em Figrano/panel. */
function panelDir() {
  const packaged = path.join(process.resourcesPath || '', 'panel');
  if (app.isPackaged && fs.existsSync(packaged)) return packaged;
  const local = path.join(__dirname, '..', '..', 'panel');
  return fs.existsSync(path.join(local, 'index.html')) ? local : null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2',
};
let updateReady = ''; // versão já baixada, esperando o app fechar
const receiveQueue = new SerialQueue();

// ------------------------------------------------------------- chave de API

/**
 * Segredos (chave de API, token da loja, sessão do painel) ficam criptografados pelo Windows.
 * O Electron trocou a criptografia por versões assíncronas: os segredos são decifrados uma vez
 * na abertura (warmSecrets) e ficam em memória; gravar atualiza a memória na hora e salva o
 * texto cifrado assim que a criptografia termina. Assim o resto do app continua lendo na hora.
 */
const secretPlain = new Map(); // texto cifrado salvo → texto aberto (já decifrado)

async function decryptSecretAsync(stored) {
  if (!stored) return '';
  if (stored.startsWith('plain:')) return stored.slice(6);
  try {
    return (await safeStorage.decryptStringAsync(Buffer.from(stored, 'base64'))).result || '';
  } catch {
    return '';
  }
}

async function encryptSecretAsync(clean) {
  if (!clean) return '';
  return (await safeStorage.isAsyncEncryptionAvailable())
    ? (await safeStorage.encryptStringAsync(clean)).toString('base64')
    : `plain:${clean}`;
}

/** Lê o segredo já decifrado (warmSecrets na abertura ou gravado nesta sessão). */
function decryptSecret(stored) {
  if (!stored) return '';
  if (stored.startsWith('plain:')) return stored.slice(6);
  return secretPlain.get(stored) ?? '';
}

/**
 * Grava um segredo: quem lê já recebe o valor novo; o texto cifrado é salvo em seguida.
 * `save(cipher)` grava no lugar certo das configurações. Gravações seguidas: vale a última.
 */
const secretWrites = new Map();
function storeSecret(slot, value, save) {
  const clean = String(value || '').trim();
  const pendingKey = `pending:${slot}`;
  secretPlain.set(pendingKey, clean);
  const ticket = (secretWrites.get(slot) || 0) + 1;
  secretWrites.set(slot, ticket);
  return encryptSecretAsync(clean).then((cipher) => {
    if (secretWrites.get(slot) !== ticket) return; // já veio outro valor depois
    if (cipher) secretPlain.set(cipher, clean);
    secretPlain.delete(pendingKey);
    save(cipher);
  }).catch((error) => console.error('[figrano] não consegui guardar um segredo:', error.message));
}
const readSlot = (slot, stored) => (secretPlain.has(`pending:${slot}`) ? secretPlain.get(`pending:${slot}`) : decryptSecret(stored));

/** Decifra de uma vez tudo o que está salvo (chamado antes de ligar a plataforma e o painel). */
async function warmSecrets() {
  const stored = [
    store.settings.ai.apiKeyEncrypted,
    store.settings.platform.tokenEncrypted,
    store.settings.platform.refreshEncrypted,
    ...Object.values(store.settings.platform.vault || {}),
  ].filter((value) => value && !value.startsWith('plain:'));
  await Promise.all(stored.map(async (value) => secretPlain.set(value, await decryptSecretAsync(value))));
}

const readApiKey = () => readSlot('ai', store.settings.ai.apiKeyEncrypted);
const writeApiKey = (key) => storeSecret('ai', key, (cipher) => store.updateSettings('ai', { apiKeyEncrypted: cipher }));
const readPlatformToken = () => readSlot('token', store.settings.platform.tokenEncrypted);
const writePlatformToken = (token) => storeSecret('token', token, (cipher) => store.updateSettings('platform', { tokenEncrypted: cipher }));
const readPlatformRefresh = () => readSlot('refresh', store.settings.platform.refreshEncrypted);
const writePlatformRefresh = (token) => storeSecret('refresh', token, (cipher) => store.updateSettings('platform', { refreshEncrypted: cipher }));

/**
 * Cofre do painel embutido: guarda a sessão do painel criptografada pelo Windows (safeStorage),
 * em vez do localStorage da página. Só chaves "sabores.*".
 */
function vaultKey(key) {
  const clean = String(key || '');
  if (!/^sabores\.[a-z0-9._-]{1,56}$/i.test(clean)) throw new Error('Chave do cofre inválida.');
  return clean;
}
function vaultData() {
  return { ...(store.settings.platform.vault || {}) };
}

/**
 * O robô continua falando com um "store", mas cardápio, regras da loja e pedidos vêm da
 * API do Sabores. Conversas, pausas e chamados continuam locais (são do WhatsApp deste PC).
 */
function connectedStore(local, plat) {
  return new Proxy(local, {
    get(target, prop) {
      if (prop === 'settings') return { ...target.settings, store: plat.storeSettings(target.settings.store) };
      if (prop === 'numberedItems') return () => plat.numberedItems();
      if (prop === 'createOrder') return (input) => plat.createOrder(input);
      if (prop === 'lastOrderOf') return (chatId, phone) => plat.lastOrderOf(chatId, phone);
      if (prop === 'pastOrderOf') return (phone) => plat.pastOrderOf(phone);
      if (prop === 'orders') return plat.localOrders();
      if (prop === 'menu') return { categories: plat.menu?.categories || [] };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// ----------------------------------------------------------------- utilidades

/** Som no painel: 'pedido' (chegou pedido) ou 'sil' (cliente chamou a Sil). Desliga em Ajustes → Robô. */
function alertSound(kind) {
  if (store?.settings.bot.soundAlerts === false) return;
  win?.webContents.send('alert', kind);
}

function notify(title, body, target, { persistente = false } = {}) {
  // Com a Sil em outra janela, o ícone pisca na barra de tarefas até ela voltar ao app
  if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
  if (SMOKE || !Notification.isSupported()) return;
  // persistente: fica na tela até a Sil clicar ou fechar (não some sozinho)
  const notification = new Notification({ title, body, icon: appIcon(128), ...(persistente ? { timeoutType: 'never' } : {}) });
  notification.on('click', () => {
    showWindow();
    if (target) win?.webContents.send('navigate', target);
  });
  notification.show();
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * ID de conversa de um telefone digitado (com ou sem DDI). Com o WhatsApp
 * conectado, pergunta ao servidor qual é o ID real; devolve '' se o número
 * não tem WhatsApp.
 */
async function chatIdFromPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  const full = digits.length <= 11 ? `55${digits}` : digits;
  if (!whatsapp?.ready) return `${full}@c.us`;
  try {
    return (await whatsapp.call('resolvePhone', full)) || '';
  } catch (error) {
    console.error('[whatsapp] falha ao consultar número:', error?.message || error);
    return `${full}@c.us`;
  }
}

function sendToChat(chatId, texts, options) {
  if (!whatsapp?.ready) return Promise.resolve({ sent: 0, skipped: texts.length, failed: 0, error: 'WhatsApp desconectado' });
  return sendQueue.enqueue(chatId, texts, options);
}

// ------------------------------------------------------- mensagens recebidas

function onWhatsappMessage(msg) {
  diag.contar('mensagens_recebidas');
  const chatId = msg.chatId || '';
  if (!chatId || chatId.endsWith('@g.us') || chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter')) return;
  const bot = store.settings.bot;

  if (msg.fromMe) {
    // O atendente respondeu por conta própria: o robô sai da conversa por um tempo.
    // O eco do envio pode vir com outro ID da mesma pessoa (enviado para
    // "<telefone>@c.us", ecoado como "<id>@lid"): compara também pelo telefone.
    const phoneChat = msg.phone ? `${msg.phone}@c.us` : '';
    const manual = !sendQueue.isRobotEcho(chatId, msg.text) && !(phoneChat && sendQueue.isRobotEcho(phoneChat, msg.text));
    if (TEST_LOG) console.log(`[teste] eco chat=${chatId} telefone=${msg.phone || '?'} manual=${manual}`);
    if (manual && bot.autoPauseOnManualReply && bot.status === 'active' && !store.isPaused(chatId)) {
      store.pauseChat(chatId, '15m');
    }
    return;
  }

  if (!MESSAGE_TYPES.has(msg.type) || msg.isNew === false) return;
  if (msg.timestamp && Date.now() / 1000 - msg.timestamp > STALE_MESSAGE_SECONDS) return;

  // Equipe (a Sil pelo número pessoal, entregadores cadastrados): só comandos de pedido
  // ("pedido 1 saiu", "pedido 3 entregue", também por áudio). Nunca cai no robô de clientes.
  const staff = staffOf(msg);
  if (staff) {
    receiveQueue.push(() => handleStaff(chatId, msg, staff)).catch((error) => console.error('[equipe] falha:', error));
    return;
  }

  if (TEST_LOG) console.log(`[teste] recebida chat=${chatId} telefone=${msg.phone || '?'} tipo=${msg.type} texto=${JSON.stringify(msg.text || '')}`);

  // Falou do comprovante mas mandou só texto (ex.: a mensagem pronta do site): pede a imagem
  if (msg.type === 'chat' && platform && /comprovante|paguei|pix (feito|pago|enviado)|ja fiz o pix|fiz o pix/i.test(msg.text || '')
    && !store.isPaused(chatId)) {
    const pending = platform.pendingPixOrderFor(chatId, msg.phone);
    if (pending) {
      sendToChat(chatId, [
        `Pode mandar aqui a foto ou o print do comprovante do Pix do pedido #${pending.number} (${money(pending.total)}) que a Sil confere e já libera.`,
      ], { respectsPause: false }).catch(() => {});
      return;
    }
  }

  // Imagem de quem tem pedido Pix pendente = comprovante. Avisa a Sil; quem confere é ela.
  if (msg.type === 'image' && platform) {
    const pending = platform.pendingPixOrderFor(chatId, msg.phone);
    if (pending) {
      receiveQueue.push(async () => {
        try {
          await platform.reportPixProof(pending.id);
          alertSound('sil'); // comprovante para conferir
          notify(`Comprovante do Pix: pedido #${pending.number}`, `${pending.customer.name} · ${money(pending.total)}. Confira e libere no painel.`, 'orders');
          await sendToChat(chatId, [
            `Recebemos o comprovante do pedido #${pending.number}. A Sil vai conferir e já confirma por aqui.`,
          ], { respectsPause: false });
        } catch (error) {
          console.error('[sabores] comprovante não registrado:', error?.message || error);
        }
      }).catch(() => {});
      return;
    }
    // Encomenda de Natal esperando a entrada: a imagem é o comprovante. Vai para a Sil
    // (fila Atender, som e celular pessoal); o cliente recebe a confirmação de que chegou
    if (robotAnswers(bot, msg)) {
      receiveQueue.push(async () => {
        const natal = await platform.pendingNatalFor(msg.phone);
        if (!natal) return respond(chatId, msg);
        const who = platform.storeSettings(store.settings.store).ownerName;
        alertSound('sil');
        store.addHandoff({
          chatId, name: msg.name || natal.customerName, phone: msg.phone,
          motive: `Comprovante da entrada do Natal ${natal.ref} (${money(natal.depositDue)}): confira e confirme em Buffet → Natal`,
          priority: 'high', area: 'buffet',
        });
        notify(`Comprovante do Natal: ${natal.ref}`, `${natal.customerName} · entrada ${money(natal.depositDue)}. Confira e confirme em Buffet → Natal.`, 'handoffs');
        notifyOwnerPhone(`🎄 Comprovante da entrada do Natal *${natal.ref}* de *${natal.customerName}* (entrada de ${money(natal.depositDue)}).\nConfira no WhatsApp da loja e confirme em Buffet → Natal.`);
        await sendToChat(chatId, [
          `Recebi seu comprovante da encomenda de Natal *${natal.ref}* 🎄 ${who ? `A ${who}` : 'A loja'} confere e confirma sua encomenda por aqui 😊`,
        ], { respectsPause: false });
      }).catch((error) => console.error('[natal] comprovante:', error?.message || error));
      return;
    }
  }

  // Mensagem de voz: transcreve pela API (Whisper na Cloudflare) e o robô trata como texto.
  // Sem o serviço, segue como áudio e o robô pede para escrever.
  // (só transcreve quando o robô vai responder: ligado, ou número de teste com ele desligado)
  if ((msg.type === 'ptt' || msg.type === 'audio') && robotAnswers(bot, msg)) {
    receiveQueue.push(async () => {
      let heard = null;
      try {
        const media = await whatsapp.call('audioBase64', msg.id);
        const names = platform ? platform.numberedItems().map((i) => i.name) : [];
        const hint = buildAudioHint({
          streets: store.settings.bot.knownStreets,
          addresses: store.recentAddresses(),
          neighborhoods: (platform?.storeSettings(store.settings.store).neighborhoods || []).map((n) => n.name),
          items: names,
        });
        if (TEST_LOG && media?.base64) saveTestAudio(msg.id, media.base64);
        // Pela API (Whisper na Cloudflare); o serviço local antigo fica só de reserva
        heard = await diag.medir('transcricao', async () => (platform ? await platform.transcribe(media?.base64, hint) : null)
          || transcribeAudio({ base64: media?.base64, url: store.settings.platform.transcribeUrl, hint }));
        if (heard) heard.text = fixAudioText(heard.text, names);
        if (TEST_LOG) console.log(`[teste] áudio transcrito em ${heard?.seconds ?? '-'}s: ${heard?.text ?? '(nada)'}`);
      } catch (error) {
        console.error('[áudio] não transcrito:', error?.message || error);
      }
      await respond(chatId, { ...msg, type: heard ? 'chat' : 'ptt', text: heard?.text || '', fromAudio: Boolean(heard) });
    }).catch((error) => console.error('[robô] falha ao processar áudio:', error));
    return;
  }

  receiveQueue.push(() => diag.medir('resposta_robo', () => respond(chatId, msg))).catch((error) => console.error('[robô] falha ao processar mensagem:', error));
}

/** Aviso no(s) número(s) pessoal(is) da Sil, cadastrados em Ajustes → Robô. */
function notifyOwnerPhone(text) {
  if (!whatsapp?.ready) return;
  const numbers = String(store.settings.bot.ownerNumbers || '').split(/[\n,;]+/).map((n) => n.replace(/\D/g, '')).filter((n) => n.length >= 10);
  for (const number of numbers) {
    chatIdFromPhone(number.length <= 11 ? `55${number}` : number)
      .then((id) => id && sendToChat(id, [text], { respectsPause: false }))
      .catch((error) => console.error('[sil] aviso no celular falhou:', error?.message || error));
  }
}

/** Orçamento de buffet novo → WhatsApp de quem atende, um aviso por orçamento (só marca se enviou). */
async function notifyNewQuotes(quotes) {
  if (!whatsapp?.ready) return;
  const numbers = String(store.settings.bot.ownerNumbers || '').split(/[\n,;]+/).map((n) => n.replace(/\D/g, '')).filter((n) => n.length >= 10);
  if (!numbers.length) return;
  const ownerName = platform?.storeSettings(store.settings.store).ownerName || '';
  const natalIds = (platform?.natal?.items || []).map((i) => i.id);
  for (const quote of quotesToNotify(quotes, store.notifiedQuotes())) {
    let sent = 0;
    for (const number of numbers) {
      try {
        const id = await chatIdFromPhone(number.length <= 11 ? `55${number}` : number);
        if (id) sent += (await sendToChat(id, [quoteAlert(quote, { ownerName, natalIds })], { respectsPause: false }))?.sent || 0;
      } catch (error) {
        console.error('[orçamentos] aviso no celular falhou:', error?.message || error);
      }
    }
    if (sent > 0) {
      store.rememberNotifiedQuote(quote.id);
      console.log(`[orçamentos] avisado no celular: ${quote.protocol}`);
    }
  }
}

function displayPhoneOf(phone) {
  const d = String(phone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : d.length === 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}` : d || 'sem número';
}

/** Quem da equipe mandou: { role: 'dona' } ou { role: 'entregador', courier }; cliente → null. */
function staffOf(msg) {
  if (!platform) return null;
  const key = phoneKey(msg.phone || String(msg.chatId || '').split('@')[0]);
  if (!key) return null;
  platform.couriers().catch(() => {}); // mantém a lista atualizada (cache de 5 min)
  if (numberKeys(store.settings.bot.ownerNumbers).includes(key)) return { role: 'dona' };
  const courier = (platform.couriersCache?.list || []).find((c) => c.isActive !== false && phoneKey(c.phone) === key);
  return courier ? { role: 'entregador', courier } : null;
}

async function handleStaff(chatId, msg, staff) {
  let text = msg.type === 'chat' ? msg.text || '' : '';
  if (msg.type === 'ptt' || msg.type === 'audio') {
    try {
      const media = await whatsapp.call('audioBase64', msg.id);
      // A Sil também fala do cardápio ("acabou a batata frita"): os nomes ajudam a transcrição
      const names = staff.role === 'dona' ? platform.numberedItems().map((i) => i.name).slice(0, 40).join(', ') : '';
      const heard = await platform.transcribe(media?.base64, `pedido saiu para entrega, pedido entregue, um, dois, três${names ? `, acabou, voltou, ${names}` : ''}`);
      text = heard?.text || '';
    } catch (error) {
      console.error('[equipe] áudio não transcrito:', error?.message || error);
    }
  }
  const handle = createStaffCommands({
    orders: () => platform.orders,
    setStatus: (orderId, status, courierId) => platform.setOrderStatus(orderId, status, courierId),
    activeCouriers: () => (platform.couriersCache?.list || []).filter((c) => c.isActive !== false),
    menuItems: () => platform.numberedItems(),
    setSoldOut: (productId, soldOut) => platform.setSoldOut(productId, soldOut),
  });
  const reply = await handle({ text, courier: staff.role === 'entregador' ? staff.courier : null, owner: staff.role === 'dona' });
  console.log(`[equipe] ${staff.role}: ${JSON.stringify(text).slice(0, 120)} → ${reply.split('\n')[0]}`);
  await sendToChat(chatId, [reply], { respectsPause: false });
}

/** Modo de teste: guarda o áudio recebido para comparar modelos de transcrição com voz real. */
function saveTestAudio(id, base64) {
  try {
    const dir = path.join(app.getPath('userData'), 'audios-teste');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${String(id).replace(/[^a-z0-9]/gi, '').slice(-12)}.ogg`);
    fs.writeFileSync(file, Buffer.from(base64, 'base64'));
    console.log(`[teste] áudio guardado em ${file}`);
  } catch (error) {
    console.error('[áudio] não guardei o teste:', error?.message || error);
  }
}

/** Passa a mensagem ao robô, trata os efeitos (avisos para a Sil) e envia as respostas. */
async function respond(chatId, msg) {
  const out = await engine.handle({
    chatId, phone: msg.phone, name: msg.name, type: msg.type, text: msg.text, location: msg.location, fromAudio: msg.fromAudio,
  });
  if (TEST_LOG) console.log(`[teste] robô respondeu ${out.replies.length} mensagem(ns); efeitos=${out.effects.map((e) => e.type).join(',') || 'nenhum'}`);
  if (TEST_LOG) out.replies.forEach((reply, i) => console.log(`[teste] resposta ${i + 1}: ${JSON.stringify(reply)}`));
  for (const effect of out.effects) {
    if (effect.type === 'order_created') {
      alertSound('pedido');
      if (effect.order.address) store.rememberAddress(effect.order.address);
      // Pedido do robô também entra no aceite automático (antes só o do site: o do robô já nascia "conhecido")
      const auto = effect.order.status === 'new' && autoAccept.enabled();
      notify(`Novo pedido #${effect.order.number} pelo WhatsApp${auto ? ' · aceito e impresso' : ''}`, `${effect.order.customer.name} · ${money(effect.order.total)}`, 'orders');
      if (auto) autoAcceptAndPrint(effect.order).catch((error) => console.error('[sabores] aceite automático falhou:', error));
    } else if (effect.type === 'handoff') {
      alertSound('sil');
      notify('Cliente pediu atendente', `${effect.handoff.name}: ${effect.handoff.motive}`.slice(0, 120), 'handoffs');
    } else if (effect.type === 'order_failed') {
      console.error('[sabores] pedido do robô não gravou:', effect.message);
      notify('Pedido do WhatsApp não foi gravado', `${effect.message}`.slice(0, 120), 'whatsapp');
    } else if (effect.type === 'review') {
      if (effect.rating <= 3) alertSound('sil');
      notify(`Avaliação ${effect.rating}/5 do pedido #${effect.number}`, effect.comment || (effect.rating <= 3 ? 'Nota baixa: veja em Atender.' : 'Cliente avaliou o pedido.'), effect.rating <= 3 ? 'handoffs' : 'orders');
    } else if (effect.type === 'question_for_sil') {
      alertSound('sil');
      // Fica na fila de "Atender" do painel (a notificação do Windows é só um extra:
      // não aparece com o app em desenvolvimento e some se ninguém estiver olhando)
      store.addHandoff({
        chatId, name: msg.name || effect.name, phone: msg.phone,
        motive: `Pergunta para você: "${effect.text}"`, priority: 'medium',
      });
      notify(`Pergunta para você: ${effect.name || 'cliente'}`, effect.text, 'handoffs');
      // Também no celular pessoal da Sil (Ajustes → Robô), para ela ver mesmo longe do PC
      notifyOwnerPhone(`📩 Mensagem para você de *${msg.name || effect.name || 'cliente'}* (${displayPhoneOf(msg.phone)}):
"${effect.text}"

Responda pelo WhatsApp da loja.`);
    } else if (effect.type === 'festa_lead') {
      if (effect.first) alertSound('sil');
      store.addHandoff({
        chatId, name: msg.name || effect.name, phone: msg.phone,
        motive: effect.first ? `Cliente de festa: "${effect.text}"` : `Festa (mais detalhes): "${effect.text}"`,
        priority: 'medium',
        area: 'buffet', // festa vai para o módulo Buffet, não mistura com o delivery
      });
      notify(
        effect.first ? `Cliente de festa: ${effect.name || 'novo contato'}` : `Festa: ${effect.name || 'cliente'} mandou mais detalhes`,
        effect.text,
        'buffet',
      );
    } else if (effect.type === 'livia_error') {
      console.error('[canela]', effect.message);
    } else if (effect.type === 'ai_error') {
      lastAiError = AiResponder.describeError({ message: effect.message });
      console.error('[ia]', effect.message);
      win?.webContents.send('state:changed', 'ai');
    }
  }
  // A resposta ao pedido de atendente precisa sair mesmo com a conversa recém-pausada.
  const isHandoff = out.effects.some((effect) => effect.type === 'handoff');
  if (out.replies.length) await sendToChat(chatId, out.replies, { respectsPause: !isHandoff });
}

// ------------------------------------------------------ pedidos (API do Sabores)

/** Conversa do cliente: pelo código do link (site/robô) ou pelo telefone do pedido. */
async function chatOf(order) {
  return order.customer.chatId || await chatIdFromPhone(order.customer.phone);
}

/**
 * Eventos da plataforma: pedido novo (site ou balcão) e mudança de status feita no painel.
 * O cliente é avisado no WhatsApp; a Sil, por notificação do Windows.
 */
// Aceite automático: regra em auto-accept.js (testada); aqui só liga às peças do app
const autoAccept = createAutoAccept({
  settings: () => store.settings.app,
  accept: (orderId) => platform.acceptOrder(orderId),
  print: (apiOrder) => printOrderCopies(platform.toLocal(apiOrder)),
  notify: (title, body) => notify(title, body, 'orders'),
  refresh: () => { platform.pollOrders().catch(() => {}); },
});
const autoAcceptAndPrint = (order) => autoAccept.handle(order);

async function onPlatformEvent(event) {
  const push = (topic) => { if (win && !win.isDestroyed()) win.webContents.send('state:changed', topic); };
  if (event.type === 'orders' || event.type === 'menu' || event.type === 'session' || event.type === 'connection') {
    push(event.type);
    return;
  }
  if (event.type === 'quotes_new') {
    await notifyNewQuotes(event.quotes);
    return;
  }
  if (event.type === 'login_code') {
    // O cliente pediu para entrar no site com o celular: o código sai na hora, mesmo com o
    // robô desligado ou a conversa pausada (foi a própria pessoa que pediu).
    const { job } = event;
    const chatId = whatsapp?.ready ? await chatIdFromPhone(job.phone) : '';
    const result = chatId ? await sendToChat(chatId, [job.message], { respectsPause: false }) : { sent: 0 };
    await platform.reportLoginCode(job.id, result.sent > 0);
    return;
  }
  const order = event.order;
  if (!order) return;
  const canMessage = store.settings.bot.status !== 'inactive';
  // Mesmo padrão em todas as mensagens ao cliente: nome da loja, link de acompanhamento e retirada
  const shop = platform.storeSettings(store.settings.store);
  const messageContext = () => ({ storeName: shop.name, pickupAddress: shop.address, link: platform.trackingLinkFor(order) });

  // Pedido 100, 200...: o cliente escolhe o brinde (obrigatório). Balcão a loja resolve na hora.
  if (event.type === 'order_new' && order.gift && !order.gift.choice && order.source !== 'manual' && canMessage) {
    chatOf(order).then((chatId) => {
      if (!chatId) return;
      store.setPendingGift(chatId, { orderId: order.id, number: order.number, options: order.gift.options });
      sendToChat(chatId, [giftQuestion(order)], { respectsPause: false });
    }).catch((error) => console.error('[sabores] pergunta do brinde falhou:', error?.message || error));
  }

  if (event.type === 'order_new' && order.status === 'awaiting_pix') {
    alertSound('pedido');
    // Pix pelo site: sem comprovante, o pedido não vai para a cozinha
    notify(`Pedido #${order.number} esperando o comprovante do Pix`, `${order.customer.name} · ${money(order.total)}`, 'orders');
    if (canMessage) {
      const chatId = await chatOf(order);
      if (chatId) {
        sendToChat(chatId, [awaitingPixMessage(order, messageContext())], { respectsPause: false });
      }
    }
    push('orders');
    return;
  }

  if (event.type === 'order_new') {
    alertSound('pedido');
    const origin = order.source === 'online' ? 'pelo site' : order.source === 'manual' ? 'no balcão' : 'pelo WhatsApp';
    const auto = order.status === 'new' && autoAccept.enabled();
    notify(`Novo pedido #${order.number} ${origin}${auto ? ' · aceito e impresso' : ''}`, `${order.customer.name} · ${money(order.total)}`, 'orders');
    if (auto) autoAcceptAndPrint(order).catch((error) => console.error('[sabores] aceite automático falhou:', error));
    // Com o aceite automático o resumo completo ("pedido confirmado") chega na hora: sem mensagem repetida
    if (order.source === 'online' && canMessage && !auto) {
      const chatId = await chatOf(order);
      if (chatId) sendToChat(chatId, [receivedMessage(order, messageContext())], { respectsPause: false });
    }
    push('orders');
    return;
  }

  if (event.type === 'order_delay') {
    // A loja avisou atraso no painel: o cliente fica sabendo na hora, pelo WhatsApp
    if (canMessage) {
      const chatId = await chatOf(order);
      if (chatId) sendToChat(chatId, [delayMessage(order, event.added, messageContext())], { respectsPause: false });
    }
    push('orders');
    return;
  }

  if (event.type === 'order_status') {
    // Pix conferido: o pedido acabou de ficar "novo" e entra no aceite automático
    if (event.previous === 'AWAITING_PIX' && order.status === 'new') {
      autoAcceptAndPrint(order).catch((error) => console.error('[sabores] aceite automático falhou:', error));
    }
    const pixConfirmed = event.previous === 'AWAITING_PIX' && order.status === 'new';
    // Encerrado horas depois de sair (a API fecha sozinha o "saiu" esquecido): o cliente já
    // recebeu faz tempo; "entregue" e pedido de avaliação agora só incomodariam
    if (lateDone(order)) { push('orders'); return; }
    // Pix conferido com aceite automático: o resumo "pedido confirmado" (com "Pix pago") já vai em seguida
    const text = pixConfirmed
      ? (autoAccept.enabled() ? null : pixConfirmedMessage(order, messageContext()))
      : statusAviso(order, messageContext());
    if (text && canMessage) {
      const chatId = await chatOf(order);
      // Avisos de pedido saem em "ativo" e "só avisos", mesmo com a conversa pausada.
      if (chatId) {
        const texts = [text];
        // Avaliação (opcional): só depois da entrega
        if (order.status === 'done' && store.settings.bot.askReview) {
          texts.push(reviewRequest(order));
          store.setPendingReview(chatId, { orderId: order.id, number: order.number });
        }
        sendToChat(chatId, texts, { respectsPause: false });
      }
    }
    // Saiu para entrega: o entregador recebe no WhatsApp o endereço, a rota e o que cobrar
    if (order.status === 'out' && order.courier?.phone && whatsapp?.ready) {
      chatIdFromPhone(order.courier.phone)
        .then((chatId) => chatId && sendToChat(chatId, [courierMessage(order)], { respectsPause: false }))
        .catch((error) => console.error('[sabores] aviso ao entregador falhou:', error?.message || error));
    }
    push('orders');
  }
}

/** Pedido dado como entregue 6 h ou mais depois de sair para entrega (encerramento atrasado). */
function lateDone(order) {
  if (order.status !== 'done' || !order.dispatchedAt || !order.completedAt) return false;
  return new Date(order.completedAt).getTime() - new Date(order.dispatchedAt).getTime() >= 6 * 60 * 60e3;
}

/** Mensagem para o entregador: pedido, cliente, endereço, rota e o que cobrar (mesmas regras da comanda). */
function courierMessage(order) {
  const menu = platform.menu || {};
  const pay = paymentInstructions(order);
  const lines = [
    `*Entrega do pedido #${order.number}*`,
    `${order.customer.name}${order.customer.phone ? ` · ${displayPhone(order.customer.phone)}` : ''}`,
    `${order.address}${order.neighborhood && !order.address.includes(order.neighborhood) ? ` - ${order.neighborhood}` : ''}`,
    `Rota: ${mapsUrl(order, { city: menu.city, state: menu.state })}`,
    '',
    `*${pay.main}* (${pay.title.toLowerCase()})`,
    ...pay.lines,
    ...(pay.change ? [`${pay.change} · ${pay.changeNote}`] : []),
  ];
  if (order.gift?.choice) lines.push(`Levar o brinde: ${order.gift.choice}`);
  return lines.join('\n');
}

// ------------------------------------------------------------------------ API

function publicState() {
  const { ai: aiSettings, online: _legacyOnline, platform: platformSettings, ...settings } = store.settings;
  const wa = whatsapp ? whatsapp.snapshot() : { state: 'loading', detail: '', me: null, activeChat: null };
  if (wa.activeChat) {
    wa.activeChat = { ...wa.activeChat, pausedUntil: store.pauseUntil(wa.activeChat.chatId) };
  }
  // Conversas em silêncio (pausadas): nome do chamado ou da conversa do robô
  const pausedChats = store.activePauses().map(({ chatId, until }) => {
    const handoff = store.handoffs.find((h) => h.chatId === chatId);
    const session = engine?.sessions?.get(chatId);
    const name = handoff?.name || session?.name || '';
    const phone = handoff?.phone || session?.phone || (chatId.endsWith('@c.us') ? chatId.split('@')[0] : '');
    return { chatId, name, phone, until };
  });
  return {
    pausedChats,
    version: app.getVersion(),
    updateReady: updateReady || null,
    settings: {
      ...settings,
      ai: {
        enabled: aiSettings.enabled,
        provider: aiSettings.provider,
        hasKey: Boolean(aiSettings.apiKeyEncrypted),
        ollamaUrl: aiSettings.ollamaUrl,
        ollamaModel: aiSettings.ollamaModel,
        lastError: lastAiError,
      },
      platform: {
        apiUrl: platformSettings.apiUrl,
        siteUrl: platformSettings.siteUrl,
        buffetUrl: platformSettings.buffetUrl,
      },
    },
    platform: {
      connected: Boolean(platform?.connected()),
      user: platform?.user ? { name: platform.user.name, role: platform.user.role } : null,
      lastError: platform?.lastError || '',
    },
    handoffs: store.handoffs,
    whatsapp: wa,
  };
}

const api = {
  'state:get': () => publicState(),
  // Botão "Atualizar agora" do painel: fecha, instala e reabre (~1 min)
  'app:installUpdate': () => installUpdate(),

  'settings:update': (section, patch) => {
    if (!['store', 'bot', 'app'].includes(section)) throw new Error('Seção inválida.');
    store.updateSettings(section, patch);
    // Só mexe no "abrir com o Windows" quando esse campo veio (salvar a impressora não desliga)
    if (section === 'app' && app.isPackaged && 'autoStart' in patch) app.setLoginItemSettings({ openAtLogin: Boolean(patch.autoStart) });
  },
  'ai:configure': ({ enabled, apiKey, provider, ollamaUrl, ollamaModel }) => {
    if (apiKey !== undefined) writeApiKey(apiKey);
    const patch = {};
    if (enabled !== undefined) patch.enabled = Boolean(enabled);
    if (provider !== undefined) {
      if (!['anthropic', 'ollama'].includes(provider)) throw new Error('Provedor de IA inválido.');
      patch.provider = provider;
    }
    if (ollamaUrl !== undefined) {
      const url = String(ollamaUrl).trim();
      if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('Endereço do Ollama inválido.');
      patch.ollamaUrl = url;
    }
    if (ollamaModel !== undefined) {
      const model = String(ollamaModel).trim();
      if (!model) throw new Error('Informe o modelo do Ollama.');
      patch.ollamaModel = model;
    }
    if (Object.keys(patch).length) store.updateSettings('ai', patch);
    lastAiError = '';
  },
  'ai:models': async () => {
    try {
      return await ai.ollamaModels();
    } catch {
      return [];
    }
  },
  'ai:test': async () => {
    const usingOllama = ai.provider === 'ollama';
    if (!usingOllama && !readApiKey()) throw new Error('Informe a chave de API antes de testar.');
    try {
      await ai.test();
      lastAiError = '';
      return usingOllama ? 'Ollama respondeu. A atendente virtual está pronta.' : 'Chave válida. A IA está pronta.';
    } catch (error) {
      throw new Error(AiResponder.describeError(error));
    }
  },

  // Login: o mesmo do painel (o painel faz login e passa o token para o app)
  'session:adopt': (session) => platform.adoptSession(session),
  'secure:get': (key) => {
    const name = vaultKey(key);
    const value = readSlot(`vault:${name}`, vaultData()[name]);
    return value || null;
  },
  'secure:set': (key, value) => {
    const text = String(value || '');
    if (text.length > 4096) throw new Error('Valor grande demais para o cofre.');
    const name = vaultKey(key);
    return storeSecret(`vault:${name}`, text, (cipher) => store.updateSettings('platform', { vault: { ...vaultData(), [name]: cipher } }));
  },
  'secure:delete': (key) => {
    const name = vaultKey(key);
    // Cancela uma gravação ainda em andamento e esquece o valor em memória
    secretWrites.set(`vault:${name}`, (secretWrites.get(`vault:${name}`) || 0) + 1);
    secretPlain.delete(`pending:vault:${name}`);
    const next = vaultData();
    delete next[name];
    store.updateSettings('platform', { vault: next });
  },
  'session:logout': () => platform.logout(),
  'platform:configure': ({ apiUrl, siteUrl, buffetUrl }) => {
    const clean = (value, label) => {
      const url = String(value || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error(`Endereço inválido: ${label}.`);
      return url;
    };
    store.updateSettings('platform', {
      apiUrl: clean(apiUrl, 'servidor'), siteUrl: clean(siteUrl, 'site de delivery'), buffetUrl: clean(buffetUrl, 'site do buffet'),
    });
    platform.start();
  },
  // Comanda do pedido (o painel manda o pedido como veio da API)
  // Comanda do pedido (o painel manda o pedido como veio da API). Sem `kinds`, saem as vias
  // escolhidas em Ajustes; com `kinds`, só aquelas (ex.: reimprimir só a da cozinha).
  'orders:print': (apiOrder, kinds) => printOrderCopies(platform.toLocal(apiOrder), kinds),
  'natal:print': (list) => printNatalList(list),
  // Teste e pré-visualização: pedido de exemplo marcado "COMANDA DE TESTE" (nunca vai para a API)
  'orders:printTest': (kind = 'entrega') => printReceipt(kindOrThrow(kind), exampleOrder(kind)),
  'orders:preview': async (kind = 'entrega', paperWidth) => receiptPage(kindOrThrow(kind), exampleOrder(kind), paperWidth),
  'printers:list': async () => (await win.webContents.getPrintersAsync()).map((p) => ({ name: p.name, displayName: p.displayName, isDefault: p.isDefault })),

  'handoffs:open': async (id) => {
    const handoff = store.handoffs.find((h) => h.id === id);
    if (!handoff) throw new Error('Chamado não encontrado.');
    if (!whatsapp?.ready) throw new Error('O WhatsApp não está conectado.');
    // Buffet: o robô já ficou quieto por 24 h quando a festa chegou; atender não encurta isso
    store.pauseChat(handoff.chatId, handoff.area === 'buffet' ? '24h' : '2h');
    await whatsapp.call('openChat', handoff.chatId);
    const greeting = handoffGreeting(store.settings.bot.handoffMessage, {
      customerName: handoff.name,
      ownerName: platform?.menu?.ownerName,
      companyName: platform?.menu?.companyName || store.settings.store.name,
    });
    if (greeting) sendToChat(handoff.chatId, [greeting], { respectsPause: false });
    store.resolveHandoff(id);
  },
  'handoffs:resolve': (id) => store.resolveHandoff(id),

  // Pedidos novos esperando: bolinha vermelha no ícone da barra de tarefas e aviso na bandeja
  'app:attention': ({ pending } = {}) => {
    const count = Math.max(0, Math.floor(Number(pending) || 0));
    if (!win || win.isDestroyed()) return;
    if (process.platform === 'win32') win.setOverlayIcon(count ? nativeImage.createFromBuffer(alertDotPng(32)) : null, count ? `${count} pedido(s) novo(s)` : '');
    else app.setBadgeCount(count);
    tray?.setToolTip(count ? `Figrano · ${count} pedido(s) novo(s)` : 'Figrano');
  },
  'wa:layout': (bounds) => whatsapp?.layout(bounds),
  'wa:reload': () => whatsapp?.reload(),
  'wa:pause': (chatId, duration) => store.pauseChat(chatId, duration),
  'wa:resume': (chatId) => { store.resumeChat(chatId); store.resolveHandoffsOf(chatId); engine?.forgetTopic(chatId); },
  'wa:sendMenu': async (chatId) => {
    if (!whatsapp?.ready) throw new Error('O WhatsApp não está conectado.');
    // Vários cliques seguidos não mandam o cardápio repetido para o cliente
    const last = menuSentAt.get(chatId) || 0;
    if (Date.now() - last < MENU_RESEND_MS) return 'duplicado';
    menuSentAt.set(chatId, Date.now());
    const link = platform.linkFor(chatId);
    const text = link
      ? `Veja o cardápio e faça seu pedido por aqui:\n${link}`
      : menuText(botStore.numberedItems());
    const result = await sendToChat(chatId, [text], { respectsPause: false });
    if (result.failed) {
      menuSentAt.delete(chatId); // falhou: pode tentar de novo na hora
      throw new Error(`Não foi possível enviar: ${result.error}`);
    }
    return 'enviado';
  },
  /** Manda um texto pronto do painel (ex.: encomenda de Natal confirmada + lembrete das vasilhas). */
  'wa:sendText': async (phone, text) => {
    if (!whatsapp?.ready) throw new Error('O WhatsApp não está conectado.');
    const message = String(text || '').trim();
    if (!message) throw new Error('Mensagem vazia.');
    const chatId = await chatIdFromPhone(phone);
    if (!chatId) throw new Error('Telefone inválido ou sem WhatsApp.');
    const result = await sendToChat(chatId, [message.slice(0, 2000)], { respectsPause: false });
    if (!result.sent) throw new Error(`Não foi possível enviar: ${result.error || 'WhatsApp indisponível'}`);
    return 'enviado';
  },
  /** Abre a conversa. `{ pause: '24h' }` deixa o robô quieto nela (chamado de buffet do site). */
  'wa:openChat': async (phoneOrChatId, options) => {
    if (!whatsapp?.ready) throw new Error('O WhatsApp não está conectado.');
    const chatId = String(phoneOrChatId).includes('@') ? phoneOrChatId : await chatIdFromPhone(phoneOrChatId);
    if (!chatId) throw new Error('Telefone inválido ou sem WhatsApp.');
    if (options?.pause) store.pauseChat(chatId, options.pause);
    await whatsapp.call('openChat', chatId);
  },
  'wa:archiveOld': async () => {
    if (!whatsapp?.ready) throw new Error('O WhatsApp não está conectado.');
    return whatsapp.call('archiveOld', Number(store.settings.bot.archiveDays) || 60);
  },
};

function registerApi() {
  ipcMain.handle('api', async (event, request) => {
    if (!win || event.sender !== win.webContents) throw new Error('Origem não autorizada.');
    const handler = api[request?.method];
    if (!handler) throw new Error(`Método desconhecido: ${request?.method}`);
    return handler(...(Array.isArray(request.args) ? request.args : []));
  });
}

// ------------------------------------------------------------------ impressão

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function kindOrThrow(kind) {
  if (!KINDS.includes(kind)) throw new Error('Modelo de comanda inválido.');
  return kind;
}

/** Dados da loja que a comanda usa (nome, cidade, preparo) e a largura do papel escolhida. */
function receiptStore(paperWidth) {
  const s = platform.storeSettings(store.settings.store);
  const menu = platform.menu || {};
  return {
    name: s.name, city: menu.city || '', state: menu.state || '',
    prepMinutes: Number(menu.config?.prepMinutes ?? s.prepMinutes) || 0,
    eta: menu.config ? etaRanges(menu.config) : null,
    paperWidth: paperOf(paperWidth ?? store.settings.app?.paperWidth).page,
  };
}

/**
 * Comanda direto na térmica: o mesmo HTML vira imagem com 8 pontos/mm (203 dpi), recortada na
 * área que a cabeça alcança, e vai crua em ESC/POS (ver escpos.js).
 */
async function printReceiptEscPos(html, paperWidth, deviceName) {
  const paper = paperOf(paperWidth);
  const cssWidth = Math.round(paper.page * 96 / 25.4);
  const zoom = (paper.page * DOTS_PER_MM) / cssWidth;
  const win2 = new BrowserWindow({
    show: false, width: Math.round(cssWidth * zoom), height: 800, useContentSize: true, paintWhenInitiallyHidden: true,
    webPreferences: { sandbox: true, javascript: true, contextIsolation: true, zoomFactor: zoom, offscreen: true },
  });
  try {
    await win2.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const cssHeight = await win2.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().height)');
    const fullW = Math.round(cssWidth * zoom);
    const fullH = Math.ceil(cssHeight * zoom);
    win2.setContentSize(fullW, fullH);
    await new Promise((r) => setTimeout(r, 250)); // pinta no tamanho novo
    let image = await win2.webContents.capturePage({ x: 0, y: 0, width: fullW, height: fullH });
    const size = image.getSize();
    if (size.width !== fullW) image = image.resize({ width: fullW, height: fullH, quality: 'best' });
    // Corta as margens laterais desenhadas: fica só a largura que a cabeça imprime
    const side = Math.round(((paper.page - paper.print) / 2) * DOTS_PER_MM);
    const printW = Math.floor((paper.print * DOTS_PER_MM) / 8) * 8;
    const cropped = image.crop({ x: side, y: 0, width: printW, height: fullH });
    const { width, height } = cropped.getSize();
    await sendRaw(deviceName, rasterFromBgra(cropped.toBitmap(), width, height));
  } catch (error) {
    throw new Error(`Não consegui imprimir na impressora "${deviceName}" (${error.message}). Confira se ela está ligada.`);
  } finally {
    if (!win2.isDestroyed()) win2.destroy();
  }
}

/** HTML pronto de uma comanda (o mesmo da impressão: a pré-visualização mostra exatamente isto). */
async function receiptPage(kind, order, paperWidth) {
  const info = receiptStore(paperWidth);
  let qrSvg = '';
  if (kind === 'entrega' && order.mode === 'delivery' && order.address) {
    // QR em vetor: sai nítido na resolução da térmica (sem esticar pixel). Margem = área de silêncio.
    try { qrSvg = await QRCode.toString(mapsUrl(order, info), { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }); } catch { /* sem QR, a comanda sai igual */ }
  }
  return { html: renderReceipt(kind, order, info, qrSvg), paperWidth: info.paperWidth };
}

/**
 * Imprime uma comanda. A janela tem a largura do papel; mede a altura do conteúdo e pede o
 * papel exatamente desse tamanho (sem A4, sem margem do Windows, sem encolher, sem sobra
 * em branco no fim). O avanço para o corte é da própria impressora.
 */
async function printReceipt(kind, order) {
  if (!order) throw new Error('Pedido não encontrado.');
  const { html, paperWidth } = await receiptPage(kind, order);
  return printHtml(html, paperWidth);
}

/** Lista da cozinha do Natal na térmica, do mesmo jeito que a comanda. */
async function printNatalList(list) {
  const info = receiptStore();
  return printHtml(renderNatalList(list || {}, info), info.paperWidth);
}

async function printHtml(html, paperWidth) {
  const deviceName = store.settings.app?.printerName || '';
  // Térmica: direto em ESC/POS (o driver de POS-80 solta papel em branco com página personalizada)
  const mode = store.settings.app?.printMode || (isThermalPrinter(deviceName) ? 'escpos' : 'windows');
  if (deviceName && mode === 'escpos') return printReceiptEscPos(html, paperWidth, deviceName);
  // JS ligado só para medir a altura; o HTML tem CSP sem script e o texto do cliente vem escapado
  const printer = new BrowserWindow({
    show: false, width: Math.round(paperWidth * 96 / 25.4), height: 800, useContentSize: true,
    webPreferences: { sandbox: true, javascript: true, contextIsolation: true },
  });
  try {
    await printer.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const heightPx = await printer.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().height)');
    await new Promise((resolve, reject) => {
      printer.webContents.print({
        // Com impressora escolhida em Ajustes, sai direto (sem a janela do Windows)
        silent: Boolean(deviceName),
        deviceName: deviceName || undefined,
        printBackground: false,
        margins: { marginType: 'none' }, // a margem lateral já está no desenho
        pageSize: { width: paperWidth * 1000, height: pageHeightMicrons(heightPx) },
        scaleFactor: 100,
      }, (ok, reason) => {
        // Fechar a janela de imprimir não é erro; impressora escolhida que falhou é
        if (!ok && deviceName) reject(new Error(`Não consegui imprimir na impressora "${deviceName}" (${reason || 'sem resposta'}). Confira se ela está ligada.`));
        else resolve();
      });
    });
  } finally {
    if (!printer.isDestroyed()) printer.destroy();
  }
}


/**
 * Vias do pedido: a da cozinha (se ligada em Ajustes) e a de entrega ou retirada.
 * `kinds` força quais saem (reimpressão de uma via só).
 */
async function printOrderCopies(order, kinds) {
  if (!order) throw new Error('Pedido não encontrado.');
  const wanted = Array.isArray(kinds) && kinds.length
    ? kinds.map(kindOrThrow)
    : [...(store.settings.app?.printProduction === false ? [] : ['producao']), customerKind(order)];
  for (const kind of wanted) {
    try {
      await diag.medir('impressao', () => printReceipt(kind, order));
    } catch (error) {
      console.error('[impressão]', error?.message || error);
      throw error;
    }
  }
}

// --------------------------------------------------------------------- janela

/**
 * O painel é o do Sabores da Sil (apps/desktop). Instalado, vem junto do app (pasta panel);
 * em desenvolvimento, abre o servidor do Vite (FIGRANO_PANEL_URL ou Ajustes).
 */
function loadPanel() {
  // Instalado (ou com o painel compilado em Figrano/panel): painel embutido
  if (panelDir() && !process.env.FIGRANO_PANEL_URL) {
    win.loadURL('app://panel/index.html');
    return;
  }
  // Sem painel compilado não cai mais para um endereço local: o painel só existe dentro do app.
  // FIGRANO_PANEL_URL continua valendo para quem desenvolve com o Vite aberto (-PainelNoNavegador).
  const url = process.env.FIGRANO_PANEL_URL;
  if (!url) {
    const html = '<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;background:#FFF8EC;color:#2B1608;padding:64px"><h1 style="font-size:24px">O painel não está instalado</h1><p>Rode <code>node scripts/build-panel.js</code> na pasta do Figrano e reabra o app.</p>';
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return;
  }
  win.loadURL(url).catch(() => {
    const html = `<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;background:#FFF8EC;color:#2B1608;padding:64px">
      <h1 style="font-size:24px">O painel não abriu</h1>
      <p>Não encontrei o painel em <b>${escapeHtml(url)}</b>. Em desenvolvimento, rode <code>pnpm --filter @sabores/desktop dev</code> e reabra o app.</p>`;
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 980,
    minHeight: 620,
    show: false,
    title: 'Sabores da Sil',
    icon: appIcon(256),
    backgroundColor: '#FFF8EC',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: TOP_BAR_COLOR, symbolColor: '#2B1608', height: TOP_BAR_HEIGHT },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'shell.preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    // PDF da nota fiscal gerado pelo próprio painel: abre numa janela do app
    if (url.startsWith('blob:')) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, title: 'Nota fiscal', webPreferences: { sandbox: true } } };
    }
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  loadPanel();
  win.once('ready-to-show', () => { if (!SMOKE) { win.maximize(); win.show(); } });

  win.on('focus', () => win.flashFrame(false));

  // Fechar esconde na bandeja: o robô continua respondendo.
  win.on('close', (event) => {
    if (quitting || SMOKE) return;
    event.preventDefault();
    win.hide();
  });
}

function createTray() {
  tray = new Tray(appIcon(32));
  tray.setToolTip('Figrano');
  refreshTrayMenu();
  tray.on('click', showWindow);
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o Figrano', click: showWindow },
    ...(updateReady ? [{
      label: `Reiniciar e atualizar para a versão ${updateReady}`,
      click: () => installUpdate(),
    }] : []),
    { type: 'separator' },
    { label: 'Sair', click: () => { quitting = true; app.quit(); } },
  ]));
}

function startAutoUpdate() {
  if (!app.isPackaged) return;
  updater = startUpdater({
    onStatus: (status) => diag.definir('atualizacao', status),
    onReady: (version) => {
      updateReady = version;
      refreshTrayMenu();
      if (win && !win.isDestroyed()) win.webContents.send('state:changed', 'update');
      notify('Atualização pronta', `A versão ${version} instala sozinha com a loja fechada, ou pelo botão "Atualizar agora" no painel.`);
    },
  });
  // Instala sozinha quando é seguro: loja fechada, nenhum pedido em andamento e ninguém mexendo
  // no painel há 10 min. O app reabre sozinho em ~1 min, com o WhatsApp conectado.
  setInterval(() => {
    if (!updateReady || quitting) return;
    if (!quietForUpdate()) return;
    console.log(`[atualização] instalando ${updateReady} sozinha (loja fechada, sem pedidos)`);
    installUpdate();
  }, 5 * 60e3).unref();
}

const ACTIVE_ORDER = new Set(['AWAITING_PIX', 'NEW', 'PREPARING', 'OUT_FOR_DELIVERY', 'READY_FOR_PICKUP']);
function quietForUpdate(now = new Date()) {
  const hours = platform ? platform.storeSettings(store.settings.store).weekHours : null;
  if (!hours || isOpen(hours, now) || isOpen(hours, new Date(now.getTime() + 30 * 60e3))) return false;
  if ((platform?.orders || []).some((o) => ACTIVE_ORDER.has(o.status))) return false;
  const { powerMonitor } = require('electron');
  return powerMonitor.getSystemIdleTime() >= 10 * 60;
}

function installUpdate() {
  if (!updateReady || !updater) return false;
  quitting = true;
  store?.flush();
  updater.install();
  return true;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Estado do PC para o diagnóstico, a cada minuto: transcrição respondendo, impressora escolhida
 * existe no Windows, robô ligado. Vai no próximo sinal de vida para a API.
 */
function startHealthChecks() {
  let lastPrinter = '';
  const check = async () => {
    const url = String(store.settings.platform.transcribeUrl || '').replace(/\/+$/, '');
    let transcricao = 'desligada';
    if (platform) transcricao = 'ok (pela API)';
    else if (url) {
      try {
        const res = await fetch(`${url}/saude`, { signal: AbortSignal.timeout(4000) });
        transcricao = res.ok ? 'ok' : `erro ${res.status}`;
      } catch {
        transcricao = 'fora do ar';
      }
    }
    diag.definir('transcricao', transcricao);
    const printerName = store.settings.app?.printerName || '';
    let impressora = 'nenhuma escolhida';
    if (printerName && win && !win.isDestroyed()) {
      const printers = await win.webContents.getPrintersAsync().catch(() => []);
      impressora = printers.some((p) => p.name === printerName) ? 'ok' : 'não encontrada no Windows';
    }
    diag.definir('impressora', impressora);
    if (impressora !== lastPrinter) console.log(`[impressão] impressora: ${impressora}`);
    lastPrinter = impressora;
    const testes = String(store.settings.bot.testNumbers || '').split(/[\n,;]+/).filter((n) => n.replace(/\D/g, '').length >= 8).length;
    diag.definir('robo', store.settings.bot.status !== 'active' && testes ? `${store.settings.bot.status} (teste: ${testes} número(s))` : store.settings.bot.status);
    diag.definir('ia', store.settings.ai.enabled ? store.settings.ai.provider : 'desligada');
  };
  check();
  setInterval(check, 60e3).unref();
}

/**
 * Na hora de fechar (23:00 na Sil), avisa se ficou pedido sem marcar como entregue.
 * Clicar na notificação abre Pedidos.
 */
function startDeliveredReminder() {
  const { pedidosSemEntregue, textoLembrete, criarRelogio } = require('./lembrete-entrega');
  const tick = criarRelogio(() => (platform ? platform.storeSettings(store.settings.store).weekHours : null));
  const check = () => {
    if (!tick()) return;
    const aviso = textoLembrete(pedidosSemEntregue(platform?.orders));
    if (!aviso) return;
    console.log(`[lembrete] ${aviso.title}`);
    notify(aviso.title, aviso.body, 'orders', { persistente: true });
  };
  check();
  setInterval(check, 30e3).unref();
}

/** Teste de fumaça: abre o painel, salva uma captura e confere se a página carregou. */
async function smokeTest() {
  try {
    win.setSize(1280, 800);
    win.showInactive();
    await wait(2500);
    fs.writeFileSync(path.join(process.cwd(), 'smoke-painel.png'), (await win.webContents.capturePage()).toPNG());
    const title = await win.webContents.executeJavaScript('document.title');
    console.log(`SMOKE painel="${title}"`);
    app.exit(title ? 0 : 1);
  } catch (error) {
    console.error('SMOKE falhou:', error);
    app.exit(1);
  }
}

/**
 * Sonda do WhatsApp: abre o WhatsApp Web de verdade em um perfil temporário,
 * injeta a biblioteca e informa o estado alcançado. Não faz login.
 */
async function probeWhatsapp() {
  const started = Date.now();
  whatsapp.on('state', (state) => console.log(`PROBE estado=${state} ${whatsapp.detail || ''} (${Date.now() - started} ms)`));
  win.setSize(1280, 800);
  win.showInactive();
  await wait(800);
  win.webContents.send('navigate', 'whatsapp');
  whatsapp.create();
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && (whatsapp.state === 'loading' || whatsapp.state === 'syncing')) await wait(500);
  await wait(2500);
  let page = null;
  try {
    page = await whatsapp.view.webContents.executeJavaScript(
      '({ wpp: typeof WPP, version: typeof WPP === "object" ? WPP.version : null, ready: typeof WPP === "object" ? WPP.isFullReady : null, bridge: typeof window.__figrano, state: window.__figrano ? window.__figrano.state() : null, title: document.title })',
    );
  } catch (error) {
    page = { error: error.message };
  }
  fs.writeFileSync(path.join(process.cwd(), 'probe.png'), (await win.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(process.cwd(), 'probe-wa.png'), (await whatsapp.view.webContents.capturePage()).toPNG());
  console.log(`PROBE final=${whatsapp.state} pagina=${JSON.stringify(page)} limites=${JSON.stringify(whatsapp.bounds)}`);
  app.exit(whatsapp.state === 'qr' || whatsapp.state === 'ready' ? 0 : 1);
}

let sendTestDone = false;

/** Envia uma mensagem de teste pelo caminho real (fila com "digitando"). */
async function runSendTest(phone) {
  if (sendTestDone) return;
  sendTestDone = true;
  const me = whatsapp.me;
  console.log(`[teste] conectado como ${me?.chatId || '?'}`);
  const chatId = await chatIdFromPhone(phone);
  console.log(`[teste] ${phone} -> ${chatId || 'sem WhatsApp'}`);
  if (!chatId) return;
  const phoneBack = await whatsapp.call('phoneOf', chatId).catch(() => '');
  console.log(`[teste] telefone de volta: ${phoneBack || '?'}`);
  const result = await sendToChat(chatId, [
    `Teste do Figrano: envio automático (${new Date().toLocaleString('pt-BR')}). Responda "oi" para testar o robô.`,
  ], { respectsPause: false });
  console.log(`[teste] envio ${JSON.stringify(result)}`);
}

// ------------------------------------------------------------------ arranque

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  // Alertas sonoros do painel tocam sem esperar um clique (política de autoplay)
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.whenReady().then(async () => {
    app.setAppUserModelId('br.figrano.app');
    Menu.setApplicationMenu(null);

    store = new Store(path.join(app.getPath('userData'), 'figrano-dados.json'));
    // App instalado (PC da loja): nasce apontando para a API de produção
    if (require('./producao').applyProductionDefaults(store, { packaged: app.isPackaged && !SMOKE })) {
      // 1ª vez no PC da loja: o robô liga junto com o Windows (o pedido não pode esperar alguém abrir)
      store.updateSettings('app', { autoStart: true });
      app.setLoginItemSettings({ openAtLogin: true });
    }
    images = new ImageStore(path.join(app.getPath('userData'), 'fotos'), nativeImage);
    // Segredos decifrados antes de ligar a plataforma e o painel (criptografia assíncrona do Electron)
    await warmSecrets();
    protocol.handle('app', (request) => {
      const dir = panelDir();
      const { host, pathname } = new URL(request.url);
      if (!dir || host !== 'panel') return new Response('', { status: 404 });
      // Só arquivos dentro da pasta do painel
      const file = path.normalize(path.join(dir, decodeURIComponent(pathname)));
      // Com o separador no fim: uma pasta vizinha "panel-backup" não passa por "dentro de panel"
      if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response('', { status: 404 });
      return new Response(fs.readFileSync(file), { headers: { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' } });
    });
    protocol.handle('figrano-img', (request) => {
      const bytes = images.read(new URL(request.url).hostname);
      return bytes
        ? new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000, immutable' } })
        : new Response('', { status: 404 });
    });
    platform = new Platform({
      diagnostico: diag,
      store,
      getToken: readPlatformToken,
      saveToken: writePlatformToken,
      getRefreshToken: readPlatformRefresh,
      saveRefreshToken: writePlatformRefresh,
      onEvent: (event) => { onPlatformEvent(event).catch((error) => console.error('[sabores] aviso falhou:', error)); },
    });
    botStore = connectedStore(store, platform);
    ai = new AiResponder({ store: botStore, getApiKey: readApiKey });
    // WhatsApp só com o ROBÔ (decisão de 18/11/2026): sem IA no delivery e sem Canela por aqui.
    // A Canela atende só no site do buffet; festa no WhatsApp recebe o link do orçamento e a Sil é avisada.
    // Para religar no futuro: passe `ai` e `livia: (input) => platform.askLivia(input)` de novo.
    engine = new BotEngine({
      store: botStore,
      ai: null,
      livia: null,
      buffetLink: () => platform.buffetQuoteLink(),
      natalLink: () => platform.natalLink(),
      onlineLink: (chatId) => platform.linkFor(chatId),
      trackingLink: (order) => platform.trackingLinkFor(order),
      onReview: (orderId, rating, comment) => platform.submitReview(orderId, rating, comment),
      onGift: (orderId, choice) => platform.chooseGift(orderId, choice),
      giftOpen: (orderId) => {
        const order = platform.orders.find((o) => o.id === orderId);
        return Boolean(order?.gift && !order.gift.choice && !['DONE', 'CANCELED'].includes(order.status));
      },
    });

    registerApi();
    createWindow();

    whatsapp = new WhatsApp(win);
    sendQueue = new SendQueue({
      transport: {
        typing: (chatId, ms) => whatsapp.call('typing', chatId, ms),
        send: (chatId, text) => whatsapp.call('sendText', chatId, text),
      },
      isPaused: (chatId) => store.isPaused(chatId),
    });

    const push = (topic) => { if (win && !win.isDestroyed()) win.webContents.send('state:changed', topic); };
    store.onChange(push);
    whatsapp.on('state', (state) => {
      push('whatsapp');
      diag.definir('whatsapp', state);
      console.log(`[whatsapp] estado: ${state}`);
      if (TEST_LOG) console.log(`[teste] whatsapp=${state} ${whatsapp.detail || ''}`);
      if (state === 'ready' && SEND_TEST) runSendTest(SEND_TEST);
      if (state === 'ready' && store.settings.bot.autoArchive) {
        whatsapp.call('archiveOld', Number(store.settings.bot.archiveDays) || 60).catch(() => {});
      }
    });
    whatsapp.on('active_chat', () => push('whatsapp'));
    whatsapp.on('message', onWhatsappMessage);

    if (PROBE) {
      win.webContents.once('did-finish-load', probeWhatsapp);
    } else if (SMOKE) {
      win.webContents.once('did-finish-load', smokeTest);
    } else {
      whatsapp.create();
      createTray();
      startAutoUpdate();
      platform.restore();
      startHealthChecks();
      startDeliveredReminder();
    }
  });

  app.on('before-quit', () => { quitting = true; platform?.stop(); store?.flush(); });
  app.on('window-all-closed', () => { if (SMOKE) app.quit(); });
}

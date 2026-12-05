'use strict';

const {
  money, isOpen, storeOpen, hoursText, allClosed, menuText, cartText, cartTotal, orderSummary, STATUS_LABELS,
} = require('./format');
const { parseFreeOrder } = require('./free-order');
const { parseReview, reviewThanks } = require('./avisos');
const { answerFaq } = require('./respostas');
const { findNeighborhood, neighborhoodsText } = require('./bairros');
const { parseGiftChoice } = require('./brinde');
const { fixStreetName } = require('./ruas');

const SESSION_TTL_MS = 2 * 60 * 60e3; // conversa parada por 2 h recomeça do zero
const CLOSED_NOTICE_GAP_MS = 30 * 60e3; // não repete o aviso de loja fechada a cada mensagem
const WELCOME_GAP_MS = 2 * 60 * 60e3; // saudação completa no máximo 1x a cada 2 h por conversa
const FORWARD_GAP_MS = 10 * 60e3; // "vou deixar com a Sil" no máximo 1x a cada 10 min

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const hasAny = (text, words) => words.some((word) => text.includes(word));

/** Distância de edição (letra trocada, faltando ou sobrando) */
function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

/**
 * Comando curto com erro de digitação: "frchar" → fechar, "carrnho" → carrinho.
 * Só para mensagem de uma palavra e comandos de 5+ letras (1 erro; 2 erros com 6+ letras, como "fexar").
 */
const typo = (text, words) => {
  const t = text.trim();
  if (!t || /\s/.test(t) || t.length < 4) return false;
  return words.some((w) => w.length >= 5 && editDistance(t, w) <= (w.length >= 6 ? 2 : 1));
};

const INTENTS = {
  human: ['atendente', 'humano', 'pessoa de verdade', 'falar com alguem', 'falar com uma pessoa', 'reclamacao', 'reclamar',
    'falar com a sil', 'falar com a dona', 'falar com o dono', 'a dona', 'responsavel', 'gerente', 'falar com voce de verdade'],
  // Confirmação do pedido pronto: o SISTEMA envia (não a IA), para nunca dizer "enviado" sem enviar
  confirm: ['sim', 'pode mandar', 'pode enviar', 'manda', 'confirmo', 'confirmar', 'confirma', 'isso mesmo', 'fechado', 'pode fechar', 'ok pode', 'ta certo', 'esta certo', 'certinho'],
  status: ['meu pedido', 'status', 'cade', 'onde esta', 'vai demorar', 'ja saiu', 'demora', 'acompanhar', 'rastrear', 'chegou', 'ja vem', 'previsao'],
  hours: ['horario', 'que horas', 'abre', 'fecha', 'aberto', 'funcionamento'],
  address: ['endereco', 'onde fica', 'localizacao', 'como chegar'],
  menu: ['cardapio', 'menu', 'pedido', 'pedir', 'quero', 'opcoes', 'o que tem'],
  greeting: ['oi', 'ola', 'bom dia', 'boa tarde', 'boa noite', 'opa', 'e ai', 'eai'],
  // Assunto de festa/buffet: quem responde é a Canela (regras de preço e de data do buffet)
  festa: ['festa', 'buffet', 'bufe', 'aniversario', 'casamento', 'evento', 'orcamento', 'formatura',
    'batizado', 'cha de bebe', 'cha de panela', 'cha revelacao', 'confraternizacao', 'convidados', 'encomenda'],
  delivery: ['delivery', 'cardapio do dia', 'entrega agora', 'pedir agora'],
  // Cliente prefere pedir pela conversa: lista numerada em texto
  list: ['lista', 'por aqui', 'pela conversa', 'pelo whatsapp'],
  // Pedido explícito de cardápio: SEMPRE o link do cardápio digital, com ou sem IA
  menuLink: ['cardapio', 'menu', 'o que tem', 'o que voces tem', 'opcoes'],
};

/** Encomendas de Natal (palavra inteira: "Natália" não é Natal) */
const NATAL_RE = /\b(natal|natalina|ceia|chester|ano novo|reveillon|fim de ano)\b/;

const FESTA_TOPIC_MS = 30 * 60e3; // depois de falar de festa, a conversa segue com a Canela por 30 min

/**
 * Lê uma seleção de itens do cardápio numerado.
 * Aceita "3", "2x3" (duas unidades do item 3) e listas separadas por
 * vírgula, "e" ou quebra de linha. Devolve null se algo não for seleção.
 */
function parseSelection(text) {
  const parts = normalize(text).split(/\s*(?:,|;|\n| e )\s*/).filter(Boolean);
  if (parts.length === 0) return null;
  const picks = [];
  for (const part of parts) {
    let match = part.match(/^(\d{1,2})\s*x\s*(\d{1,3})$/);
    if (match) {
      picks.push({ qty: Number(match[1]), number: Number(match[2]) });
      continue;
    }
    match = part.match(/^(\d{1,3})$/);
    if (match) {
      picks.push({ qty: 1, number: Number(match[1]) });
      continue;
    }
    return null;
  }
  return picks;
}

/**
 * Endereço falado ou escrito como conversa → endereço para a comanda:
 * "Eu moro na Rua X, 423, no centro e o complemento é casa azul."
 *   → "Rua X, 423, centro, complemento: casa azul"
 */
function cleanAddress(text) {
  return String(text)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(ent[aã]o|bom|olha|[eé]|ah)[,\s]+/i, '')
    .replace(/^(o )?(meu )?endere[cç]o (de entrega )?([eé]|fica)[:\s]+/i, '')
    .replace(/^(eu )?(moro|fico|to|t[oô]|estou|resido)( aqui)? (na|no|em)\s+/i, '')
    .replace(/^(pode )?(entregar|entrega|mandar|manda|levar|leva) (aqui )?(na|no|em|pra|para)\s+/i, '')
    .replace(/,?\s*e o complemento [eé]:?\s*/i, ', complemento: ')
    .replace(/,\s*n[oa]\s+(?=\S)/gi, ', ')
    .replace(/\s+n[oa] (bairro )/gi, ', $1')
    .replace(/[.\s]+$/, '')
    .trim();
}

/** Mensagem com cara de endereço: logradouro + número */
function looksLikeAddress(text) {
  return /\b(rua|r|avenida|av|travessa|tv|praca|rodovia|estrada|alameda|beco)\b/.test(text) && /\d/.test(text);
}

function confirmHint(session) {
  return session.mode === 'delivery'
    ? 'Responda *1* para confirmar, *2* para cancelar ou *3* para corrigir o endereço.'
    : 'Responda *1* para confirmar ou *2* para cancelar.';
}

/** "qual a taxa?", "quanto fica a entrega", "aceita cartão?": é pergunta, não informação do pedido */
function isQuestion(text) {
  const t = normalize(text);
  return /\?\s*$/.test(String(text).trim())
    || /^(qual|quais|quanto|quantos|quando|como|onde|tem|voces|vcs|vc|aceita|aceitam|pode|da pra|e a|e o)\b/.test(t);
}

/** Quantidade máxima de um item (a API aceita até 500; cento de salgado é comum) */
const MAX_QTY = 500;

/**
 * Seleções no meio de uma frase: "vou querer 1x100 e 2x3". Se o número depois do "x" não é
 * item do cardápio mas o de antes é, o cliente inverteu: "1x100" = 100 unidades do item 1.
 */
function findSelections(text, itemCount) {
  const picks = [];
  for (const m of normalize(text).matchAll(/(\d{1,3})\s*x\s*(\d{1,3})/g)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (b >= 1 && b <= itemCount) picks.push({ qty: a, number: b });
    else if (a >= 1 && a <= itemCount) picks.push({ qty: b, number: a });
  }
  return picks;
}

/** "3 itens, R$ 45,00" para lembrar o carrinho */
function cartTotalText(cart) {
  const qty = cart.reduce((n, l) => n + l.qty, 0);
  return `${qty} ${qty === 1 ? 'item' : 'itens'}, ${money(cartTotal(cart))}`;
}

const phoneDigits = (value) => String(value || '').replace(/\D/g, '');

/** Só IDs "@c.us" carregam o telefone; "@lid" é um número interno do WhatsApp. */
function phoneFromChatId(chatId) {
  return String(chatId || '').endsWith('@c.us') ? phoneDigits(chatId.split('@')[0]) : '';
}

function parseMoney(text) {
  const match = normalize(text).replace(/r\$/g, '').match(/(\d+(?:[.,]\d{1,2})?)/);
  return match ? Number(match[1].replace(',', '.')) : null;
}

class BotEngine {
  /**
   * @param {object} deps
   * @param {import('../store').Store} deps.store
   * @param {{available: () => boolean, reply: Function}|null} [deps.ai]
   * @param {() => Date} [deps.now]
   * @param {(chatId: string) => string|null} [deps.onlineLink] link da página de pedido, se ligada
   * @param {(input: {message: string, history: object[]}) => Promise<{reply: string, link?: string}|null>} [deps.livia]
   *   Canela, assistente do buffet (API do Sabores): responde tudo sobre festa
   */
  constructor({
    store, ai = null, now = () => new Date(), onlineLink = () => null, livia = null,
    trackingLink = () => null, onReview = null, onGift = null, giftOpen = () => true, buffetLink = () => '', natalLink = () => '',
  }) {
    this.store = store;
    this.livia = livia;
    /** Link da página de acompanhamento de um pedido (site) */
    this.trackingLink = trackingLink;
    /** Grava a nota do cliente na API: (orderId, rating, comment) => Promise */
    this.onReview = onReview;
    /** Grava o brinde escolhido no pedido 100, 200...: (orderId, choice) => Promise */
    this.onGift = onGift;
    /** O pedido ainda espera a escolha (o cliente pode ter escolhido no site): (orderId) => boolean */
    this.giftOpen = giftOpen;
    /** Página de orçamento do site do buffet (WhatsApp só com o robô: a Canela fica no site) */
    this.buffetLink = buffetLink;
    /** Seção de Natal do site do buffet; vazio = temporada fechada */
    this.natalLink = natalLink;
    this.ai = ai;
    this.now = now;
    this.onlineLink = onlineLink;
    // Conversas em andamento voltam do disco (app reiniciado no meio de um pedido não perde o carrinho)
    const nowMs = this.now().getTime();
    const saved = Object.entries(this.store.loadSessions?.() || {})
      .filter(([, s]) => s && nowMs - (s.touchedAt || 0) <= SESSION_TTL_MS);
    this.sessions = new Map(saved);
  }

  /** Grava as conversas recentes (as paradas há mais de 2 h saem). */
  persistSessions() {
    if (!this.store.saveSessions) return;
    const nowMs = this.now().getTime();
    const keep = {};
    for (const [chatId, s] of this.sessions) if (nowMs - s.touchedAt <= SESSION_TTL_MS) keep[chatId] = s;
    this.store.saveSessions(keep);
  }

  session(chatId) {
    const nowMs = this.now().getTime();
    let session = this.sessions.get(chatId);
    if (!session || nowMs - session.touchedAt > SESSION_TTL_MS) {
      session = {
        chatId, state: 'idle', cart: [], mode: null, address: '', neighborhood: '', payment: '',
        changeFor: null, closedNoticeAt: 0, history: [], touchedAt: nowMs,
      };
      this.sessions.set(chatId, session);
    }
    session.touchedAt = nowMs;
    return session;
  }

  /** "Reativar robô": a conversa recomeça sem o assunto de festa pendurado. */
  forgetTopic(chatId) {
    const session = this.sessions.get(chatId);
    if (!session) return;
    session.festaAt = 0;
    this.persistSessions();
  }

  resetOrder(session) {
    Object.assign(session, { state: 'idle', cart: [], mode: null, address: '', neighborhood: '', payment: '', changeFor: null, summaryShown: false });
  }

  /**
   * Processa uma mensagem recebida.
   * @param {{chatId: string, name?: string, type: 'chat'|'location'|'image'|'ptt', text?: string,
   *          location?: {lat: number, lng: number}}} msg
   * @returns {Promise<{replies: string[], effects: object[]}>}
   */
  /**
   * Mensagem do cliente → respostas do robô. Áudio transcrito chega aqui como texto comum
   * (sem repetir o que foi ouvido: num pedido, o resumo "Confira seu pedido" já serve de conferência).
   */
  async handle(msg) {
    try {
      return await this.handleMessage(msg);
    } finally {
      this.persistSessions();
    }
  }

  async handleMessage(msg) {
    const out = { replies: [], effects: [] };
    const settings = this.store.settings;

    // Robô desligado ou em "só avisos" não responde ninguém, menos os números de teste.
    if (!robotAnswers(settings.bot, msg)) return out;
    if (this.store.isPaused(msg.chatId, this.now().getTime())) return out;

    // Resposta à escolha do brinde ("1", "os churros"): grava no pedido e confirma
    const pendingGift = this.store.pendingGift?.(msg.chatId, this.now().getTime());
    if (pendingGift && !this.giftOpen(pendingGift.orderId)) this.store.clearPendingGift(msg.chatId);
    else if (pendingGift && msg.type === 'chat') {
      const choice = parseGiftChoice(msg.text, pendingGift.options);
      if (choice) {
        try {
          if (this.onGift) await this.onGift(pendingGift.orderId, choice);
          this.store.clearPendingGift(msg.chatId);
          out.replies.push(`Anotado! O brinde do pedido #${pendingGift.number} vai ser: *${choice}*. 🎁`);
        } catch (error) {
          out.effects.push({ type: 'gift_error', message: error?.message || String(error) });
          this.store.clearPendingGift(msg.chatId);
          out.replies.push('Não consegui anotar o brinde agora. Já avisei a loja, que confirma com você por aqui.');
        }
        return out;
      }
    }

    // Resposta ao pedido de avaliação ("5", "nota 4", "⭐⭐⭐⭐⭐"): o robô grava e agradece
    const pendingReview = this.store.pendingReview?.(msg.chatId, this.now().getTime());
    if (pendingReview && msg.type === 'chat') {
      const review = parseReview(msg.text);
      if (review) {
        this.store.clearPendingReview(msg.chatId);
        try {
          if (this.onReview) await this.onReview(pendingReview.orderId, review.rating, review.comment);
        } catch (error) {
          out.effects.push({ type: 'review_error', message: error?.message || String(error) });
        }
        out.replies.push(reviewThanks(review.rating));
        out.effects.push({ type: 'review', orderId: pendingReview.orderId, number: pendingReview.number, rating: review.rating, comment: review.comment });
        if (review.rating <= 3) {
          this.store.addHandoff({
            chatId: msg.chatId, name: msg.name || '', phone: msg.phone || '',
            motive: `Avaliação ${review.rating}/5 do pedido #${pendingReview.number}${review.comment ? `: ${review.comment}` : ''}`,
            priority: 'high', mood: 'frustrated',
          });
        }
        return out;
      }
    }

    const session = this.session(msg.chatId);
    session.name = msg.name || session.name || '';
    session.phone = phoneDigits(msg.phone) || session.phone || phoneFromChatId(msg.chatId);

    let text = msg.text || '';
    if (msg.type === 'location' && msg.location) {
      text = `Localização: https://maps.google.com/?q=${msg.location.lat},${msg.location.lng}`;
    } else if (msg.type === 'ptt') {
      out.replies.push('Ih, não consegui entender esse áudio 🙈 Pode mandar de novo ou escrever, por favor?');
      return out;
    } else if (msg.type === 'image' && !text) {
      out.replies.push('Recebi sua imagem! Se precisar de alguma coisa, é só escrever aqui 😊');
      return out;
    }
    if (!text.trim()) return out;

    // Pedido completo + "sim/pode mandar": quem envia é o sistema, nunca o texto da IA
    if (this.readyToPlace(session) && session.summaryShown && hasAny(normalize(text), INTENTS.confirm) && !hasAny(normalize(text), ['nao', 'espera', 'muda', 'troca', 'tira', 'mais'])) {
      const result = await this.placeOrder(session, out);
      if (!result.ok) out.replies.push(result.message);
      session.history.push({ role: 'user', text });
      for (const reply of out.replies) session.history.push({ role: 'assistant', text: reply });
      return out;
    }

    // Saudação: busca (no máximo 1x por hora) o último pedido entregue, para lembrar na resposta
    const plainText = normalize(text);
    if (session.state === 'idle' && this.store.pastOrderOf
      && (hasAny(` ${plainText} `, INTENTS.greeting.map((w) => ` ${w} `)) || plainText.length <= 3)
      && Date.now() - (session.pastAt || 0) > 60 * 60e3) {
      session.pastAt = Date.now();
      session.pastOrder = await Promise.resolve(this.store.pastOrderOf(session.phone)).catch(() => null);
    }

    const handled = await this.rules(session, text, out);
    if (!handled) {
      const answered = await this.askAi(session, text, out);
      if (!answered) this.fallback(session, out, text);
    }

    session.history.push({ role: 'user', text });
    for (const reply of out.replies) session.history.push({ role: 'assistant', text: reply });
    if (session.history.length > 24) session.history.splice(0, session.history.length - 24);
    return out;
  }

  // ------------------------------------------------------------------ regras

  /** Devolve true se as regras fixas resolveram a mensagem. */
  rules(session, rawText, out) {
    const text = normalize(rawText);
    const store = this.store.settings.store;

    if (hasAny(text, INTENTS.human)) {
      this.requestHuman(session, out, { motive: rawText.slice(0, 200) });
      return true;
    }

    // "Ok", "obrigada", "👍": só confirma o que já foi dito. Sem resposta (antes vinha a
    // saudação inteira ou "Não entendi")
    if (['idle', 'ordering'].includes(session.state) && isAck(rawText)) return true;

    // Só "?" (ou "??"): o cliente está esperando resposta da mensagem anterior. Vai para a Sil
    if (/^[?\s]+$/.test(String(rawText)) && session.state === 'idle') {
      const previous = [...session.history].reverse().find((turn) => turn.role === 'user');
      this.forwardToSil(session, out, previous ? `${previous.text} ?` : '?');
      return true;
    }

    // Botão "Continuar no WhatsApp" da página do pedido ("...fazer o pedido #214 pelo site...").
    // Vem antes da leitura livre (que leria o 214 como item) e da IA: responde o status.
    if (session.state === 'idle' && /pedido\s*#\s*\d+/i.test(rawText) && /pelo site/i.test(rawText)) {
      this.orderStatus(session, out);
      return true;
    }

    // Pedido em frase livre ("10 coxinhas pra entregar na rua X, pago no pix"): o sistema lê
    // sem IA. Funciona igual com a IA desligada e não depende do modelo para anotar.
    // "50x4 quero experimentar esse churros": quantidade x número vale mais que a leitura livre
    // (que veria "4 churros"). Funciona com ou sem a lista aberta.
    if ((session.state === 'idle' || session.state === 'ordering')
      && findSelections(rawText, this.store.numberedItems().length).length > 0) {
      if (session.state === 'idle') session.state = 'ordering';
      if (this.stateOrdering(session, rawText, text, out)) return true;
    }
    if ((session.state === 'idle' || session.state === 'ordering') && this.applyFreeOrder(session, rawText, out)) return true;

    switch (session.state) {
      case 'ordering': return this.stateOrdering(session, rawText, text, out);
      case 'mode': return this.stateMode(session, text, out);
      case 'address': return this.stateAddress(session, rawText, text, out);
      case 'neighborhood': return this.stateNeighborhood(session, rawText, text, out);
      case 'payment': return this.statePayment(session, text, out);
      case 'change': return this.stateChange(session, text, out);
      case 'confirm': return this.stateConfirm(session, text, out);
      default: break;
    }

    // Natal com a temporada aberta: o link da seção de Natal (texto completo na 1ª vez, curto se repetir em 30 min)
    const natal = NATAL_RE.test(text) ? this.natalLink() : '';
    if (natal) {
      const recent = session.natalAt && this.now().getTime() - session.natalAt < FESTA_TOPIC_MS;
      session.natalAt = this.now().getTime();
      out.replies.push(recent
        ? `O cardápio e a encomenda de Natal ficam aqui: ${natal}`
        : `Oba, encomenda de Natal! 🎄

O cardápio está aqui, com a ceia por pessoa, os combos, os pratos e o chester. É só escolher o dia e mandar:
${natal}

${whoOf(this.store.settings.store).A} confirma cada encomenda por aqui, com o valor final. A encomenda fica garantida com 50% de entrada.

🏷️ Importante: leve suas vasilhas ETIQUETADAS com o seu nome.`);
      return true;
    }

    // Festa e buffet: a Canela responde (preço e data seguem as regras do buffet).
    // Depois do primeiro assunto de festa, a conversa fica com ela até o cliente pedir o delivery.
    const festaTopic = session.festaAt && this.now().getTime() - session.festaAt < FESTA_TOPIC_MS;
    // Depois de falar de festa, só segue como "detalhe da festa" o que tem cara de detalhe
    // ("vai ser dia 20, umas 60 pessoas"); "oi", "cardápio", "quanto tá a coxinha?" voltam ao normal.
    const looksLikeFestaDetail = festaTopic
      && !hasAny(text, INTENTS.delivery)
      && !/^\d+$/.test(text)
      && text.split(' ').length >= 3
      && !hasAny(` ${text} `, INTENTS.greeting.map((w) => ` ${w} `))
      && !hasAny(text, [...INTENTS.menuLink, ...INTENTS.list, ...INTENTS.status, ...INTENTS.hours, ...INTENTS.address])
      && !answerFaq(rawText, { store, items: this.store.numberedItems?.() || [], link: null });
    if (hasAny(text, INTENTS.festa) || looksLikeFestaDetail) {
      return this.askLivia(session, rawText, out);
    }
    if (hasAny(text, INTENTS.delivery)) session.festaAt = 0;

    // Perguntas comuns (preço de item, taxa, pagamento, tempo, mínimo, "tem X?"): resposta pronta do cadastro
    if (session.state === 'idle') {
      const last = this.store.lastOrderOf?.(session.chatId, session.phone);
      const faq = answerFaq(rawText, {
        store,
        items: this.store.numberedItems?.() || [],
        link: this.onlineLink(session.chatId),
        hasActiveOrder: Boolean(last && !['done', 'canceled'].includes(last.status)),
      });
      if (faq) {
        const reply = typeof faq === 'string' ? faq : faq.text;
        out.replies.push(reply);
        if (faq.notifySil) out.effects.push({ type: 'question_for_sil', chatId: session.chatId, name: session.name || '', text: rawText.slice(0, 300) });
        return true;
      }
    }

    if (session.state === 'idle' && hasAny(text, INTENTS.menuLink) && !hasAny(text, INTENTS.list)) {
      this.startOrdering(session, out);
      return true;
    }

    // Com a IA ligada, frases livres ("quero duas pizzas de calabresa sem cebola")
    // vão para ela; as regras ficam com comandos curtos.
    if (this.ai?.available() && text.split(' ').length > 3) return false;

    // Estado ocioso: atalhos numéricos do menu de boas-vindas e intenções por palavra-chave.
    // "meu pedido" é acompanhamento, não pedido novo: status vem antes do cardápio.
    if (text === '4' || hasAny(text, INTENTS.status)) { this.orderStatus(session, out); return true; }
    if (hasAny(text, INTENTS.list) && session.state === 'idle') { this.startOrderingByChat(session, out); return true; }
    if (text === '1' || hasAny(text, INTENTS.menu)) { this.startOrdering(session, out); return true; }
    if (text === '2' || hasAny(text, INTENTS.hours)) {
      const open = storeOpen(store, this.now());
      out.replies.push(`${open ? 'Estamos abertos agora, pode pedir! 😊' : 'Agora estamos fechados, mas já anota o nosso horário:'}\n\n${hoursText(open ? store.hours : store.weekHours || store.hours)}`);
      return true;
    }
    if (text === '3' || hasAny(text, INTENTS.address)) {
      out.replies.push(store.address ? `Estamos aqui: ${store.address} 📍` : 'Ainda não temos o endereço cadastrado por aqui.');
      return true;
    }
    if (text === '5') { this.requestHuman(session, out, { motive: 'Pediu atendente pelo menu' }); return true; }
    if (hasAny(` ${text} `, INTENTS.greeting.map((w) => ` ${w} `)) || text.length <= 3) {
      // "Oi" de novo pouco depois da saudação: resposta curta, sem o menu inteiro
      if (this.welcomedRecently(session)) {
        const link = this.onlineLink(session.chatId);
        out.replies.push(`Oi de novo! 😊 ${link ? `O cardápio está aqui: ${link}

` : ''}Se quiser falar com ${whoOf(store).a}, é só responder *5*.`);
        return true;
      }
      this.welcome(session, out);
      return true;
    }
    return false;
  }

  /** A saudação completa saiu há menos de WELCOME_GAP_MS? */
  welcomedRecently(session) {
    return Boolean(session.welcomedAt) && this.now().getTime() - session.welcomedAt < WELCOME_GAP_MS;
  }

  welcome(session, out) {
    const store = this.store.settings.store;
    session.welcomedAt = this.now().getTime();
    const first = String(session.name || '').trim().split(/\s+/)[0] || '';
    // "natã" → "Natã"; nome que não é palavra (emoji, número) não entra
    const nameOk = /^[\p{L}][\p{L}'-]*$/u.test(first);
    const hello = nameOk ? `Olá, ${first.charAt(0).toLocaleUpperCase('pt-BR')}${first.slice(1)}!` : 'Olá!';
    const link = this.onlineLink(session.chatId);
    if (!storeOpen(store, this.now())) {
      // Fechado: avisa logo na saudação (antes o cliente só descobria ao tentar pedir)
      out.replies.push(
        `${hello} Que bom ter você por aqui! Aqui é o atendimento do ${store.name} 😊\n\n`
        + (allClosed(store.weekHours || store.hours)
          ? '*No momento o delivery está pausado.*\n\n'
          : `*No momento estamos fechados.* Nosso horário:\n${hoursText(store.weekHours || store.hours)}\n\n`)
        + (link ? `Você já pode ver o cardápio aqui:\n${link}\n\n` : '')
        + 'Se precisar, responda com o número:\n'
        + '3. Endereço\n'
        + '4. Acompanhar meu pedido\n'
        + `5. Falar com ${whoOf(store).a === 'a loja' ? 'atendente' : whoOf(store).a}`,
      );
      return;
    }
    const past = pastOrderText(session.pastOrder);
    out.replies.push(
      `${hello} Que bom ter você por aqui! Aqui é o atendimento do ${store.name} 😊\n\n`
      + (past ? `${past}\n\n` : '')
      + (link ? `Faça seu pedido pelo nosso cardápio digital:\n${link}\n\nPara outras coisas, responda com o número:\n` : 'Responda com o número do que precisa:\n')
      + '1. Ver cardápio e fazer pedido\n'
      + '2. Horário de funcionamento\n'
      + '3. Endereço\n'
      + '4. Acompanhar meu pedido\n'
      + `5. Falar com ${whoOf(store).a === 'a loja' ? 'atendente' : whoOf(store).a}`,
    );
  }

  /**
   * Mensagem que o robô não sabe responder vai para a Sil (fila "Atender"). O cliente recebe
   * uma resposta só a cada FORWARD_GAP_MS; o resto da conversa fica com ela.
   */
  forwardToSil(session, out, rawText) {
    const store = this.store.settings.store;
    const nowMs = this.now().getTime();
    if (nowMs - (session.forwardedAt || 0) > FORWARD_GAP_MS) {
      const who = whoOf(store).a;
      out.replies.push(`Vou passar sua mensagem para ${who === 'a loja' ? 'a equipe' : who}, que te responde por aqui assim que puder 😊`);
    }
    session.forwardedAt = nowMs;
    out.effects.push({ type: 'question_for_sil', chatId: session.chatId, name: session.name || '', text: String(rawText).slice(0, 300) });
  }

  fallback(session, out, rawText = '') {
    const who = whoOf(this.store.settings.store).a;
    if (session.state === 'idle') {
      // Já mandou a saudação há pouco, ou o cliente tem pedido em andamento ("vcs podem adicionar
      // mais um molho?"): não manda o menu de novo, a mensagem vai para a Sil
      const last = this.store.lastOrderOf?.(session.chatId, session.phone);
      const activeOrder = Boolean(last && !['done', 'canceled'].includes(last.status));
      // Frase de verdade (4+ palavras, como um áudio da família) que não é sobre pedido: vai para a Sil.
      // "oi", "?" e mensagens curtas que o robô não entende recebem a saudação
      const sentence = String(rawText).trim().split(/\s+/).length >= 4;
      if ((this.welcomedRecently(session) || activeOrder || sentence) && String(rawText).trim()) {
        this.forwardToSil(session, out, rawText);
        return;
      }
      this.welcome(session, out);
    } else {
      const link = this.onlineLink(session.chatId);
      out.replies.push(session.state === 'ordering'
        ? `Não entendi muito bem 🤔 Para pedir por aqui, mande o número do item e a quantidade (ex.: *10x1* = 10 unidades do item 1).${link ? ` Se preferir, pelo site é mais fácil: ${link}` : ''}

Digite *carrinho* para conferir, *fechar* para finalizar ou *atendente* para falar com ${who === 'a loja' ? 'alguém da loja' : who}.`
        : `Não entendi muito bem 🤔 Se preferir, digite *atendente* para falar com ${who === 'a loja' ? 'alguém da loja' : who} ou *cancelar* para recomeçar.`);
    }
  }

  /** Avisa que a loja está fechada (no máximo uma vez a cada 30 min). Devolve true se fechada. */
  blockIfClosed(session, out) {
    const store = this.store.settings.store;
    if (storeOpen(store, this.now())) return false;
    const nowMs = this.now().getTime();
    if (nowMs - session.closedNoticeAt > CLOSED_NOTICE_GAP_MS) {
      session.closedNoticeAt = nowMs;
      out.replies.push(`Poxa, agora estamos fechados e não dá para receber pedidos 😕 Mas volta no nosso horário que a gente te atende com carinho:\n\n${hoursText(store.weekHours || store.hours)}`);
    }
    return true;
  }

  /** Mensagem com o link da página de pedido, ou null se ela não estiver ligada. */
  onlineMenuText(session) {
    const link = this.onlineLink(session.chatId);
    if (!link) return null;
    // O pedido é sempre pelo site; pela conversa só se o cliente insistir ("lista" ou pedido escrito)
    return `Veja o cardápio e faça seu pedido por aqui:
${link}`;
  }

  /**
   * Cardápio: o link do cardápio digital vai SEMPRE (mesmo com a loja fechada, para o
   * cliente ver os itens e o horário). Sem link configurado, cai na lista em texto.
   */
  startOrdering(session, out) {
    const online = this.onlineMenuText(session);
    if (online) {
      this.blockIfClosed(session, out);
      out.replies.push(online);
      return;
    }
    this.startOrderingByChat(session, out);
  }

  /** Pedido pela conversa: lista numerada e carrinho por aqui. */
  startOrderingByChat(session, out) {
    if (this.blockIfClosed(session, out)) {
      const online = this.onlineMenuText(session);
      if (online) out.replies.push(online.split('\n\nSe preferir')[0]);
      return;
    }
    const items = this.store.numberedItems();
    out.replies.push(items.length ? `Claro, te atendo por aqui! 😊\n\n${menuText(items)}` : menuText(items));
    if (items.length === 0) return;
    session.state = 'ordering';
    out.replies.push(
      'Para pedir, envie o número do item. Para mais de uma unidade, use quantidade x número (ex.: *2x3*).\n'
      + 'Digite *carrinho* para conferir, *fechar* para finalizar ou *cancelar* para desistir.',
    );
  }

  stateOrdering(session, rawText, text, out) {
    if (hasAny(text, ['cancelar', 'desistir']) || typo(text, ['cancelar', 'desistir'])) {
      this.resetOrder(session);
      out.replies.push('Tudo bem, cancelei por aqui. Quando bater a vontade, é só chamar! 😊');
      return true;
    }
    if (hasAny(text, ['carrinho', 'meu pedido', 'conferir']) || typo(text, ['carrinho', 'conferir'])) {
      out.replies.push(cartText(session.cart));
      return true;
    }
    if (hasAny(text, ['limpar', 'esvaziar'])) {
      session.cart = [];
      out.replies.push('Pronto, esvaziei seu pedido. Quando quiser recomeçar, é só me dizer 😊');
      return true;
    }
    if (hasAny(text, ['cardapio', 'menu'])) {
      out.replies.push(menuText(this.store.numberedItems()));
      return true;
    }
    if (hasAny(text, ['fechar', 'finalizar', 'concluir', 'so isso', 'e isso']) || typo(text, ['fechar', 'finalizar', 'concluir'])) {
      this.beginCheckout(session, out);
      return true;
    }
    const items = this.store.numberedItems();
    // "2x3" sozinho, ou no meio da frase ("vou querer 1x100 e ..."), com a ordem trocada corrigida
    const picks = parseSelection(rawText) || findSelections(rawText, items.length);
    // Pergunta junto ("tem pastel hoje?", "quanto tá a coxinha?"): resposta pronta, carrinho mantido
    const faqCtx = { store: this.store.settings.store, items, link: null };
    // a pergunta pode vir depois do pedido: "100x1 e vocês tem pastel hoje?" → olha cada trecho
    const faq = answerFaq(rawText, faqCtx)
      || rawText.split(/[,;?!\n]|\s+e\s+/i).map((part) => part.trim()).filter((part) => part.length > 2)
        .map((part) => answerFaq(part, faqCtx)).find(Boolean)
      || null;
    const faqText = faq ? (typeof faq === 'string' ? faq : faq.text) : '';
    if (faq?.notifySil) out.effects.push({ type: 'question_for_sil', chatId: session.chatId, name: session.name || '', text: rawText.slice(0, 300) });
    if (!picks || picks.length === 0) {
      if (faqText) {
        out.replies.push(`${faqText}${session.cart.length ? `\n\nSeu pedido continua aqui: ${cartTotalText(session.cart)}. Quer mais alguma coisa? Se estiver tudo certo, é só dizer *fechar* 😉` : ''}`);
        return true;
      }
      return false;
    }
    const result = this.addItems(session, picks.map((p) => ({ number: p.number, quantity: p.qty, notes: '' })));
    out.replies.push(result.message);
    if (faqText) out.replies.push(faqText);
    return true;
  }

  /** Adiciona itens pelo número do cardápio. Usado pelas regras e pela IA. */
  addItems(session, picks) {
    const items = this.store.numberedItems();
    const unknown = [];
    const soldOut = [];
    for (const pick of picks) {
      const item = items.find((i) => i.number === Number(pick.number));
      const qty = Math.floor(Number(pick.quantity) || 1);
      if (!item || qty < 1 || qty > MAX_QTY) { unknown.push(pick.number); continue; }
      // Esgotado no painel: não entra no carrinho
      if (item.available === false) { soldOut.push(item.name); continue; }
      // Observação que só repete o nome do item ("sem parar" no Sem Parar) não é observação
      const rawNotes = String(pick.notes || '').trim();
      const notes = rawNotes && normalize(item.name).includes(normalize(rawNotes)) ? '' : rawNotes;
      const line = session.cart.find((l) => l.itemId === item.id && l.notes === notes);
      if (line) line.qty += qty;
      else session.cart.push({ itemId: item.id, name: item.name, price: item.price, qty, notes });
    }
    if (session.state === 'idle' && session.cart.length) session.state = 'ordering';
    const lines = [];
    if (unknown.length) lines.push(`Não encontrei o item ${unknown.join(', ')} no cardápio.`);
    if (soldOut.length) lines.push(`${soldOut.join(', ')} ${soldOut.length === 1 ? 'esgotou' : 'esgotaram'} por hoje. 😕`);
    lines.push(cartText(session.cart));
    if (session.cart.length) lines.push('Envie mais itens ou digite *fechar* para finalizar.');
    return { ok: unknown.length === 0 && soldOut.length === 0, message: lines.join('\n') };
  }

  /** Muda a quantidade de um item que já está no carrinho (0 tira). Usado pela IA nas correções. */
  setQuantity(session, number, quantity) {
    const item = this.store.numberedItems().find((i) => i.number === Number(number));
    const qty = Math.floor(Number(quantity));
    if (!item || !Number.isFinite(qty) || qty < 0 || qty > MAX_QTY) return { ok: false, message: 'Item ou quantidade inválidos.' };
    if (item.available === false && qty > 0) return { ok: false, message: `${item.name} esgotou por hoje. 😕\n${cartText(session.cart)}` };
    const lines = session.cart.filter((l) => l.itemId === item.id);
    if (lines.length === 0) {
      if (qty === 0) return { ok: true, message: cartText(session.cart) };
      session.cart.push({ itemId: item.id, name: item.name, price: item.price, qty, notes: '' });
    } else {
      // junta as linhas do item numa só, com a quantidade nova
      const notes = lines.map((l) => l.notes).filter(Boolean).join('; ');
      session.cart = session.cart.filter((l) => l.itemId !== item.id);
      if (qty > 0) session.cart.push({ itemId: item.id, name: item.name, price: item.price, qty, notes });
    }
    session.summaryShown = false;
    return { ok: true, message: cartText(session.cart) };
  }

  /**
   * Aplica o que o leitor de frase livre entendeu. Devolve true se mudou o pedido
   * (e já respondeu com o carrinho e a próxima pergunta, ou o resumo final).
   */
  applyFreeOrder(session, rawText, out) {
    const items = this.store.numberedItems();
    const parsed = parseFreeOrder(rawText, items);
    // Pergunta sem item ("qual a taxa de entrega pro centro?", "aceita pix?") não é pedido:
    // vai para as respostas prontas, que respondem e lembram o carrinho.
    if (parsed.lines.length === 0 && isQuestion(rawText)) return false;
    const hasOrderInfo = session.cart.length > 0 && (parsed.mode || parsed.address || parsed.payment || parsed.changeFor);
    if (parsed.lines.length === 0 && !hasOrderInfo) return false;
    if (parsed.lines.length > 0 && this.blockIfClosed(session, out)) {
      const online = this.onlineMenuText(session);
      if (online) out.replies.push(online.split('\n\nSe preferir')[0]);
      return true;
    }
    for (const line of parsed.lines) {
      if (line.set) this.setQuantity(session, line.number, line.quantity);
      else this.addItems(session, [{ number: line.number, quantity: line.quantity, notes: line.notes || '' }]);
    }
    const store = this.store.settings.store;
    if (parsed.mode === 'pickup' && store.pickup) { session.mode = 'pickup'; session.address = ''; }
    if (parsed.mode === 'delivery' && store.delivery) session.mode = 'delivery';
    if (parsed.address && session.mode === 'delivery') this.setAddress(session, parsed.address);
    if (parsed.payment) this.setPayment(session, parsed.payment);
    if (parsed.changeFor && /dinheiro/i.test(session.payment || '')) session.changeFor = parsed.changeFor;
    session.state = 'ordering';
    session.summaryShown = false;

    if (this.needsNeighborhood(session)) {
      out.replies.push(`Anotei! 📝\n\n${cartText(session.cart)}\n\nQuer mais alguma coisa? Se estiver tudo certo, é só dizer *fechar* 😉`);
      this.askNeighborhood(session, out, { freeFlow: true });
    } else if (this.readyToPlace(session)) {
      session.summaryShown = true;
      out.replies.push(this.summaryText(session));
    } else {
      out.replies.push(`Anotei! 📝\n\n${cartText(session.cart)}\n\nAgora me conta: ${nextQuestion(session)}`);
    }
    return true;
  }

  /** Tudo pronto para enviar: itens, entrega/retirada, endereço (se entrega) e pagamento. */
  readyToPlace(session) {
    return session.cart.length > 0 && Boolean(session.mode) && (session.mode !== 'delivery' || Boolean(session.address)) && !this.needsNeighborhood(session) && Boolean(session.payment);
  }

  // ---------------------------------------------------------------- bairro e taxa

  neighborhoods() {
    return this.store.settings.store.neighborhoods || [];
  }

  /** Lista de bairros só com exceções: os outros bairros também recebem, com a taxa única. */
  servesOthers() {
    return this.store.settings.store.servesOtherNeighborhoods === true;
  }

  /** "Qual é o bairro?" com as taxas: a lista inteira, ou a taxa única + as exceções. */
  neighborhoodsHint() {
    const list = this.neighborhoods();
    if (!this.servesOthers()) return `Entregamos em: ${neighborhoodsText(list, money)}.`;
    const single = Number(this.store.settings.store.deliveryFee) || 0;
    return `A taxa é ${single ? money(single) : 'grátis'}${list.length ? `, exceto: ${neighborhoodsText(list, money)}` : ''}.`;
  }

  /** Taxa do pedido: a do bairro (com lista) ou a única. Retirada = 0. */
  feeOf(session) {
    if (session.mode === 'pickup') return 0;
    const list = this.neighborhoods();
    const single = Number(this.store.settings.store.deliveryFee) || 0;
    if (list.length) return list.find((n) => n.name === session.neighborhood)?.fee ?? (this.servesOthers() ? single : 0);
    return single;
  }

  /** Guarda o endereço e já tenta achar o bairro nele. */
  setAddress(session, text) {
    // fala limpa + nome da rua corrigido pela base da cidade ("Físcula Cerda" → nome real)
    session.address = fixStreetName(cleanAddress(text)).slice(0, 300);
    const found = findNeighborhood(session.address, this.neighborhoods());
    if (found) session.neighborhood = found.name;
  }

  needsNeighborhood(session) {
    return session.mode === 'delivery' && Boolean(session.address) && this.neighborhoods().length > 0 && !session.neighborhood;
  }

  askNeighborhood(session, out, { freeFlow = false } = {}) {
    session.state = 'neighborhood';
    session.freeFlow = freeFlow;
    out.replies.push(`Em qual bairro? ${this.neighborhoodsHint()}`);
  }

  stateNeighborhood(session, rawText, text, out) {
    if (text === 'cancelar') return this.cancel(session, out);
    const store = this.store.settings.store;
    if (store.pickup && hasAny(text, ['retirar', 'retirada', 'buscar', 'vou buscar'])) {
      session.mode = 'pickup';
      session.address = '';
      return this.afterNeighborhood(session, out);
    }
    const found = findNeighborhood(rawText, this.neighborhoods())
      || (this.servesOthers() && rawText.trim().length >= 3 ? { name: rawText.trim().replace(/^(bairro|no|na|em)\s+/i, '').slice(0, 80) } : null);
    if (!found) {
      out.replies.push(
        `Ainda não entregamos nesse bairro. Entregamos em: ${neighborhoodsText(this.neighborhoods(), money)}.`
        + (store.pickup ? '\n\nSe preferir, responda *retirar* para buscar na loja.' : ''),
      );
      return true;
    }
    session.neighborhood = found.name;
    if (!session.address.toLowerCase().includes(found.name.toLowerCase())) session.address = `${session.address} - ${found.name}`.slice(0, 300);
    return this.afterNeighborhood(session, out);
  }

  /** Depois do bairro: segue o caminho em que o cliente estava (frase livre ou passo a passo). */
  afterNeighborhood(session, out) {
    if (session.freeFlow) {
      session.state = 'ordering';
      if (this.readyToPlace(session)) {
        session.summaryShown = true;
        out.replies.push(this.summaryText(session));
      } else {
        out.replies.push(`Certo! Agora me diz: ${nextQuestion(session)}`);
      }
      return true;
    }
    this.askPayment(session, out);
    return true;
  }

  /** Resumo calculado pelo sistema (valores certos), para a IA não precisar somar. */
  summaryText(session) {
    const fee = this.feeOf(session);
    return `Confere pra mim se está tudo certinho:\n\n${orderSummary({ ...session, fee })}\n\nPosso mandar para a cozinha? Responde *sim* para confirmar 😊`;
  }

  /** Valores que podem aparecer numa resposta: preços, linhas, subtotal, taxa e total do carrinho. */
  allowedAmounts(session) {
    const s = this.store.settings.store;
    const fee = this.feeOf(session);
    const subtotal = cartTotal(session.cart);
    const values = [
      ...this.store.numberedItems().map((i) => i.price),
      ...session.cart.map((l) => l.qty * l.price),
      subtotal, fee, Number(s.deliveryFee) || 0, subtotal + fee, Number(s.minOrder) || 0,
      ...(session.changeFor ? [session.changeFor, session.changeFor - (subtotal + fee)] : []),
    ];
    return values.map((v) => Math.round(v * 100) / 100);
  }

  removeItem(session, number) {
    const item = this.store.numberedItems().find((i) => i.number === Number(number));
    const before = session.cart.length;
    if (item) session.cart = session.cart.filter((l) => l.itemId !== item.id);
    return { ok: session.cart.length !== before, message: cartText(session.cart) };
  }

  beginCheckout(session, out) {
    const store = this.store.settings.store;
    if (session.cart.length === 0) {
      out.replies.push('Seu pedido ainda está vazio. Me diz o que você quer que eu anoto 😊');
      return;
    }
    const subtotal = cartTotal(session.cart);
    if (subtotal < store.minOrder) {
      out.replies.push(`O pedido mínimo é ${money(store.minOrder)} e o seu está em ${money(subtotal)}. Que tal mais uma coisinha? 😋`);
      return;
    }
    if (store.delivery && store.pickup) {
      session.state = 'mode';
      const list = this.neighborhoods();
      const feeText = list.length ? 'taxa conforme o bairro' : money(store.deliveryFee);
      out.replies.push(`Como prefere receber?\n1. Entrega (${feeText})\n2. Retirada na loja`);
    } else if (store.delivery) {
      session.mode = 'delivery';
      session.state = 'address';
      out.replies.push('Qual o endereço de entrega? Informe rua, número, bairro e complemento.');
    } else {
      session.mode = 'pickup';
      this.askPayment(session, out);
    }
  }

  stateMode(session, text, out) {
    if (text === '1' || hasAny(text, ['entrega', 'entregar', 'delivery'])) {
      session.mode = 'delivery';
      session.state = 'address';
      out.replies.push('Qual o endereço de entrega? Informe rua, número, bairro e complemento.');
      return true;
    }
    if (text === '2' || hasAny(text, ['retirada', 'retirar', 'buscar', 'balcao'])) {
      session.mode = 'pickup';
      this.askPayment(session, out);
      return true;
    }
    if (hasAny(text, ['cancelar'])) return this.cancel(session, out);
    out.replies.push('É só responder *1* para entrega ou *2* para retirar na loja 😊');
    return true;
  }

  stateAddress(session, rawText, text, out) {
    if (text === 'cancelar') return this.cancel(session, out);
    if (rawText.trim().length < 8) {
      out.replies.push('Faltou um pedacinho do endereço: me manda rua, número e bairro, por favor 🙏');
      return true;
    }
    this.setAddress(session, rawText);
    if (this.needsNeighborhood(session)) {
      this.askNeighborhood(session, out);
      return true;
    }
    if (session.fixingAddress && session.payment) {
      session.fixingAddress = false;
      this.askConfirm(session, out);
      return true;
    }
    this.askPayment(session, out);
    return true;
  }

  askPayment(session, out) {
    const payments = this.store.settings.store.payments;
    session.state = 'payment';
    const onDelivery = this.store.settings.store.payOnDelivery
      ? ` Você paga só quando receber${session.mode === 'pickup' ? ', na retirada' : ''} (Pix e cartão na maquininha).` : '';
    out.replies.push(`Como vai ser o pagamento?${onDelivery}\n${payments.map((p, i) => `${i + 1}. ${p}`).join('\n')}`);
  }

  setPayment(session, method) {
    const payments = this.store.settings.store.payments;
    const wanted = normalize(method);
    const found = payments.find((p) => normalize(p) === wanted)
      || payments.find((p) => normalize(p).includes(wanted) || wanted.includes(normalize(p)));
    if (!found) return null;
    session.payment = found;
    return found;
  }

  statePayment(session, text, out) {
    if (text === 'cancelar') return this.cancel(session, out);
    const payments = this.store.settings.store.payments;
    const cards = payments.filter((p) => /cartao|debito|credito/.test(normalize(p)));
    if (/\bcartao\b/.test(text) && !/\b(debito|credito)\b/.test(text) && cards.length > 1) {
      out.replies.push('No débito ou no crédito?');
      return true;
    }
    const chosen = pickPayment(text, payments) || this.setPayment(session, text);
    if (!chosen) {
      out.replies.push(`Não entendi a forma de pagamento 🤔 Responde com o número, por favor:\n${payments.map((p, i) => `${i + 1}. ${p}`).join('\n')}`);
      return true;
    }
    session.payment = chosen;
    if (normalize(chosen).includes('dinheiro')) {
      // "2 e não precisa de troco" / "dinheiro, troco pra 50": já resolve o troco na mesma mensagem
      if (/\b(sem troco|nao (precisa|preciso|vou precisar) (de )?troco|troco nao|nao precisa|nao preciso|dinheiro certo|valor certo|trocado)\b/.test(text)) {
        session.changeFor = null;
        this.askConfirm(session, out);
        return true;
      }
      const troco = text.match(/troco\s*(?:pra|para|de|p\/)?\s*(?:r\$\s*)?(\d+(?:[.,]\d{1,2})?)/);
      if (troco) {
        session.changeFor = parseMoney(troco[1]);
        this.askConfirm(session, out);
        return true;
      }
      session.state = 'change';
      out.replies.push('Vai precisar de troco? Se sim, me diz para quanto (ex.: *50*); se não, responde *não* 😊');
      return true;
    }
    this.askConfirm(session, out);
    return true;
  }

  stateChange(session, text, out) {
    if (text === 'cancelar') return this.cancel(session, out);
    const value = parseMoney(text);
    session.changeFor = value && !hasAny(text, ['nao', 'sem troco']) ? value : null;
    this.askConfirm(session, out);
    return true;
  }

  askConfirm(session, out) {
    session.state = 'confirm';
    const fee = this.feeOf(session);
    out.replies.push(`Confere pra mim se está tudo certinho:\n\n${orderSummary({ ...session, fee })}\n\n${confirmHint(session)}`);
  }

  async stateConfirm(session, text, out) {
    // Corrigir o endereço sem cancelar tudo: "3", "corrigir endereço" ou mandar o endereço novo
    if (session.mode === 'delivery') {
      if (text === '3' || hasAny(text, ['corrigir', 'endereco errado', 'mudar o endereco', 'trocar o endereco', 'outro endereco'])) {
        session.state = 'address';
        session.fixingAddress = true;
        out.replies.push('Sem problema! Me manda o endereço certinho: rua, número, bairro e um ponto de referência.');
        return true;
      }
      if (looksLikeAddress(text)) {
        this.setAddress(session, text);
        this.askConfirm(session, out);
        return true;
      }
    }
    if (text === '1' || hasAny(text, ['sim', 'confirmar', 'confirmo', 'pode', 'isso'])) {
      const result = await this.placeOrder(session, out);
      if (!result.ok) out.replies.push(result.message);
      return true;
    }
    if (text === '2' || hasAny(text, ['nao', 'cancelar'])) return this.cancel(session, out);
    out.replies.push(confirmHint(session));
    return true;
  }

  cancel(session, out) {
    this.resetOrder(session);
    out.replies.push('Tudo bem, cancelei por aqui. Quando bater a vontade, é só chamar! 😊');
    return true;
  }

  /** Cria o pedido se estiver completo. Usado pelas regras e pela IA. */
  async placeOrder(session, out) {
    const store = this.store.settings.store;
    const missing = [];
    if (session.cart.length === 0) missing.push('itens no carrinho');
    if (!session.mode) missing.push('entrega ou retirada');
    if (session.mode === 'delivery' && !session.address) missing.push('endereço de entrega');
    if (!session.payment) missing.push('forma de pagamento');
    if (missing.length) return { ok: false, message: `Ainda falta: ${missing.join(', ')}.` };
    if (!storeOpen(store, this.now())) return { ok: false, message: 'A loja está fechada no momento.' };
    if (cartTotal(session.cart) < store.minOrder) return { ok: false, message: `O pedido mínimo é ${money(store.minOrder)}.` };

    let order;
    try {
      // Conectado ao Sabores, o pedido é gravado no servidor (e confere preço lá)
      order = await this.store.createOrder({
        customer: { chatId: session.chatId, name: session.name, phone: session.phone || '' },
        items: session.cart,
        mode: session.mode,
        address: session.address,
        neighborhood: session.neighborhood || null,
        payment: session.payment,
        changeFor: session.changeFor,
        source: 'bot',
      });
    } catch (error) {
      out.effects.push({ type: 'order_failed', message: error?.message || String(error) });
      return {
        ok: false,
        message: `Não consegui registrar o pedido agora (${error?.message || 'falha no sistema'}). Seu carrinho continua salvo: tente *1* de novo em instantes ou digite *atendente*.`,
      };
    }
    this.resetOrder(session);
    out.effects.push({ type: 'order_created', order });
    const range = store.eta?.[order.mode === 'pickup' ? 'pickup' : 'delivery'];
    const eta = range?.min
      ? ` Previsão: ${range.max > range.min ? `de ${range.min} a ${range.max}` : `cerca de ${range.min}`} minutos${order.mode === 'pickup' ? ' para ficar pronto' : ''}.`
      : store.prepMinutes ? ` Previsão: cerca de ${store.prepMinutes} minutos.` : '';
    const message = `Pedido #${order.number} recebido! Assim que a loja confirmar, aviso por aqui.${eta}`;
    out.replies.push(message);
    return { ok: true, message, order };
  }

  orderStatus(session, out) {
    const order = this.store.lastOrderOf(session.chatId, session.phone);
    let message;
    if (order) {
      message = orderStatusText(order, this.store.settings.store, this.trackingLink(order), this.now().getTime());
    } else {
      const site = this.onlineLink(session.chatId);
      message = `Não encontrei pedido seu por aqui.${site ? ` Para fazer um pedido, use nosso cardápio digital:\n${site}` : ''}`;
    }
    out.replies.push(message);
    return message;
  }

  requestHuman(session, out, { motive = '', priority = 'medium', mood = 'calm' } = {}) {
    const handoff = this.store.addHandoff({
      chatId: session.chatId, name: session.name, phone: session.phone, motive, priority, mood,
    });
    this.store.pauseChat(session.chatId, '24h', this.now().getTime());
    out.effects.push({ type: 'handoff', handoff });
    const who = whoOf(this.store.settings.store).a;
    const message = `Certo, vou chamar ${who === 'a loja' ? 'alguém da loja' : who} para continuar com você. Só um instante 😊`;
    out.replies.push(message);
    return message;
  }

  // ------------------------------------------------------------------ Canela

  /**
   * Festa/buffet. Com a Canela ligada, ela responde; sem ela (padrão atual: WhatsApp só com o robô),
   * o robô manda o link do orçamento uma vez e avisa a Sil, que responde pessoalmente.
   */
  async askLivia(session, rawText, out) {
    if (!this.livia) return this.festaByRobot(session, rawText, out);
    session.festaAt = this.now().getTime();
    const history = session.history.slice(-8).map((turn) => ({
      role: turn.role === 'assistant' ? 'assistant' : 'user',
      content: turn.text,
    }));
    let answer = null;
    try {
      answer = this.livia ? await this.livia({ message: rawText, history }) : null;
    } catch (error) {
      out.effects.push({ type: 'livia_error', message: error?.message || String(error) });
    }
    if (answer?.reply) {
      out.replies.push(answer.reply);
      if (answer.link && !session.liviaLinkSent) {
        out.replies.push(`Para pedir o orçamento da sua festa: ${answer.link}`);
        session.liviaLinkSent = true;
      }
    } else {
      out.replies.push(
        `Sobre festas e buffet, quem responde pessoalmente é ${whoOf(this.store.settings.store).a}. Já deixei seu recado e, se quiser adiantar, `
        + 'conte a data, o número de convidados e o que pensou para a festa.',
      );
      // A Sil assume: o robô fica quieto nesta conversa (decisão de 18/11/2026)
      this.pauseForBuffet(session, out);
      return true;
    }
    if (!session.deliveryHintSent) {
      out.replies.push('Se quiser pedir do *delivery* agora, é só escrever *delivery*.');
      session.deliveryHintSent = true;
    }
    return true;
  }

  /**
   * Conversa de buffet é da Sil: o robô fica em silêncio por 24 h nessa conversa (ela pode
   * devolver antes em Atender → "Robô em silêncio"). Como "escreva delivery" não funciona com
   * o robô quieto, a dica do delivery vira o link do cardápio digital.
   */
  pauseForBuffet(session, out) {
    this.store.pauseChat(session.chatId, '24h', this.now().getTime());
    if (!session.deliveryHintSent) {
      const site = this.onlineLink(session.chatId);
      if (site) out.replies.push(`Se quiser pedir do *delivery*, é por este cardápio:\n${site}`);
      session.deliveryHintSent = true;
    }
  }

  /** Festa sem IA: texto fixo, link do orçamento (uma vez) e aviso para a Sil. */
  festaByRobot(session, rawText, out) {
    const first = !session.festaAt || this.now().getTime() - session.festaAt >= FESTA_TOPIC_MS;
    session.festaAt = this.now().getTime();
    const link = this.buffetLink();
    if (first) {
      out.replies.push(
        'Que bom que você pensou na gente pra sua festa! 🎉\n\n'
        + (link ? `Para pedir o orçamento, preencha aqui (leva 2 minutinhos):\n${link}\n\n` : '')
        + `${whoOf(this.store.settings.store).A} já foi avisada e vai te responder pessoalmente por aqui. Se quiser adiantar, mande a data, o número de convidados e a cidade.`,
      );
    } else {
      out.replies.push(`Anotei! ${whoOf(this.store.settings.store).A} vai ver e te responde por aqui 😊`);
    }
    out.effects.push({ type: 'festa_lead', chatId: session.chatId, name: session.name || '', text: rawText.slice(0, 300), first });
    // A Sil assume: o robô fica quieto nesta conversa (decisão de 18/11/2026)
    this.pauseForBuffet(session, out);
    return true;
  }

  // ---------------------------------------------------------------------- IA

  async askAi(session, text, out) {
    if (!this.ai || !this.ai.available()) return false;
    const cartBefore = JSON.stringify(session.cart);
    try {
      const texts = await this.ai.reply({ engine: this, session, text, out });
      if (!texts || texts.length === 0) return out.replies.length > 0;
      const joined = texts.join('\n');
      const placed = out.effects.some((e) => e.type === 'order_created');
      // Trava de ação: a IA "disse" que enviou/registrou o pedido sem a ferramenta ter enviado
      const plain = normalize(joined).replace(/[*_]/g, '');
      const lastOrder = this.store.lastOrderOf(session.chatId);
      const realNumbers = [
        ...out.effects.filter((e) => e.type === 'order_created').map((e) => e.order.number),
        ...(lastOrder ? [lastOrder.number] : []),
      ];
      const citedNumbers = [...joined.matchAll(/#\s?(\d+)/g)].map((m) => Number(m[1]));
      const fakeSend = (!placed && /pedido (foi )?(enviado|registrado|confirmado|feito)|enviando (o |seu )?pedido|enviei (o |seu )?pedido|pedido (est[aá] )?a caminho/i.test(plain))
        || citedNumbers.some((num) => !realNumbers.includes(num))
        || (!lastOrder && !placed && /(sendo preparado|em preparo|saiu para (a )?entrega|ja esta (pronto|a caminho))/.test(plain));
      // Trava de valores: todo R$ precisa bater com o carrinho/cardápio
      const allowed = this.allowedAmounts(session);
      const amounts = [...joined.matchAll(/R\$\s*([\d.]+(?:,\d{1,2})?)/g)].map((m) => Number(m[1].replace(/\./g, '').replace(',', '.')));
      const wrongMoney = amounts.some((v) => !allowed.some((a) => Math.abs(a - v) < 0.01));
      // Trava do carrinho: disse que anotou/vai anotar, mas o carrinho não mudou
      const fakeCart = JSON.stringify(session.cart) === cartBefore
        && /(adicionei|anotei|coloquei|vou (adicionar|anotar|colocar)|ja (esta|ta) no (seu )?(pedido|carrinho))/i.test(normalize(joined));
      if (fakeCart) {
        out.effects.push({ type: 'ai_guard', message: 'IA disse que anotou sem mudar o carrinho' });
        out.replies.push(
          session.cart.length
            ? `${cartText(session.cart)}\n\nNão consegui entender a mudança. Pode mandar de novo? Ex.: *10 coxinhas*. Ou digite *lista* para pedir pelos números.`
            : 'Não consegui anotar. Pode mandar de novo com a quantidade e o nome do item? Ex.: *10 coxinhas*. Ou digite *lista* para pedir pelos números.',
        );
        return true;
      }
      if (fakeSend || wrongMoney) {
        out.effects.push({ type: 'ai_guard', message: fakeSend ? 'IA disse que enviou sem enviar' : `valor fora do carrinho: ${amounts.join(', ')}` });
        if (this.readyToPlace(session)) {
          session.summaryShown = true;
          out.replies.push(this.summaryText(session));
        } else if (session.cart.length) {
          out.replies.push(`${cartText(session.cart)}\n\nPara fechar: ${nextQuestion(session)}`);
        } else {
          out.replies.push('Me diz o que você quer pedir que eu anoto. Se quiser ver o cardápio, é só pedir.');
        }
        return true;
      }
      // Pedido pronto: o resumo com o total sai do sistema (a IA não precisa fazer conta)
      if (this.readyToPlace(session) && !placed) {
        out.replies.push(...texts.filter((t) => !/R\$/.test(t)));
        session.summaryShown = true;
        out.replies.push(this.summaryText(session));
        return true;
      }
      out.replies.push(...texts);
      return true;
    } catch (error) {
      out.effects.push({ type: 'ai_error', message: error?.message || String(error) });
      return false;
    }
  }
}

/** Pergunta do próximo passo, sem IA. */
/**
 * Forma de pagamento numa frase: número no começo ("2 e não precisa de troco") ou o nome
 * no meio ("vou pagar no pix", "no débito"). `text` já vem normalizado (sem acento, minúsculo).
 */
function pickPayment(text, payments) {
  const lead = text.match(/^(\d{1,2})\b/);
  if (lead && payments[Number(lead[1]) - 1]) return payments[Number(lead[1]) - 1];
  const has = (re) => payments.find((p) => re.test(normalize(p)));
  if (/\bpix\b/.test(text)) return has(/pix/) || null;
  if (/\b(dinheiro|especie|em maos)\b/.test(text)) return has(/dinheiro/) || null;
  if (/\bdebito\b/.test(text)) return has(/debito/) || null;
  if (/\bcredito\b/.test(text)) return has(/credito/) || null;
  if (/\bcartao\b/.test(text)) {
    const cards = payments.filter((p) => /cartao|debito|credito/.test(normalize(p)));
    return cards.length === 1 ? cards[0] : null; // débito e crédito: pergunta qual
  }
  return null;
}

function nextQuestion(session) {
  if (!session.mode) return 'é para entregar ou retirar?';
  if (session.mode === 'delivery' && !session.address) return 'qual o endereço completo da entrega?';
  if (!session.payment) return 'qual a forma de pagamento?';
  return 'posso enviar o pedido?';
}

/** "1x Sem Parar, 2x Coca 1,5L e mais 2 itens" */
function itemsLine(items, max = 3) {
  const list = (items || []).map((i) => `${i.quantity ?? i.qty}x ${i.name}`);
  if (list.length <= max) return list.length > 1 ? `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}` : list[0] || '';
  const rest = list.length - max;
  return `${list.slice(0, max).join(', ')} e mais ${rest} ${rest === 1 ? 'item' : 'itens'}`;
}

/** Saudação: "Da última vez (28/11) você levou 1x Sem Parar e 1x Coca 1,5L 😋 …" */
function pastOrderText(past) {
  if (!past?.items?.length) return '';
  const when = past.createdAt ? new Date(past.createdAt).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' }) : '';
  return `Da última vez${when ? ` (${when})` : ''} você levou ${itemsLine(past.items)} 😋 Se bater a vontade de novo, é só escolher no cardápio.`;
}

const STATUS_ICONS = { awaiting_pix: '🧾', new: '📝', preparing: '👩‍🍳', out: '🛵', ready: '✅', done: '🎉', canceled: '❌' };
const hhmm = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

/** Acompanhamento: status, itens, entrega/retirada, previsão em horário, pagamento e total. */
function orderStatusText(order, store, link, now = Date.now()) {
  const label = STATUS_LABELS[order.status] || order.status;
  const head = `Pedido #${order.number}: *${label}* ${STATUS_ICONS[order.status] || ''}`.trim();
  const tail = link ? `\n\nAcompanhe ao vivo: ${link}` : '';
  if (order.status === 'done' || order.status === 'canceled') return `${head}${tail}`;
  const lines = [head, '', ...(order.items || []).map((i) => `${i.qty}x ${i.name}`), ''];
  if (order.mode === 'pickup') lines.push(`📍 Retirada${store?.address ? `: ${store.address}` : ''}`);
  else if (order.address) lines.push(`🛵 Entrega: ${order.address}`);
  // Previsão em horário (do aceite; antes dele, da hora do pedido), somando o atraso avisado
  const range = order.mode === 'pickup' ? store?.eta?.pickup : store?.eta?.delivery;
  if (['new', 'preparing', 'out'].includes(order.status) && range?.min > 0) {
    const base = (order.acceptedAt ? new Date(order.acceptedAt).getTime() : order.createdAt) + (Number(order.delayMinutes) || 0) * 60e3;
    const from = base + range.min * 60e3;
    const to = base + Math.max(range.max, range.min) * 60e3;
    if (to > now) lines.push(`🕒 Previsão: ${to > from ? `entre ${hhmm(from)} e ${hhmm(to)}` : `por volta das ${hhmm(from)}`}`);
  }
  if (order.payment) lines.push(`💳 ${order.payment}${order.changeFor ? ` (troco para ${money(order.changeFor)})` : ''}`);
  lines.push(`*Total: ${money(order.total)}*`);
  return lines.join('\n') + tail;
}

/**
 * O robô responde esta conversa? Ligado: todo mundo. Desligado ou "só avisos": só os números de
 * teste (Ajustes → Robô), para testar com o próprio celular sem ligar para os clientes.
 * Compara os 8 últimos dígitos (com ou sem 55, DDD e o 9 da frente).
 */
/** "a Sil" / "A Sil" com o nome de quem atende (Ajustes → Buffet); sem nome, "a loja". */
/** Mensagem que só confirma ("ok", "obrigada", "valeu", "👍"): não pede resposta. */
function isAck(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return false;
  if (/^[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️\s!.]+$/u.test(raw) && !/[0-9#*]/.test(raw)) return true;
  const t = normalize(raw).replace(/[!.,]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /^((ah|ahh|aah) )?(ok|okay|okk|blz|beleza|certo|ta bom|ta|ta certo|tudo bem|entendi|show|perfeito|otimo|combinado|obrigad[oa]|obg|brigad[oa]|valeu|vlw|ok obrigad[oa]|ok obg|ok valeu|ok blz|muito obrigad[oa]|obrigad[oa] viu|de nada|amem|top|joia|massa)$/.test(t);
}

function whoOf(store) {
  const owner = String(store?.ownerName || '').trim();
  return { a: owner ? `a ${owner}` : 'a loja', A: owner ? `A ${owner}` : 'A loja' };
}

function robotAnswers(bot, msg) {
  if (bot?.status === 'active') return true;
  const tails = String(bot?.testNumbers || '').split(/[\n,;]+/).map((n) => n.replace(/\D/g, '')).filter((n) => n.length >= 8).map((n) => n.slice(-8));
  if (!tails.length) return false;
  const own = [msg?.phone, String(msg?.chatId || '').endsWith('@c.us') ? String(msg.chatId).split('@')[0] : '']
    .map((n) => String(n || '').replace(/\D/g, '')).filter((n) => n.length >= 8);
  return own.some((n) => tails.includes(n.slice(-8)));
}

module.exports = {
  robotAnswers, BotEngine, normalize, parseSelection, parseMoney, phoneFromChatId, orderStatusText, pastOrderText };

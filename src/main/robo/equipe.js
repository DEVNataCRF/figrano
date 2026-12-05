'use strict';

/**
 * Comandos da equipe pelo WhatsApp: a Sil (número pessoal, em Ajustes → Robô) e os entregadores
 * cadastrados mandam "pedido 1 e 2 saíram" ou "pedido 3 entregue" e o sistema muda o status.
 * O cliente é avisado pelo caminho de sempre (a mudança de status gera o aviso).
 * Número da equipe nunca cai no robô de clientes: o que não for comando recebe só a ajuda.
 */

const NUMBER_WORDS = {
  um: 1, uma: 1, primeiro: 1, dois: 2, duas: 2, segundo: 2, tres: 3, terceiro: 3, quatro: 4, quarto: 4,
  cinco: 5, quinto: 5, seis: 6, sexto: 6, sete: 7, setimo: 7, oito: 8, oitavo: 8, nove: 9, nono: 9,
  dez: 10, decimo: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15,
  dezesseis: 16, dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20,
};

function plain(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9#]+/g, ' ').trim();
}

/** Últimos 8 dígitos (sem DDI/DDD/9 extra) para comparar números do WhatsApp. */
function phoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : '';
}

/** "28 99999-1111, 28 98888-2222" → chaves dos números. */
function numberKeys(list) {
  return String(list || '').split(/[\n,;]+/).map(phoneKey).filter(Boolean);
}

/**
 * Lê o comando. Devolve { action: 'out' | 'done', numbers: [1, 2] } ou null.
 * "saiu/saíram/saindo/sair/foi/rota/a caminho" = saiu para entrega (ou pronto, se for retirada);
 * "acabou de sair" também (o "acabou" aqui não é item esgotado);
 * "entregue/entreguei/entregou" = entregue.
 */
function parseStaffCommand(text) {
  const t = ` ${plain(text)} `;
  if (!t.trim()) return null;
  let action = null;
  if (/ (entregue|entregues|entreguei|entregou|entregamos|finalizado|finalizei|concluido) /.test(t)) action = 'done';
  else if (/ (saiu|sairam|saindo|sai|sair|foi|foram|rota|caminho|despachado|despachei|pronto|prontos|pronta) /.test(t)) action = 'out';
  if (!action) return null;
  const numbers = [];
  for (const word of t.trim().split(' ')) {
    const n = /^#?\d{1,5}$/.test(word) ? Number(word.replace('#', '')) : NUMBER_WORDS[word];
    if (n && !numbers.includes(n)) numbers.push(n);
  }
  return numbers.length ? { action, numbers } : null;
}

// ---------------------------------------------------------------------------
// Esgotado pelo WhatsApp (só a Sil): "acabou a batata frita" / "voltou a batata frita"
// ---------------------------------------------------------------------------

const SOLD_OUT_WORDS = /\b(acabou|acabaram|acabo|acabando|esgotou|esgotaram|esgotado|esgotada|esgotados|esgotadas|esgota|esgotar|tirar|tira|retirar|retira)\b/;
const BACK_WORDS = /\b(voltou|voltaram|volta|voltar|chegou|chegaram|reabasteci|repus|repor|liberar|libera|liberou|reativar|reativa|disponivel|novamente)\b|\btem de novo\b/;
const FILLER = new Set(('acabou acabaram acabo acabando esgotou esgotaram esgotado esgotada esgotados esgotadas esgota esgotar '
  + 'tirar tira retirar retira voltou voltaram volta voltar chegou chegaram reabasteci repus repor liberar libera liberou '
  + 'reativar reativa disponivel disponiveis novamente novo de do da dos das o a os as e no na nos nas ja hoje mais '
  + 'site cardapio delivery como marcar marca coloca colocar pode por favor nao tem sem que pra para ai aqui o a um uma '
  + 'deixa deixar ficou fica todo toda todos todas item itens produto').split(' '));

/** "fritas" → "frita", "batatas" → "batata": compara singular com plural. */
const stem = (w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const nameTokens = (text) => plain(text).split(' ').filter((w) => w && !['de', 'do', 'da', 'com', 'e', 'a', 'o'].includes(w)).map(stem);

/**
 * Lê "acabou X" / "voltou X" e acha os itens do cardápio. Nome igual ao falado ganha; senão,
 * todos os itens que têm todas as palavras faladas (a resposta lista quais, para a Sil conferir).
 * Devolve { soldOut, items, heard } ou null (não é comando de cardápio).
 */
function parseStockCommand(text, items) {
  const t = plain(text);
  const back = BACK_WORDS.test(t);
  const out = !back && SOLD_OUT_WORDS.test(t);
  if (!back && !out) return null;
  const words = t.split(' ').filter((w) => w && !FILLER.has(w) && !/^\d+$/.test(w)).map(stem);
  if (!words.length) return null;
  const heard = words.join(' ');
  const exact = items.filter((i) => nameTokens(i.name).join(' ') === heard);
  const found = exact.length ? exact : items.filter((i) => { const n = nameTokens(i.name); return words.every((w) => n.includes(w)); });
  return { soldOut: out, items: found, heard };
}

async function applyStock({ soldOut, items, heard }, setSoldOut) {
  if (!items.length) return `Não achei "${heard}" no cardápio 🤔 Mande o nome como está no site, por exemplo *acabou a batata frita*.`;
  if (items.length > 8) return `"${heard}" combina com ${items.length} itens. Mande o nome mais completo, por exemplo *acabou a batata frita*.`;
  const done = [];
  const failed = [];
  for (const item of items) {
    try { await setSoldOut(item.id, soldOut); done.push(item.name); } catch (error) { failed.push(`${item.name} (${error?.message || 'sem conexão'})`); }
  }
  const lines = [];
  if (done.length) {
    lines.push(soldOut ? `✅ Marquei como *esgotado* no site:` : `✅ De volta no site:`);
    for (const name of done) lines.push(`• ${name}`);
    lines.push('', soldOut ? 'Quando voltar, mande *voltou ' + heard + '* 😊' : 'Os clientes já podem pedir de novo 😊');
  }
  for (const f of failed) lines.push(`⚠️ Não consegui mudar: ${f}`);
  return lines.join('\n');
}

const HELP = 'Oi! Este número é da equipe, então eu só entendo atualização de pedido 😊\n\n'
  + 'Exemplos:\n• *pedido 1 saiu*\n• *pedidos 2 e 3 saíram*\n• *pedido 4 entregue*\n\nPode mandar por áudio também.';
const OWNER_HELP = HELP.replace('Pode mandar', 'Para o cardápio:\n• *acabou a batata frita* (fica esgotada no site)\n• *voltou a batata frita*\n\nPode mandar');

/**
 * @param {object} deps
 * @param {() => Array} deps.orders pedidos de hoje no formato da API (número, status, modo)
 * @param {(orderId: string, status: string, courierId?: string|null) => Promise<object>} deps.setStatus
 * @returns {(input: {text: string, courier: object|null}) => Promise<string>} resposta para quem mandou
 */
function createStaffCommands({ orders, setStatus, activeCouriers = () => [], menuItems = () => [], setSoldOut = null }) {
  return async function handle({ text, courier, owner = false }) {
    // Comando de pedido vem primeiro: "o pedido 8 acabou de sair" tem "acabou", mas não é item
    // esgotado. Só a Sil mexe no cardápio (entregador não esgota item).
    const orderCmd = parseStaffCommand(text);
    if (owner && setSoldOut && !orderCmd) {
      const stock = parseStockCommand(text, menuItems() || []);
      if (stock) return applyStock(stock, setSoldOut);
    }
    const cmd = orderCmd;
    if (!cmd) return owner ? OWNER_HELP : HELP;
    const lines = [];
    for (const number of cmd.numbers) {
      const order = (orders() || []).find((o) => Number(o.number) === number && !['DONE', 'CANCELED'].includes(o.status));
      if (!order) { lines.push(`⚠️ #${number}: não achei esse pedido em andamento`); continue; }
      const pickup = order.mode === 'PICKUP' || order.mode === 'pickup';
      let status;
      if (cmd.action === 'done') status = 'DONE';
      else status = pickup ? 'READY_FOR_PICKUP' : 'OUT_FOR_DELIVERY';
      if (order.status === status) { lines.push(`✔️ #${number} já estava assim`); continue; }
      if (cmd.action === 'out' && !['NEW', 'PREPARING'].includes(order.status)) {
        lines.push(`⚠️ #${number}: já saiu ou está pronto`);
        continue;
      }
      // Quem levou: o entregador que mandou; a Sil mandando, o único entregador ativo (se houver um só)
      const couriers = activeCouriers() || [];
      const courierId = status === 'OUT_FOR_DELIVERY'
        ? (courier?.id || (couriers.length === 1 ? couriers[0].id : null))
        : null;
      try {
        await setStatus(order.id, status, courierId);
        const label = status === 'DONE' ? 'entregue' : status === 'READY_FOR_PICKUP' ? 'pronto para retirada' : 'saiu para entrega';
        lines.push(`✅ #${number} ${label}`);
      } catch (error) {
        lines.push(`⚠️ #${number}: não consegui atualizar (${error?.message || 'sem conexão'})`);
      }
    }
    const changed = lines.some((l) => l.startsWith('✅'));
    return lines.join('\n') + (changed ? '\n\nO cliente já foi avisado 😊' : '');
  };
}

module.exports = { parseStaffCommand, parseStockCommand, createStaffCommands, phoneKey, numberKeys, STAFF_HELP: HELP };

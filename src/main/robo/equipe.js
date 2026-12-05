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
 * "saiu/saíram/saindo/foi/rota" = saiu para entrega (ou pronto, se for retirada);
 * "entregue/entreguei/entregou" = entregue.
 */
function parseStaffCommand(text) {
  const t = ` ${plain(text)} `;
  if (!t.trim()) return null;
  let action = null;
  if (/ (entregue|entregues|entreguei|entregou|entregamos|finalizado|finalizei|concluido) /.test(t)) action = 'done';
  else if (/ (saiu|sairam|saindo|sai|foi|foram|rota|despachado|despachei|pronto|prontos|pronta) /.test(t)) action = 'out';
  if (!action) return null;
  const numbers = [];
  for (const word of t.trim().split(' ')) {
    const n = /^#?\d{1,5}$/.test(word) ? Number(word.replace('#', '')) : NUMBER_WORDS[word];
    if (n && !numbers.includes(n)) numbers.push(n);
  }
  return numbers.length ? { action, numbers } : null;
}

const HELP = 'Oi! Este número é da equipe, então eu só entendo atualização de pedido 😊\n\n'
  + 'Exemplos:\n• *pedido 1 saiu*\n• *pedidos 2 e 3 saíram*\n• *pedido 4 entregue*\n\nPode mandar por áudio também.';

/**
 * @param {object} deps
 * @param {() => Array} deps.orders pedidos de hoje no formato da API (número, status, modo)
 * @param {(orderId: string, status: string, courierId?: string|null) => Promise<object>} deps.setStatus
 * @returns {(input: {text: string, courier: object|null}) => Promise<string>} resposta para quem mandou
 */
function createStaffCommands({ orders, setStatus, activeCouriers = () => [] }) {
  return async function handle({ text, courier }) {
    const cmd = parseStaffCommand(text);
    if (!cmd) return HELP;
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

module.exports = { parseStaffCommand, createStaffCommands, phoneKey, numberKeys, STAFF_HELP: HELP };

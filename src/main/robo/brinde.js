'use strict';

/**
 * ROBÔ: brinde do pedido 100, 200... (só delivery). A escolha é obrigatória: o robô pergunta
 * no WhatsApp ("1 ou 2") e grava a resposta no pedido. Trocar depois só pela loja, no painel.
 */

const norm = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/** Pergunta enviada quando o pedido nasce com brinde e o cliente ainda não escolheu. */
function giftQuestion(order) {
  const { milestone, options } = order.gift;
  const title = order.number === milestone
    ? `🎉 O seu pedido é o de número ${milestone}! Ele ganhou um brinde.`
    : `🎉 O seu pedido #${order.number} ganhou o brinde do pedido ${milestone}!`;
  return `${title}\n\nEscolha um (responda só o número):\n${options.map((o, i) => `*${i + 1}* - ${o}`).join('\n')}`;
}

/**
 * Resposta do cliente → opção escolhida, ou null se não deu para entender.
 * Aceita o número ("1", "opção 2") ou o nome ("os churros", "refri").
 */
function parseGiftChoice(text, options) {
  const t = norm(text);
  if (!t || !options?.length) return null;
  const number = t.match(/^(?:opcao\s*|op\s*|n[ºo°]?\s*)?(\d)\b/);
  if (number) return options[Number(number[1]) - 1] || null;
  const byName = options.filter((o) => norm(o).split(/\s+/).some((w) => w.length >= 4 && t.includes(w.replace(/s$/, ''))));
  if (byName.length === 1) return byName[0];
  // "refri", "refrigerante" → opção que fala de refrigerante
  if (/\brefri/.test(t)) return options.find((o) => /refri/.test(norm(o))) || null;
  return null;
}

module.exports = { giftQuestion, parseGiftChoice };

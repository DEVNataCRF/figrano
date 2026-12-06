'use strict';

/**
 * Aviso de orçamento de buffet novo no celular pessoal de quem atende (Ajustes → Robô).
 * O site do buffet cria o orçamento na API; este app confere a lista a cada minuto e
 * manda um WhatsApp por orçamento, uma vez só (o que já avisou fica guardado no disco).
 */

const { money } = require('./format');

/** Só avisa orçamento recente: ao ligar o aviso pela 1ª vez, não manda os antigos todos. */
const MAX_AGE_MS = 30 * 24 * 3600e3;

function displayPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return d;
}

function eventDay(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'short', day: '2-digit', month: '2-digit' })
    .replace('.', '');
}

/** Orçamentos novos (status NEW) que ainda não foram avisados, do mais antigo ao mais novo. */
function quotesToNotify(quotes, notified, now = Date.now()) {
  const seen = new Set(notified || []);
  return (quotes || [])
    .filter((q) => q && q.id && q.status === 'NEW' && !seen.has(q.id))
    .filter((q) => {
      const created = new Date(q.createdAt || 0).getTime();
      return !created || now - created < MAX_AGE_MS;
    })
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
}

/** Texto do aviso: quem pediu, quando, quantas pessoas, onde, valor estimado e o recado do cliente. */
function quoteAlert(quote, { ownerName = '' } = {}) {
  const name = String(quote.customer?.name || '').trim() || 'Cliente';
  const phone = displayPhone(quote.customer?.phoneWhatsapp);
  const day = eventDay(quote.requestedEventDate);
  const when = [day, quote.requestedEventTime ? `às ${quote.requestedEventTime}` : ''].filter(Boolean).join(' ');
  const guests = Number(quote.guestCount) || 0;
  const pickup = quote.deliveryType === 'PICKUP';
  const place = pickup ? '🏪 Retirada na loja' : `📍 ${String(quote.eventAddressSnapshot || 'Endereço a combinar').trim()}`;
  const items = (quote.items || []).filter((i) => i.nameSnapshot).slice(0, 8)
    .map((i) => `   • ${Number(i.quantity) || 1}x ${i.nameSnapshot}`);
  const more = (quote.items || []).length > items.length ? [`   • e mais ${(quote.items || []).length - items.length} item(ns)`] : [];
  const notes = String(quote.customerNotes || '').trim();
  const owner = String(ownerName || '').trim();
  return [
    `🎉 ${owner ? `${owner}, chegou` : 'Chegou'} um orçamento de buffet: *${quote.protocol || 'novo'}*`,
    '',
    `👤 ${name}${phone ? ` · ${phone}` : ''}`,
    ...(when || guests ? [`📅 ${[when, guests ? `${guests} pessoas` : ''].filter(Boolean).join(' · ')}`] : []),
    place,
    ...(items.length ? ['', '📦 Itens:', ...items, ...more] : []),
    '',
    `💰 Estimativa: ${money(quote.estimatedTotal)}`,
    ...(notes ? ['', `📝 "${notes.slice(0, 400)}"`] : []),
    '',
    'Veja e mande a proposta no painel, em Buffet → Orçamentos.',
  ].join('\n');
}

module.exports = { quotesToNotify, quoteAlert, MAX_AGE_MS };

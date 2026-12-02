// Regras da página do pedido que não dependem da tela: previsão, linha do tempo e
// a lista de pedidos guardada neste aparelho ("Meus pedidos").

const MIN = 60000;
/** Tempo de caminho somado ao preparo na entrega (o mesmo que a página sempre usou). */
export const DELIVERY_TRAVEL_MINUTES = 15;
/** Quantos pedidos ficam em "Meus pedidos" neste aparelho. */
export const MAX_SAVED_ORDERS = 10;

/**
 * Previsão a partir de quando a loja aceitou (ou do pedido, antes disso) + preparo + atraso avisado.
 * Entrega: janela "entre X e Y" (fim do preparo até o caminho). Retirada: "pronto por volta das X".
 * `lateAfter`: passou disso, a página avisa que está demorando.
 */
export function etaOf(order, timing) {
  const start = order?.acceptedAt || order?.createdAt;
  const delivery = order?.mode === 'DELIVERY';
  // `timing`: tempos da loja (etaRanges) ou, no formato antigo, só os minutos de preparo
  const ranges = typeof timing === 'object' && timing ? timing : null;
  const prep = ranges ? 0 : Number(timing) || 0;
  const range = ranges ? ranges[delivery ? 'delivery' : 'pickup'] : prep > 0 ? { min: prep, max: prep + (delivery ? DELIVERY_TRAVEL_MINUTES : 0) } : null;
  if (!range || range.min <= 0 || !start) return null;
  const delay = (Number(order.delayMinutes) || 0) * MIN;
  const from = new Date(start).getTime() + range.min * MIN + delay;
  // Retirada no formato antigo: "pronto por volta das X" (sem janela)
  const to = ranges ? new Date(start).getTime() + Math.max(range.min, range.max) * MIN + delay : from + (delivery ? DELIVERY_TRAVEL_MINUTES * MIN : 0);
  return { kind: delivery ? 'window' : 'ready', from: new Date(from), to: new Date(to), lateAfter: new Date(to + 5 * MIN) };
}

/**
 * Tempos da loja vindos da configuração do delivery: entrega de `prepMinutes` a
 * `deliveryMaxMinutes`; retirada de `pickupMinutes` a `pickupMaxMinutes`. Sem os campos novos,
 * vale o de sempre (preparo até preparo + 15, nos dois).
 */
export function etaRanges(config) {
  const prep = Number(config?.prepMinutes) || 0;
  const pickup = Number(config?.pickupMinutes) || prep;
  const max = (value, min) => Math.max(min, Number(value) || min + DELIVERY_TRAVEL_MINUTES);
  return {
    delivery: { min: prep, max: max(config?.deliveryMaxMinutes, prep) },
    pickup: { min: pickup, max: max(config?.pickupMaxMinutes, pickup) },
  };
}

/** "60–70 min" no topo do site: a da entrega (ou a da retirada, se a loja só faz retirada). */
export function etaFact(store) {
  const range = store?.delivery === false && store?.pickup ? store?.eta?.pickup : store?.eta?.delivery;
  if (!range || range.min <= 0) return null;
  return range.max > range.min ? `${range.min}–${range.max} min` : `${range.min} min`;
}

/** Guarda o pedido no topo da lista do aparelho, sem repetir e sem passar do limite. */
export function rememberOrder(list, entry) {
  if (!entry?.id) return Array.isArray(list) ? list : [];
  const rest = (Array.isArray(list) ? list : []).filter((o) => o?.id && o.id !== entry.id);
  return [entry, ...rest].slice(0, MAX_SAVED_ORDERS);
}

const LABELS = {
  NEW: 'Pedido realizado',
  AWAITING_PIX: 'Pix e comprovante',
  PREPARING: 'Em preparo',
  OUT_FOR_DELIVERY: 'Saiu para entrega',
  READY_FOR_PICKUP: 'Pronto para retirar',
  DONE: 'Entregue',
};

/**
 * Etapas do pedido na ordem em que o cliente vive: realizado → (Pix) → preparo → saída/pronto → entregue.
 * Cada etapa diz se já passou, se é a de agora e a hora (do histórico da API, ou do que já se sabe).
 */
export function timelineOf(order, pixFlow) {
  const delivery = order.mode === 'DELIVERY';
  const order_ = ['NEW', ...(pixFlow ? ['AWAITING_PIX'] : []), 'PREPARING', delivery ? 'OUT_FOR_DELIVERY' : 'READY_FOR_PICKUP', 'DONE'];
  // Com Pix pelo site o pedido nasce esperando o comprovante: "realizado" já passou
  const current = order_.indexOf(order.status);
  const times = new Map();
  if (order.createdAt) times.set('NEW', new Date(order.createdAt));
  if (order.acceptedAt) times.set('PREPARING', new Date(order.acceptedAt));
  for (const h of order.history || []) if (h?.status && h.at && h.status !== 'NEW') times.set(h.status, new Date(h.at));
  return order_.map((status, index) => ({
    status,
    label: status === 'DONE' && !delivery ? 'Retirado' : LABELS[status],
    // Concluído não tem etapa "em andamento": tudo feito
    state: index < current || order.status === 'DONE' ? 'done' : index === current ? 'now' : 'next',
    at: index <= current ? times.get(status) || null : null,
  }));
}

/** Mensagem pronta do botão "Continuar no WhatsApp" (o robô responde com o andamento). */
export const continueText = (number) => `Oi! Acabei de fazer o pedido #${number} pelo site. Pode me avisar por aqui?`;

/** Intervalo normal da consulta do acompanhamento. */
export const TRACK_POLL_MS = 10000;
const TRACK_MAX_POLL_MS = 60000;

/**
 * Próxima consulta do acompanhamento: 10 s normalmente; depois de falhas, espera cada vez mais
 * (20 s, 40 s, até 60 s) para não insistir com a loja fora do ar. Limite de consultas (429): 60 s.
 */
export function nextPollDelay(failures, status = 0) {
  if (status === 429) return TRACK_MAX_POLL_MS;
  if (!failures) return TRACK_POLL_MS;
  return Math.min(TRACK_MAX_POLL_MS, TRACK_POLL_MS * 2 ** Math.min(failures, 6));
}

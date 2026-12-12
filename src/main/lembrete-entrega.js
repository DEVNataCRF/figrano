'use strict';

/**
 * Lembrete do fim do expediente: quando a loja fecha (pelo horário da semana, 23:00 na Sil),
 * avisa se ainda há pedido em "saiu para entrega" ou "pronto para retirar" que ninguém
 * marcou como entregue. Um aviso por noite.
 */

const { isOpen } = require('./robo/format');

const SEM_FECHAR = new Set(['OUT_FOR_DELIVERY', 'READY_FOR_PICKUP']);

/** Pedidos que saíram (ou ficaram prontos) e não foram marcados como entregues/retirados. */
function pedidosSemEntregue(orders) {
  return (orders || []).filter((o) => SEM_FECHAR.has(o.status));
}

/** Texto da notificação, ou null se não há nada pendente. */
function textoLembrete(pendentes) {
  if (!pendentes.length) return null;
  const n = pendentes.length;
  const numeros = pendentes.map((o) => `#${o.number}`).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const lista = numeros.length > 8 ? `${numeros.slice(0, 8).join(', ')} e mais ${numeros.length - 8}` : numeros.join(', ');
  return {
    title: n === 1 ? '1 pedido ainda não foi marcado como entregue' : `${n} pedidos ainda não foram marcados como entregues`,
    body: `${n === 1 ? 'Pedido' : 'Pedidos'} ${lista}. Abra Pedidos e marque como entregue.`,
  };
}

/**
 * Relógio do lembrete: `tick(now)` devolve true no primeiro minuto em que a loja passa de aberta
 * para fechada. Se o PC estava desligado na hora de fechar, não avisa depois.
 */
function criarRelogio(getHours) {
  let antes = null;
  return function tick(now = new Date()) {
    const hours = getHours();
    const aberta = hours ? isOpen(hours, now) : false;
    const fechou = antes === true && !aberta;
    antes = aberta;
    return fechou;
  };
}

module.exports = { pedidosSemEntregue, textoLembrete, criarRelogio };

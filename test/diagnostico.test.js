'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Diagnostico, limpar, areaDe } = require('../src/main/diagnostico');

test('limpar mascara telefone e e-mail e corta texto longo', () => {
  assert.equal(limpar('falhou para (28) 99912-3456 e maria@x.com'), 'falhou para [telefone] e [email]');
  assert.equal(limpar('pedido 1234 ok'), 'pedido 1234 ok');
  assert.equal(limpar('a'.repeat(500)).length, 300);
});

test('área vem do prefixo do console', () => {
  assert.equal(areaDe('[áudio] não transcrito: timeout'), 'áudio');
  assert.equal(areaDe('sem prefixo'), 'app');
});

test('console.error vira erro no relatório e linha no arquivo do dia', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-'));
  const d = new Diagnostico({ dir, versao: '9.9.9' });
  const fake = { log() {}, warn() {}, error() {} };
  d.capturarConsole(fake);
  fake.error('[impressão] Não consegui imprimir na impressora "POS-80"');
  fake.log('[sabores] pedido recebido');
  const { relatorio } = d.relatorio();
  assert.equal(relatorio.erros.length, 1);
  assert.equal(relatorio.erros[0].area, 'impressão');
  const arquivo = fs.readdirSync(dir).find((f) => f.endsWith('.log'));
  const conteudo = fs.readFileSync(path.join(dir, arquivo), 'utf8');
  assert.match(conteudo, /error .*POS-80/);
  assert.match(conteudo, /info .*pedido recebido/);
});

test('relatório completo a cada 5 min, com média e pior tempo; erros vão uma vez só', async () => {
  let agora = 1_000_000;
  const d = new Diagnostico({ dir: null, versao: '1', now: () => agora });
  d.definir('whatsapp', 'ready');
  d.tempo('transcricao', 2000);
  d.tempo('transcricao', 4000);
  d.contar('mensagens');
  d.erro('áudio', 'falhou');
  const r1 = d.relatorio().relatorio;
  assert.deepEqual(r1.tempos.transcricao, { n: 2, mediaMs: 3000, maxMs: 4000 });
  assert.equal(r1.contadores.mensagens, 1);
  assert.equal(r1.status.whatsapp, 'ready');
  agora += 30e3;
  const r2 = d.relatorio().relatorio;
  assert.equal(r2.erros, undefined);
  assert.equal(r2.contadores, undefined);
  assert.equal(r2.status.whatsapp, 'ready');
  agora += 5 * 60e3;
  assert.ok(d.relatorio().relatorio.contadores);
});

test('envio que falhou devolve erros e contadores para o próximo', () => {
  const d = new Diagnostico({ dir: null, versao: '1' });
  d.erro('rede', 'sem internet');
  d.contar('pedidos', 2);
  const { devolver } = d.relatorio();
  devolver();
  const r = d.relatorio().relatorio;
  assert.equal(r.erros.length, 1);
  assert.equal(r.contadores.pedidos, 2);
});

test('medir conta sucesso, falha e tempo', async () => {
  const d = new Diagnostico({ dir: null, versao: '1' });
  await d.medir('impressao', async () => 'ok');
  await assert.rejects(d.medir('impressao', async () => { throw new Error('x'); }));
  const r = d.relatorio().relatorio;
  assert.equal(r.contadores.impressao_ok, 1);
  assert.equal(r.contadores.impressao_falha, 1);
  assert.equal(r.tempos.impressao.n, 2);
});

test('apaga logs com mais de 14 dias', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-'));
  fs.writeFileSync(path.join(dir, 'figrano-2020-01-01.log'), 'velho');
  new Diagnostico({ dir, versao: '1' });
  assert.equal(fs.existsSync(path.join(dir, 'figrano-2020-01-01.log')), false);
});

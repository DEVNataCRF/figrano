'use strict';

// Diagnóstico do app da loja: o que está acontecendo no PC da Sil, para achar erro e gargalo
// sem precisar ir até lá.
//
//  - Arquivo de log por dia em <userData>/logs/figrano-AAAA-MM-DD.log (guarda 14 dias). Tudo o
//    que o app escreve no console vai para lá, com horário.
//  - Relatório que vai junto do sinal de vida para a API (POST /delivery/heartbeat): estado
//    (WhatsApp, transcrição, impressora, versão), erros desde o último envio, contadores e tempos
//    (ex.: quanto demora transcrever um áudio, imprimir, responder o cliente). A API registra no
//    log da Cloudflare e avisa no celular quando algo quebra.
//
// Nada de conteúdo de cliente sai daqui: texto de erro passa pelo `limpar` (telefone e e-mail
// mascarados, tamanho limitado). Mensagens dos clientes não são registradas.
const fs = require('node:fs');
const path = require('node:path');

const KEEP_DAYS = 14;
const MAX_ERRORS = 30;
const FULL_REPORT_MS = 5 * 60e3;

/** Tira telefone, e-mail e texto longo de uma mensagem de erro. */
function limpar(texto, max = 300) {
  return String(texto ?? '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/\+?\(?\d[\d\s().-]{7,}\d/g, (m) => (m.replace(/\D/g, '').length >= 8 ? '[telefone]' : m))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Área do erro pelo prefixo "[área]" que o app já usa no console. */
function areaDe(texto) {
  return /^\[([^\]]{1,30})\]/.exec(String(texto))?.[1] || 'app';
}

const dia = (ms) => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10); // dia em Brasília

class Diagnostico {
  /**
   * @param {object} opts
   * @param {string|null} opts.dir pasta dos logs (null: só em memória, para testes)
   * @param {string} opts.versao versão do app
   * @param {() => number} [opts.now]
   */
  constructor({ dir, versao, now = Date.now }) {
    this.dir = dir;
    this.versao = versao;
    this.now = now;
    this.iniciadoEm = new Date(now()).toISOString();
    this.status = {};
    this.erros = [];
    this.errosDescartados = 0;
    this.contadores = {};
    this.tempos = {};
    this.ultimoRelatorioCompleto = 0;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      this.limparAntigos();
    }
  }

  limparAntigos() {
    const limite = dia(this.now() - KEEP_DAYS * 86400e3);
    for (const nome of fs.readdirSync(this.dir)) {
      const m = /^figrano-(\d{4}-\d{2}-\d{2})\.log$/.exec(nome);
      if (m && m[1] < limite) fs.rmSync(path.join(this.dir, nome), { force: true });
    }
  }

  escrever(nivel, texto) {
    if (!this.dir) return;
    const agora = this.now();
    const linha = `${new Date(agora).toISOString()} ${nivel.padEnd(5)} ${texto}\n`;
    try {
      fs.appendFileSync(path.join(this.dir, `figrano-${dia(agora)}.log`), linha);
    } catch {
      // disco cheio ou pasta sumiu: o app não pode parar por causa do log
    }
  }

  /** Todo console.log/warn/error do processo principal vai também para o arquivo; erros e avisos para o relatório. */
  capturarConsole(con = console) {
    for (const nivel of ['log', 'warn', 'error']) {
      const original = con[nivel].bind(con);
      con[nivel] = (...args) => {
        original(...args);
        const texto = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : safeJson(a))).join(' ');
        this.escrever(nivel === 'log' ? 'info' : nivel, limpar(texto, 2000));
        if (nivel !== 'log') this.erro(areaDe(texto), texto, nivel === 'warn' ? 'aviso' : 'erro');
      };
    }
  }

  erro(area, mensagem, gravidade = 'erro') {
    if (this.erros.length >= MAX_ERRORS) {
      this.errosDescartados += 1;
      return;
    }
    this.erros.push({ em: new Date(this.now()).toISOString(), area: limpar(area, 30), gravidade, mensagem: limpar(mensagem) });
  }

  definir(chave, valor) {
    this.status[chave] = valor;
  }

  contar(nome, n = 1) {
    this.contadores[nome] = (this.contadores[nome] || 0) + n;
  }

  /** Tempo de uma operação (ms): o relatório traz quantas, média e a pior. */
  tempo(nome, ms) {
    const t = (this.tempos[nome] ||= { n: 0, soma: 0, max: 0 });
    t.n += 1;
    t.soma += ms;
    t.max = Math.max(t.max, ms);
  }

  /** Mede uma promessa: conta sucesso/falha e o tempo. */
  async medir(nome, fn) {
    const inicio = this.now();
    try {
      const r = await fn();
      this.contar(`${nome}_ok`);
      return r;
    } catch (error) {
      this.contar(`${nome}_falha`);
      throw error;
    } finally {
      this.tempo(nome, this.now() - inicio);
    }
  }

  /**
   * Relatório para o sinal de vida. O estado vai sempre; erros assim que houver; contadores e
   * tempos a cada 5 min. `devolver()` põe tudo de volta se o envio falhar.
   */
  relatorio() {
    const agora = this.now();
    const completo = agora - this.ultimoRelatorioCompleto >= FULL_REPORT_MS;
    const r = { versao: this.versao, iniciadoEm: this.iniciadoEm, status: { ...this.status } };
    const erros = this.erros;
    const descartados = this.errosDescartados;
    if (erros.length) r.erros = erros;
    if (descartados) r.errosDescartados = descartados;
    this.erros = [];
    this.errosDescartados = 0;
    let contadores = null;
    let tempos = null;
    if (completo) {
      contadores = this.contadores;
      tempos = this.tempos;
      r.periodoMin = this.ultimoRelatorioCompleto ? Math.round((agora - this.ultimoRelatorioCompleto) / 60e3) : null;
      r.contadores = contadores;
      r.tempos = Object.fromEntries(Object.entries(tempos).map(([k, t]) => [k, { n: t.n, mediaMs: Math.round(t.soma / t.n), maxMs: Math.round(t.max) }]));
      this.contadores = {};
      this.tempos = {};
      this.ultimoRelatorioCompleto = agora;
    }
    const devolver = () => {
      this.erros = [...erros, ...this.erros].slice(0, MAX_ERRORS);
      this.errosDescartados += descartados;
      if (completo) {
        for (const [k, v] of Object.entries(contadores)) this.contar(k, v);
        for (const [k, t] of Object.entries(tempos)) {
          const atual = (this.tempos[k] ||= { n: 0, soma: 0, max: 0 });
          atual.n += t.n;
          atual.soma += t.soma;
          atual.max = Math.max(atual.max, t.max);
        }
        this.ultimoRelatorioCompleto = 0;
      }
    };
    return { relatorio: r, devolver };
  }
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

module.exports = { Diagnostico, limpar, areaDe };

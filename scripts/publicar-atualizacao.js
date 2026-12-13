'use strict';

// Publica a versão nova do app da loja no canal de atualização (bucket sabores-media, endereço
// https://media.saboresdasil.com.br/atualizacoes/figrano). O app instalado confere a cada 4 h,
// baixa sozinho e instala quando for fechado (ou na hora, pelo menu da bandeja).
//
//   1. suba a versão no package.json ("version": "0.1.1")
//   2. npm run release      (testes + instalador + esta publicação)
//
// Depois de no ar, apaga do canal os instaladores além das 2 últimas versões (a anterior fica:
// é dela que os PCs baixam só a diferença). A lista do que existe fica em versoes.json no canal,
// porque o wrangler não lista o bucket.
//
// Ordem importa: o instalador e o .blockmap sobem antes; o latest.yml (que anuncia a versão)
// por último, sem cache, para nenhum PC ver a versão nova antes de o arquivo existir.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const BUCKET = 'sabores-media';
const PREFIXO = 'atualizacoes/figrano';
const URL_BASE = pkg.build.publish[0].url;
const dist = path.join(root, 'dist');
const wrangler = path.join(path.dirname(require.resolve('wrangler/package.json', { paths: [path.resolve(root, '../apps/api-worker')] })), 'bin', 'wrangler.js');

function comparar(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

const MANTER = 2;

/** Do que já está no canal + a versão nova: o que fica (as MANTER mais novas) e o que sai. */
function limparVersoes(publicadas, versao, manter = MANTER) {
  const todas = [...new Set([...(Array.isArray(publicadas) ? publicadas : []), versao])].sort(comparar);
  const fica = todas.slice(-manter);
  if (!fica.includes(versao)) fica.splice(0, 1, versao);
  return { manter: fica.sort(comparar), apagar: todas.filter((v) => !fica.includes(v)) };
}

async function main() {
  const versao = pkg.version;
  const latest = fs.readFileSync(path.join(dist, 'latest.yml'), 'utf8');
  if (!latest.includes(`version: ${versao}`)) throw new Error(`dist/latest.yml não é da versão ${versao}. Rode npm run dist antes.`);
  const instalador = /path: (.+\.exe)/.exec(latest)?.[1];
  const arquivos = [instalador, `${instalador}.blockmap`];
  for (const f of arquivos) if (!fs.existsSync(path.join(dist, f))) throw new Error(`Falta dist/${f}`);

  // Não volta versão: o canal só anda para frente
  const atual = await fetch(`${URL_BASE}/latest.yml`, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  const publicada = /version: (\S+)/.exec(atual)?.[1];
  if (publicada && comparar(versao, publicada) < 0) throw new Error(`O canal já tem a ${publicada}; esta é a ${versao}. Suba a versão no package.json.`);

  const r2 = (...args) => execFileSync(process.execPath, [wrangler, 'r2', 'object', ...args, '--remote'], { cwd: path.resolve(root, '../apps/api-worker'), stdio: 'pipe' });
  const put = (arquivo, tipo, cache, origem = path.join(dist, arquivo)) => {
    r2('put', `${BUCKET}/${PREFIXO}/${arquivo}`, '--file', origem, '--content-type', tipo, '--cache-control', cache);
    console.log(`  enviado: ${arquivo}`);
  };
  console.log(`Publicando a versão ${versao} (antes: ${publicada || 'nenhuma'})...`);
  put(instalador, 'application/octet-stream', 'public, max-age=31536000, immutable');
  put(`${instalador}.blockmap`, 'application/octet-stream', 'public, max-age=31536000, immutable');
  put('latest.yml', 'text/yaml; charset=utf-8', 'no-cache, max-age=0');

  // Confere pelo endereço público, como o app vê
  const visto = await fetch(`${URL_BASE}/latest.yml?t=${Date.now()}`).then((r) => r.text());
  if (!visto.includes(`version: ${versao}`)) throw new Error('O latest.yml público ainda não mostra a versão nova (cache?).');
  const head = await fetch(`${URL_BASE}/${encodeURIComponent(instalador)}`, { method: 'HEAD' });
  const tamanho = fs.statSync(path.join(dist, instalador)).size;
  if (!head.ok || Number(head.headers.get('content-length')) !== tamanho) throw new Error(`Instalador público com problema (${head.status}).`);
  console.log(`✓ Versão ${versao} no ar em ${URL_BASE} (${(tamanho / 1e6).toFixed(1)} MB). Os PCs instalam em até 4 h.`);

  // Limpeza: só depois de a versão nova estar conferida. Falha aqui não desfaz a publicação.
  try {
    const lista = await fetch(`${URL_BASE}/versoes.json?t=${Date.now()}`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    const { manter, apagar } = limparVersoes(lista, versao);
    for (const v of apagar) {
      for (const f of [`SaboresDaSil-Setup-${v}.exe`, `SaboresDaSil-Setup-${v}.exe.blockmap`]) {
        try { r2('delete', `${BUCKET}/${PREFIXO}/${f}`); console.log(`  apagado: ${f}`); } catch { console.warn(`  (não apaguei ${f}: talvez já não exista)`); }
      }
    }
    const tmp = path.join(dist, 'versoes.json');
    fs.writeFileSync(tmp, JSON.stringify(manter));
    put('versoes.json', 'application/json', 'no-cache, max-age=0', tmp);
    console.log(`✓ Canal com as versões ${manter.join(' e ')}${apagar.length ? ` (apagadas: ${apagar.join(', ')})` : ''}.`);
  } catch (error) {
    console.warn(`⚠ Versão publicada, mas a limpeza das antigas falhou: ${error.message}`);
  }
}

module.exports = { limparVersoes };

if (require.main === module) {
  main().catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  });
}

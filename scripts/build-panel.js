'use strict';

// Compila o painel do Sabores (apps/desktop) e copia para Figrano/panel, que vai embutido
// no instalador. PANEL_API_URL define o servidor padrão (ex.: https://api.saboresdasil.com.br/api/v1).
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const desktop = path.join(root, 'apps', 'desktop');
const target = path.resolve(__dirname, '..', 'panel');

const env = { ...process.env };
// Sem PANEL_API_URL, o painel usa o mesmo servidor do robô deste PC (scripts/figrano-alvo.mjs):
// painel e robô nunca ficam em servidores diferentes
function robotApiUrl() {
  try {
    const file = path.join(process.env.APPDATA || '', 'figrano', 'figrano-dados.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).settings?.platform?.apiUrl || '';
  } catch {
    return '';
  }
}
// --producao: instalador do PC da loja (sempre a API de produção, não importa este PC)
const apiUrl = process.argv.includes('--producao') ? require('../src/main/producao').PRODUCTION.apiUrl : process.env.PANEL_API_URL || robotApiUrl();
if (apiUrl) env.VITE_API_BASE_URL = apiUrl;
console.log(`Painel compilado para o servidor: ${apiUrl || '(padrão: este PC)'}`);
execSync('corepack pnpm build', { cwd: desktop, stdio: 'inherit', env });

fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(path.join(desktop, 'dist'), target, { recursive: true });
console.log(`Painel copiado para ${target}`);

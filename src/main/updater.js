'use strict';

const CHECK_INTERVAL_MS = 4 * 60 * 60e3;

/**
 * Atualização automática pelo canal da loja (https://media.saboresdasil.com.br/atualizacoes/figrano,
 * publicado por scripts/publicar-atualizacao.js). A versão nova é baixada em segundo plano e
 * instalada quando o app fecha, ou na hora pelo menu da bandeja. Cada passo vai para o log do dia
 * e o estado para o diagnóstico (a API vê qual versão cada PC está rodando).
 * @param {{onReady: (version: string) => void, onStatus?: (status: string) => void}} hooks
 * @returns {{install: () => void}}
 */
function startUpdater({ onReady, onStatus = () => {} }) {
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => console.log('[atualização] conferindo se há versão nova'));
  autoUpdater.on('update-not-available', (info) => {
    console.log(`[atualização] em dia (canal: ${info?.version})`);
    onStatus('em dia');
  });
  autoUpdater.on('update-available', (info) => {
    console.log(`[atualização] versão ${info?.version} encontrada, baixando`);
    onStatus(`baixando ${info?.version}`);
  });
  autoUpdater.on('update-downloaded', (info) => {
    console.log(`[atualização] versão ${info.version} baixada; instala ao fechar o app`);
    onStatus(`pronta ${info.version}`);
    onReady(info.version);
  });
  autoUpdater.on('error', (error) => {
    console.warn('[atualização]', error?.message || error);
    onStatus('erro');
  });

  const check = () => autoUpdater.checkForUpdates().catch((error) => console.warn('[atualização]', error?.message || error));
  check();
  setInterval(check, CHECK_INTERVAL_MS).unref();

  return { install: () => autoUpdater.quitAndInstall(true, true) };
}

module.exports = { startUpdater };

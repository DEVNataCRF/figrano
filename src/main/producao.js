'use strict';

// Endereços de produção da Sabores da Sil. O app INSTALADO (PC da loja) nasce apontando para
// eles; rodando pelo código (PC de desenvolvimento) vale o que scripts/figrano-alvo.mjs gravou.
const PRODUCTION = {
  apiUrl: 'https://api.saboresdasil.com.br/api/v1',
  siteUrl: 'https://pedidos.saboresdasil.com.br',
  buffetUrl: 'https://saboresdasil.com.br',
};
const LOCAL_API = 'http://127.0.0.1:3333/api/v1';

/** No app instalado, troca os endereços locais de fábrica pelos de produção (uma vez). */
function applyProductionDefaults(store, { packaged }) {
  if (!packaged) return false;
  const platform = store.settings.platform;
  if (platform.apiUrl && platform.apiUrl !== LOCAL_API) return false;
  store.updateSettings('platform', { ...PRODUCTION });
  return true;
}

module.exports = { PRODUCTION, applyProductionDefaults };

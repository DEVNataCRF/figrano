'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Store } = require('../src/main/store');
const { PRODUCTION, applyProductionDefaults } = require('../src/main/producao');

test('app instalado nasce na API de produção', () => {
  const store = new Store(null);
  assert.equal(applyProductionDefaults(store, { packaged: true }), true);
  assert.equal(store.settings.platform.apiUrl, PRODUCTION.apiUrl);
  assert.equal(store.settings.platform.siteUrl, 'https://pedidos.saboresdasil.com.br');
});

test('rodando pelo código não mexe no servidor escolhido', () => {
  const store = new Store(null);
  assert.equal(applyProductionDefaults(store, { packaged: false }), false);
  assert.equal(store.settings.platform.apiUrl, 'http://127.0.0.1:3333/api/v1');
});

test('servidor escolhido à mão no app instalado é respeitado', () => {
  const store = new Store(null);
  store.updateSettings('platform', { apiUrl: 'https://outro.exemplo/api/v1' });
  assert.equal(applyProductionDefaults(store, { packaged: true }), false);
  assert.equal(store.settings.platform.apiUrl, 'https://outro.exemplo/api/v1');
});

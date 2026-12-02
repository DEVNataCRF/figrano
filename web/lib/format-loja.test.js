import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCnpj, mapsLink } from './format.js';

test('CNPJ formatado para o rodapé', () => {
  assert.equal(formatCnpj('17764305000172'), '17.764.305/0001-72');
  assert.equal(formatCnpj('17.764.305/0001-72'), '17.764.305/0001-72');
  assert.equal(formatCnpj(null), '');
});

test('link do Maps para retirada', () => {
  const link = mapsLink('Sebastião Barreto de Carvalho, 157 - Vila Nova, Guaçuí/ES');
  assert.ok(link.startsWith('https://www.google.com/maps/search/?api=1&query='));
  assert.equal(new URL(link).searchParams.get('query'), 'Sebastião Barreto de Carvalho, 157 - Vila Nova, Guaçuí/ES, Brasil');
  assert.equal(mapsLink('  '), '');
});

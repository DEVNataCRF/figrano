'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { limparVersoes } = require('../scripts/publicar-atualizacao');

test('limpeza do canal: guarda as duas últimas e apaga o resto', () => {
  assert.deepEqual(limparVersoes(['0.1.30', '0.1.31'], '0.1.32'), { manter: ['0.1.31', '0.1.32'], apagar: ['0.1.30'] });
});

test('limpeza do canal: ordena por versão (0.1.9 < 0.1.10), sem repetir', () => {
  assert.deepEqual(limparVersoes(['0.1.10', '0.1.9', '0.1.10'], '0.1.11'), { manter: ['0.1.10', '0.1.11'], apagar: ['0.1.9'] });
});

test('limpeza do canal: sem lista ainda, não apaga nada', () => {
  assert.deepEqual(limparVersoes([], '0.1.32'), { manter: ['0.1.32'], apagar: [] });
  assert.deepEqual(limparVersoes(null, '0.1.32'), { manter: ['0.1.32'], apagar: [] });
});

test('limpeza do canal: nunca apaga a versão que está sendo publicada', () => {
  assert.deepEqual(limparVersoes(['0.1.40', '0.1.41'], '0.1.41'), { manter: ['0.1.40', '0.1.41'], apagar: [] });
});

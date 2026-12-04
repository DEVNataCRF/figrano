'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { rasterFromBgra, isThermalPrinter } = require('../src/main/escpos');

test('térmicas comuns vão direto em ESC/POS; PDF e jato de tinta pelo driver', () => {
  for (const n of ['POS 80', 'POS-80', 'POS-80C', 'POS58 Printer', 'EPSON TM-T20', 'ELGIN i9', 'Impressora térmica']) assert.ok(isThermalPrinter(n), n);
  for (const n of ['Microsoft Print to PDF', 'HP DeskJet 2700', 'OneNote', '']) assert.ok(!isThermalPrinter(n), n);
});

test('imagem vira GS v 0 com 1 bit por ponto, avanço e corte no fim', () => {
  const w = 16, h = 2;
  const bgra = Buffer.alloc(w * h * 4, 255); // branco opaco
  for (const x of [0, 9]) { const i = x * 4; bgra[i] = bgra[i + 1] = bgra[i + 2] = 0; } // 2 pontos pretos na 1ª linha
  const raw = rasterFromBgra(bgra, w, h);
  assert.deepStrictEqual([...raw.slice(0, 2)], [0x1b, 0x40]);
  assert.deepStrictEqual([...raw.slice(2, 10)], [0x1d, 0x76, 0x30, 0x00, 2, 0, 2, 0]);
  assert.deepStrictEqual([...raw.slice(10, 14)], [0x80, 0x40, 0x00, 0x00]);
  assert.deepStrictEqual([...raw.slice(-6)], [0x1b, 0x64, 0x04, 0x1d, 0x56, 0x01]);
});

test('imagem alta sai em faixas (buffer pequeno das térmicas)', () => {
  const w = 8, h = 300;
  const raw = rasterFromBgra(Buffer.alloc(w * h * 4, 255), w, h);
  let bandas = 0;
  for (let i = 0; i < raw.length - 3; i++) if (raw[i] === 0x1d && raw[i + 1] === 0x76 && raw[i + 2] === 0x30) bandas++;
  assert.strictEqual(bandas, 3);
});

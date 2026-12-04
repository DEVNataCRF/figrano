'use strict';

// Gera build/icon.png (512 px) a partir do desenho em código, para o instalador.
const fs = require('node:fs');
const path = require('node:path');
const { iconPng } = require('../src/main/icon');

const dir = path.join(__dirname, '..', 'build');
fs.mkdirSync(dir, { recursive: true });
const marca = path.join(__dirname, '..', 'src', 'main', 'marca-loja.png');
if (fs.existsSync(marca)) fs.copyFileSync(marca, path.join(dir, 'icon.png'));
else fs.writeFileSync(path.join(dir, 'icon.png'), iconPng(512));
console.log('build/icon.png gerado');

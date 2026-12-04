'use strict';
/**
 * Impressão direta na térmica (ESC/POS), sem passar pelo "tamanho de página" do driver.
 *
 * Muitos drivers de POS-80/58 (ex.: "POS-80 11.2.0.0") não aceitam o tamanho de papel
 * personalizado que o Chromium pede e soltam só um pedaço de papel em branco. Aqui a comanda
 * (o mesmo HTML da pré-visualização) vira imagem preto e branco e vai crua para a impressora,
 * como fazem os sistemas de delivery: GS v 0 (imagem em faixas) + avanço + corte.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

/** Pontos por milímetro das térmicas comuns (203 dpi). */
const DOTS_PER_MM = 8;
/** Faixa de linhas por comando de imagem: algumas impressoras têm buffer pequeno. */
const BAND_ROWS = 128;

/**
 * Converte um bitmap BGRA (como o NativeImage.toBitmap() do Electron no Windows) em bytes ESC/POS.
 * Pixel escuro (luminância < limiar) vira ponto preto. A largura em pontos é arredondada para
 * múltiplo de 8 (cada byte leva 8 pontos).
 */
function rasterFromBgra(bgra, width, height, { threshold = 160, feedLines = 4, cut = true } = {}) {
  const bytesPerRow = Math.ceil(width / 8);
  const parts = [Buffer.from([0x1b, 0x40])]; // ESC @: reinicia a impressora
  for (let top = 0; top < height; top += BAND_ROWS) {
    const rows = Math.min(BAND_ROWS, height - top);
    const band = Buffer.alloc(bytesPerRow * rows);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < width; x++) {
        const i = ((top + y) * width + x) * 4;
        const alpha = bgra[i + 3];
        // Fundo transparente conta como branco
        const lum = alpha < 128 ? 255 : 0.114 * bgra[i] + 0.587 * bgra[i + 1] + 0.299 * bgra[i + 2];
        if (lum < threshold) band[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    // GS v 0 m xL xH yL yH dados
    parts.push(Buffer.from([0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, rows & 0xff, rows >> 8]), band);
  }
  parts.push(Buffer.from([0x1b, 0x64, feedLines])); // ESC d n: avança para a lâmina
  if (cut) parts.push(Buffer.from([0x1d, 0x56, 0x01])); // GS V 1: corte parcial
  return Buffer.concat(parts);
}

/** Térmica conhecida pelo nome no Windows: imprime direto em ESC/POS. Outras (PDF, jato de tinta) vão pelo driver. */
function isThermalPrinter(name) {
  return /\bpos[\s_-]?(58|80)|t[ée]rmic|thermal|receipt|epson tm|tm-t\d|elgin|bematech|daruma|xprinter|goldensky|gprinter|sweda|tanca|control ?id|knup|jetway/i.test(String(name || ''));
}

/** Script que manda bytes crus para a fila do Windows (datatype RAW, sem o driver desenhar nada). */
const RAW_SCRIPT = String.raw`
param([string]$Printer, [string]$Arquivo)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool OpenPrinter(string name, out IntPtr h, IntPtr d);
  [DllImport("winspool.drv", SetLastError = true)] public static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] public static extern int StartDocPrinter(IntPtr h, int level, DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)] public static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] public static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] public static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] public static extern bool WritePrinter(IntPtr h, byte[] buf, int count, out int written);
  public static void Send(string printer, byte[] data) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("OpenPrinter falhou: " + Marshal.GetLastWin32Error());
    try {
      DOCINFO di = new DOCINFO(); di.pDocName = "Comanda"; di.pDataType = "RAW";
      if (StartDocPrinter(h, 1, di) == 0) throw new Exception("StartDocPrinter falhou: " + Marshal.GetLastWin32Error());
      try {
        StartPagePrinter(h);
        int written;
        if (!WritePrinter(h, data, data.Length, out written) || written != data.Length) throw new Exception("WritePrinter falhou: " + Marshal.GetLastWin32Error());
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@
[RawPrint]::Send($Printer, [System.IO.File]::ReadAllBytes($Arquivo))
`;

/** Envia bytes crus para a impressora do Windows. */
async function sendRaw(printerName, data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comanda-'));
  const script = path.join(dir, 'raw.ps1');
  const file = path.join(dir, 'comanda.bin');
  fs.writeFileSync(script, '﻿' + RAW_SCRIPT, 'utf8');
  fs.writeFileSync(file, data);
  try {
    await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Printer', printerName, '-Arquivo', file],
        { windowsHide: true, timeout: 30000 },
        (err, _out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split('\n')[0])) : resolve()));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { DOTS_PER_MM, rasterFromBgra, isThermalPrinter, sendRaw };

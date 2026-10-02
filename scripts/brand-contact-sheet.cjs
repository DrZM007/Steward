/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Renders every built brand asset onto one review sheet, light and dark, at
 * true size, with the favicon tiers magnified pixel for pixel.
 *
 *   node scripts/build-brand.cjs && node scripts/brand-contact-sheet.cjs
 *
 * Writes .impeccable/review/contact-sheet.html and screenshots it to
 * .impeccable/review/desktop.png. Look at the PNG before calling a brand
 * change done: every check on text or metadata about an image says nothing
 * about the pixels.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('./brand-lib.cjs');
const { edgeScreenshot, removeWork } = require('./edge-shot.cjs');

const OUT = path.join(lib.ROOT, '.impeccable', 'review');
const W = 1440;
const H = 3480;

const d = (file) => `../../brand/dist/${file}`;
const img = (file, w, h, extra = '') =>
  `<figure${extra}><img src="${d(file)}" width="${w}" height="${h}" alt=""><figcaption>${file}</figcaption></figure>`;

function panel(theme, body) {
  return `<div class="panel ${theme}">${body}</div>`;
}

function sheet() {
  const both = (fn) => panel('light', fn('light')) + panel('dark', fn('dark'));
  return `<!doctype html><html><head><meta charset="utf-8"><title>Steward brand contact sheet</title><style>
  *{box-sizing:border-box}
  html,body{margin:0;background:#C9D3CB;font:13px/1.4 system-ui,"Segoe UI",sans-serif;color:#15211B}
  main{width:${W}px;padding:28px 40px}
  h2{margin:26px 0 10px;font-size:15px;font-weight:600}
  .row{display:flex;gap:20px}
  .panel{flex:1;border-radius:6px;padding:20px;display:flex;flex-wrap:wrap;align-items:flex-end;gap:22px}
  .light{background:#EAF1EA}.dark{background:#0F1F18;color:#EAF1EA}
  .print{background:#FFFFFF}
  figure{margin:0;display:flex;flex-direction:column;gap:6px;align-items:flex-start}
  figcaption{font:11px ui-monospace,Consolas,monospace;opacity:.7}
  .px img{image-rendering:pixelated}
  .ios img{border-radius:22.5%}
  .safe{position:relative}
  .safe::after{content:"";position:absolute;left:25.6px;top:25.6px;width:204.8px;height:204.8px;border:2px dashed #DC2626;border-radius:50%}
  .circle img{border-radius:50%}
  .white{background:#fff;padding:8px;border-radius:4px}
  .tile{width:640px;height:120px;border-radius:4px}
  </style></head><body><main>
  <h1 style="font-size:18px;margin:0">Steward brand starter pack: contact sheet (Ledger Card direction)</h1>

  <h2>Lockups</h2>
  <div class="row">${both((t) => [
    img(`logo.horizontal.${t}.svg`, 534, 120),
    img(`logo.stacked.${t}.svg`, 290, 162),
    img(`logo.wordmark.${t}.svg`, 290, 75),
    img(`logo.with-customer.${t}.svg`, 630, 84),
  ].join(''))}</div>

  <h2>Symbol tiers at true size (PNG), and the favicon tier magnified 8x</h2>
  <div class="row">${both((t) => [
    img(`symbol.full.${t}.svg`, 256, 256),
    img(`symbol.full.${t}.128x128.png`, 128, 128),
    img(`symbol.mid.${t}.96x96.png`, 96, 96),
    img(`symbol.mid.${t}.64x64.png`, 64, 64),
    img(`symbol.mid.${t}.48x48.png`, 48, 48),
    img(`symbol.micro.${t}.32x32.png`, 32, 32),
    img(`symbol.micro.${t}.16x16.png`, 16, 16),
    img(`symbol.micro.${t}.16x16.png`, 128, 128, ' class="px"'),
  ].join(''))}</div>

  <h2>Seal, app icons (iOS mask, maskable safe zone, circle mask), mask icon</h2>
  <div class="row">${panel('light', [
    img('seal.zm.light.256x256.png', 128, 128),
    img('seal.zm.light.svg', 48, 48),
    img('icon.apple-touch.light.180x180.png', 180, 180, ' class="ios"'),
    img('icon.maskable.light.512x512.png', 256, 256, ' class="safe"'),
    img('icon.maskable.light.512x512.png', 128, 128, ' class="circle"'),
    `<figure class="white"><img src="${d('icon.mask.mono.svg')}" width="64" height="64" alt=""><figcaption>icon.mask.mono.svg</figcaption></figure>`,
  ].join(''))}${panel('dark', [
    img('seal.zm.dark.256x256.png', 128, 128),
    img('seal.zm.dark.svg', 48, 48),
    img('symbol.full.dark.192x192.png', 192, 192),
  ].join(''))}</div>

  <h2>Empty states (one set: one ground, one baseline)</h2>
  ${['light', 'dark'].map((t) => `<div class="row" style="margin-bottom:16px">${panel(t, [
    'no-stock', 'no-movements', 'nothing-expiring', 'refused',
  ].map((n) => img(`empty.${n}.${t}.svg`, 300, 200)).join(''))}</div>`).join('')}

  <h2>Social card, ledger pattern</h2>
  <div class="row">${panel('light', img('og.card.light.1200x630.png', 720, 378))}${panel('light', [
    `<figure><div class="tile" style="background:url(${d('pattern.ledger.light.svg')})"></div><figcaption>pattern.ledger.light.svg</figcaption></figure>`,
    `<figure><div class="tile" style="background:url(${d('pattern.ledger.dark.svg')})"></div><figcaption>pattern.ledger.dark.svg</figcaption></figure>`,
  ].join(''))}</div>

  <h2>PDF header (A4 width), on print white</h2>
  <div class="row"><div class="panel print">${img('pdf.header.light.svg', 1320, 189)}</div></div>
  </main></body></html>`;
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const html = path.join(OUT, 'contact-sheet.html');
  fs.writeFileSync(html, sheet());
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'steward-sheet-')));
  try {
    fs.writeFileSync(path.join(OUT, 'desktop.png'), edgeScreenshot(html, W, H, work, { transparent: false }));
  } finally {
    removeWork(work);
  }
  console.log(`contact sheet: ${path.relative(lib.ROOT, path.join(OUT, 'desktop.png'))}`);
}

main();

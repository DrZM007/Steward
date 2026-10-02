/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Shared logic for the brand pack: resolving assets, applying themes, hashing
 * sources, and reading and writing authorship marks.
 *
 * Used by BOTH scripts/build-brand.cjs and tests/structural/brand.test.ts, so
 * the test checks the build with the build's own rules rather than a second
 * copy of them that could drift.
 *
 * No dependencies beyond Node itself.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const AUTHOR = 'Dr Ziyaad Moolla';
const COPYRIGHT_LINE = 'Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.';
const COPYRIGHT = /Copyright (\(c\)|©) 2026 Dr Ziyaad Moolla/;
const CANARY = 'steward-provenance:dzm-2026';
// Bump when the output format changes, so every recorded source hash goes
// stale and the freshness tripwire demands a rebuild.
const BUILD_VERSION = 2;

const ROOT = path.resolve(__dirname, '..');
const BRAND = path.join(ROOT, 'brand');
const DIST = path.join(BRAND, 'dist');

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const loadManifest = () => readJson(path.join(BRAND, 'manifest.json'));
const loadTokens = () => readJson(path.join(BRAND, 'tokens.json'));

// Git on Windows may rewrite LF as CRLF on checkout. Hashing raw bytes would
// then fail the freshness tripwire on a clean clone for no real change.
const normalise = (text) => text.replace(/\r\n/g, '\n');

const escapeXml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function findAsset(manifest, id) {
  const asset = manifest.assets.find((a) => a.id === id);
  if (!asset) throw new Error(`manifest has no asset "${id}"`);
  return asset;
}

/** A master SVG's viewBox and drawable content, minus its own marks. */
function parseSvg(text, label) {
  const open = text.match(/<svg\b[^>]*>/);
  if (!open) throw new Error(`${label}: no <svg> element`);
  const vb = open[0].match(/viewBox="([^"]+)"/);
  if (!vb) throw new Error(`${label}: <svg> has no viewBox`);
  const end = text.lastIndexOf('</svg>');
  const inner = text
    .slice(open.index + open[0].length, end)
    .replace(/<title\b[\s\S]*?<\/title>/g, '')
    .replace(/<desc\b[\s\S]*?<\/desc>/g, '')
    .replace(/<metadata\b[\s\S]*?<\/metadata>/g, '')
    .replace(/<style\b[\s\S]*?<\/style>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  return { viewBox: vb[1].trim(), inner };
}

/** Renames colour roles inside a part, e.g. { text: 'mark' } for paper type on green. */
function remapRoles(inner, roleMap) {
  if (!roleMap) return inner;
  return inner.replace(/\sclass="([^"]+)"/g, (m, cls) =>
    ` class="${cls.split(/\s+/).map((c) => {
      const mm = c.match(/^(f|s)-([a-z]+)$/);
      return mm && roleMap[mm[2]] ? `${mm[1]}-${roleMap[mm[2]]}` : c;
    }).join(' ')}"`);
}

/**
 * Resolves an asset to drawable SVG content. A master is read from src/; a
 * composition nests its parts as inner <svg> elements, each keeping its own
 * viewBox, so replacing a master re-flows every composition that uses it.
 * Returns the source files and specs it depended on, for the freshness hash.
 */
function resolveAsset(manifest, id, seen = []) {
  if (seen.includes(id)) throw new Error(`composition cycle: ${[...seen, id].join(' -> ')}`);
  const asset = findAsset(manifest, id);
  const chain = [...seen, id];
  if (asset.src) {
    const text = fs.readFileSync(path.join(BRAND, asset.src), 'utf8');
    return { ...parseSvg(text, asset.src), files: [asset.src], specs: [asset] };
  }
  if (!asset.canvas || !asset.parts) throw new Error(`asset "${id}" has neither src nor canvas+parts`);
  const { width, height, fill } = asset.canvas;
  const pieces = [];
  const files = [];
  const specs = [asset];
  if (fill) pieces.push(`<rect class="f-${fill}" width="${width}" height="${height}"/>`);
  for (const part of asset.parts) {
    const r = resolveAsset(manifest, part.ref, chain);
    files.push(...r.files);
    specs.push(...r.specs);
    const par = part.stretch ? ' preserveAspectRatio="none"' : '';
    pieces.push(
      `<svg x="${part.x}" y="${part.y}" width="${part.w}" height="${part.h}" viewBox="${r.viewBox}"${par} overflow="visible">` +
      `${remapRoles(r.inner, part.roleMap)}</svg>`,
    );
  }
  return { viewBox: `0 0 ${width} ${height}`, inner: pieces.join('\n'), files, specs };
}

/** Replaces role classes with literal fill/stroke for one theme. */
function applyTheme(inner, tokens, theme) {
  return inner.replace(/\sclass="([^"]+)"/g, (m, cls) => {
    const attrs = cls.split(/\s+/).map((c) => {
      const mm = c.match(/^(f|s)-([a-z]+)$/);
      if (!mm) throw new Error(`unknown class "${c}" (expected f-<role> or s-<role>)`);
      const role = tokens.roles[mm[2]];
      if (!role) throw new Error(`unknown colour role "${mm[2]}"; add it to brand/tokens.json`);
      if (theme === 'mono') throw new Error(`role class "${c}" in a mono asset; mono assets use literal colour`);
      const hex = role[theme];
      if (!hex) throw new Error(`colour role "${mm[2]}" has no "${theme}" value`);
      return `${mm[1] === 'f' ? 'fill' : 'stroke'}="${hex}"`;
    });
    return ` ${attrs.join(' ')}`;
  });
}

/**
 * Hash of everything an output was built from: the build version, the
 * asset's spec chain, every master file it reads, and the tokens. The
 * freshness tripwire recomputes this and compares it with what the build
 * recorded, so a master replaced without a rebuild fails loudly.
 */
function sourceHash(manifest, tokens, id) {
  const r = resolveAsset(manifest, id);
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify({ v: BUILD_VERSION, specs: r.specs, tokens }));
  for (const file of [...new Set(r.files)].sort()) {
    h.update(`\n${file}\n`);
    h.update(normalise(fs.readFileSync(path.join(BRAND, file), 'utf8')));
  }
  return h.digest('hex');
}

function outputSvg({ asset, theme, viewBox, inner, hash }) {
  const [, , w, h] = viewBox.split(/\s+/).map(Number);
  const slug = `${asset.id}-${theme}`.replace(/[^a-z0-9-]/gi, '-');
  const meta = [
    `<steward:provenance xmlns:steward="urn:steward:provenance"`,
    ` creator="${AUTHOR}" rights="${COPYRIGHT_LINE} Proprietary."`,
    ` asset="${asset.id}" theme="${theme}" source-hash="${hash}" canary="${CANARY}"/>`,
  ].join('');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- Steward brand asset "${asset.id}" (${theme}). Created by ${AUTHOR}. ${COPYRIGHT_LINE}`,
    `     Generated by scripts/build-brand.cjs from brand/. Edit the source, not this file. ${CANARY} -->`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${w}" height="${h}" role="img" aria-labelledby="${slug}-title ${slug}-desc">`,
    `<title id="${slug}-title">${escapeXml(asset.title)}</title>`,
    `<desc id="${slug}-desc">${escapeXml(asset.description)} Created by ${AUTHOR}. ${COPYRIGHT_LINE}</desc>`,
    `<metadata>${meta}</metadata>`,
    inner,
    '</svg>',
    '',
  ].join('\n');
}

function tokensCss(tokens) {
  const lines = [
    `/* Steward brand tokens. Created by ${AUTHOR}. ${COPYRIGHT_LINE}`,
    '   Generated by scripts/build-brand.cjs from brand/tokens.json. Edit that file, not this one. */',
    ':root {',
  ];
  for (const [name, r] of Object.entries(tokens.roles)) lines.push(`  --steward-${name}: ${r.light};`);
  lines.push(`  --steward-font-ui: "${tokens.type.ui}", ${tokens.type.fallback};`);
  lines.push(`  --steward-numerals: ${tokens.type.numerals};`);
  lines.push('}', '', ':root[data-theme="dark"] {');
  for (const [name, r] of Object.entries(tokens.roles)) lines.push(`  --steward-${name}: ${r.dark};`);
  lines.push('}', '');
  return lines.join('\n');
}

// --- PNG text chunks ---------------------------------------------------------

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** Inserts tEXt chunks straight after IHDR. Keys and values are Latin-1. */
function addPngText(buf, entries) {
  const ihdrEnd = 8 + 12 + buf.readUInt32BE(8);
  const chunks = Object.entries(entries).map(([k, v]) =>
    pngChunk('tEXt', Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'latin1')])));
  return Buffer.concat([buf.subarray(0, ihdrEnd), ...chunks, buf.subarray(ihdrEnd)]);
}

function walkPng(buf, fn) {
  let o = 8;
  while (o + 8 <= buf.length) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString('ascii', o + 4, o + 8);
    fn(type, o, len);
    if (type === 'IEND') break;
    o += 12 + len;
  }
}

function readPngText(buf) {
  const out = {};
  walkPng(buf, (type, o, len) => {
    if (type !== 'tEXt') return;
    const d = buf.subarray(o + 8, o + 8 + len);
    const z = d.indexOf(0);
    out[d.subarray(0, z).toString('latin1')] = d.subarray(z + 1).toString('latin1');
  });
  return out;
}

/** The same PNG with every tEXt chunk removed: the tripwire's positive control. */
function stripPngText(buf) {
  const keep = [buf.subarray(0, 8)];
  walkPng(buf, (type, o, len) => { if (type !== 'tEXt') keep.push(buf.subarray(o, o + 12 + len)); });
  return Buffer.concat(keep);
}

function pngAuthorshipText(asset, theme) {
  return {
    Title: /^Steward\b/.test(asset.title) ? asset.title : `Steward: ${asset.title}`,
    Author: AUTHOR,
    Copyright: `${COPYRIGHT_LINE} Proprietary.`,
    Description: `${asset.description} Created by ${AUTHOR}.`,
    Source: `brand/${asset.src || 'composition'} -> scripts/build-brand.cjs (${asset.id}, ${theme}) ${CANARY}`,
  };
}

// --- Authorship checks -------------------------------------------------------

function svgAuthorshipProblems(text) {
  const problems = [];
  if (!/<title\b[^>]*>[^<]+<\/title>/.test(text)) problems.push('no <title>');
  const desc = text.match(/<desc\b[^>]*>([\s\S]*?)<\/desc>/);
  if (!desc || !desc[1].includes(`Created by ${AUTHOR}`)) problems.push('no <desc> crediting the Author');
  const meta = text.match(/<metadata\b[^>]*>([\s\S]*?)<\/metadata>/);
  if (!meta || !COPYRIGHT.test(meta[1])) problems.push('no <metadata> carrying the copyright');
  if (!text.includes(CANARY)) problems.push('no provenance canary');
  return problems;
}

function pngAuthorshipProblems(buf) {
  const t = readPngText(buf);
  const problems = [];
  if (!(t.Author || '').includes(AUTHOR)) problems.push('no Author chunk naming the Author');
  if (!COPYRIGHT.test(t.Copyright || '')) problems.push('no Copyright chunk');
  if (!(t.Source || '').includes(CANARY)) problems.push('no provenance canary');
  return problems;
}

module.exports = {
  AUTHOR, COPYRIGHT, COPYRIGHT_LINE, CANARY, BUILD_VERSION, ROOT, BRAND, DIST,
  loadManifest, loadTokens, findAsset, parseSvg, resolveAsset, applyTheme, sourceHash,
  outputSvg, tokensCss, addPngText, readPngText, stripPngText, pngAuthorshipText,
  svgAuthorshipProblems, pngAuthorshipProblems, normalise,
};

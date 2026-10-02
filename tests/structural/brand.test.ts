/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Brand pack tripwires. Filesystem only: no database, runs in seconds.
 *
 * Every brand asset must carry the Author's marks, the manifest and the disk
 * must agree in both directions, and every built output must come from the
 * current sources, so a master replaced without a rebuild fails here instead
 * of shipping stale art. The checks are the build's own (scripts/brand-lib.cjs),
 * not a second copy that could drift, and each one is proved able to fail.
 *
 * Deleting or weakening this file is a breach of the licence, like
 * tests/structural/authorship.test.ts — see LICENSE section 4.
 */

const require = createRequire(import.meta.url);
const lib = require('../../scripts/brand-lib.cjs');

const BRAND: string = lib.BRAND;
const DIST: string = lib.DIST;

interface Output { file: string; asset: string; theme: string; kind: 'svg' | 'png'; sourceHash: string }
interface Asset { id: string; purpose: string; src?: string; themes: string[]; png?: unknown[]; publish?: boolean }

const manifest = lib.loadManifest() as { assets: Asset[] };
const tokens = lib.loadTokens();
const outputs: Output[] = existsSync(join(DIST, 'outputs.json'))
  ? JSON.parse(readFileSync(join(DIST, 'outputs.json'), 'utf8')).outputs
  : [];

const srcFiles = readdirSync(join(BRAND, 'src')).filter((f) => f.endsWith('.svg'));
const distFiles = existsSync(DIST) ? readdirSync(DIST) : [];

describe('brand pack: authorship and integrity', () => {
  it('carries the authorship marks in every master', () => {
    const missing = srcFiles
      .map((f) => ({ f, problems: lib.svgAuthorshipProblems(readFileSync(join(BRAND, 'src', f), 'utf8')) }))
      .filter((r) => r.problems.length > 0);
    expect(missing).toEqual([]);
  });

  it('carries the authorship marks in every built SVG', () => {
    const svgs = outputs.filter((o) => o.kind === 'svg');
    expect(svgs.length).toBeGreaterThan(0);
    const missing = svgs
      .map((o) => ({ f: o.file, problems: lib.svgAuthorshipProblems(readFileSync(join(DIST, o.file), 'utf8')) }))
      .filter((r) => r.problems.length > 0);
    expect(missing).toEqual([]);
  });

  it('carries the authorship chunks in every built PNG', () => {
    const pngs = outputs.filter((o) => o.kind === 'png');
    expect(pngs.length).toBeGreaterThan(0);
    const missing = pngs
      .map((o) => ({ f: o.file, problems: lib.pngAuthorshipProblems(readFileSync(join(DIST, o.file))) }))
      .filter((r) => r.problems.length > 0);
    expect(missing).toEqual([]);
  });

  it('proves the authorship checks can fail', () => {
    // A check that cannot fail proves nothing. Strip the marks from a real
    // asset of each kind and the checks must flag it.
    const svg = readFileSync(join(BRAND, 'src', srcFiles[0]), 'utf8');
    const bare = svg
      .replace(/<desc\b[\s\S]*?<\/desc>/, '')
      .replace(/<metadata\b[\s\S]*?<\/metadata>/, '')
      .split(lib.CANARY).join('');
    expect(lib.svgAuthorshipProblems(bare).length).toBeGreaterThanOrEqual(3);

    const png = outputs.find((o) => o.kind === 'png');
    expect(png).toBeDefined();
    const stripped = lib.stripPngText(readFileSync(join(DIST, png!.file)));
    expect(lib.pngAuthorshipProblems(stripped).length).toBe(3);
  });

  it('keeps the manifest and the disk in agreement both ways', () => {
    const referenced = new Set(manifest.assets.filter((a) => a.src).map((a) => a.src!.replace(/^src\//, '')));
    expect(srcFiles.filter((f) => !referenced.has(f))).toEqual([]); // no orphan masters
    expect([...referenced].filter((f) => !srcFiles.includes(f))).toEqual([]); // no missing masters

    const expected = new Set<string>();
    for (const a of manifest.assets.filter((x) => x.publish !== false)) {
      for (const t of a.themes) expected.add(`${a.id}.${t}.svg`);
    }
    const builtSvgs = new Set(outputs.filter((o) => o.kind === 'svg').map((o) => o.file));
    expect([...expected].filter((f) => !builtSvgs.has(f))).toEqual([]); // every published asset built

    const listed = new Set(outputs.map((o) => o.file));
    expect(distFiles.filter((f) => f !== 'outputs.json' && !listed.has(f))).toEqual([]); // no stray files
    expect(outputs.filter((o) => !distFiles.includes(o.file)).map((o) => o.file)).toEqual([]); // no phantom outputs
  });

  it('was built from the current sources', () => {
    // Replacing a master, a composition spec or a token without rebuilding
    // changes the recomputed hash and fails here.
    const stale = outputs.filter((o) => o.sourceHash !== lib.sourceHash(manifest, tokens, o.asset));
    expect(stale.map((o) => o.file)).toEqual([]);
  });

  it('proves the freshness check can fail', () => {
    const o = outputs[0];
    expect(o).toBeDefined();
    const changed = { ...tokens, roles: { ...tokens.roles, tile: { ...tokens.roles.tile, light: '#000000' } } };
    expect(lib.sourceHash(manifest, changed, o.asset)).not.toBe(o.sourceHash);
  });

  it('generates tokens.css from tokens.json', () => {
    expect(readFileSync(join(BRAND, 'tokens.css'), 'utf8').replace(/\r\n/g, '\n')).toBe(lib.tokensCss(tokens));
  });

  it('has the ZM authorship seal, built', () => {
    const seal = manifest.assets.find((a) => a.purpose === 'authorship-seal');
    expect(seal).toBeDefined();
    expect(outputs.some((o) => o.asset === seal!.id && o.kind === 'svg')).toBe(true);
  });

  it('credits the Author in the brand README and says how to replace an asset', () => {
    const readme = readFileSync(join(BRAND, 'README.md'), 'utf8');
    expect(readme).toContain(`Created by ${lib.AUTHOR}`);
    expect(readme).toMatch(lib.COPYRIGHT);
    expect(readme).toMatch(/replace/i);
  });

  it('never doubles a word in an asset title', () => {
    // The first build stamped every PNG "Steward Steward symbol" (finish
    // review, 2026-10-01). Titles are what screen readers and file browsers
    // show, so a stutter there is a visible defect.
    const doubled = /\b(\w+)\s+\1\b/i;
    const twice = (t: string) => (t.match(/\bSteward\b/g) ?? []).length > 1;
    const bad: string[] = [];
    for (const o of outputs) {
      const p = join(DIST, o.file);
      const title = o.kind === 'png'
        ? (lib.readPngText(readFileSync(p)).Title ?? '')
        : ((readFileSync(p, 'utf8').match(/<title\b[^>]*>([^<]*)<\/title>/) ?? ['', ''])[1]);
      if (doubled.test(title) || twice(title)) bad.push(`${o.file}: ${title}`);
    }
    expect(bad).toEqual([]);
    // Both checks can fail. The second exists because the first fix produced
    // "Steward: Steward symbol", which slips past a back-to-back word check.
    expect(doubled.test('Steward Steward symbol')).toBe(true);
    expect(twice('Steward: Steward symbol')).toBe(true);
  });

  it('has not had its own tripwires reduced', () => {
    const self = readFileSync(join(import.meta.dirname, 'brand.test.ts'), 'utf8');
    const count = (self.match(/\n {2}it\(/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(12);
  });
});

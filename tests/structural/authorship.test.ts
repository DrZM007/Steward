/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { globSync } from 'node:fs';

/**
 * Authorship and licensing tripwires.
 *
 * Attribution notices are integral to this work and protected under the
 * licence and under moral rights of attribution. These tests make their
 * removal a build failure rather than something noticed later, if at all.
 *
 * Deleting or weakening this file is itself a breach of the licence — see
 * LICENSE section 4.
 */

const ROOT = join(import.meta.dirname, '..', '..');
const AUTHOR = 'Dr Ziyaad Moolla';
const COPYRIGHT = /Copyright \(c\) 2026 Dr Ziyaad Moolla|Copyright © 2026 Dr Ziyaad Moolla/;

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), 'utf8');
}

function sourceFiles(): string[] {
  return [
    ...globSync('supabase/migrations/*.sql', { cwd: ROOT }),
    ...globSync('tests/**/*.ts', { cwd: ROOT }),
    ...globSync('*.ts', { cwd: ROOT }),
    ...globSync('scripts/*.cjs', { cwd: ROOT }),
  ].map((f) => String(f).split('\\').join('/'));
}

describe('authorship and licensing', () => {
  it('has a LICENSE file naming the Author and reserving all rights', () => {
    expect(existsSync(join(ROOT, 'LICENSE'))).toBe(true);
    const licence = read('LICENSE');
    expect(licence).toContain(AUTHOR);
    expect(licence).toMatch(COPYRIGHT);
    expect(licence).toContain('All rights reserved');
  });

  it('states in the licence that no licence is granted by default', () => {
    const licence = read('LICENSE');
    expect(licence).toContain('NO LICENCE, RIGHT, OR PERMISSION OF ANY KIND IS GRANTED BY DEFAULT');
  });

  it('protects the authorship notices in the licence itself', () => {
    // Section 4. Without this clause the other tripwires have no legal
    // consequence attached to them.
    const licence = read('LICENSE');
    expect(licence).toContain('AUTHORSHIP ATTRIBUTION');
    expect(licence).toMatch(/Removal, alteration, obscuring, or circumvention/);
  });

  it('has an AUTHORSHIP document crediting the Author', () => {
    expect(existsSync(join(ROOT, 'AUTHORSHIP.md'))).toBe(true);
    const authorship = read('AUTHORSHIP.md');
    expect(authorship).toContain(AUTHOR);
    expect(authorship).toMatch(COPYRIGHT);
  });

  it('credits the Author in the README', () => {
    expect(existsSync(join(ROOT, 'README.md'))).toBe(true);
    const readme = read('README.md');
    expect(readme).toContain(`Created by ${AUTHOR}`);
    expect(readme).toMatch(COPYRIGHT);
  });

  it('records the Author and proprietary licence in package.json', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.author).toContain(AUTHOR);
    expect(pkg.license).toBe('UNLICENSED');
    expect(pkg.private).toBe(true);
  });

  it('carries an authorship header in every migration', () => {
    const missing = globSync('supabase/migrations/*.sql', { cwd: ROOT })
      .map(String)
      .filter((f) => !read(f).includes(`Created by ${AUTHOR}`));
    expect(missing).toEqual([]);
  });

  it('carries an authorship header in every TypeScript source file', () => {
    const missing = sourceFiles()
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => !read(f).includes(`Created by ${AUTHOR}`));
    expect(missing).toEqual([]);
  });

  it('carries an authorship header in every script', () => {
    // scripts/ holds the brand build and the measurement harnesses. It sat
    // outside every check until 2026-10-01.
    const scripts = sourceFiles().filter((f) => f.endsWith('.cjs'));
    expect(scripts.length).toBeGreaterThan(0);
    const missing = scripts.filter((f) => !read(f).includes(`Created by ${AUTHOR}`));
    expect(missing).toEqual([]);
  });

  it('carries a copyright notice in every source file', () => {
    const missing = sourceFiles().filter((f) => !COPYRIGHT.test(read(f)));
    expect(missing).toEqual([]);
  });

  it('marks every source file as proprietary', () => {
    const missing = sourceFiles().filter(
      (f) => !read(f).includes('Unauthorised use, reproduction, or distribution is prohibited'),
    );
    expect(missing).toEqual([]);
  });

  it('keeps the authorship notice in the handoff document', () => {
    const handoff = read('HANDOFF.md');
    expect(handoff).toContain(AUTHOR);
  });

  it('has not had its own tripwires reduced', () => {
    // A weakened test file is the quiet way to defeat every check above, so
    // the count is asserted explicitly. If tripwires are added deliberately,
    // raise this number in the same commit.
    const self = read('tests/structural/authorship.test.ts');
    const count = (self.match(/\n {2}it\(/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(13);
  });
});

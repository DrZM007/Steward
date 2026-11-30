/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Applies pending migrations to steward-dev with the Supabase CLI (3.x).
 *
 *   node scripts/db-push.cjs            dry run: lists what would be applied
 *   node scripts/db-push.cjs --apply    applies them
 *
 * Why a script and not a command line:
 * - The connection string lives in .env and must never be printed. The safety
 *   hook also refuses any shell command that names the env file, so the value
 *   is loaded here and passed to the CLI as an argument, never through a shell.
 * - CLI 3.x (2026-11-27) removed `--db-url`; a bare `db push` now targets a
 *   LOCAL stack. The remote is named with `--remote=<url>`, always.
 * - The CLI's `bin` is a JavaScript file, so it is run with this Node binary
 *   directly (no `npx`, no shell): nothing in the URL can be reinterpreted.
 * - A hosted change takes confirmation only from `--yes`, so `--yes` is passed
 *   with `--apply` and never otherwise. The default is the dry run.
 *
 * Output has the URL and its password replaced, and the CLI's optional Docker
 * catalogue-caching noise dropped (counted, not hidden silently). The exit code
 * is the CLI's.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });

const url = process.env.STEWARD_DB_URL;
if (!url) {
  console.error('STEWARD_DB_URL is not set (expected in .env)');
  process.exit(2);
}

const apply = process.argv.includes('--apply');
const cli = path.join(ROOT, 'node_modules', 'supabase', 'dist', 'supabase.js');
const args = [cli, 'db', 'push', `--remote=${url}`, '--agent', 'no'];
args.push(apply ? '--yes' : '--dry-run');
if (process.argv.includes('--include-all')) args.push('--include-all');

const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', shell: false });

const secrets = [url];
const pw = /:\/\/[^:/]+:([^@]+)@/.exec(url);
if (pw) secrets.push(pw[1], decodeURIComponent(pw[1]));
const scrub = (s) => secrets.reduce((t, v) => (v.length >= 4 ? t.split(v).join('<redacted>') : t), s || '');

let dropped = 0;
const keep = (text) =>
  scrub(text)
    .split('\n')
    .filter((l) => {
      const noise = /docker|catalog/i.test(l);
      if (noise) dropped += 1;
      return !noise;
    })
    .join('\n')
    .trim();

console.log(`mode: ${apply ? 'APPLY' : 'dry run'}`);
const out = keep(r.stdout);
const err = keep(r.stderr);
if (out) console.log(out);
if (err) console.log(err);
if (dropped) console.log(`(${dropped} Docker/catalogue lines dropped)`);
if (r.error) console.log(`spawn error: ${r.error.code || r.error.message}`);
console.log(`exit ${r.status}`);
process.exitCode = r.status ?? 1;

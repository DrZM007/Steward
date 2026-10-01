/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Keeps steward-dev out of the free tier's idle pause.
 *
 * Supabase pauses a free project after roughly seven days without activity.
 * A paused project fails in a way that does NOT look like a pause: the pooler
 * answers `tenant/user ... not found`, which reads as a credentials fault and
 * has already cost one debugging session. Cheaper to never pause.
 *
 * This is a WORKAROUND, not the fix. The fix is the Pro upgrade, which also
 * brings daily backups and is already a go-live prerequisite. Delete this
 * script and its scheduled task the day that happens.
 *
 * Runs one trivial read. It writes nothing, so it cannot corrupt state or
 * leave rows behind, and a read is enough to count as activity.
 *
 * Appends one line per run to scripts/keepalive.log — without a log there is
 * no way to tell "the task ran and succeeded" from "the task never fired",
 * and those need different fixes.
 */

const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
require(path.join(root, 'node_modules', 'dotenv')).config({
  path: path.join(root, '.env'),
  quiet: true,
});
const { Client } = require(path.join(root, 'node_modules', 'pg'));

const logFile = path.join(__dirname, 'keepalive.log');
const stamp = () => new Date().toISOString();
const log = (line) => {
  const text = `${stamp()} ${line}\n`;
  fs.appendFileSync(logFile, text);
  process.stdout.write(text);
};

(async () => {
  const connectionString = process.env.STEWARD_DB_URL;
  if (!connectionString) {
    log('FAIL no STEWARD_DB_URL in .env');
    process.exit(1);
  }

  // One retry: a project that paused since the last run needs a moment after
  // the first connection wakes it, and a single failure would otherwise be
  // reported as a fault when it is really a cold start.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 30000 });
    try {
      await client.connect();
      const { rows } = await client.query(
        'select count(*)::int as n from supabase_migrations.schema_migrations',
      );
      await client.end();
      log(`OK migrations=${rows[0].n} attempt=${attempt}`);
      process.exit(0);
    } catch (error) {
      try { await client.end(); } catch { /* already closed */ }
      if (attempt === 2) {
        log(`FAIL ${error.message}`);
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, 45000));
    }
  }
})();

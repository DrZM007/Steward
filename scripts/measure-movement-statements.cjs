/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Counts the SQL statements one record_movement executes, per movement shape.
 *
 * Written for D3 (docs/superpowers/plans/2026-09-08-d3-d4-movement-round-trips.md),
 * which needs a before/after statement count that does not depend on table
 * volume. Timings on steward-dev are degenerate (near-empty tables), so this
 * deliberately measures COUNT, not latency.
 *
 * Method, and the two traps it avoids:
 *
 * 1. pg_stat_statements on this project runs with track = 'top', which records
 *    the outer `select public.record_movement(...)` and NOTHING inside it — the
 *    very statements D3 is about. `set local pg_stat_statements.track = 'all'`
 *    is permitted to postgres here (probed 2026-10-01) and scopes nested
 *    tracking to this one transaction.
 *
 * 2. pg_stat_statements_reset() is cluster-wide: it would wipe the statistics
 *    the Supabase dashboard reads. So this never resets. It snapshots the
 *    counters before and after each measured call and diffs them, keyed on
 *    (userid, queryid), restricted to toplevel = false.
 *
 * Other sessions run with track = 'top', so they add no nested entries. The
 * idle control below proves that rather than assuming it: two snapshots with
 * nothing between them must diff to zero. The positive control proves the
 * instrument can see inside the function at all: every measured call must show
 * the stock_movements INSERT, or the run is reported BLIND and fails. A count
 * of zero from a blind instrument is the most reassuring wrong answer there is.
 *
 * Everything runs inside one transaction that always rolls back. Nothing
 * persists — no organisation, no movement, no audit row.
 *
 * Usage (from the repo root):  node scripts/measure-movement-statements.cjs [out.json]
 */

const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');

const root = path.resolve(__dirname, '..');
require(path.join(root, 'node_modules', 'dotenv')).config({
  path: path.join(root, '.env'),
  quiet: true,
});
const { Client } = require(path.join(root, 'node_modules', 'pg'));

const PERMISSIONS = [
  'receive_stock', 'issue_stock', 'transfer_within_site',
  'transfer_between_sites', 'adjust_stock', 'manage_item_catalogue',
  'manage_locations',
];

// Tables whose reads D3 is about, plus memberships, which is what every
// current_org_id() call reads.
const TABLE_PATTERNS = {
  locations: /\bpublic\.locations\b/i,
  batches: /\bpublic\.batches\b/i,
  memberships: /\bpublic\.memberships\b/i,
  role_assignments: /\bpublic\.role_assignments\b/i,
  reason_codes: /\bpublic\.reason_codes\b/i,
  stock_movements: /\bpublic\.stock_movements\b/i,
  stock_holdings: /\bpublic\.stock_holdings\b/i,
};

const LEDGER_INSERT = /insert\s+into\s+public\.stock_movements/i;

async function snapshot(client) {
  const { rows } = await client.query(
    `select userid::text || ':' || queryid::text as key, calls::bigint as calls, query
     from pg_stat_statements
     where toplevel = false
       and dbid = (select oid from pg_database where datname = current_database())`,
  );
  const map = new Map();
  for (const r of rows) map.set(r.key, { calls: Number(r.calls), query: r.query });
  return map;
}

function diff(before, after) {
  const out = [];
  for (const [key, a] of after) {
    const delta = a.calls - (before.get(key)?.calls ?? 0);
    if (delta > 0) out.push({ calls: delta, query: a.query.replace(/\s+/g, ' ').trim() });
  }
  return out.sort((x, y) => y.calls - x.calls);
}

function summarise(rows) {
  const total = rows.reduce((n, r) => n + r.calls, 0);
  const byTable = {};
  for (const [name, re] of Object.entries(TABLE_PATTERNS)) {
    byTable[name] = rows.filter((r) => re.test(r.query)).reduce((n, r) => n + r.calls, 0);
  }
  return { total, byTable };
}

async function asUser(client, userId, fn) {
  await client.query('set local role authenticated');
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: 'authenticated' }),
  ]);
  try {
    return await fn();
  } finally {
    await client.query('set local role postgres');
  }
}

async function measure(client, userId, label, sql, params) {
  const before = await snapshot(client);
  await asUser(client, userId, () => client.query(sql, params));
  const after = await snapshot(client);
  const rows = diff(before, after);
  const sawInsert = rows.some((r) => LEDGER_INSERT.test(r.query));
  return { label, sawInsert, ...summarise(rows), statements: rows };
}

(async () => {
  const connectionString = process.env.STEWARD_DB_URL;
  if (!connectionString) throw new Error('STEWARD_DB_URL is not set in .env');

  const client = new Client({ connectionString, connectionTimeoutMillis: 30000 });
  await client.connect();
  let exitCode = 0;

  try {
    await client.query('begin');
    await client.query(`set local pg_stat_statements.track = 'all'`);
    const { rows: tr } = await client.query('show pg_stat_statements.track');
    if (tr[0]['pg_stat_statements.track'] !== 'all') {
      throw new Error('could not enable nested tracking; the measurement would be blind');
    }

    // --- Fixture, as the owner, the same way the test suite seeds. ---------
    const orgId = randomUUID();
    const userId = randomUUID();
    await client.query(`insert into public.organisations (id,name) values ($1,'Measure')`, [orgId]);
    await client.query(
      `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
      [orgId, userId],
    );
    const role = await client.query(
      `insert into public.roles (org_id,name,permissions)
       values ($1,'Measure',$2::public.permission_key[]) returning id`,
      [orgId, PERMISSIONS],
    );
    await client.query(
      `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
      [orgId, userId, role.rows[0].id],
    );

    const ids = await asUser(client, userId, async () => {
      const one = async (sql, params) => (await client.query(sql, params)).rows[0].id;
      const unit = await one(`select public.create_unit_of_measure('U-MEAS','Unit') as id`);
      const itemQ = await one(
        `select public.create_item('MEAS-Q','Quantity item',null,null,$1,'quantity') as id`, [unit]);
      const itemB = await one(
        `select public.create_item('MEAS-B','Batch item',null,null,$1,'batch') as id`, [unit]);
      const siteA = await one(
        `select public.create_location(null,'site','Measure A','Africa/Johannesburg') as id`);
      const siteB = await one(
        `select public.create_location(null,'site','Measure B','Africa/Johannesburg') as id`);
      const dept = await one(
        `select public.create_location($1,'department','Measure Lab',null) as id`, [siteA]);
      const batch = await one(
        `select public.create_batch($1,'LOT-MEAS','2099-01-31',null) as id`, [itemB]);
      return { itemQ, itemB, siteA, siteB, dept, batch };
    });

    // in_transit is a root with no parent and no timezone; no client function
    // creates one, so the suite inserts it as the owner too.
    const transit = await client.query(
      `insert into public.locations (org_id,parent_id,kind,name,path)
       values ($1,null,'in_transit','In transit',
               replace(gen_random_uuid()::text,'-','_')::ltree)
       returning id`,
      [orgId],
    );
    ids.transit = transit.rows[0].id;

    // Stock to move, received before any measurement starts.
    await asUser(client, userId, async () => {
      await client.query(
        `select public.record_movement($1,null,$2,100,'receipt','purchase',null,null,$3)`,
        [ids.itemQ, ids.siteA, randomUUID()]);
      await client.query(
        `select public.record_movement($1,null,$2,100,'receipt','purchase',$3,null,$4)`,
        [ids.itemB, ids.dept, ids.batch, randomUUID()]);
    });

    // --- Idle control: nothing between two snapshots must diff to zero. ---
    const idleBefore = await snapshot(client);
    const idleAfter = await snapshot(client);
    const idle = summarise(diff(idleBefore, idleAfter));
    if (idle.total !== 0) {
      throw new Error(`idle control failed: ${idle.total} nested statements appeared from elsewhere`);
    }

    // --- The four shapes. ---------------------------------------------------
    const cases = [
      ['receipt, quantity item, into a site',
        `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`,
        [ids.itemQ, ids.siteA, randomUUID()]],
      ['issue, batch item, from a department (expiry check, site timezone)',
        `select public.record_movement($1,$2,null,2,'issue','used',$3,null,$4)`,
        [ids.itemB, ids.dept, ids.batch, randomUUID()]],
      ['transfer_out, site A to site B (site_of twice, cross-site key)',
        `select public.record_movement($1,$2,$3,1,'transfer_out','transfer',null,null,$4)`,
        [ids.itemQ, ids.siteA, ids.siteB, randomUUID()]],
      ['transfer_out, site A to in_transit (null-site fallback)',
        `select public.record_movement($1,$2,$3,1,'transfer_out','transfer',null,null,$4)`,
        [ids.itemQ, ids.siteA, ids.transit, randomUUID()]],
    ];

    const results = [];
    for (const [label, sql, params] of cases) {
      results.push(await measure(client, userId, label, sql, params));
    }

    // --- Report. --------------------------------------------------------------
    const tables = Object.keys(TABLE_PATTERNS);
    console.log('Idle control: 0 nested statements between empty snapshots (pass)\n');
    console.log(['shape', 'total', ...tables, 'ledger insert seen'].join(' | '));
    for (const r of results) {
      console.log([r.label, r.total, ...tables.map((t) => r.byTable[t]), r.sawInsert ? 'yes' : 'NO'].join(' | '));
    }

    for (const r of results) {
      console.log(`\n## ${r.label} — ${r.total} statements`);
      for (const s of r.statements) console.log(`${String(s.calls).padStart(3)}  ${s.query.slice(0, 160)}`);
    }

    const blind = results.filter((r) => !r.sawInsert);
    if (blind.length > 0) {
      console.log(`\nBLIND: no ledger insert seen for ${blind.map((r) => r.label).join('; ')}. Numbers above are meaningless.`);
      exitCode = 2;
    }

    const out = process.argv[2];
    if (out) {
      fs.writeFileSync(out, JSON.stringify({
        measuredAt: new Date().toISOString(),
        idleControl: idle,
        results,
      }, null, 2));
      console.log(`\nWritten: ${out}`);
    }
  } catch (error) {
    console.error(`FAIL ${error.message}`);
    exitCode = 1;
  } finally {
    try { await client.query('rollback'); } catch { /* connection already gone */ }
    await client.end();
  }
  process.exit(exitCode);
})();

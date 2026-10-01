/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Measures public.select_batches_fefo at seeded volume, for D6
 * (docs/superpowers/plans/2026-10-01-d6-bound-fefo.md).
 *
 * Unlike the D3 statement count, D6 is a question about volume, and volume can
 * be seeded honestly: everything here runs in one transaction that always
 * rolls back. ANALYZE runs inside that transaction so the planner sees the
 * seeded rows (its statistics roll back with everything else), which is what
 * makes plan choice meaningful rather than degenerate.
 *
 * Reports, per request size:
 *   - the function's own server-side time (EXPLAIN ANALYZE's Function Scan
 *     node), three runs, so the first-run cache effect is visible;
 *   - the plan shape and time of the inner queries, in their CURRENT form and
 *     in the BOUNDED form the plan proposes, plus the bounded form again with
 *     the candidate FEFO-order index created inside the transaction.
 *
 * Holdings and batches are seeded as the owner with generate_series. The
 * ledger is not written: select_batches_fefo reads only holdings and batches,
 * and the transaction never commits.
 *
 * Usage (from the repo root):  node scripts/measure-fefo.cjs <N batches> [out.json]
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

const BOUND = 200;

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

/** Walks an EXPLAIN JSON plan and collects node types and sort methods. */
function shape(plan) {
  const nodes = [];
  const walk = (p) => {
    let label = p['Node Type'];
    if (p['Index Name']) label += ` [${p['Index Name']}]`;
    if (p['Sort Method']) label += ` (${p['Sort Method']}${p['Sort Space Type'] === 'Disk' ? ', disk' : ''})`;
    nodes.push(label);
    for (const c of p.Plans ?? []) walk(c);
  };
  walk(plan);
  return nodes.join(' > ');
}

async function explain(client, sql) {
  const { rows } = await client.query(`explain (analyze, buffers, format json) ${sql}`);
  const top = rows[0]['QUERY PLAN'][0];
  return {
    ms: Number(top['Execution Time'].toFixed(1)),
    sharedHit: top.Plan['Shared Hit Blocks'],
    sharedRead: top.Plan['Shared Read Blocks'],
    tempWritten: top.Plan['Temp Written Blocks'],
    shape: shape(top.Plan),
  };
}

(async () => {
  const n = Number(process.argv[2]);
  if (!Number.isInteger(n) || n < 1) throw new Error('usage: measure-fefo.cjs <N batches> [out.json]');

  const client = new Client({
    connectionString: process.env.STEWARD_DB_URL,
    connectionTimeoutMillis: 30000,
  });
  await client.connect();
  let exitCode = 0;

  try {
    await client.query('begin');
    await client.query(`set local statement_timeout = '15min'`);

    // --- Fixture, as the suite seeds it. ------------------------------------
    const orgId = randomUUID();
    const userId = randomUUID();
    await client.query(`insert into public.organisations (id,name) values ($1,'Measure FEFO')`, [orgId]);
    await client.query(
      `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
      [orgId, userId]);
    const role = await client.query(
      `insert into public.roles (org_id,name,permissions)
       values ($1,'Measure',$2::public.permission_key[]) returning id`,
      [orgId, ['receive_stock', 'issue_stock', 'manage_item_catalogue', 'manage_locations']]);
    await client.query(
      `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
      [orgId, userId, role.rows[0].id]);

    const { itemId, siteId } = await asUser(client, userId, async () => {
      const one = async (sql, params) => (await client.query(sql, params)).rows[0].id;
      const unit = await one(`select public.create_unit_of_measure('U-FEFO','Unit') as id`);
      return {
        itemId: await one(
          `select public.create_item('FEFO-MEAS','Batch item',null,null,$1,'batch') as id`, [unit]),
        siteId: await one(
          `select public.create_location(null,'site','FEFO site','Africa/Johannesburg') as id`),
      };
    });

    // --- Volume. Expiry dates spread over ten years so the sort has work. ----
    const t0 = Date.now();
    await client.query(
      `insert into public.batches (org_id,item_id,lot_number,expiry_date)
       select $1, $2, 'LOT-' || g, current_date + 30 + ((g::bigint * 7919) % 3650)::int
       from generate_series(1, $3) g`,
      [orgId, itemId, n]);
    await client.query(
      `insert into public.stock_holdings (org_id,location_id,item_id,batch_id,quantity)
       select $1, $2, $3, b.id, 1 + (row_number() over (order by b.id) % 10)
       from public.batches b where b.item_id = $3`,
      [orgId, siteId, itemId]);
    await client.query('analyze public.batches');
    await client.query('analyze public.stock_holdings');
    const seedSeconds = ((Date.now() - t0) / 1000).toFixed(1);

    // Request sizes: a typical small issue, and one that needs ~150 batches,
    // inside the bound. Holdings average 5.5 units.
    const requests = n >= 200 ? [5, 800] : [5];
    const today = `(timezone('Africa/Johannesburg', now()))::date`;
    const where = `h.location_id = '${siteId}' and h.item_id = '${itemId}'
                   and h.org_id = '${orgId}' and b.expiry_date >= ${today}`;
    // The current queries constrain only the HOLDINGS side, so the planner reads
    // and sorts every batch in the database before joining (first 300k run,
    // 2026-10-01). The bounded variants also scope the batches side, which is
    // what lets a FEFO-ordered index on batches be walked and stopped early.
    const scoped = `${where} and b.org_id = '${orgId}' and b.item_id = '${itemId}'`;

    const inner = (q) => ({
      currentAvailability: `
        select coalesce(sum(h.quantity), 0) from public.stock_holdings h
        join public.batches b on b.id = h.batch_id where ${where}`,
      currentAllocation: `
        with ordered as (
          select h.batch_id as bid, h.quantity as held, b.expiry_date as exp,
                 sum(h.quantity) over (order by b.expiry_date, b.created_at, h.batch_id
                   rows between unbounded preceding and current row) as running
          from public.stock_holdings h join public.batches b on b.id = h.batch_id
          where ${where})
        select o.bid, least(o.held, ${q} - (o.running - o.held)), o.exp
        from ordered o where o.running - o.held < ${q} order by o.exp, o.bid`,
      boundedAllocation: `
        with candidates as (
          select b.id as bid, h.quantity as held, b.expiry_date as exp, b.created_at as cat
          from public.batches b join public.stock_holdings h on h.batch_id = b.id
          where ${scoped}
          order by b.expiry_date, b.created_at, b.id
          fetch first ${BOUND} rows only),
        ordered as (
          select c.*, sum(c.held) over (order by c.exp, c.cat, c.bid
                   rows between unbounded preceding and current row) as running
          from candidates c)
        select o.bid, least(o.held, ${q} - (o.running - o.held)), o.exp
        from ordered o where o.running - o.held < ${q} order by o.exp, o.bid`,
    });

    const results = { n, seedSeconds, requests: [] };
    for (const q of requests) {
      const fn = [];
      for (let i = 0; i < 3; i += 1) {
        fn.push(await asUser(client, userId, () => explain(client,
          `select * from public.select_batches_fefo('${itemId}', '${siteId}', ${q})`)));
      }
      const legs = await asUser(client, userId, async () => (await client.query(
        `select count(*)::int as n, sum(quantity) as total
         from public.select_batches_fefo($1,$2,$3)`, [itemId, siteId, q])).rows[0]);
      const queries = {};
      for (const [name, sql] of Object.entries(inner(q))) queries[name] = await explain(client, sql);
      results.requests.push({ quantity: q, legs, functionRuns: fn, queries });
    }

    // Candidate FEFO-order index, inside the transaction, rolled back with it.
    await client.query(
      `create index measure_fefo_order_idx on public.batches (org_id, item_id, expiry_date, created_at, id)`);
    await client.query('analyze public.batches');
    for (const r of results.requests) {
      r.queries.boundedWithIndex = await explain(client, inner(r.quantity).boundedAllocation);
    }

    // --- Report. --------------------------------------------------------------
    console.log(`N = ${n} batches, seeded and analysed in ${seedSeconds} s (rolled back)\n`);
    for (const r of results.requests) {
      console.log(`## request ${r.quantity} units -> ${r.legs.n} legs, ${r.legs.total} units allocated`);
      console.log(`function (3 runs, ms): ${r.functionRuns.map((f) => f.ms).join(', ')}`);
      for (const [name, e] of Object.entries(r.queries)) {
        console.log(`${name.padEnd(20)} ${String(e.ms).padStart(9)} ms  temp=${e.tempWritten ?? 0}  ${e.shape}`);
      }
      console.log('');
    }

    const out = process.argv[3];
    if (out) {
      fs.writeFileSync(out, JSON.stringify({ measuredAt: new Date().toISOString(), ...results }, null, 2));
      console.log(`Written: ${out}`);
    }
  } catch (error) {
    console.error(`FAIL ${error.message}`);
    exitCode = 1;
  } finally {
    try { await client.query('rollback'); } catch { /* connection already gone */ }
    // A rollback leaves every seeded row behind as a dead tuple. Four 300k
    // runs on 2026-10-01 left batches at 206 MB and stock_holdings at 166 MB
    // for a few hundred live rows, with stale statistics and no autovacuum,
    // and the fifth run's seeding stalled past ten minutes. A plain VACUUM
    // makes the space reusable (it does not return it to the OS) and cannot
    // touch live rows. It must run outside the transaction.
    try {
      await client.query('vacuum (analyze) public.batches, public.stock_holdings');
    } catch (error) {
      console.error(`WARN post-run vacuum failed: ${error.message}; run it by hand`);
    }
    await client.end();
  }
  process.exit(exitCode);
})();

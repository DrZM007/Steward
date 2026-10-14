/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Measures which plans the ledger list functions actually run at seeded
 * volume, for the D2 follow-up
 * (docs/superpowers/plans/2026-10-12-d2-index-selection-measurement.md).
 *
 * METHOD. One transaction that always rolls back:
 *   1. a fixture organisation, member, items and locations, as the suite builds them;
 *   2. a copy of public.stock_movements (LIKE ... INCLUDING ALL), seeded with
 *      generate_series in time order; the real table is not touched while seeding;
 *   3. the copy is SWAPPED IN under the real name, so the real list functions,
 *      with their real plan cache, read it;
 *   4. every call is captured through auto_explain, whose settings postgres may
 *      set per transaction (LOAD is refused, but the library is preloaded), with
 *      log_level = notice so the plans of statements INSIDE the functions come
 *      back to this client;
 *   5. rollback. A rolled-back CREATE TABLE deletes its files, so unlike seeding
 *      the real table (measure-fefo.cjs) this leaves no index bloat behind.
 *
 * WHY THE PLAN CACHE IS THE QUESTION. Both list functions are plpgsql and filter
 * with catch-alls such as (p_item_id is null or m.item_id = p_item_id). The first
 * five calls in a session get custom plans, where the parameter values are known
 * and each catch-all folds away. After that the plan cache may switch to a
 * generic plan, where it cannot become an index condition. Literal-value EXPLAINs
 * only ever show the custom plan.
 *
 * Every control in the plan's §5 fails the run rather than producing numbers.
 *
 * Usage (from the repo root):
 *   node scripts/measure-movement-index-selection.cjs <N movements> [out.json]
 * N is rounded down to a multiple of 8: 5/8 for the measured organisation, 3/8
 * spread over four synthetic tenants. Nothing else may run against the
 * database during a run: the swap holds an ACCESS EXCLUSIVE lock on the ledger.
 */

const path = require('path');
const fs = require('fs');
const { randomUUID, createHash } = require('crypto');

const root = path.resolve(__dirname, '..');
require(path.join(root, 'node_modules', 'dotenv')).config({
  path: path.join(root, '.env'),
  quiet: true,
});
const { Client } = require(path.join(root, 'node_modules', 'pg'));

const APP = 'steward-d2-measure';
const CAP_BYTES = 450 * 1024 * 1024; // the free tier goes read-only at 500 MB
const PAGE = 50;
const PILOT = 10000;
const WRITE_BATCH = 20000; // three timed batches: with, without, with item_time_idx
const SPAN_SECONDS = 3 * 365 * 86400;
const MB = (b) => `${(b / 1048576).toFixed(1)} MB`;

class ControlFailure extends Error {}
const control = (ok, name, detail) => {
  if (!ok) throw new ControlFailure(`${name} FAILED: ${detail}`);
  console.log(`  ok  ${name}: ${detail}`);
  return detail;
};

// Deterministic per-row pseudo-random in [0, 1), identical in SQL and in JS, so
// the seeded counts can be predicted exactly and the seed can run in chunks.
const HR = (tag, expr) =>
  `((('x' || substr(md5('${tag}:' || (${expr})::text), 1, 8))::bit(32)::bigint & 4294967295)::float8 / 4294967296.0)`;
const hrJs = (tag, n) =>
  parseInt(createHash('md5').update(`${tag}:${n}`).digest('hex').slice(0, 8), 16) / 4294967296;

/** The measured organisation's design, predicted exactly (the C3 oracle). */
function expectedCounts(nm) {
  const stride = Math.floor(nm / 20);
  const e = { rare: 0, common: 0, mid: 0, quiet: 0, busy: 0 };
  for (let mg = 0; mg < nm; mg += 1) {
    if (mg % stride === 5 && mg < 20 * stride) e.rare += 1;
    else if (mg % 20 === 3) e.common += 1;
    else if (mg % 250 === 17) e.mid += 1;
    if (mg % stride === 11 && mg < 20 * stride) e.quiet += 1;
    else if (hrJs('mb', mg) < 0.3) e.busy += 1;
  }
  return e;
}

/**
 * Seeds the copy in time order. Measured rows: items common (every 20th),
 * mid (every 250th), rare (exactly 20) and synthetic; locations quiet (exactly
 * 20), busy (~30%) and synthetic; one event in ten is a three-leg group sharing
 * a timestamp and an operation_id; 1% backdated. Other tenants: four synthetic
 * organisations, synthetic items and locations. Physical order is recorded time.
 */
const SEED_SQL = `
with m as (
  select mg,
         now() - interval '3 years'
           + make_interval(secs => ${SPAN_SECONDS}::float8
               * ((mg - case when mg % 12 >= 9 then mg % 12 - 9 else 0 end)::float8 / $3::int)) as base_ts,
         (mg % 12 >= 9) as grouped
  from generate_series(0, $3::int - 1) mg
),
mrows as (
  select 0 as tenant, mg as k, base_ts, $1::uuid as org_id,
         case when mg % ($3::int / 20) = 5 and mg < 20 * ($3::int / 20) then $9::uuid
              when mg % 20 = 3 then $7::uuid
              when mg % 250 = 17 then $8::uuid
              else md5('item:' || floor(2000 * power(${HR('mi', 'mg')}, 2))::int)::uuid end as item_id,
         case when mg % ($3::int / 20) = 11 and mg < 20 * ($3::int / 20) then $11::uuid
              when ${HR('mb', 'mg')} < 0.3 then $10::uuid
              else md5('loc:' || floor(40 * power(${HR('ml', 'mg')}, 2))::int)::uuid end as loc,
         md5('loc:' || (40 + floor(40 * ${HR('mo', 'mg')})::int))::uuid as other_loc,
         mg % 10 as kind,
         ${HR('md', 'mg')} < 0.01 as backdated,
         ${HR('ms', 'mg')} as shift,
         case when grouped then md5('op:' || (mg / 12))::uuid end as operation_id
  from m
),
orows as (
  select 1 as tenant, og as k,
         now() - interval '3 years'
           + make_interval(secs => ${SPAN_SECONDS}::float8 * (og::float8 / $4::int)) as base_ts,
         md5('org:' || (og % 4))::uuid as org_id,
         md5('oitem:' || floor(2000 * power(${HR('oi', 'og')}, 2))::int)::uuid as item_id,
         md5('oloc:' || floor(40 * power(${HR('ol', 'og')}, 2))::int)::uuid as loc,
         md5('oloc:' || (40 + floor(40 * ${HR('oo', 'og')})::int))::uuid as other_loc,
         og % 10 as kind,
         ${HR('od', 'og')} < 0.01 as backdated,
         ${HR('os', 'og')} as shift,
         null::uuid as operation_id
  from generate_series(0, $4::int - 1) og
),
allrows as (select * from mrows union all select * from orows)
insert into public.stock_movements_d2
  (org_id, item_id, from_location_id, to_location_id, quantity, movement_type, reason_code,
   acting_user_id, client_generated_id, occurred_at, recorded_at, is_backdated, operation_id)
select org_id, item_id,
       case when kind >= 5 then loc end,
       case when kind < 5 then loc when kind = 9 then other_loc end,
       1 + (k % 7),
       (case when kind < 5 then 'receipt' when kind < 9 then 'issue' else 'transfer_out' end)::public.movement_type,
       'MEASURE', $2::uuid, gen_random_uuid(),
       case when backdated then base_ts - make_interval(secs => shift * 30 * 86400) else base_ts end,
       base_ts, backdated, operation_id
from allrows
-- Qualified: the occurred_at CASE takes its output name from its ELSE branch,
-- so a bare "base_ts" here is ambiguous.
order by allrows.base_ts, allrows.tenant, allrows.k
limit $5::int offset $6::int`;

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

/** Index definitions keyed by uniqueness and body, so a copy maps to its original. */
async function indexKeys(client, table) {
  const { rows } = await client.query(
    `select i.relname as name, x.indisunique as uniq,
            regexp_replace(pg_get_indexdef(i.oid), '^.* USING ', '') as body
       from pg_index x join pg_class i on i.oid = x.indexrelid
      where x.indrelid = $1::regclass order by i.relname`, [table]);
  return rows.map((r) => ({ name: r.name, key: `${r.uniq ? 'unique ' : ''}${r.body}` }));
}

function condStrings(plan) {
  const out = [];
  const walk = (p) => {
    for (const [k, v] of Object.entries(p)) if (typeof v === 'string' && /Cond|Filter/.test(k)) out.push(v);
    for (const c of p.Plans ?? []) walk(c);
  };
  walk(plan);
  return out;
}
const isGeneric = (plan) => condStrings(plan).some((s) => /\$\d+/.test(s));

function sumKey(plan, key) {
  let total = 0;
  const walk = (p) => { total += p[key] ?? 0; for (const c of p.Plans ?? []) walk(c); };
  walk(plan);
  return total;
}

function shape(plan, names) {
  const nodes = [];
  const walk = (p) => {
    let label = p['Node Type'];
    if (p['Index Name']) label += ` [${names[p['Index Name']] ?? p['Index Name']}]`;
    if (p['Sort Method']) label += ` (${p['Sort Method']}${p['Sort Space Type'] === 'Disk' ? ', disk' : ''})`;
    if (p['Rows Removed by Filter']) label += ` {filter removed ${p['Rows Removed by Filter']}}`;
    nodes.push(label);
    for (const c of p.Plans ?? []) walk(c);
  };
  walk(plan);
  return nodes.join(' > ');
}

(async () => {
  const requested = Number(process.argv[2]);
  if (!Number.isInteger(requested) || requested < 800) {
    throw new Error('usage: measure-movement-index-selection.cjs <N movements, at least 800> [out.json]');
  }
  const out = process.argv[3];

  const client = new Client({
    connectionString: process.env.STEWARD_DB_URL,
    connectionTimeoutMillis: 30000,
    application_name: APP,
  });
  const notices = [];
  client.on('notice', (n) => notices.push(n.message));
  // Without a listener, a dropped connection is an unhandled 'error' event that
  // kills the process before the post-run checks (C8-C10) can run. With one,
  // the pending query rejects and the finally block reconnects to check.
  client.on('error', (e) => console.error(`[${new Date().toISOString()}] client error: ${e.message}`));
  await client.connect();

  const one = async (sql, params) => (await client.query(sql, params)).rows[0];
  const results = { measuredAt: new Date().toISOString(), requested, controls: {}, runs: {} };
  let exitCode = 0;
  let failed = false;
  const dbBefore = Number((await one('select pg_database_size(current_database()) as b')).b);
  const originalLedgerRows = (await one('select count(*)::int as n from public.stock_movements')).n;
  results.dbBefore = MB(dbBefore);
  console.log(`database before: ${MB(dbBefore)}; real ledger rows: ${originalLedgerRows}`);

  try {
    await client.query('begin');
    await client.query(`set local statement_timeout = '10min'`);
    await client.query(`set local lock_timeout = '10s'`);
    await client.query(`set local idle_in_transaction_session_timeout = '2min'`);
    await client.query(`set local work_mem = '64MB'`);

    // --- Fixture, as the suite seeds it. ------------------------------------
    const orgId = randomUUID();
    const userId = randomUUID();
    await client.query(`insert into public.organisations (id,name) values ($1,'Measure D2')`, [orgId]);
    await client.query(`insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
      [orgId, userId]);
    const role = await one(
      `insert into public.roles (org_id,name,permissions)
       values ($1,'Measure',$2::public.permission_key[]) returning id`,
      [orgId, ['receive_stock', 'issue_stock', 'manage_item_catalogue', 'manage_locations']]);
    await client.query(`insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
      [orgId, userId, role.id]);
    const fx = await asUser(client, userId, async () => {
      const id = async (sql, params) => (await one(sql, params)).id;
      const unit = await id(`select public.create_unit_of_measure('U-D2','Unit') as id`);
      const item = (code) => id(`select public.create_item($1,$1,null,null,$2,'quantity') as id`, [code, unit]);
      const site = await id(`select public.create_location(null,'site','D2 site','Africa/Johannesburg') as id`);
      return {
        iCommon: await item('D2-COMMON'), iMid: await item('D2-MID'),
        iRare: await item('D2-RARE'), iNew: await item('D2-NEW'),
        lBusy: await id(`select public.create_location($1,'department','D2 busy') as id`, [site]),
        lQuiet: await id(`select public.create_location($1,'department','D2 quiet') as id`, [site]),
      };
    });

    // --- Copy, pilot chunk, disk guard. --------------------------------------
    await client.query('create table public.stock_movements_d2 (like public.stock_movements including all)');
    let n = Math.floor(requested / 8) * 8;
    const seed = (nTotal, limit, offset) => client.query(SEED_SQL, [
      orgId, userId, (nTotal / 8) * 5, (nTotal / 8) * 3, limit, offset,
      fx.iCommon, fx.iMid, fx.iRare, fx.lBusy, fx.lQuiet]);
    const t0 = Date.now();
    await client.query('savepoint seed');
    const pilotRows = Math.min(PILOT, n);
    await seed(n, pilotRows, 0);
    const copyBytes = Number((await one(`select pg_total_relation_size('public.stock_movements_d2') as b`)).b);
    const bytesPerRow = copyBytes / pilotRows;
    const projectedPeak = (rows) => dbBefore + bytesPerRow * (rows + 3 * WRITE_BATCH) * 1.3;
    results.bytesPerRow = Math.round(bytesPerRow);
    console.log(`pilot chunk: ${pilotRows} rows, ${Math.round(bytesPerRow)} bytes/row; ` +
                `projected peak at N=${n}: ${MB(projectedPeak(n))} (cap ${MB(CAP_BYTES)})`);
    if (projectedPeak(n) > CAP_BYTES) {
      const fit = Math.floor(((CAP_BYTES - dbBefore) / (bytesPerRow * 1.3) - 3 * WRITE_BATCH) / 8) * 8;
      if (fit < 800) throw new ControlFailure(`disk guard: no room for a meaningful run (fits ${fit})`);
      console.log(`DISK GUARD: scaling N from ${n} to ${fit}`);
      results.scaledDownFrom = n;
      n = fit;
      await client.query('rollback to savepoint seed');
      await seed(n, Math.min(PILOT, n), 0);
    }
    if (n > PILOT) await seed(n, n - PILOT, PILOT);
    await client.query('release savepoint seed');
    const nm = (n / 8) * 5;
    const no = (n / 8) * 3;
    results.n = n; results.measuredOrgRows = nm; results.otherTenantRows = no;
    results.seedSeconds = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`seeded ${n} movements (${nm} measured, ${no} other tenants) in ${results.seedSeconds} s`);

    // --- C1: the copy carries every index. -----------------------------------
    console.log('\ncontrols');
    const orig = await indexKeys(client, 'public.stock_movements');
    const copy = await indexKeys(client, 'public.stock_movements_d2');
    const names = {};
    for (const c of copy) {
      const match = orig.filter((o) => o.key === c.key);
      if (match.length === 1) names[c.name] = match[0].name;
    }
    // 11 indexes when D2 ran (2026-10-12); 12 after A3's (org_id, id) key and 14
    // after axis E remedy R2's location indexes. The floor guards against a
    // query that found nothing; the one-to-one mapping is the real check.
    results.controls.C1 = control(
      orig.length >= 11 && copy.length === orig.length && Object.keys(names).length === orig.length
        && new Set(Object.values(names)).size === orig.length,
      'C1 index set', `${copy.length} copy indexes map one-to-one onto ${orig.length} originals`);
    const copyItemTime = Object.keys(names).find((k) => names[k] === 'stock_movements_item_time_idx');

    // --- Swap. ---------------------------------------------------------------
    await client.query('alter table public.stock_movements rename to stock_movements_real');
    await client.query('alter table public.stock_movements_d2 rename to stock_movements');
    await client.query('analyze public.stock_movements');

    const swapped = (await one('select count(*)::int as n from public.stock_movements')).n;
    const real = (await one('select count(*)::int as n from public.stock_movements_real')).n;
    results.controls.C2 = control(swapped === n && real === originalLedgerRows,
      'C2 swap', `public.stock_movements holds ${swapped} (seeded ${n}); the real table holds ${real}`);

    const got = await one(
      `select count(*) filter (where org_id = $1 and item_id = $2)::int as common,
              count(*) filter (where org_id = $1 and item_id = $3)::int as mid,
              count(*) filter (where org_id = $1 and item_id = $4)::int as rare,
              count(*) filter (where item_id = $5)::int as "new",
              count(*) filter (where org_id = $1 and (from_location_id = $6 or to_location_id = $6))::int as busy,
              count(*) filter (where org_id = $1 and (from_location_id = $7 or to_location_id = $7))::int as quiet,
              count(*) filter (where org_id = $1)::int as measured
         from public.stock_movements`,
      [orgId, fx.iCommon, fx.iMid, fx.iRare, fx.iNew, fx.lBusy, fx.lQuiet]);
    const want = { ...expectedCounts(nm), new: 0, measured: nm };
    const diffs = Object.keys(want).filter((k) => got[k] !== want[k]);
    results.controls.C3 = control(diffs.length === 0 && got.rare === 20 && got.quiet === 20,
      'C3 distribution', diffs.length ? `mismatch ${diffs.map((k) => `${k} ${got[k]}/${want[k]}`).join(', ')}`
        : `exact: ${JSON.stringify(got)}`);
    results.counts = got;

    const reltuples = Number((await one(
      `select reltuples from pg_class where oid = 'public.stock_movements'::regclass`)).reltuples);
    results.controls.C4 = control(Math.abs(reltuples - n) / n <= 0.05,
      'C4 statistics', `reltuples ${reltuples} for ${n} rows`);

    // --- Cursors and the oracle each call is checked against. ----------------
    const cur = async (sql, params) => Object.values(await one(sql, params))[0];
    const curB = await cur(`select id from public.stock_movements where org_id = $1
                            order by occurred_at desc, id desc offset $2 limit 1`, [orgId, Math.floor(nm / 2)]);
    const curD = await cur(`select id from public.stock_movements where org_id = $1 and item_id = $2
                            order by occurred_at desc, id desc offset $3 limit 1`,
                           [orgId, fx.iCommon, Math.floor(got.common / 2)]);
    const curL = await cur(`select seq from public.stock_movements where org_id = $1
                            order by seq offset $2 limit 1`, [orgId, Math.floor(nm / 2)]);

    const SHAPES = {
      A: { what: 'unfiltered, first page' },
      B: { what: 'unfiltered, deep page', after: curB },
      C: { what: 'common item, first page', item: fx.iCommon },
      D: { what: 'common item, deep page', item: fx.iCommon, after: curD },
      E: { what: 'mid item, first page', item: fx.iMid },
      F: { what: 'rare item (20 rows)', item: fx.iRare },
      G: { what: 'new item (no rows)', item: fx.iNew },
      H: { what: 'busy location, first page', loc: fx.lBusy },
      I: { what: 'quiet location (20 rows)', loc: fx.lQuiet },
      J: { what: 'common item at busy location', item: fx.iCommon, loc: fx.lBusy },
      K: { what: 'by seq, first page', seq: true },
      L: { what: 'by seq, deep page', seq: true, afterSeq: curL },
    };
    for (const s of Object.values(SHAPES)) {
      const { rows } = s.seq
        ? await client.query(
          `select id from public.stock_movements where org_id = $1 and ($2::bigint is null or seq > $2)
            order by seq limit ${PAGE}`, [orgId, s.afterSeq ?? null])
        : await client.query(
          `select m.id from public.stock_movements m
            where m.org_id = $1 and ($2::uuid is null or m.item_id = $2)
              and ($3::uuid is null or m.from_location_id = $3 or m.to_location_id = $3)
              and ($4::uuid is null or (m.occurred_at, m.id)
                    < ((select c.occurred_at from public.stock_movements c where c.id = $4), $4))
            order by m.occurred_at desc, m.id desc limit ${PAGE}`,
          [orgId, s.item ?? null, s.loc ?? null, s.after ?? null]);
      s.oracle = rows.map((r) => r.id);
    }

    // --- auto_explain, per transaction. --------------------------------------
    for (const setting of ['log_min_duration = 0', 'log_nested_statements = on', 'log_analyze = on',
      'log_buffers = on', 'log_timing = on', `log_format = 'json'`, 'log_level = notice']) {
      await client.query(`set local auto_explain.${setting}`);
    }

    const LIST_SQL = 'select id from public.list_stock_movements($1::uuid, $2::uuid, $3::uuid, $4::int)';
    const SEQ_SQL = 'select id from public.list_stock_movements_by_seq($1::bigint, $2::int)';
    async function call(key) {
      const s = SHAPES[key];
      const sql = s.seq ? SEQ_SQL : LIST_SQL;
      const params = s.seq ? [s.afterSeq ?? null, PAGE] : [s.item ?? null, s.loc ?? null, s.after ?? null, PAGE];
      notices.length = 0;
      const { rows } = await asUser(client, userId, () => client.query(sql, params));
      const plans = notices
        .map((msg) => {
          const at = msg.indexOf('{');
          if (at < 0) return null;
          const duration = Number((/duration: ([\d.]+) ms/.exec(msg) ?? [])[1]);
          try { return { duration, ...JSON.parse(msg.slice(at)) }; } catch { return null; }
        })
        .filter(Boolean);
      const ledger = plans.filter((p) => /from public\.stock_movements m/.test(p['Query Text'])
                                         && /order by m\.(occurred_at|seq)/.test(p['Query Text']));
      const top = plans.find((p) => p['Query Text'] === sql);
      if (ledger.length !== 1 || !top) {
        throw new ControlFailure(`C7 capture FAILED for ${key}: ${ledger.length} ledger plans, ` +
                                 `top-level ${top ? 'found' : 'missing'}, ${notices.length} notices`);
      }
      const ids = rows.map((r) => r.id);
      if (ids.length !== s.oracle.length || ids.some((id, i) => id !== s.oracle[i])) {
        throw new ControlFailure(`C6 correctness FAILED for ${key}: ${ids.length} rows, oracle ${s.oracle.length}`);
      }
      const p = ledger[0].Plan;
      return {
        shape: key,
        mode: isGeneric(p) ? 'generic' : 'custom',
        // The plan cache compares these: a generic plan is kept once its cost
        // is below the average cost of the custom plans built so far.
        cost: Number(p['Total Cost'].toFixed(2)),
        rows: ids.length,
        stmtMs: Number(p['Actual Total Time'].toFixed(2)),
        callMs: Number(top.duration.toFixed(2)),
        removedByFilter: sumKey(p, 'Rows Removed by Filter'),
        buffers: (p['Shared Hit Blocks'] ?? 0) + (p['Shared Read Blocks'] ?? 0),
        plan: shape(p, names),
      };
    }
    const runSeq = async (label, keys) => {
      console.log(`[${new Date().toISOString()}] run ${label}: ${keys.length} calls`);
      const res = [];
      for (const k of keys) res.push(await call(k));
      results.runs[label] = res;
      return res;
    };

    // Run 1 first: the plan cache remembers every earlier call in the session.
    const REALISTIC_LIST = ['A', 'A', 'A', 'A', 'A', 'A', 'C', 'F', 'G', 'I', 'B', 'D'];
    const REALISTIC_SEQ = ['K', 'K', 'K', 'K', 'K', 'K', 'L'];
    const EVERY = Object.keys(SHAPES).flatMap((k) => [k, k, k]);
    await client.query(`set local plan_cache_mode = auto`);
    const auto = await runSeq('1-auto', [...REALISTIC_LIST, ...REALISTIC_SEQ]);
    await client.query(`set local plan_cache_mode = force_generic_plan`);
    const generic = await runSeq('2-forced-generic', EVERY);
    await client.query(`set local plan_cache_mode = force_custom_plan`);
    const custom = await runSeq('3-forced-custom', EVERY);

    results.controls.C5 = control(
      auto[0].mode === 'custom' && generic.every((r) => r.mode === 'generic') && custom.every((r) => r.mode === 'custom'),
      'C5 classifier', `call 1 ${auto[0].mode}; forced generic ${generic.filter((r) => r.mode === 'generic').length}/${generic.length}` +
        ` generic; forced custom ${custom.filter((r) => r.mode === 'custom').length}/${custom.length} custom`);
    console.log(`  ok  C6 correctness: every call returned exactly the oracle's rows, in order`);
    console.log(`  ok  C7 capture: every call produced one ledger plan and a top-level plan`);
    results.controls.C6 = 'every call matched its oracle'; results.controls.C7 = 'every call captured';

    // Run 1b: a session whose first five calls are EXPENSIVE custom plans
    // (a quiet location's history), which raises the custom-cost average the
    // plan cache compares the generic plan against. ALTER FUNCTION rewrites
    // the pg_proc row, so plpgsql recompiles and the plan cache starts fresh.
    await client.query(`set local plan_cache_mode = auto`);
    await client.query(`alter function public.list_stock_movements(uuid, uuid, uuid, int) set plan_cache_mode = auto`);
    await client.query(`alter function public.list_stock_movements_by_seq(bigint, int) set plan_cache_mode = auto`);
    await runSeq('1b-auto-expensive-first', ['I', 'I', 'I', 'I', 'I', 'I', 'F', 'G', 'C', 'B', 'D',
      'L', 'L', 'L', 'L', 'L', 'L', 'K']);

    // Run 4: the candidate remedy, rolled back with everything else.
    await client.query(`set local plan_cache_mode = auto`);
    await client.query(`alter function public.list_stock_movements(uuid, uuid, uuid, int) set plan_cache_mode = force_custom_plan`);
    await client.query(`alter function public.list_stock_movements_by_seq(bigint, int) set plan_cache_mode = force_custom_plan`);
    await runSeq('4-remedy-function-force-custom', [...REALISTIC_LIST, ...REALISTIC_SEQ]);
    await client.query('set local auto_explain.log_min_duration = -1'); // probes below EXPLAIN themselves

    // --- Direct probes, as postgres. -----------------------------------------
    const explain = async (sql, analyze = true) => {
      const { rows } = await client.query(
        `explain (${analyze ? 'analyze, buffers, ' : ''}format json) ${sql}`);
      const top = rows[0]['QUERY PLAN'][0];
      return {
        ms: analyze ? Number(top['Execution Time'].toFixed(2)) : null,
        buffers: analyze ? (top.Plan['Shared Hit Blocks'] ?? 0) + (top.Plan['Shared Read Blocks'] ?? 0) : null,
        plan: shape(top.Plan, names),
      };
    };
    results.probes = {
      trackingTriggerAsWritten: await explain(
        `select exists (select 1 from public.stock_movements m where m.item_id = '${fx.iNew}')`),
      trackingTriggerWithOrg: await explain(
        `select exists (select 1 from public.stock_movements m where m.item_id = '${fx.iNew}' and m.org_id = '${orgId}')`),
      foreignKeyChecks: {},
    };
    for (const col of ['item_id', 'batch_id', 'serial_id', 'from_location_id', 'to_location_id']) {
      results.probes.foreignKeyChecks[col] = (await explain(
        `select 1 from only public.stock_movements x where x.${col} = '${randomUUID()}' for key share of x`,
        false)).plan;
    }

    const { rows: sizes } = await client.query(
      `select i.relname as name, pg_relation_size(i.oid) as bytes
         from pg_index x join pg_class i on i.oid = x.indexrelid
        where x.indrelid = 'public.stock_movements'::regclass order by pg_relation_size(i.oid) desc`);
    results.heapBytesPerRow = Math.round(Number((await one(
      `select pg_relation_size('public.stock_movements') as b`)).b) / n);
    results.indexSizes = sizes.map((r) => ({
      index: names[r.name] ?? r.name, size: MB(Number(r.bytes)), bytesPerRow: Math.round(Number(r.bytes) / n) }));

    // --- Write cost of item_time_idx: with, without, with again. -------------
    let batchNo = 0;
    const writeBatch = async () => {
      batchNo += 1;
      const r = await explain(
        `insert into public.stock_movements
           (org_id, item_id, to_location_id, quantity, movement_type, reason_code, acting_user_id,
            client_generated_id, occurred_at, recorded_at)
         select md5('org:' || (g % 4))::uuid, md5('oitem:' || ((g * 7919) % 2000))::uuid,
                md5('oloc:' || (g % 40))::uuid, 1, 'receipt', 'MEASURE', '${userId}', gen_random_uuid(),
                now() + make_interval(secs => g + ${batchNo * WRITE_BATCH}),
                now() + make_interval(secs => g + ${batchNo * WRITE_BATCH})
           from generate_series(1, ${WRITE_BATCH}) g`);
      return { ms: r.ms, msPer1000: Number((r.ms / (WRITE_BATCH / 1000)).toFixed(1)) };
    };
    const withIdx1 = await writeBatch();
    await client.query(`drop index public.${copyItemTime}`);
    const without = await writeBatch();
    await client.query(`create index ${copyItemTime} on public.stock_movements (org_id, item_id, occurred_at desc, id desc)`);
    const withIdx2 = await writeBatch();
    results.writeCost = { rowsPerBatch: WRITE_BATCH, withIndex: [withIdx1, withIdx2], withoutIndex: without };
    results.peakDb = MB(Number((await one('select pg_database_size(current_database()) as b')).b));

    // --- Report. --------------------------------------------------------------
    console.log(`\nN = ${n} (${nm} measured organisation); peak database ${results.peakDb}`);
    for (const [label, res] of Object.entries(results.runs)) {
      console.log(`\n## run ${label}`);
      for (const r of res) {
        console.log(`${r.shape} ${r.mode.padEnd(7)} cost ${String(r.cost).padStart(9)} ${String(r.stmtMs).padStart(9)} ms  rows ${String(r.rows).padStart(2)}` +
                    `  removed ${String(r.removedByFilter).padStart(7)}  buf ${String(r.buffers).padStart(6)}  ${r.plan}`);
      }
    }
    console.log('\n## probes');
    console.log(JSON.stringify(results.probes, null, 2));
    console.log('\n## index sizes');
    console.table(results.indexSizes);
    console.log(`heap bytes per row: ${results.heapBytesPerRow}`);
    console.log('\n## write cost (ms per 1000 rows)');
    console.log(`with item_time_idx: ${withIdx1.msPer1000}, ${withIdx2.msPer1000}; without: ${without.msPer1000}`);
  } catch (error) {
    failed = true;
    console.error(`FAIL ${error.message}`);
    results.failure = error.message;
    exitCode = 1;
  } finally {
    try { await client.query('rollback'); } catch { /* connection already gone */ }
    // Post-run checks need a live session; reconnect if this one died.
    let post = client;
    try { await client.query('select 1'); } catch {
      post = new Client({ connectionString: process.env.STEWARD_DB_URL, application_name: `${APP}-post` });
      await post.connect();
    }
    try {
      for (const t of ['organisations', 'memberships', 'roles', 'role_assignments', 'items',
        'locations', 'units_of_measure', 'audit_log']) {
        const exists = (await post.query(`select to_regclass($1) as r`, [`public.${t}`])).rows[0].r;
        if (exists) await post.query(`vacuum (analyze) public.${t}`);
      }
      const after = (await post.query(`select pg_database_size(current_database()) as b,
              to_regclass('public.stock_movements_real') as real_left,
              to_regclass('public.stock_movements_d2') as copy_left,
              (select count(*)::int from public.stock_movements) as ledger`)).rows[0];
      results.dbAfter = MB(Number(after.b));
      const grew = Number(after.b) - dbBefore;
      console.log('\npost-run controls');
      console.log(`  ${grew <= 2 * 1048576 ? 'ok ' : 'BAD'} C8 residue: database ${MB(dbBefore)} -> ${MB(Number(after.b))}`);
      const reverted = !after.real_left && !after.copy_left && after.ledger === originalLedgerRows;
      console.log(`  ${reverted ? 'ok ' : 'BAD'} C9 reverted: real_left=${after.real_left} copy_left=${after.copy_left} ` +
                  `ledger=${after.ledger} (was ${originalLedgerRows})`);
      if (grew > 2 * 1048576 || !reverted) exitCode = 1;
      if (failed) {
        const orphans = (await post.query(
          `select pid, state, left(query, 80) as query from pg_stat_activity
            where application_name = $1 and pid <> pg_backend_pid()`, [APP])).rows;
        console.log(`  C10 orphans: ${orphans.length}`);
        for (const o of orphans) {
          console.log(`      terminating ${o.pid} (${o.state}): ${o.query}`);
          await post.query('select pg_terminate_backend($1)', [o.pid]);
        }
      }
    } catch (error) {
      console.error(`WARN post-run checks failed: ${error.message}; check by hand`);
      exitCode = 1;
    }
    if (out) {
      fs.writeFileSync(out, JSON.stringify(results, null, 2));
      console.log(`Written: ${out}`);
    }
    await client.end().catch(() => {});
    if (post !== client) await post.end().catch(() => {});
  }
  process.exit(exitCode);
})();

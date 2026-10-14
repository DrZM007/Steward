/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Measures the scoped read paths at seeded volume, for Task 8 axis E
 * (docs/superpowers/plans/2026-10-14-axis-e-volume.md).
 *
 * METHOD. One transaction that always rolls back, generalising
 * measure-movement-index-selection.cjs to four tables:
 *   1. a fixture organisation with one site and 2,000 departments, items, and
 *      four members: organisation-wide viewer, busy department, quiet
 *      department, no keys;
 *   2. copies of stock_movements, stock_holdings, transfers and batches (LIKE
 *      ... INCLUDING ALL), seeded with generate_series; holdings are COMPUTED
 *      from the seeded ledger, so reconciliation must come back clean;
 *   3. the copies are swapped in under the real names. Two things a rename
 *      does not carry are rebuilt inside the transaction:
 *        - steward_private.movement_effects is a view, bound to the ledger by
 *          OID; it is replaced with its own definition so it reads the copy;
 *        - the batches policy, RLS flags and client grant belong to the real
 *          table; they are recreated on the copy from the catalogue;
 *   4. the real functions are called as each member with auto_explain
 *      capturing every nested plan; candidate remedies are probed inside
 *      savepoints, whose rollback deletes the probe indexes' files at once;
 *   5. rollback. A rolled-back CREATE TABLE deletes its files: no residue.
 *
 * Every control in the plan's §5 fails the run rather than producing numbers.
 *
 * Usage (from the repo root):
 *   node scripts/measure-scoped-reads.cjs <N movements> [out.json] [--no-probes]
 * N is split 3/4 for the measured organisation and 1/4 over four synthetic
 * tenants, each rounded down to whole blocks of ten. Nothing else may run
 * against the database during a run: the swap holds ACCESS EXCLUSIVE locks
 * on the ledger, holdings, transfers and batches.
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

const APP = 'steward-axis-e';
const CAP_BYTES = 450 * 1024 * 1024; // the free tier goes read-only at 500 MB
const PEAK_FACTOR = 1.75; // ledger bytes x this: the other three copies plus the largest probe
const PAGE = 50;
const PILOT = 10000;
const DEPTS = 2000;
const SPAN_SECONDS = 3 * 365 * 86400;
const TABLES = ['stock_movements', 'stock_holdings', 'transfers', 'batches'];
const MB = (b) => `${(b / 1048576).toFixed(1)} MB`;

class ControlFailure extends Error {}
const control = (ok, name, detail) => {
  if (!ok) throw new ControlFailure(`${name} FAILED: ${detail}`);
  console.log(`  ok  ${name}: ${detail}`);
  return detail;
};

// Deterministic per-row pseudo-random in [0, 1), as in the D2 harness.
const HR = (tag, expr) =>
  `((('x' || substr(md5('${tag}:' || (${expr})::text), 1, 8))::bit(32)::bigint & 4294967295)::float8 / 4294967296.0)`;

// Every id in the measured organisation is derived from the organisation id,
// so the fixture and the seed agree without passing thousands of ids around.
const DEPT_ID = (d) => `md5('axe-dept:' || $1::uuid::text || ':' || (${d}))::uuid`;
const ITEM_ID = (i) => `md5('axe-item:' || $1::uuid::text || ':' || (${i}))::uuid`;
const BATCH_ID = (b) => `md5('axe-batch:' || $1::uuid::text || ':' || (${b}))::uuid`;

/**
 * The ledger, in time order, as blocks of ten movements sharing one placement
 * (location, item, batch): five receipts of 10, four issues of 1, one transfer
 * of 1 to another department. Receipts come first in each block, so no
 * placement ever goes negative and holdings computed from the ledger are
 * exactly what reconciliation expects. Measured organisation: department 1
 * (quiet) holds exactly 30 blocks (300 rows); department 0 (the Lab) about 5%
 * of blocks; the rest skewed over departments 2..1999. Exactly two blocks use
 * the rare item (2000); item 2001 has no rows. Other tenants: four synthetic
 * organisations, synthetic ids.
 */
const LEDGER_SQL = `
with mb as (
  select k, k / 10 as blk, k % 10 as kind,
         now() - interval '3 years' + make_interval(secs => ${SPAN_SECONDS}::float8 * (k::float8 / $3::int)) as ts
  from generate_series(0, $3::int - 1) k
), md as (
  select mb.*,
         case when blk % (($3::int / 10) / 30) = 7 and blk < 30 * (($3::int / 10) / 30) then 1
              when ${HR('lab', 'blk')} < 0.05 then 0
              else 2 + floor(${DEPTS - 2} * power(${HR('dl', 'blk')}, 3))::int end as dept,
         (blk % (($3::int / 10) / 2) = 3 and blk < 2 * (($3::int / 10) / 2)) as rare
  from mb
), mi as (
  select md.*,
         case when rare then ${DEPTS} else (dept * 37 + floor(200 * power(${HR('it', 'blk')}, 2))::int) % 2000 end as item,
         2 + floor(${DEPTS - 2} * ${HR('to', 'k')})::int as od
  from md
), mrows as (
  select 0 as tenant, k, ts, $1::uuid as org_id,
         ${ITEM_ID('item')} as item_id,
         case when not rare and item % 5 < 3
              then ${BATCH_ID(`item * 15 + floor(3 * ${HR('bv', 'blk')})::int`)} end as batch_id,
         ${DEPT_ID('dept')} as loc,
         ${DEPT_ID(`case when od = dept then 2 + ((od - 1) % ${DEPTS - 2}) else od end`)} as other_loc,
         kind
  from mi
), orows as (
  select 1 as tenant, k,
         now() - interval '3 years' + make_interval(secs => ${SPAN_SECONDS}::float8 * (k::float8 / $4::int)) as ts,
         md5('axe-org:' || ((k / 10) % 4))::uuid as org_id,
         md5('axe-oitem:' || floor(2000 * power(${HR('oi', 'k / 10')}, 2))::int)::uuid as item_id,
         null::uuid as batch_id,
         md5('axe-oloc:' || ((k / 10) % 4) || ':' || floor(40 * power(${HR('ol', 'k / 10')}, 2))::int)::uuid as loc,
         md5('axe-oloc:' || ((k / 10) % 4) || ':' || (40 + floor(40 * ${HR('oo', 'k')})::int))::uuid as other_loc,
         k % 10 as kind
  from generate_series(0, $4::int - 1) k
), allrows as (select * from mrows union all select * from orows)
insert into public.stock_movements_axe
  (org_id, item_id, batch_id, from_location_id, to_location_id, quantity, movement_type, reason_code,
   acting_user_id, client_generated_id, occurred_at, recorded_at)
select org_id, item_id, batch_id,
       case when kind >= 5 then loc end,
       case when kind < 5 then loc when kind = 9 then other_loc end,
       case when kind < 5 then 10 else 1 end,
       (case when kind < 5 then 'receipt' when kind < 9 then 'issue' else 'transfer_out' end)::public.movement_type,
       'MEASURE', $2::uuid, gen_random_uuid(), allrows.ts, allrows.ts
from allrows
order by allrows.ts, allrows.tenant, allrows.k
limit $5::int offset $6::int`;

/** 15 batches per item for the measured organisation, 10,000 for the others. */
const BATCHES_SQL = `
insert into public.batches_axe (id, org_id, item_id, lot_number, expiry_date, created_at)
select ${BATCH_ID('b')}, $1::uuid, ${ITEM_ID('b / 15')}, 'AXE-' || b,
       current_date + ((b * 37) % 900 - 200),
       now() - interval '3 years' + make_interval(secs => ${SPAN_SECONDS}::float8 * (b::float8 / 30000))
from generate_series(0, 29999) b
union all
select md5('axe-obatch:' || b)::uuid, md5('axe-org:' || (b % 4))::uuid, md5('axe-oitem:' || (b % 2000))::uuid,
       'AXO-' || b, current_date + (b % 700), now()
from generate_series(0, 9999) b`;

/** Holdings computed from the seeded ledger, so the two agree exactly. */
const HOLDINGS_SQL = `
insert into public.stock_holdings_axe (org_id, location_id, item_id, batch_id, quantity, updated_at)
select org_id, location_id, item_id, batch_id, sum(q), now()
from (
  select org_id, from_location_id as location_id, item_id, batch_id, -quantity as q
  from public.stock_movements_axe where from_location_id is not null
  union all
  select org_id, to_location_id, item_id, batch_id, quantity
  from public.stock_movements_axe where to_location_id is not null
) e
group by 1, 2, 3, 4
having sum(q) > 0`;

/**
 * Transfers in time order: 97% received; open ones are either recent (the last
 * seven days, 60% of those) or stuck (0.5% scattered across the whole history,
 * so overdue). The quiet department dispatches exactly 30; the Lab about 5%.
 */
const TRANSFERS_SQL = `
with t as (
  select k,
         now() - interval '3 years' + make_interval(secs => ${SPAN_SECONDS}::float8 * (k::float8 / $3::int)) as ts,
         case when k % ($3::int / 30) = 3 and k < 30 * ($3::int / 30) then 1
              when ${HR('tl', 'k')} < 0.05 then 0
              else 2 + floor(${DEPTS - 2} * power(${HR('tf', 'k')}, 3))::int end as fdept,
         2 + floor(${DEPTS - 2} * ${HR('tt', 'k')})::int as od
  from generate_series(0, $3::int - 1) k
), t2 as (
  select t.*, case when od = fdept then 2 + ((od - 1) % ${DEPTS - 2}) else od end as tdept,
         ((ts > now() - interval '7 days' and ${HR('ro', 'k')} < 0.6) or ${HR('st', 'k')} < 0.005) as open
  from t
), mt as (
  select 0 as tenant, k, ts, $1::uuid as org_id,
         ${ITEM_ID(`(fdept * 37 + floor(200 * power(${HR('ti', 'k')}, 2))::int) % 2000`)} as item_id,
         ${DEPT_ID('fdept')} as from_loc, ${DEPT_ID('tdept')} as to_loc, open
  from t2
), ot as (
  select 1 as tenant, k,
         now() - interval '3 years' + make_interval(secs => ${SPAN_SECONDS}::float8 * (k::float8 / $4::int)) as ts,
         md5('axe-org:' || (k % 4))::uuid, md5('axe-oitem:' || (k % 2000))::uuid,
         md5('axe-oloc:' || (k % 4) || ':' || (k % 40))::uuid, md5('axe-oloc:' || (k % 4) || ':' || (40 + k % 40))::uuid, false
  from generate_series(0, $4::int - 1) k
), allt as (select * from mt union all select * from ot)
insert into public.transfers_axe
  (org_id, item_id, from_location_id, to_location_id, quantity, quantity_received, status,
   reason_code, dispatch_movement_id, client_generated_id, dispatched_by, dispatched_at, closed_at)
select org_id, item_id, from_loc, to_loc, 5, case when open then 0 else 5 end,
       (case when open then 'dispatched' else 'received' end)::public.transfer_status,
       'MEASURE', gen_random_uuid(), gen_random_uuid(), $2::uuid, allt.ts,
       case when open then null else least(allt.ts + interval '1 day', now()) end
from allt
order by allt.ts, allt.tenant, allt.k`;

async function setUser(client, userId) {
  await client.query('set local role authenticated');
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: 'authenticated' }),
  ]);
}
async function asUser(client, userId, fn) {
  await setUser(client, userId);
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
    if (p['Relation Name'] && !p['Index Name']) label += ` (${p['Relation Name']})`;
    if (p['Sort Method']) label += ` (${p['Sort Method']}${p['Sort Space Type'] === 'Disk' ? ', disk' : ''})`;
    if (p['Rows Removed by Filter']) label += ` {filter removed ${p['Rows Removed by Filter']}}`;
    if (p['Heap Fetches']) label += ` {heap fetches ${p['Heap Fetches']}}`;
    nodes.push(label);
    for (const c of p.Plans ?? []) walk(c);
  };
  walk(plan);
  return nodes.join(' > ');
}

(async () => {
  const requested = Number(process.argv[2]);
  if (!Number.isInteger(requested) || requested < 8000) {
    throw new Error('usage: measure-scoped-reads.cjs <N movements, at least 8000> [out.json]');
  }
  const out = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined;

  const client = new Client({
    connectionString: process.env.STEWARD_DB_URL,
    connectionTimeoutMillis: 30000,
    application_name: APP,
  });
  const notices = [];
  client.on('notice', (n) => notices.push(n.message));
  // Without a listener a dropped connection kills the process before the
  // post-run checks (C8-C10) can run; with one, the finally block reconnects.
  client.on('error', (e) => console.error(`[${new Date().toISOString()}] client error: ${e.message}`));
  await client.connect();

  const one = async (sql, params) => (await client.query(sql, params)).rows[0];
  const results = { measuredAt: new Date().toISOString(), requested, controls: {}, calls: {}, probes: {} };
  let exitCode = 0;
  let failed = false;
  const dbBefore = Number((await one('select pg_database_size(current_database()) as b')).b);
  const originalRows = {};
  for (const t of TABLES) originalRows[t] = (await one(`select count(*)::int as n from public.${t}`)).n;
  // Axis E remedy R4 (20261014123000): batch visibility reads this kept set,
  // so it is swapped too, seeded from the seeded ledger.
  originalRows.batch_locations = (await one(`select count(*)::int as n from steward_private.batch_locations`)).n;
  results.dbBefore = MB(dbBefore);
  console.log(`database before: ${MB(dbBefore)}; real rows: ${JSON.stringify(originalRows)}`);

  // C0: nothing else is using the tables this run will lock.
  const busy = (await client.query(
    `select pid, application_name, state, left(query, 60) as query from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'
        and state <> 'idle'`)).rows;
  results.otherActiveBackends = busy;
  console.log(`other active client backends: ${busy.length}`);
  for (const b of busy) console.log(`    ${b.pid} ${b.application_name} ${b.state}: ${b.query}`);

  try {
    await client.query('begin');
    await client.query(`set local statement_timeout = '10min'`);
    await client.query(`set local lock_timeout = '10s'`);
    await client.query(`set local idle_in_transaction_session_timeout = '2min'`);
    await client.query(`set local work_mem = '64MB'`); // seeding only; reset before measuring

    // --- Fixture, real rows, inserted directly. ---------------------------------
    const orgId = randomUUID();
    const siteId = randomUUID();
    const unitId = randomUUID();
    const users = { wide: randomUUID(), lab: randomUUID(), quiet: randomUUID(), none: randomUUID() };
    await client.query(`insert into public.organisations (id, name) values ($1, 'Measure axis E')`, [orgId]);
    await client.query(
      `insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
       values ($2::uuid, $1::uuid, null, 'site', 'AXE site', replace($2::uuid::text, '-', '_')::public.ltree, 'Africa/Johannesburg')`,
      [orgId, siteId]);
    await client.query(
      `insert into public.locations (id, org_id, parent_id, kind, name, path)
       select ${DEPT_ID('d')}, $1::uuid, $2::uuid, 'department', 'AXE dept ' || d,
              (replace($2::uuid::text, '-', '_') || '.' || replace((${DEPT_ID('d')})::text, '-', '_'))::public.ltree
       from generate_series(0, ${DEPTS - 1}) d`, [orgId, siteId]);
    await client.query(
      `insert into public.units_of_measure (id, org_id, code, name) values ($2::uuid, $1::uuid, 'AXE-U', 'Unit')`, [orgId, unitId]);
    await client.query(
      `insert into public.items (id, org_id, code, name, base_unit_id, tracking_mode)
       select ${ITEM_ID('i')}, $1::uuid, 'AXE-' || i, 'AXE item ' || i, $2::uuid,
              (case when i < 2000 and i % 5 < 3 then 'batch' else 'quantity' end)::public.tracking_mode
       from generate_series(0, ${DEPTS + 1}) i`, [orgId, unitId]);
    const ids = (await one(
      `select ${DEPT_ID('0')} as lab, ${DEPT_ID('1')} as quiet, ${ITEM_ID(String(DEPTS))} as rare,
              ${ITEM_ID(String(DEPTS + 1))} as "new"`, [orgId]));
    for (const u of Object.values(users)) {
      await client.query(`insert into public.memberships (org_id, user_id) values ($1, $2)`, [orgId, u]);
    }
    const rWide = (await one(`insert into public.roles (org_id, name, permissions)
      values ($1, 'AXE viewer', '{view_stock_detail,view_reports}') returning id`, [orgId])).id;
    const rDept = (await one(`insert into public.roles (org_id, name, permissions)
      values ($1, 'AXE technician', '{issue_stock,view_reports}') returning id`, [orgId])).id;
    await client.query(`insert into public.role_assignments (org_id, user_id, role_id, scope_location_id)
      values ($1, $2, $3, null), ($1, $4, $5, $6), ($1, $7, $5, $8)`,
      [orgId, users.wide, rWide, users.lab, rDept, ids.lab, users.quiet, ids.quiet]);
    const allLocations = (await one(
      `select array_agg(id) as a from public.locations where org_id = $1`, [orgId])).a;
    console.log(`fixture: organisation, 1 site, ${DEPTS} departments (${allLocations.length} locations), ` +
                `${DEPTS + 2} items, 4 members`);

    // --- Read what the swap must rebuild, before anything moves. ----------------
    await client.query(`set local search_path = ''`);
    const viewDef = (await one(
      `select pg_get_viewdef('steward_private.movement_effects'::regclass, true) as d`)).d;
    await client.query('set local search_path = "$user", public');
    if (!/public\.stock_movements/.test(viewDef)) {
      throw new ControlFailure(`C3 view definition is not schema-qualified: ${viewDef.slice(0, 80)}`);
    }
    const batchPolicies = (await client.query(
      `select policyname, cmd, roles::text[] as roles, qual, with_check, permissive
         from pg_policies where schemaname = 'public' and tablename = 'batches' order by policyname`)).rows;
    const batchFlags = await one(
      `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = 'public.batches'::regclass`);
    const batchGrants = await one(
      `select has_table_privilege('authenticated', 'public.batches', 'select') as auth_sel,
              has_table_privilege('anon', 'public.batches', 'select') as anon_sel`);

    // --- Copies, pilot chunk, disk guard. ----------------------------------------
    for (const t of TABLES) {
      await client.query(`create table public.${t}_axe (like public.${t} including all)`);
    }
    await client.query(
      'create table steward_private.batch_locations_axe (like steward_private.batch_locations including all)');
    let n = requested;
    const split = (total) => ({
      nm: Math.floor((total * 3) / 4 / 10) * 10,
      no: Math.floor(total / 4 / 10) * 10,
    });
    const seedLedger = (total, limit, offset) => {
      const { nm, no } = split(total);
      return client.query(LEDGER_SQL, [orgId, users.wide, nm, no, limit, offset]);
    };
    const t0 = Date.now();
    await client.query('savepoint seed');
    await seedLedger(n, PILOT, 0);
    const pilotBytes = Number((await one(`select pg_total_relation_size('public.stock_movements_axe') as b`)).b);
    const bytesPerRow = pilotBytes / PILOT;
    const projectedPeak = (rows) => dbBefore + bytesPerRow * rows * PEAK_FACTOR;
    results.ledgerBytesPerRow = Math.round(bytesPerRow);
    console.log(`pilot chunk: ${PILOT} rows, ${Math.round(bytesPerRow)} bytes/row; ` +
                `projected peak at N=${n}: ${MB(projectedPeak(n))} (cap ${MB(CAP_BYTES)})`);
    if (projectedPeak(n) > CAP_BYTES) {
      const fit = Math.floor((CAP_BYTES - dbBefore) / (bytesPerRow * PEAK_FACTOR) / 40) * 40;
      if (fit < 8000) throw new ControlFailure(`disk guard: no room for a meaningful run (fits ${fit})`);
      console.log(`DISK GUARD: scaling N from ${n} to ${fit}`);
      results.scaledDownFrom = n;
      n = fit;
      await client.query('rollback to savepoint seed');
      await seedLedger(n, PILOT, 0);
    }
    const { nm, no } = split(n);
    if (nm + no > PILOT) await seedLedger(n, nm + no - PILOT, PILOT);
    await client.query('release savepoint seed');
    const nt = Math.max(300, Math.floor((nm * 40) / 300 / 30) * 30);
    const nto = Math.floor(nt / 4);
    await client.query(BATCHES_SQL, [orgId]);
    await client.query(HOLDINGS_SQL);
    await client.query(TRANSFERS_SQL, [orgId, users.wide, nt, nto]);
    await client.query(`
      insert into steward_private.batch_locations_axe (org_id, location_id, batch_id, first_arrived_at)
      select org_id, to_location_id, batch_id, min(recorded_at) from public.stock_movements_axe
      where to_location_id is not null and batch_id is not null group by 1, 2, 3`);
    results.n = nm + no; results.measuredLedgerRows = nm; results.otherLedgerRows = no;
    results.measuredTransfers = nt; results.otherTransfers = nto;
    results.seedSeconds = ((Date.now() - t0) / 1000).toFixed(1);
    const sizes = {};
    for (const t of TABLES) {
      const r = await one(`select count(*)::int as n, pg_total_relation_size('public.${t}_axe') as b from public.${t}_axe`);
      sizes[t] = { rows: r.n, size: MB(Number(r.b)), bytesPerRow: Math.round(Number(r.b) / r.n) };
    }
    const bl = await one(`select count(*)::int as n, pg_total_relation_size('steward_private.batch_locations_axe') as b
                            from steward_private.batch_locations_axe`);
    sizes.batch_locations = { rows: bl.n, size: MB(Number(bl.b)), bytesPerRow: Math.round(Number(bl.b) / Math.max(1, bl.n)) };
    results.copies = sizes;
    console.log(`seeded in ${results.seedSeconds} s: ${JSON.stringify(sizes)}`);
    const seededDb = Number((await one('select pg_database_size(current_database()) as b')).b);
    results.dbAfterSeeding = MB(seededDb);
    if (seededDb > CAP_BYTES) throw new ControlFailure(`disk guard: ${MB(seededDb)} after seeding exceeds the cap`);
    console.log(`database after seeding: ${MB(seededDb)}`);

    // --- C1: each copy carries its original's indexes. ---------------------------
    console.log('\ncontrols');
    const names = {};
    for (const t of TABLES) {
      const orig = await indexKeys(client, `public.${t}`);
      const copy = await indexKeys(client, `public.${t}_axe`);
      let mapped = 0;
      for (const c of copy) {
        const match = orig.filter((o) => o.key === c.key);
        if (match.length === 1) { names[c.name] = match[0].name; mapped += 1; }
      }
      control(copy.length === orig.length && mapped === orig.length && orig.length > 0,
        `C1 index set ${t}`, `${copy.length} copy indexes map one-to-one onto ${orig.length} originals`);
    }
    {
      const orig = await indexKeys(client, 'steward_private.batch_locations');
      const copy = await indexKeys(client, 'steward_private.batch_locations_axe');
      let mapped = 0;
      for (const c of copy) {
        const match = orig.filter((o) => o.key === c.key);
        if (match.length === 1) { names[c.name] = match[0].name; mapped += 1; }
      }
      control(copy.length === orig.length && mapped === orig.length && orig.length > 0,
        'C1 index set batch_locations', `${copy.length} copy indexes map one-to-one onto ${orig.length} originals`);
    }
    results.controls.C1 = 'every copy maps one-to-one onto its original indexes';

    // --- Swap, then rebuild what a rename does not carry. -------------------------
    for (const t of TABLES) {
      await client.query(`alter table public.${t} rename to ${t}_real`);
      await client.query(`alter table public.${t}_axe rename to ${t}`);
    }
    await client.query('alter table steward_private.batch_locations rename to batch_locations_real');
    await client.query('alter table steward_private.batch_locations_axe rename to batch_locations');
    await client.query(`create or replace view steward_private.movement_effects as ${viewDef}`);
    await client.query('alter table public.batches enable row level security');
    if (batchFlags.force) await client.query('alter table public.batches force row level security');
    for (const p of batchPolicies) {
      const to = p.roles.map((r) => (r === 'public' ? 'public' : `"${r}"`)).join(', ');
      await client.query(
        `create policy ${p.policyname} on public.batches as ${p.permissive.toLowerCase()} for ${p.cmd.toLowerCase()} to ${to}` +
        `${p.qual ? ` using (${p.qual})` : ''}${p.with_check ? ` with check (${p.with_check})` : ''}`);
    }
    if (batchGrants.auth_sel) await client.query('grant select on public.batches to authenticated');
    if (batchGrants.anon_sel) await client.query('grant select on public.batches to anon');
    await client.query(`set local work_mem to default`);
    for (const t of TABLES) await client.query(`analyze public.${t}`);
    await client.query('analyze steward_private.batch_locations');
    results.workMem = (await one('show work_mem')).work_mem;

    const swapped = {};
    for (const t of TABLES) {
      const s = (await one(`select count(*)::int as n from public.${t}`)).n;
      const r = (await one(`select count(*)::int as n from public.${t}_real`)).n;
      swapped[t] = s;
      control(s === sizes[t].rows && r === originalRows[t], `C2 swap ${t}`,
        `public.${t} holds ${s} (seeded ${sizes[t].rows}); the real table holds ${r}`);
    }
    {
      const s2 = (await one('select count(*)::int as n from steward_private.batch_locations')).n;
      const r2 = (await one('select count(*)::int as n from steward_private.batch_locations_real')).n;
      swapped.batch_locations = s2;
      control(s2 === sizes.batch_locations.rows && r2 === originalRows.batch_locations, 'C2 swap batch_locations',
        `steward_private.batch_locations holds ${s2} (seeded ${sizes.batch_locations.rows}); the real table holds ${r2}`);
    }
    results.controls.C2 = swapped;

    const viewDeps = (await client.query(
      `select distinct d.refobjid::regclass::text as rel
         from pg_rewrite r join pg_depend d on d.objid = r.oid and d.classid = 'pg_rewrite'::regclass
        where r.ev_class = 'steward_private.movement_effects'::regclass
          and d.refclassid = 'pg_class'::regclass and d.refobjid <> r.ev_class`)).rows.map((r) => r.rel);
    const viewRows = (await one(
      `select (select count(*) from steward_private.movement_effects where org_id = $1)::int as v,
              (select count(*) filter (where from_location_id is not null) + count(*) filter (where to_location_id is not null)
                 from public.stock_movements where org_id = $1)::int as sides`, [orgId]));
    results.controls.C3 = control(
      viewDeps.length === 1 && viewDeps[0] === 'stock_movements' && viewRows.v === viewRows.sides && viewRows.v > 0,
      'C3 view rebound', `movement_effects depends on ${viewDeps.join(', ')}; ${viewRows.v} effect rows, ${viewRows.sides} ledger sides`);

    const policyNow = (await client.query(
      `select policyname, qual from pg_policies where schemaname = 'public' and tablename = 'batches' order by policyname`)).rows;
    const flagsNow = await one(
      `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = 'public.batches'::regclass`);
    const seenBy = {};
    for (const who of ['none', 'wide']) {
      seenBy[who] = (await asUser(client, users[who], () => one(`select count(*)::int as n from public.batches`))).n;
    }
    results.controls.C4 = control(
      policyNow.length === batchPolicies.length
        && policyNow.every((p, i) => p.qual === batchPolicies[i].qual && p.policyname === batchPolicies[i].policyname)
        && flagsNow.rls === batchFlags.rls && flagsNow.force === batchFlags.force
        && seenBy.none === 0 && seenBy.wide === 30000,
      'C4 batches policy', `${policyNow.length} policies with the original text, rls ${flagsNow.rls}, force ${flagsNow.force}; ` +
        `no-keys member sees ${seenBy.none}, organisation-wide viewer sees ${seenBy.wide}`);

    const t5 = Date.now();
    const unreconciled = (await one(
      `select count(*)::int as n from steward_private.reconcile_holdings_full($1)`, [orgId])).n;
    results.reconcileFullMs = Date.now() - t5;
    results.controls.C5 = control(unreconciled === 0, 'C5 coherent seed',
      `reconcile_holdings_full for the measured organisation: ${unreconciled} rows, ${results.reconcileFullMs} ms`);

    const dist = await one(
      `select count(*) filter (where from_location_id = $2 or to_location_id = $2)::int as quiet,
              count(*) filter (where from_location_id = $3 or to_location_id = $3)::int as lab,
              count(*) filter (where item_id = $4)::int as rare,
              count(*) filter (where item_id = $5)::int as "new",
              count(*)::int as measured
         from public.stock_movements where org_id = $1`, [orgId, ids.quiet, ids.lab, ids.rare, ids.new]);
    const tq = (await one(`select count(*)::int as n from public.transfers where org_id = $1 and from_location_id = $2`,
      [orgId, ids.quiet])).n;
    const labShare = dist.lab / dist.measured;
    // The Lab is drawn per block at 5%: allow four standard deviations of the
    // block count, so a pilot's few hundred blocks are judged fairly.
    const labTolerance = 4 * Math.sqrt((0.05 * 0.95) / (nm / 10)) + 0.002;
    results.distribution = { ...dist, quietTransfers: tq, labShare: Number(labShare.toFixed(4)),
                             labTolerance: Number(labTolerance.toFixed(4)) };
    control(dist.quiet === 300 && dist.rare === 20 && dist.new === 0 && tq === 30
      && Math.abs(labShare - 0.05) < labTolerance && dist.measured === nm,
      'C3b distribution', JSON.stringify(results.distribution));

    // --- Readers, shapes, oracles. ------------------------------------------------
    const readers = {
      wide: { user: users.wide, own: ids.lab, vis: allLocations },
      lab: { user: users.lab, own: ids.lab, vis: [ids.lab] },
      quiet: { user: users.quiet, own: ids.quiet, vis: [ids.quiet] },
    };
    for (const r of Object.values(readers)) {
      r.item = (await one(
        `select item_id from public.stock_movements where org_id = $1
            and (from_location_id = any ($2::uuid[]) or to_location_id = any ($2::uuid[]))
          group by 1 order by count(*) desc limit 1`, [orgId, r.vis])).item_id;
      const hc = (await one(`select count(*)::int as n from public.stock_holdings
                              where org_id = $1 and location_id = any ($2::uuid[])`, [orgId, r.vis])).n;
      r.holdings = hc;
      r.holdingCursor = (await one(`select id from public.stock_holdings where org_id = $1 and location_id = any ($2::uuid[])
                                     order by id offset $3 limit 1`, [orgId, r.vis, Math.floor(hc / 2)])).id;
      const mc = (await one(`select count(*)::int as n from public.stock_movements where org_id = $1
                              and (from_location_id = any ($2::uuid[]) or to_location_id = any ($2::uuid[]))`,
                            [orgId, r.vis])).n;
      r.movements = mc;
      r.movementCursor = (await one(`select id from public.stock_movements where org_id = $1
                                       and (from_location_id = any ($2::uuid[]) or to_location_id = any ($2::uuid[]))
                                     order by occurred_at desc, id desc offset $3 limit 1`,
                                    [orgId, r.vis, Math.floor(mc / 2)])).id;
      r.batches = (await one(`select count(distinct batch_id)::int as n from public.stock_movements
                               where org_id = $1 and batch_id is not null and to_location_id = any ($2::uuid[])`,
                             [orgId, r.vis])).n;
    }
    results.readers = Object.fromEntries(Object.entries(readers).map(([k, r]) => [k,
      { visibleLocations: r.vis.length, holdings: r.holdings, movements: r.movements, batchesBroughtIn: r.batches }]));
    console.log(`readers: ${JSON.stringify(results.readers)}`);

    const SHAPES = {
      H1: { kind: 'holdings', what: 'holdings, unfiltered' },
      H2: { kind: 'holdings', what: 'holdings, item filter', item: true },
      H3: { kind: 'holdings', what: 'holdings, own location', loc: true },
      H4: { kind: 'holdings', what: 'holdings, deep page', after: 'holdingCursor' },
      M1: { kind: 'movements', what: 'movements, unfiltered' },
      M2: { kind: 'movements', what: 'movements, item filter', item: true },
      M3: { kind: 'movements', what: 'movements, own location', loc: true },
      M4: { kind: 'movements', what: 'movements, deep page', after: 'movementCursor' },
      T1: { kind: 'transfers', what: 'transfers, unfiltered' },
      T2: { kind: 'transfers', what: "transfers, status 'dispatched'", status: 'dispatched' },
      T3: { kind: 'transfers', what: 'transfers, overdue only', overdue: true },
      R1: { kind: 'reconcile', what: 'reconcile one location', loc: true },
      R2: { kind: 'reconcile', what: 'reconcile one item', item: true, wideOnly: true },
      V1: { kind: 'visloc', what: 'visible_location_ids()' },
      V2: { kind: 'visbatch', what: 'visible_batch_ids()' },
      V3: { kind: 'rlsbatch', what: 'client SELECT on batches, limit 50' },
    };
    const SQL = {
      holdings: 'select id from public.list_stock_holdings($1::uuid, $2::uuid, $3::uuid, $4::int)',
      movements: 'select id from public.list_stock_movements($1::uuid, $2::uuid, $3::uuid, $4::int)',
      transfers: 'select id from public.list_transfers($1::public.transfer_status, $2::boolean, null::uuid, $3::int)',
      reconcile: 'select count(*)::int as n from steward_private.reconcile_holdings($1::uuid, $2::uuid)',
      visloc: 'select cardinality(steward_private.visible_location_ids()) as n',
      visbatch: 'select cardinality(steward_private.visible_batch_ids()) as n',
      rlsbatch: 'select id from public.batches limit 50',
    };
    const MAIN = {
      holdings: (q) => /from public\.stock_holdings h/.test(q) && /order by h\.id/.test(q),
      movements: (q) => /from public\.stock_movements m/.test(q) && /order by m\.occurred_at/.test(q),
      transfers: (q) => /from public\.transfers t/.test(q) && /order by t\.dispatched_at/.test(q),
      reconcile: (q) => /with ledger as/.test(q),
      visloc: (q) => /array_agg\(l\.id\)/.test(q),
      visbatch: (q) => /array_agg\(distinct m\.batch_id\)/.test(q),
      rlsbatch: (q) => q === SQL.rlsbatch,
    };
    const params = (s, r) => {
      if (s.kind === 'holdings' || s.kind === 'movements') {
        return [s.item ? r.item : null, s.loc ? r.own : null, s.after ? r[s.after] : null, PAGE];
      }
      if (s.kind === 'transfers') return [s.status ?? null, s.overdue ?? false, PAGE];
      if (s.kind === 'reconcile') return [s.loc ? r.own : null, s.item ? r.item : null];
      return [];
    };
    async function oracle(s, r) {
      const [item, loc, after] = [s.item ? r.item : null, s.loc ? r.own : null, s.after ? r[s.after] : null];
      if (s.kind === 'holdings') {
        return (await client.query(
          `select id from public.stock_holdings h where h.org_id = $1 and h.location_id = any ($2::uuid[])
              and ($3::uuid is null or h.item_id = $3) and ($4::uuid is null or h.location_id = $4)
              and ($5::uuid is null or h.id > $5) order by h.id limit ${PAGE}`,
          [orgId, r.vis, item, loc, after])).rows.map((x) => x.id);
      }
      if (s.kind === 'movements') {
        return (await client.query(
          `select id from public.stock_movements m where m.org_id = $1
              and (m.from_location_id = any ($2::uuid[]) or m.to_location_id = any ($2::uuid[]))
              and ($3::uuid is null or m.item_id = $3)
              and ($4::uuid is null or m.from_location_id = $4 or m.to_location_id = $4)
              and ($5::uuid is null or (m.occurred_at, m.id)
                    < ((select c.occurred_at from public.stock_movements c where c.id = $5), $5))
            order by m.occurred_at desc, m.id desc limit ${PAGE}`,
          [orgId, r.vis, item, loc, after])).rows.map((x) => x.id);
      }
      if (s.kind === 'transfers') {
        return (await client.query(
          `select id from public.transfers t where t.org_id = $1
              and (t.from_location_id = any ($2::uuid[]) or t.to_location_id = any ($2::uuid[]))
              and ($3::public.transfer_status is null or t.status = $3)
              and (not $4::boolean or (t.status in ('dispatched', 'part_received')
                                        and t.dispatched_at < now() - interval '7 days'))
            order by t.dispatched_at desc, t.id desc limit ${PAGE}`,
          [orgId, r.vis, s.status ?? null, s.overdue ?? false])).rows.map((x) => x.id);
      }
      if (s.kind === 'reconcile') return [0];
      if (s.kind === 'visloc') return [r.vis.length];
      if (s.kind === 'visbatch') return [r === readers.wide ? 30000 : r.batches];
      if (s.kind === 'rlsbatch') return [Math.min(PAGE, r === readers.wide ? 30000 : r.batches)];
      throw new Error(`no oracle for ${s.kind}`);
    }
    for (const [rk, r] of Object.entries(readers)) {
      r.oracles = {};
      for (const [sk, s] of Object.entries(SHAPES)) {
        if (s.wideOnly && rk !== 'wide') continue;
        r.oracles[sk] = await oracle(s, r);
      }
    }

    // --- Three passes per call. ------------------------------------------------------
    // Logging every nested statement floods the client: the batches policy and
    // visible_location_ids() run a helper function PER ROW, and each execution
    // would come back as a plan notice (the first pilot spent 40 minutes on
    // that and measured mostly its own logging). So:
    //   1. correctness: one plain call, logging off, checked against its oracle,
    //      with the helper functions it executed counted from
    //      pg_stat_xact_user_functions (track_functions = all, this transaction);
    //   2. timing: three EXPLAIN (ANALYZE, TIMING OFF) runs of the top-level call,
    //      logging off: server time including every nested function;
    //   3. plans: one call with auto_explain at a CAPTURE_MS threshold, above a
    //      helper body's tens of microseconds, so only real statements log.
    const CAPTURE_MS = 0.5;
    for (const setting of ['log_nested_statements = on', 'log_analyze = on', 'log_buffers = on',
      'log_timing = on', `log_format = 'json'`, 'log_level = notice', 'log_min_duration = -1']) {
      await client.query(`set local auto_explain.${setting}`);
    }
    let countHelpers = true;
    await client.query('savepoint track_functions');
    try {
      await client.query(`set local track_functions = 'all'`);
      await client.query('release savepoint track_functions');
    } catch (e) {
      await client.query('rollback to savepoint track_functions');
      countHelpers = false;
      console.log(`track_functions refused (${e.code}); helper calls will not be counted`);
    }
    results.helperCounting = countHelpers;
    const HELPERS = ['current_org_id', 'detail_org_wide', 'visible_location_ids', 'visible_batch_ids',
      'has_permission', 'has_permission_org_wide', 'site_of'];
    const helperCalls = async () => {
      if (!countHelpers) return {};
      const { rows } = await client.query(
        `select funcname, sum(calls)::bigint as calls from pg_stat_xact_user_functions
          where funcname = any ($1::text[]) group by funcname`, [HELPERS]);
      return Object.fromEntries(rows.map((r) => [r.funcname, Number(r.calls)]));
    };

    async function call(rk, sk) {
      const r = readers[rk];
      const s = SHAPES[sk];
      const sql = SQL[s.kind];
      const args = params(s, r);

      // 1. Correctness and helper counts.
      const before = await helperCalls();
      const t = Date.now();
      const { rows } = await asUser(client, r.user, () => client.query(sql, args));
      const wallMs = Date.now() - t;
      const afterCounts = await helperCalls();
      const helpers = {};
      for (const h of HELPERS) {
        const d = (afterCounts[h] ?? 0) - (before[h] ?? 0);
        if (d) helpers[h] = d;
      }
      let got;
      if (['holdings', 'movements', 'transfers'].includes(s.kind)) got = rows.map((x) => x.id);
      else if (s.kind === 'rlsbatch') got = [rows.length];
      else got = [rows[0].n];
      const want = r.oracles[sk];
      if (got.length !== want.length || got.some((v, i) => v !== want[i])) {
        throw new ControlFailure(`C7 correctness FAILED for ${rk}/${sk}: got ${got.length} ` +
                                 `(${String(got[0]).slice(0, 12)}), oracle ${want.length} (${String(want[0]).slice(0, 12)})`);
      }

      // 2. Server time, three runs.
      const serverMs = [];
      for (let i = 0; i < 3; i += 1) {
        const ex = await asUser(client, r.user, () => client.query(
          `explain (analyze, timing off, summary on, format json) ${sql}`, args));
        serverMs.push(Number(ex.rows[0]['QUERY PLAN'][0]['Execution Time'].toFixed(2)));
      }

      // 3. Plans above the capture threshold.
      await client.query(`set local auto_explain.log_min_duration = '${CAPTURE_MS}ms'`);
      notices.length = 0;
      try {
        await asUser(client, r.user, () => client.query(sql, args));
      } finally {
        await client.query('set local auto_explain.log_min_duration = -1');
      }
      const plans = notices
        .map((msg) => {
          const at = msg.indexOf('{');
          if (at < 0) return null;
          const duration = Number((/duration: ([\d.]+) ms/.exec(msg) ?? [])[1]);
          try { return { duration, ...JSON.parse(msg.slice(at)) }; } catch { return null; }
        })
        .filter(Boolean);
      const main = plans.filter((p) => MAIN[s.kind](p['Query Text']));
      const vis = plans.filter((p) => MAIN.visloc(p['Query Text']));
      const m = main.length ? main[main.length - 1].Plan : null;
      const sorted = [...serverMs].sort((a, b) => a - b);
      return {
        reader: rk,
        shape: sk,
        rows: got.length,
        serverMs: sorted[1],
        serverRuns: serverMs,
        wallMs,
        helpers,
        notices: notices.length,
        visibleSetMs: vis.length ? Number(vis.reduce((a, v) => a + v.duration, 0).toFixed(2)) : null,
        main: m ? {
          mode: isGeneric(m) ? 'generic' : 'custom',
          ms: Number(m['Actual Total Time'].toFixed(2)),
          walked: sumKey(m, 'Rows Removed by Filter'),
          buffers: (m['Shared Hit Blocks'] ?? 0) + (m['Shared Read Blocks'] ?? 0),
          plan: shape(m, names),
        } : `under ${CAPTURE_MS} ms, not captured`,
      };
    }
    const runShape = async (label, rk, sk) => {
      const res = await call(rk, sk);
      (results.calls[label] ??= []).push(res);
      const mm = typeof res.main === 'string' ? res.main
        : `${res.main.ms} ms walked ${res.main.walked} ${res.main.plan}`;
      console.log(`${label.padEnd(18)} ${rk.padEnd(5)} ${sk} rows ${String(res.rows).padStart(5)} ` +
        `server ${String(res.serverMs).padStart(9)} ms  helpers ${JSON.stringify(res.helpers)}  main ${mm}`);
      return res;
    };

    console.log(`\n[${new Date().toISOString()}] measuring`);
    for (const rk of Object.keys(readers)) {
      for (const [sk, s] of Object.entries(SHAPES)) {
        if (s.wideOnly && rk !== 'wide') continue;
        await runShape('baseline', rk, sk);
      }
    }
    // C6: the capture is live. The slowest baseline call's main statement must
    // have been captured, so "not captured" means fast, not missed.
    const baseline = results.calls.baseline;
    const slowest = baseline.reduce((a, c) => (c.serverMs > a.serverMs ? c : a));
    results.controls.C6 = control(typeof slowest.main !== 'string',
      'C6 capture', `slowest call ${slowest.reader}/${slowest.shape} (${slowest.serverMs} ms) captured its main plan; ` +
        `${baseline.filter((c) => typeof c.main !== 'string').length} of ${baseline.length} main statements above ${CAPTURE_MS} ms`);
    results.controls.C7 = 'every call matched its oracle';
    console.log('  ok  C7 correctness: every call returned exactly the oracle rows, in order');

    // The no-keys member: nothing, and reconciliation refused.
    const noneSees = {};
    for (const [label, sql, p] of [
      ['holdings', SQL.holdings, [null, null, null, PAGE]],
      ['movements', SQL.movements, [null, null, null, PAGE]],
      ['transfers', SQL.transfers, [null, false, PAGE]],
      ['batches', SQL.rlsbatch, []],
    ]) {
      noneSees[label] = (await asUser(client, users.none, () => client.query(sql, p))).rows.length;
    }
    await client.query('savepoint none_reconcile');
    let refusal = null;
    try {
      await setUser(client, users.none);
      await client.query(SQL.reconcile, [ids.lab, null]);
    } catch (e) { refusal = e.code; }
    await client.query('rollback to savepoint none_reconcile');
    results.controls.C7none = control(Object.values(noneSees).every((v) => v === 0) && refusal === '42501',
      'C7 no-keys member', `${JSON.stringify(noneSees)}; reconcile refused with ${refusal}`);

    results.peakDbBaseline = MB(Number((await one('select pg_database_size(current_database()) as b')).b));

    // --- Candidate remedies, each inside a savepoint. -----------------------------
    // Each probe index is estimated at 130 bytes per ledger or transfer row;
    // a probe that would take the database past the cap is skipped, not run.
    const probe = async (label, ddl, rowsIndexed, fn) => {
      const now = Number((await one('select pg_database_size(current_database()) as b')).b);
      const projected = now + rowsIndexed * 130 * ddl.length;
      if (projected > CAP_BYTES) {
        results.probes[label] = { ddl, skipped: `projected ${MB(projected)} exceeds the cap ${MB(CAP_BYTES)}` };
        console.log(`PROBE ${label} SKIPPED: projected ${MB(projected)}`);
        return;
      }
      await client.query(`savepoint ${label}`);
      try {
        // Logging stays off: call() raises it to the capture threshold only for
        // its own capture pass.
        await client.query('set local auto_explain.log_min_duration = -1');
        for (const d of ddl) await client.query(d);
        results.probes[label] = { ddl, peakDb: MB(Number((await one('select pg_database_size(current_database()) as b')).b)) };
        await fn();
      } finally {
        await client.query(`rollback to savepoint ${label}`);
      }
    };
    // A remedy's rewritten query, as the owner: a definer function would run it
    // as postgres, and no client role may read the ledger directly. Logging is
    // already off here.
    const explainOwner = async (sql, p) => {
      const { rows } = await client.query(`explain (analyze, buffers, format json) ${sql}`, p);
      const top = rows[0]['QUERY PLAN'][0];
      return { ms: Number(top['Execution Time'].toFixed(2)),
               buffers: (top.Plan['Shared Hit Blocks'] ?? 0) + (top.Plan['Shared Read Blocks'] ?? 0),
               plan: shape(top.Plan, names) };
    };
    const ledgerRows = swapped.stock_movements;
    const transferRows = swapped.transfers;

    // The remedy probes ran before the remedies existed; after them, a run may
    // skip them (--no-probes) and measure the remedies themselves.
    if (!process.argv.includes('--no-probes')) {
      // E4: a from-side location index for reconciliation.
      await probe('e4_from_index',
        ['create index axe_probe_from on public.stock_movements (org_id, from_location_id, item_id)'],
        ledgerRows, async () => {
          for (const rk of ['wide', 'lab', 'quiet']) await runShape('e4_from_index', rk, 'R1');
        });

      // E1: per-side location-time indexes; the list function as written, then
      // the rewritten query (two ordered scans merged) a remedy would use.
      await probe('e1_location_time',
        ['create index axe_probe_to_time on public.stock_movements (org_id, to_location_id, occurred_at desc, id desc)',
         'create index axe_probe_from_time on public.stock_movements (org_id, from_location_id, occurred_at desc, id desc)'],
        ledgerRows, async () => {
          for (const rk of ['lab', 'quiet']) await runShape('e1_location_time', rk, 'M1');
          results.probes.e1_location_time.rewritten = {};
          for (const rk of ['lab', 'quiet']) {
            const rewritten = `
              select * from (
                (select m.id, m.occurred_at from public.stock_movements m
                  where m.org_id = $1 and m.from_location_id = any ($2::uuid[])
                  order by m.occurred_at desc, m.id desc limit ${PAGE})
                union
                (select m.id, m.occurred_at from public.stock_movements m
                  where m.org_id = $1 and m.to_location_id = any ($2::uuid[])
                  order by m.occurred_at desc, m.id desc limit ${PAGE})
              ) u order by u.occurred_at desc, u.id desc limit ${PAGE}`;
            results.probes.e1_location_time.rewritten[rk] = await explainOwner(rewritten, [orgId, readers[rk].vis]);
          }
        });

      // E3: a partial index on open transfers.
      await probe('e3_open_transfers',
        [`create index axe_probe_open on public.transfers (org_id, dispatched_at desc, id desc)
            where status in ('dispatched', 'part_received')`],
        transferRows, async () => {
          for (const rk of ['wide', 'lab', 'quiet']) {
            await runShape('e3_open_transfers', rk, 'T3');
            await runShape('e3_open_transfers', rk, 'T2');
          }
        });

      // E5: a covering index for "batches brought to a location". The copy's
      // visibility map is unset inside the transaction, so an index-only scan
      // still fetches heap pages here; heap fetches are reported.
      await probe('e5_to_batch',
        ['create index axe_probe_to_batch on public.stock_movements (to_location_id) include (batch_id)'],
        ledgerRows, async () => {
          for (const rk of ['lab', 'quiet']) {
            await runShape('e5_to_batch', rk, 'V2');
            await runShape('e5_to_batch', rk, 'V3');
          }
        });

    }
    // --- Report. ------------------------------------------------------------------
    console.log(`\nN = ${results.n} (${nm} measured organisation), transfers ${nt} + ${nto}; ` +
                `baseline peak database ${results.peakDbBaseline}`);
    console.log('(per-call lines above; full detail in the JSON)');
    console.log('\n## probes');
    console.log(JSON.stringify(results.probes, null, 2));
  } catch (error) {
    failed = true;
    console.error(`FAIL ${error.message}`);
    results.failure = error.message;
    exitCode = 1;
  } finally {
    try { await client.query('rollback'); } catch { /* connection already gone */ }
    let post = client;
    try { await client.query('select 1'); } catch {
      post = new Client({ connectionString: process.env.STEWARD_DB_URL, application_name: `${APP}-post` });
      await post.connect();
    }
    try {
      for (const t of ['organisations', 'memberships', 'roles', 'role_assignments', 'items',
        'locations', 'units_of_measure', 'reason_codes', 'audit_log']) {
        const exists = (await post.query(`select to_regclass($1) as r`, [`public.${t}`])).rows[0].r;
        if (exists) await post.query(`vacuum (analyze) public.${t}`);
      }
      const after = (await post.query(`select pg_database_size(current_database()) as b`)).rows[0];
      results.dbAfter = MB(Number(after.b));
      const grew = Number(after.b) - dbBefore;
      console.log('\npost-run controls');
      console.log(`  ${grew <= 2 * 1048576 ? 'ok ' : 'BAD'} C8 residue: database ${MB(dbBefore)} -> ${MB(Number(after.b))}`);
      let reverted = true;
      const state = {};
      for (const t of TABLES) {
        const r = (await post.query(
          `select to_regclass($1) as real_left, to_regclass($2) as copy_left,
                  (select count(*)::int from ${'public.' + t}) as n`,
          [`public.${t}_real`, `public.${t}_axe`])).rows[0];
        state[t] = r;
        if (r.real_left || r.copy_left || r.n !== originalRows[t]) reverted = false;
      }
      {
        const r = (await post.query(
          `select to_regclass('steward_private.batch_locations_real') as real_left,
                  to_regclass('steward_private.batch_locations_axe') as copy_left,
                  (select count(*)::int from steward_private.batch_locations) as n`)).rows[0];
        state.batch_locations = r;
        if (r.real_left || r.copy_left || r.n !== originalRows.batch_locations) reverted = false;
      }
      const viewDep = (await post.query(
        `select distinct d.refobjid::regclass::text as rel
           from pg_rewrite r join pg_depend d on d.objid = r.oid and d.classid = 'pg_rewrite'::regclass
          where r.ev_class = 'steward_private.movement_effects'::regclass
            and d.refclassid = 'pg_class'::regclass and d.refobjid <> r.ev_class`)).rows.map((r) => r.rel);
      if (viewDep.length !== 1 || viewDep[0] !== 'stock_movements') reverted = false;
      console.log(`  ${reverted ? 'ok ' : 'BAD'} C9 reverted: ${JSON.stringify(state)}; view reads ${viewDep.join(', ')}`);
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

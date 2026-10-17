/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Read-path plan tests (docs/superpowers/plans/2026-10-15-read-path-plan-tests.md).
 *
 * Every visibility-filtered read, for every kind of reader, planned against a
 * seeded organisation: a small, in-suite version of the axis E harness
 * (scripts/measure-scoped-reads.cjs). It asserts plan SHAPE, not time: a shape
 * holds at this volume where a time does not.
 *
 * Why. The organisation-wide short circuit (2026-10-15) passed every test, was
 * pushed, and only the harness showed it turning a department member's read of
 * batches into a walk of the whole organisation (29,981 rows for 19). Every
 * volume defect found so far has had that signature: a reader whose share of
 * the organisation is tiny reading rows in proportion to the organisation (the
 * quiet department's 46,400-row movement walk, the 37,110-row transfer walk).
 *
 * What. One fixture for the file, in a transaction that always rolls back:
 * an organisation with a site, 50 departments (department 0 busy, about 5% of
 * activity; department 1 quiet, a handful of rows), seeded copies of the eight
 * tables the reads touch swapped in under their real names
 * (tests/helpers/volume-fixture.ts). Readers: organisation-wide, site-scoped,
 * busy, quiet, and a member with no keys. Per read and reader:
 *   - the rows are exactly an oracle's, read as the owner, so no plan
 *     assertion passes over an empty or wrong result;
 *   - the quiet department reads no table in proportion to the organisation:
 *     no scan removes by filter a tenth or more of the organisation's rows in
 *     that table. A busy reader's page legitimately walks about page / share
 *     rows, which at this volume can exceed a tenth, and does not grow with the
 *     organisation; the quiet reader is the one whose walks can only be the
 *     organisation's (a refinement of the plan's wording, recorded there);
 *   - a client read of batches, serials or snapshots tests the visible set as
 *     an index condition, removing nothing by filter, for every reader.
 * Nested plans are captured with auto_explain at 0 ms: safe because R1 made the
 * visibility helpers run once per query (Observation 132). A negative control
 * puts the short circuit's OR back on the copied batches policy and the quiet
 * reader's batch read must then fail the same checks.
 *
 * The collaboration stage (2026-10-16) added three visibility-filtered reads:
 * the availability directory, the request list (unfiltered and awaiting the
 * reader's approval) and the reader's own notifications. requests and
 * notifications are seeded and swapped in like the rest, and every reader's
 * role carries the three collaboration keys at its own scope.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, asUser } from '../helpers/db';
import { swapInSeededCopies, copyOf, type SwapTable } from '../helpers/volume-fixture';

const DEPTS = 50; // department 0 busy, department 1 quiet
const ITEMS = 60; // 0..49 quantity- or batch-tracked; 50..59 serial-tracked
const BLOCKS = 1500; // ten movements each: 15,000 in the measured organisation
const OTHER_MOVEMENTS = 5000; // another tenant's, so org_id is not the whole table
const BATCHES_PER_ITEM = 100; // the ledger uses three per batch-tracked item
const TRANSFERS = 3000;
const SERIALS = 2000;
const REQUESTS = 3000; // the quiet department raises exactly ten
const NOTES = 10000; // notifications: 25 for the quiet reader, none for the no-keys member
const PAGE = 50;
const SPAN = 3 * 365 * 86400;
const TIMEOUT = 180_000;

const TABLES: SwapTable[] = [
  { schema: 'public', table: 'stock_movements' },
  { schema: 'public', table: 'stock_holdings' },
  { schema: 'public', table: 'transfers' },
  { schema: 'public', table: 'transfer_discrepancies' },
  { schema: 'public', table: 'batches' },
  { schema: 'public', table: 'serials' },
  { schema: 'public', table: 'stock_ledger_snapshots' },
  { schema: 'steward_private', table: 'batch_locations' },
  { schema: 'steward_private', table: 'serial_locations' },
  { schema: 'public', table: 'requests' },
  { schema: 'public', table: 'notifications' },
];
const copy = (table: string) => copyOf(TABLES.find((t) => t.table === table)!);

// Ids derived from the organisation ($1), so the fixture and the seed agree
// without passing thousands of ids around.
const DEPT = (d: string) => `md5('rp-dept:' || $1::uuid::text || ':' || (${d}))::uuid`;
const ITEM = (i: string) => `md5('rp-item:' || $1::uuid::text || ':' || (${i}))::uuid`;
const BATCH = (b: string) => `md5('rp-batch:' || $1::uuid::text || ':' || (${b}))::uuid`;
const SERIAL = (s: string) => `md5('rp-serial:' || $1::uuid::text || ':' || (${s}))::uuid`;
const TRANSFER = (k: string) => `md5('rp-transfer:' || $1::uuid::text || ':' || (${k}))::uuid`;
// Deterministic pseudo-random in [0, 1).
const HR = (tag: string, expr: string) =>
  `((('x' || substr(md5('${tag}:' || (${expr})::text), 1, 8))::bit(32)::bigint & 4294967295)::float8 / 4294967296.0)`;
const AT = (n: string, of: number) =>
  `now() - interval '3 years' + make_interval(secs => ${SPAN}::float8 * ((${n})::float8 / ${of}))`;
// The department of a ledger block or a transfer: quiet for a fixed few, busy
// for about 5%, the rest spread over departments 2..49.
const DEPT_OF = (n: string, quietEvery: number, tag: string) =>
  `case when (${n}) % ${quietEvery} = 7 then 1 when ${HR(tag, n)} < 0.05 then 0
        else 2 + ((${n}) * 7919) % ${DEPTS - 2} end`;

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Cond'?: string;
  'Rows Removed by Filter'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};
type ReaderKey = 'wide' | 'site' | 'busy' | 'quiet' | 'none';
type Reader = {
  user: string;
  own: string;
  vis: string[];
  item: string | null;
  fefoItem: string | null;
  holdingCursor: string | null;
  movementCursor: string | null;
  discrepancyTransfer: string | null;
};

let client: PoolClient;
let orgId = '';
const readers = {} as Record<ReaderKey, Reader>;
const orgRows: Record<string, number> = {};

async function buildFixture() {
  orgId = randomUUID();
  const siteId = randomUUID();
  const unitId = randomUUID();
  const users = Object.fromEntries(
    (['wide', 'site', 'busy', 'quiet', 'none'] as ReaderKey[]).map((k) => [k, randomUUID()]),
  ) as Record<ReaderKey, string>;
  const q = (sql: string, params: unknown[] = [orgId]) => client.query(sql, params);

  // --- Real rows: the organisation, its locations, items and members. ----------
  await q(`insert into public.organisations (id, name) values ($1, 'Read-path plans')`);
  await q(
    `insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
     values ($2::uuid, $1::uuid, null, 'site', 'Site', steward_private.uuid_to_label($2::uuid)::ltree, 'UTC')`,
    [orgId, siteId]);
  await q(
    `insert into public.locations (id, org_id, parent_id, kind, name, path)
     select ${DEPT('d')}, $1::uuid, $2::uuid, 'department', 'Dept ' || d,
            (steward_private.uuid_to_label($2::uuid) || '.' || steward_private.uuid_to_label(${DEPT('d')}))::ltree
     from generate_series(0, ${DEPTS - 1}) d`, [orgId, siteId]);
  await q(`insert into public.units_of_measure (id, org_id, code, name) values ($2, $1, 'U', 'Unit')`, [orgId, unitId]);
  await q(
    `insert into public.items (id, org_id, code, name, base_unit_id, tracking_mode)
     select ${ITEM('i')}, $1::uuid, 'RP-' || i, 'Item ' || i, $2::uuid,
            (case when i >= 50 then 'serial' when i % 5 < 3 then 'batch' else 'quantity' end)::public.tracking_mode
     from generate_series(0, ${ITEMS - 1}) i`, [orgId, unitId]);
  for (const u of Object.values(users)) {
    await q(`insert into public.memberships (org_id, user_id) values ($1, $2)`, [orgId, u]);
  }
  const role = async (name: string, permissions: string) => (await q(
    `insert into public.roles (org_id, name, permissions) values ($1, $2, $3::public.permission_key[]) returning id`,
    [orgId, name, permissions])).rows[0].id as string;
  // The collaboration keys sit beside each role's own, at the same scope, so a
  // reader's availability and request sets are its detail set.
  const collaboration = 'view_cross_department_availability,raise_request,approve_request';
  const viewer = await role('Viewer', `{view_stock_detail,view_reports,${collaboration}}`);
  const technician = await role('Technician', `{issue_stock,view_reports,${collaboration}}`);
  const { rows: depts } = await q(`select ${DEPT('0')} as busy, ${DEPT('1')} as quiet`);
  const [busy, quiet] = [depts[0].busy as string, depts[0].quiet as string];
  await q(
    `insert into public.role_assignments (org_id, user_id, role_id, scope_location_id)
     values ($1, $2, $3, null), ($1, $4, $3, $5), ($1, $6, $7, $8), ($1, $9, $7, $10)`,
    [orgId, users.wide, viewer, users.site, siteId, users.busy, technician, busy, users.quiet, quiet]);

  // --- Seeded copies, swapped in. ----------------------------------------------
  const counts = await swapInSeededCopies(client, TABLES, async () => {
    // The ledger: blocks of ten sharing one placement, five receipts of 10, four
    // issues of 1 and one transfer of 1 to another department, receipts first,
    // so holdings computed from it never go negative. The quiet department
    // holds exactly three blocks.
    await q(
      `with b as (
         select g as blk, ${DEPT_OF('g', 500, 'rp-busy')} as dept from generate_series(0, ${BLOCKS - 1}) g
       ), bi as (
         select blk, dept, case when dept = 1 then 0 else (dept * 7 + blk) % 50 end as item,
                2 + (blk * 31 + 5) % ${DEPTS - 2} as od
         from b
       ), r as (
         select blk * 10 + k as n, dept, item, k,
                case when od = dept then 2 + ((od - 1) % ${DEPTS - 2}) else od end as other,
                case when item % 5 < 3 then ${BATCH(`item * ${BATCHES_PER_ITEM} + blk % 3`)} end as batch_id
         from bi cross join generate_series(0, 9) k
       )
       insert into ${copy('stock_movements')}
         (org_id, item_id, batch_id, from_location_id, to_location_id, quantity, movement_type, reason_code,
          acting_user_id, client_generated_id, occurred_at, recorded_at)
       select $1, ${ITEM('item')}, batch_id,
              case when k >= 5 then ${DEPT('dept')} end,
              case when k < 5 then ${DEPT('dept')} when k = 9 then ${DEPT('other')} end,
              case when k < 5 then 10 else 1 end,
              (case when k < 5 then 'receipt' when k < 9 then 'issue' else 'transfer_out' end)::public.movement_type,
              'MEASURE', $2, gen_random_uuid(), ${AT('n', BLOCKS * 10)}, ${AT('n', BLOCKS * 10)}
       from r order by n`, [orgId, users.wide]);
    await q(
      `insert into ${copy('stock_movements')}
         (org_id, item_id, to_location_id, quantity, movement_type, reason_code, acting_user_id,
          client_generated_id, occurred_at, recorded_at)
       select md5('rp-other-org')::uuid, md5('rp-oitem:' || n % 50)::uuid, md5('rp-oloc:' || n % 40)::uuid,
              1, 'receipt', 'MEASURE', $1, gen_random_uuid(), ${AT('n', OTHER_MOVEMENTS)}, ${AT('n', OTHER_MOVEMENTS)}
       from generate_series(0, ${OTHER_MOVEMENTS - 1}) n`, [users.wide]);

    await q(
      `insert into ${copy('stock_holdings')} (org_id, location_id, item_id, batch_id, quantity, updated_at)
       select org_id, location_id, item_id, batch_id, sum(q), now()
       from (select org_id, from_location_id as location_id, item_id, batch_id, -quantity as q
               from ${copy('stock_movements')} where from_location_id is not null
             union all
             select org_id, to_location_id, item_id, batch_id, quantity
               from ${copy('stock_movements')} where to_location_id is not null) e
       group by 1, 2, 3, 4 having sum(q) > 0`, []);

    // Batches: a hundred per item, none expired; the ledger uses three of each
    // batch-tracked item's.
    await q(
      `insert into ${copy('batches')} (id, org_id, item_id, lot_number, expiry_date)
       select ${BATCH('b')}, $1::uuid, ${ITEM(`b / ${BATCHES_PER_ITEM}`)}, 'RP-' || b,
              current_date + 30 + (b * 37) % 900
       from generate_series(0, ${50 * BATCHES_PER_ITEM - 1}) b`);
    await q(
      `insert into ${copy('batch_locations')} (org_id, location_id, batch_id, first_arrived_at)
       select org_id, to_location_id, batch_id, min(occurred_at)
       from ${copy('stock_movements')}
       where to_location_id is not null and batch_id is not null group by 1, 2, 3`, []);

    // Serials, each at one department: five at the quiet one, about 5% at the
    // busy one.
    await q(
      `insert into ${copy('serials')} (id, org_id, item_id, serial_string)
       select ${SERIAL('s')}, $1::uuid, ${ITEM(`50 + s % 10`)}, 'S-' || s from generate_series(0, ${SERIALS - 1}) s`);
    await q(
      `insert into ${copy('serial_locations')} (org_id, location_id, serial_id)
       select $1::uuid, ${DEPT(DEPT_OF('s', 400, 'rp-sbusy'))}, ${SERIAL('s')}
       from generate_series(0, ${SERIALS - 1}) s`);

    // Snapshots, one per holding placement of the measured organisation.
    await q(
      `insert into ${copy('stock_ledger_snapshots')} (org_id, location_id, item_id, batch_id, balance, through_seq)
       select org_id, location_id, item_id, batch_id, quantity, 0 from ${copy('stock_holdings')} where org_id = $1`);

    // Transfers: the quiet department dispatches exactly ten, the busy one about
    // 5%; one in 33 still open, most of those overdue.
    await q(
      `with t as (
         select k, ${DEPT_OF('k', 300, 'rp-tbusy')} as f, 2 + (k * 31 + 11) % ${DEPTS - 2} as t0,
                (k % 33 = 0) as open, ${AT('k', TRANSFERS)} as at
         from generate_series(0, ${TRANSFERS - 1}) k
       )
       insert into ${copy('transfers')}
         (id, org_id, item_id, from_location_id, to_location_id, quantity, quantity_received, status,
          reason_code, dispatch_movement_id, client_generated_id, dispatched_by, dispatched_at, closed_at)
       select ${TRANSFER('k')}, $1, ${ITEM('(f * 7 + k) % 50')}, ${DEPT('f')},
              ${DEPT(`case when t0 = f then 2 + ((t0 - 1) % ${DEPTS - 2}) else t0 end`)},
              5, case when open then 0 else 5 end,
              (case when open then 'dispatched' else 'received' end)::public.transfer_status,
              'MEASURE', gen_random_uuid(), gen_random_uuid(), $2, at,
              case when open then null else least(at + interval '1 day', now()) end
       from t`, [orgId, users.wide]);
    await q(
      `insert into ${copy('transfers')}
         (org_id, item_id, from_location_id, to_location_id, quantity, quantity_received, status,
          reason_code, dispatch_movement_id, client_generated_id, dispatched_by, dispatched_at, closed_at)
       select md5('rp-other-org')::uuid, md5('rp-oitem:' || k % 50)::uuid, md5('rp-oloc:' || k % 40)::uuid,
              md5('rp-oloc:' || (40 + k % 40))::uuid, 5, 5, 'received', 'MEASURE', gen_random_uuid(),
              gen_random_uuid(), $1, now() - interval '1 year', now() - interval '1 year'
       from generate_series(0, 999) k`, [users.wide]);
    // A discrepancy on every second transfer, and on the quiet department's.
    await q(
      `insert into ${copy('transfer_discrepancies')}
         (org_id, transfer_id, quantity_outstanding, reason, receipt_movement_id, raised_by, raised_at)
       select t.org_id, t.id, 1, 'Short on arrival', gen_random_uuid(), $2, t.dispatched_at + interval '1 hour'
       from generate_series(0, ${TRANSFERS - 1}) k
       join ${copy('transfers')} t on t.id = ${TRANSFER('k')}
       where k % 2 = 0 or k % 300 = 7`, [orgId, users.wide]);

    // Requests: the quiet department raises exactly ten, the busy one about 5%,
    // always of a department in 2..49; one in three declined.
    await q(
      `with r as (
         select k, ${DEPT_OF('k', 300, 'rp-rbusy')} as req, 2 + (k * 37 + 13) % ${DEPTS - 2} as s0,
                ${AT('k', REQUESTS)} as at
         from generate_series(0, ${REQUESTS - 1}) k
       )
       insert into ${copy('requests')}
         (org_id, item_id, requesting_location_id, supplying_location_id, quantity_requested, status,
          decision_reason, client_generated_id, raised_by, raised_at, decided_at, closed_at)
       select $1, ${ITEM('(req * 7 + k) % 50')}, ${DEPT('req')},
              ${DEPT(`case when s0 = req then 2 + ((s0 - 1) % ${DEPTS - 2}) else s0 end`)}, 5,
              (case when k % 3 = 0 then 'declined' else 'requested' end)::public.request_status,
              case when k % 3 = 0 then 'None to spare' end, gen_random_uuid(), $2, at,
              case when k % 3 = 0 then at end, case when k % 3 = 0 then at end
       from r`, [orgId, users.wide]);
    await q(
      `insert into ${copy('requests')}
         (org_id, item_id, requesting_location_id, supplying_location_id, quantity_requested,
          client_generated_id, raised_by, raised_at)
       select md5('rp-other-org')::uuid, md5('rp-oitem:' || k % 50)::uuid, md5('rp-oloc:' || k % 40)::uuid,
              md5('rp-oloc:' || (40 + k % 40))::uuid, 1, gen_random_uuid(), $1, now() - interval '1 year'
       from generate_series(0, 999) k`, [users.wide]);

    // Notifications: the quiet reader's 25, the busy reader's 500, the wide and
    // site readers' 1,000 each, the rest spread over fifty other members; half
    // read. Another tenant's carry the quiet reader's id, so only the
    // organisation filter keeps them out.
    await q(
      `insert into ${copy('notifications')}
         (org_id, recipient_user_id, type, subject_table, subject_id, created_at, read_at)
       select $1,
              case when n % 400 = 7 then $2::uuid when n % 20 = 3 then $3::uuid
                   when n % 10 = 1 then $4::uuid when n % 10 = 5 then $5::uuid
                   else md5('rp-user:' || n % 50)::uuid end,
              'request_raised', 'requests', gen_random_uuid(), ${AT('n', NOTES)},
              case when n % 2 = 0 then ${AT('n', NOTES)} end
       from generate_series(0, ${NOTES - 1}) n`,
      [orgId, users.quiet, users.busy, users.wide, users.site]);
    await q(
      `insert into ${copy('notifications')} (org_id, recipient_user_id, type, subject_table, subject_id, created_at)
       select md5('rp-other-org')::uuid, $1, 'request_raised', 'requests', gen_random_uuid(), now()
       from generate_series(0, 999)`, [users.quiet]);
  });
  // The swap took: the real names now hold the seeded rows.
  expect(counts['public.stock_movements']).toBe(BLOCKS * 10 + OTHER_MOVEMENTS);
  expect(counts['public.batches']).toBe(50 * BATCHES_PER_ITEM);

  for (const t of TABLES) {
    orgRows[t.table] = (await q(
      `select count(*)::int as n from ${t.schema}.${t.table} where org_id = $1`)).rows[0].n;
  }

  // --- Readers, with what each should see, read as the owner. ------------------
  const allLocations = (await q(`select array_agg(id) as a from public.locations where org_id = $1`)).rows[0].a;
  const siteTree = (await q(
    `select array_agg(l.id) as a from public.locations l, public.locations s
      where l.org_id = $1 and s.id = $2 and l.path operator(public.<@) s.path`, [orgId, siteId])).rows[0].a;
  const base: Record<ReaderKey, { own: string; vis: string[] }> = {
    wide: { own: busy, vis: allLocations },
    site: { own: busy, vis: siteTree },
    busy: { own: busy, vis: [busy] },
    quiet: { own: quiet, vis: [quiet] },
    none: { own: quiet, vis: [] },
  };
  for (const [k, b] of Object.entries(base) as Array<[ReaderKey, { own: string; vis: string[] }]>) {
    const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0]?.v ?? null;
    readers[k] = {
      user: users[k],
      own: b.own,
      vis: b.vis,
      item: await one(
        `select item_id as v from public.stock_holdings where org_id = $1 and location_id = $2 order by item_id limit 1`,
        [orgId, b.own]),
      fefoItem: await one(
        `select h.item_id as v from public.stock_holdings h join public.batches x on x.id = h.batch_id
          where h.org_id = $1 and h.location_id = $2 order by h.item_id limit 1`, [orgId, b.own]),
      holdingCursor: await one(
        `select id as v from public.stock_holdings where org_id = $1 and location_id = any ($2::uuid[])
          order by id offset least(20, greatest((select count(*) from public.stock_holdings
            where org_id = $1 and location_id = any ($2::uuid[])) - 2, 0)) limit 1`, [orgId, b.vis]),
      movementCursor: await one(
        `select id as v from public.stock_movements m where m.org_id = $1
            and (m.from_location_id = any ($2::uuid[]) or m.to_location_id = any ($2::uuid[]))
          order by m.occurred_at desc, m.id desc offset 20 limit 1`, [orgId, b.vis]),
      discrepancyTransfer: await one(
        `select d.transfer_id as v from public.transfer_discrepancies d join public.transfers t on t.id = d.transfer_id
          where d.org_id = $1 and (t.from_location_id = any ($2::uuid[]) or t.to_location_id = any ($2::uuid[]))
          order by d.transfer_id limit 1`, [orgId, b.vis]),
    };
  }

  for (const setting of [
    'log_min_duration = 0', 'log_nested_statements = on', 'log_analyze = on', 'log_timing = off',
    `log_format = 'json'`, 'log_level = notice',
  ]) {
    await client.query(`set local auto_explain.${setting}`);
  }
}

// --- One read: its rows, and every plan auto_explain captured while it ran. -----
type Shape = {
  table: string; // the relation the read is about, for the positive control
  sql: (r: Reader) => [string, unknown[]] | null; // null: not applicable to this reader
  oracle: (r: Reader) => [string, unknown[]];
  // A client read through a visibility policy. Unordered, as a client's would
  // be, so ORDER BY cannot steer the plan; its oracle returns every visible id
  // and the read must return a page of them.
  setTest?: boolean;
};

const SHAPES: Record<string, Shape> = {
  'holdings, unfiltered': {
    table: 'stock_holdings',
    sql: () => [`select id from public.list_stock_holdings(null, null, null, ${PAGE})`, []],
    oracle: (r) => [`select id from public.stock_holdings h where h.org_id = $1 and h.location_id = any ($2::uuid[])
                      order by h.id limit ${PAGE}`, [orgId, r.vis]],
  },
  'holdings, by item': {
    table: 'stock_holdings',
    sql: (r) => r.item && [`select id from public.list_stock_holdings($1, null, null, ${PAGE})`, [r.item]],
    oracle: (r) => [`select id from public.stock_holdings h where h.org_id = $1 and h.location_id = any ($2::uuid[])
                      and h.item_id = $3 order by h.id limit ${PAGE}`, [orgId, r.vis, r.item]],
  },
  'holdings, own location': {
    table: 'stock_holdings',
    sql: (r) => [`select id from public.list_stock_holdings(null, $1, null, ${PAGE})`, [r.own]],
    oracle: (r) => [`select id from public.stock_holdings h where h.org_id = $1 and h.location_id = $2
                      order by h.id limit ${PAGE}`, [orgId, r.own]],
  },
  'holdings, deep page': {
    table: 'stock_holdings',
    sql: (r) => r.holdingCursor && [`select id from public.list_stock_holdings(null, null, $1, ${PAGE})`, [r.holdingCursor]],
    oracle: (r) => [`select id from public.stock_holdings h where h.org_id = $1 and h.location_id = any ($2::uuid[])
                      and h.id > $3 order by h.id limit ${PAGE}`, [orgId, r.vis, r.holdingCursor]],
  },
  'movements, unfiltered': {
    table: 'stock_movements',
    sql: () => [`select id from public.list_stock_movements(null, null, null, ${PAGE})`, []],
    oracle: (r) => [MOVEMENTS_ORACLE, [orgId, r.vis, null, null, null]],
  },
  'movements, by item': {
    table: 'stock_movements',
    sql: (r) => r.item && [`select id from public.list_stock_movements($1, null, null, ${PAGE})`, [r.item]],
    oracle: (r) => [MOVEMENTS_ORACLE, [orgId, r.vis, r.item, null, null]],
  },
  'movements, own location': {
    table: 'stock_movements',
    sql: (r) => [`select id from public.list_stock_movements(null, $1, null, ${PAGE})`, [r.own]],
    oracle: (r) => [MOVEMENTS_ORACLE, [orgId, r.vis, null, r.own, null]],
  },
  'movements, deep page': {
    table: 'stock_movements',
    sql: (r) => r.movementCursor && [`select id from public.list_stock_movements(null, null, $1, ${PAGE})`, [r.movementCursor]],
    oracle: (r) => [MOVEMENTS_ORACLE, [orgId, r.vis, null, null, r.movementCursor]],
  },
  'movements, by seq': {
    table: 'stock_movements',
    sql: () => [`select id from public.list_stock_movements_by_seq(null, ${PAGE})`, []],
    oracle: (r) => [`select id from public.stock_movements m where m.org_id = $1
                      and (m.from_location_id = any ($2::uuid[]) or m.to_location_id = any ($2::uuid[]))
                      order by m.seq limit ${PAGE}`, [orgId, r.vis]],
  },
  'transfers, unfiltered': {
    table: 'transfers',
    sql: () => [`select id from public.list_transfers(null, false, null, ${PAGE})`, []],
    oracle: (r) => [TRANSFERS_ORACLE, [orgId, r.vis, null, false]],
  },
  'transfers, dispatched': {
    table: 'transfers',
    sql: () => [`select id from public.list_transfers('dispatched', false, null, ${PAGE})`, []],
    oracle: (r) => [TRANSFERS_ORACLE, [orgId, r.vis, 'dispatched', false]],
  },
  'transfers, overdue': {
    table: 'transfers',
    sql: () => [`select id from public.list_transfers(null, true, null, ${PAGE})`, []],
    oracle: (r) => [TRANSFERS_ORACLE, [orgId, r.vis, null, true]],
  },
  'discrepancies of a transfer': {
    table: 'transfer_discrepancies',
    sql: (r) => r.discrepancyTransfer &&
      [`select id from public.list_transfer_discrepancies($1, null, ${PAGE})`, [r.discrepancyTransfer]],
    oracle: (r) => [`select id from public.transfer_discrepancies d where d.org_id = $1 and d.transfer_id = $2
                      order by d.raised_at, d.id limit ${PAGE}`, [orgId, r.discrepancyTransfer]],
  },
  'FEFO selection': {
    table: 'stock_holdings',
    sql: (r) => r.fefoItem && [`select batch_id as id from public.select_batches_fefo($1, $2, 1)`, [r.fefoItem, r.own]],
    oracle: (r) => [`select h.batch_id as id from public.stock_holdings h join public.batches b on b.id = h.batch_id
                      where h.org_id = $1 and h.location_id = $2 and h.item_id = $3 and h.quantity > 0
                        and b.expiry_date >= current_date
                      order by b.expiry_date, b.id limit 1`, [orgId, r.own, r.fefoItem]],
  },
  'reconcile own location': {
    table: 'stock_holdings',
    sql: (r) => [`select null::text as id from steward_private.reconcile_holdings($1, null)`, [r.own]],
    oracle: () => [`select null::uuid as id where false`, []],
  },
  'availability of an item': {
    table: 'stock_holdings',
    sql: (r) => r.item && [`select location_id as id from public.list_item_availability($1, null, ${PAGE})`, [r.item]],
    oracle: (r) => [`select l.id from public.locations l where l.org_id = $1 and l.kind = 'department'
                      and l.id = any ($2::uuid[]) order by l.id limit ${PAGE}`, [orgId, r.vis]],
  },
  'requests, unfiltered': {
    table: 'requests',
    sql: () => [`select id from public.list_requests(null, false, null, ${PAGE})`, []],
    oracle: (r) => [REQUESTS_ORACLE, [orgId, r.vis, false]],
  },
  'requests, awaiting approval': {
    table: 'requests',
    sql: () => [`select id from public.list_requests(null, true, null, ${PAGE})`, []],
    oracle: (r) => [REQUESTS_ORACLE, [orgId, r.vis, true]],
  },
  'own notifications': {
    table: 'notifications',
    sql: () => [`select id from public.list_notifications(false, null, ${PAGE})`, []],
    oracle: (r) => [`select id from public.notifications n where n.org_id = $1 and n.recipient_user_id = $2
                      order by n.created_at desc, n.id desc limit ${PAGE}`, [orgId, r.user]],
  },
  'client read of batches': {
    table: 'batches',
    setTest: true,
    sql: () => [`select id from public.batches limit ${PAGE}`, []],
    oracle: (r) => [`select id from public.batches b where b.org_id = $1 and ($3 or b.id in (
                        select k.batch_id from steward_private.batch_locations k
                         where k.org_id = $1 and k.location_id = any ($2::uuid[])))`,
                    [orgId, r.vis, r === readers.wide]],
  },
  'client read of serials': {
    table: 'serials',
    setTest: true,
    sql: () => [`select id from public.serials limit ${PAGE}`, []],
    oracle: (r) => [`select id from public.serials s where s.org_id = $1 and ($3 or s.id in (
                        select k.serial_id from steward_private.serial_locations k
                         where k.org_id = $1 and k.location_id = any ($2::uuid[])))`,
                    [orgId, r.vis, r === readers.wide]],
  },
  'client read of snapshots': {
    table: 'stock_ledger_snapshots',
    setTest: true,
    sql: () => [`select id from public.stock_ledger_snapshots limit ${PAGE}`, []],
    oracle: (r) => [`select id from public.stock_ledger_snapshots n where n.org_id = $1
                      and n.location_id = any ($2::uuid[])`, [orgId, r.vis]],
  },
};

const MOVEMENTS_ORACLE = `
  select id from public.stock_movements m where m.org_id = $1
     and (m.from_location_id = any ($2::uuid[]) or m.to_location_id = any ($2::uuid[]))
     and ($3::uuid is null or m.item_id = $3)
     and ($4::uuid is null or m.from_location_id = $4 or m.to_location_id = $4)
     and ($5::uuid is null or (m.occurred_at, m.id)
           < ((select c.occurred_at from public.stock_movements c where c.id = $5), $5))
   order by m.occurred_at desc, m.id desc limit ${PAGE}`;
const TRANSFERS_ORACLE = `
  select id from public.transfers t where t.org_id = $1
     and (t.from_location_id = any ($2::uuid[]) or t.to_location_id = any ($2::uuid[]))
     and ($3::public.transfer_status is null or t.status = $3)
     and (not $4::boolean or (t.status in ('dispatched', 'part_received')
                               and t.dispatched_at < now() - interval '7 days'))
   order by t.dispatched_at desc, t.id desc limit ${PAGE}`;
// Every reader's raise and approve sets are its detail set (the roles above),
// so one array serves all three arms of list_requests' visibility.
const REQUESTS_ORACLE = `
  select id from public.requests r where r.org_id = $1
     and (r.requesting_location_id = any ($2::uuid[]) or r.supplying_location_id = any ($2::uuid[]))
     and (not $3::boolean or (r.status = 'requested' and r.supplying_location_id = any ($2::uuid[])))
   order by r.raised_at desc, r.id desc limit ${PAGE}`;

async function read(r: Reader, sql: string, params: unknown[]) {
  // A parameterised statement runs in the unnamed portal, and auto_explain logs
  // it only when that portal is dropped: at the start of the NEXT statement. So
  // the previous statement (an oracle, read as the owner) would otherwise log
  // its plan into this read's capture. A simple query drops the portal first.
  await client.query('select 1');
  const notices: string[] = [];
  const collect = (n: { message?: string }) => notices.push(n.message ?? '');
  client.on('notice', collect);
  let ids: string[];
  try {
    ids = await asUser(client, r.user, async () => (await client.query(sql, params)).rows.map((x) => x.id));
  } finally {
    client.off('notice', collect);
  }
  const plans = notices.flatMap((m) => {
    const at = m.indexOf('{');
    if (at < 0) return [];
    try {
      const p = JSON.parse(m.slice(at)) as { 'Query Text': string; Plan: PlanNode };
      return [{ query: p['Query Text'], plan: p.Plan }];
    } catch {
      return [];
    }
  });
  return { ids, plans };
}
type Captured = Array<{ query: string; plan: PlanNode }>;

const nodes = (p: PlanNode): PlanNode[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const removed = (n: PlanNode) => (n['Rows Removed by Filter'] ?? 0) * (n['Actual Loops'] ?? 1);

/** Everything wrong with one read's plans, for one reader; empty when clean. */
function planProblems(label: string, k: ReaderKey, s: Shape, sql: string, captured: Captured): string[] {
  const problems: string[] = [];
  const all = captured.flatMap((c) => nodes(c.plan));
  // Positive control: the plan of the statement reading the table was captured.
  if (!all.some((n) => n['Relation Name'] === s.table)) {
    problems.push(`${k} / ${label}: no captured plan reads ${s.table}`);
  }
  if (k === 'quiet') {
    for (const c of captured) {
      for (const n of nodes(c.plan)) {
        const rel = n['Relation Name'];
        if (!rel || !(rel in orgRows)) continue;
        if (removed(n) >= orgRows[rel] / 10) {
          problems.push(`${k} / ${label}: ${n['Node Type']} on ${rel} removed ${removed(n)} of the ` +
            `organisation's ${orgRows[rel]}, in: ${c.query.replace(/\s+/g, ' ').trim().slice(0, 100)}`);
        }
      }
    }
  }
  if (s.setTest) {
    // The client's own statement only: the visibility helper's internal scan
    // of the same table (every batch, for an organisation-wide viewer) is not
    // a client read.
    const top = captured.filter((c) => c.query.trim() === sql.trim());
    if (top.length !== 1) problems.push(`${k} / ${label}: ${top.length} captured plans of the client statement`);
    for (const { plan } of top) {
      for (const n of nodes(plan).filter((x) => x['Relation Name'] === s.table)) {
        const conds = nodes(n).map((x) => x['Index Cond'] ?? '');
        if (!conds.some((c) => /= ANY/.test(c)) || removed(n) > 0) {
          problems.push(`${k} / ${label}: ${n['Node Type']} on ${s.table}, index cond ${conds.filter(Boolean).join(' & ') || '-'}, removed ${removed(n)}`);
        }
      }
    }
  }
  return problems;
}

beforeAll(async () => {
  client = await pool.connect();
  await client.query('begin');
  await buildFixture();
}, TIMEOUT);

afterAll(async () => {
  if (client) {
    await client.query('rollback');
    client.release();
  }
  await pool.end();
});

beforeEach(async () => {
  await client.query('savepoint read_path_test');
});
afterEach(async () => {
  await client.query('rollback to savepoint read_path_test');
});

describe('read-path plans, for every kind of reader', () => {
  it.each(['wide', 'site', 'busy', 'quiet'] as ReaderKey[])(
    'reads what the %s reader may see, without reading in proportion to the organisation',
    async (k) => {
      const r = readers[k];
      const problems: string[] = [];
      let exercised = 0;
      for (const [label, s] of Object.entries(SHAPES)) {
        const call = s.sql(r);
        if (!call) continue;
        exercised += 1;
        const [osql, oparams] = s.oracle(r);
        const expected = (await client.query(osql, oparams)).rows.map((x) => x.id);
        const { ids, plans } = await read(r, call[0], call[1]);
        const right = s.setTest
          ? ids.length === Math.min(PAGE, expected.length) && ids.every((id) => expected.includes(id))
          : JSON.stringify(ids) === JSON.stringify(expected);
        if (!right) problems.push(`${k} / ${label}: ${ids.length} rows, the oracle ${expected.length}`);
        problems.push(...planProblems(label, k, s, call[0], plans));
      }
      // Coverage floor: every shape applies to every reader in this fixture.
      expect(exercised).toBe(Object.keys(SHAPES).length);
      expect(problems).toEqual([]);
    },
    TIMEOUT,
  );

  it('shows a member with no keys nothing', async () => {
    const r = readers.none;
    const seen: Record<string, number> = {};
    for (const label of ['holdings, unfiltered', 'movements, unfiltered', 'movements, by seq',
      'transfers, unfiltered', 'client read of batches', 'client read of serials', 'client read of snapshots',
      'availability of an item', 'requests, unfiltered', 'own notifications']) {
      const call = SHAPES[label].sql(r)!;
      seen[label] = (await read(r, call[0], call[1])).ids.length;
    }
    expect(Object.values(seen).every((n) => n === 0)).toBe(true);
    // Positive control: the same reads return rows for the quiet member.
    const quiet = readers.quiet;
    const call = SHAPES['client read of batches'].sql(quiet)!;
    expect((await read(quiet, call[0], call[1])).ids.length).toBeGreaterThan(0);
  }, TIMEOUT);

  it('catches the short circuit\'s OR in the batches policy (negative control)', async () => {
    // The shape that regressed on 2026-10-15, put back on the copied policy
    // inside this test's savepoint: the quiet member's batch read must fail the
    // checks the tests above pass.
    await client.query(`
      alter policy batches_select on public.batches
        using (org_id = (select steward_private.current_org_id())
               and ((select steward_private.detail_org_wide())
                    or id = any ((select steward_private.visible_batch_ids())::uuid[])))`);
    const s = SHAPES['client read of batches'];
    const call = s.sql(readers.quiet)!;
    const { ids, plans } = await read(readers.quiet, call[0], call[1]);
    expect(ids.length).toBeGreaterThan(0);
    const problems = planProblems('client read of batches', 'quiet', s, call[0], plans);
    // Both checks fire, on the client's own statement: the walk of the
    // organisation's batches, and the set test no longer an index condition.
    expect(problems.some((p) => /on batches removed \d+ of the organisation's 5000, in: select id from public\.batches limit/.test(p)))
      .toBe(true);
    expect(problems.some((p) => /on batches, index cond .*removed [1-9]/.test(p))).toBe(true);
  }, TIMEOUT);

  it('catches a request read that walks the organisation (negative control)', async () => {
    // The collaboration reads passed on their first run, so this proves the
    // walk check can fire on one of them: with the copied requests table's
    // location and time indexes dropped inside this test's savepoint, the quiet
    // member's request list has nothing narrow to read and must walk the
    // organisation's requests to find its ten.
    const { rows: indexes } = await client.query(
      `select indexname from pg_indexes
        where schemaname = 'public' and tablename = 'requests'
          and indexdef !~* 'unique'`);
    expect(indexes.length).toBeGreaterThanOrEqual(4);
    for (const { indexname } of indexes) await client.query(`drop index public."${indexname}"`);
    const s = SHAPES['requests, unfiltered'];
    const call = s.sql(readers.quiet)!;
    const { ids, plans } = await read(readers.quiet, call[0], call[1]);
    expect(ids.length).toBeGreaterThan(0);
    const problems = planProblems('requests, unfiltered', 'quiet', s, call[0], plans);
    expect(problems.some((p) => /on requests removed \d+ of the organisation's \d+/.test(p))).toBe(true);
  }, TIMEOUT);
});

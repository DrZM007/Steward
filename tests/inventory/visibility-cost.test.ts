/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Axis E remedy R1 (2026-10-14). visible_location_ids() ran detail_org_wide()
 * and current_org_id() once for EVERY location of the organisation (2,002 of
 * each, 83-102 ms, on every list call for every reader), and the policies on
 * the catalogue and detail tables ran current_org_id() once per row. A helper
 * call whose arguments do not depend on the row can be evaluated once per
 * query, as a scalar subquery. These tests count executions with
 * track_functions, so they hold at any size: the count must not grow with the
 * number of locations or rows.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const DEPARTMENTS = 60;

/** An organisation with one site, DEPARTMENTS departments and a fridge under the first. */
async function seedWorld(client: PoolClient) {
  const orgId = randomUUID();
  const siteId = randomUUID();
  const fridgeId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
     values ($1::uuid, $2::uuid, null, 'site', 'Site', steward_private.uuid_to_label($1::uuid)::ltree, 'UTC')`,
    [siteId, orgId]);
  const { rows } = await client.query(
    `insert into public.locations (id, org_id, parent_id, kind, name, path)
     select g.id, $1::uuid, $2::uuid, 'department', 'Dept ' || g.n,
            (steward_private.uuid_to_label($2::uuid) || '.' || steward_private.uuid_to_label(g.id))::ltree
     from (select gen_random_uuid() as id, n from generate_series(1, ${DEPARTMENTS}) n) g
     returning id`, [orgId, siteId]);
  const firstDept = rows[0].id as string;
  await client.query(
    `insert into public.locations (id, org_id, parent_id, kind, name, path)
     values ($1::uuid, $2::uuid, $3::uuid, 'storage', 'Fridge',
             ((select path::text from public.locations where id = $3::uuid) || '.'
               || steward_private.uuid_to_label($1::uuid))::ltree)`,
    [fridgeId, orgId, firstDept]);
  const unit = randomUUID();
  await client.query(`insert into public.units_of_measure (id, org_id, code, name) values ($1, $2, 'U', 'Unit')`,
    [unit, orgId]);
  await client.query(
    `insert into public.items (org_id, code, name, base_unit_id, tracking_mode)
     select $1, 'I-' || n, 'Item ' || n, $2, 'quantity' from generate_series(1, ${DEPARTMENTS}) n`,
    [orgId, unit]);
  const member = async (permissions: string[], scope: string | null) => {
    const userId = randomUUID();
    await client.query(`insert into public.memberships (org_id,user_id) values ($1,$2)`, [orgId, userId]);
    const role = await client.query(
      `insert into public.roles (org_id,name,permissions) values ($1,$2,$3::public.permission_key[]) returning id`,
      [orgId, `Role ${userId.slice(0, 8)}`, permissions]);
    await client.query(
      `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id) values ($1,$2,$3,$4)`,
      [orgId, userId, role.rows[0].id, scope]);
    return userId;
  };
  return {
    siteId,
    firstDept,
    fridgeId,
    scoped: await member(['issue_stock'], firstDept),
    siteWide: await member(['view_stock_detail'], siteId),
    orgWide: await member(['view_stock_detail'], null),
  };
}

const HELPERS = ['current_org_id', 'detail_org_wide', 'is_member_of', 'visible_location_ids',
  'visible_batch_ids'];

/** Executions of each helper made by `fn`, read from this transaction's counters. */
async function helperCalls(client: PoolClient, fn: () => Promise<unknown>) {
  const read = async () => Object.fromEntries((await client.query(
    `select funcname, sum(calls)::int as calls from pg_stat_xact_user_functions
      where schemaname = 'steward_private' and funcname = any ($1::text[]) group by funcname`,
    [HELPERS])).rows.map((r) => [r.funcname, r.calls]));
  const before = await read();
  await fn();
  const after = await read();
  return Object.fromEntries(HELPERS.map((h) => [h, (after[h] ?? 0) - (before[h] ?? 0)]));
}

describe('visibility costs a bounded number of helper calls', () => {
  it('resolves the visible locations once per query, whatever the number of locations', async () => {
    await withRollback(async (client) => {
      await client.query(`set local track_functions = 'all'`);
      const w = await seedWorld(client);
      const cases: Array<[string, string, number]> = [
        ['scoped at one department (with a fridge beneath)', w.scoped, 2],
        ['scoped at the site', w.siteWide, DEPARTMENTS + 2],
        // Every location, the in-transit one included.
        ['organisation-wide', w.orgWide, DEPARTMENTS + 3],
      ];
      for (const [label, user, visible] of cases) {
        let n = -1;
        const calls = await helperCalls(client, () => asUser(client, user, async () => {
          n = (await client.query(`select cardinality(steward_private.visible_location_ids()) as n`)).rows[0].n;
        }));
        expect(`${label}: ${n}`).toBe(`${label}: ${visible}`);
        // Before R1: one detail_org_wide and one current_org_id per location
        // (63 of each here). After: a handful, independent of the count.
        expect(`${label}: ${calls.detail_org_wide <= 2 && calls.current_org_id <= 4}`)
          .toBe(`${label}: true`);
      }
    });
  });

  it('resolves the visible batches, and reads batches, with a bounded number of helper calls', async () => {
    // The axis E harness counted 6,544 current_org_id() calls for one Lab read
    // of batches: the batch helper filtered every movement into the Lab on
    // org_id = current_org_id(), once per row.
    await withRollback(async (client) => {
      await client.query(`set local track_functions = 'all'`);
      const w = await seedWorld(client);
      const { rows: org } = await client.query(
        `select org_id, (select id from public.items i where i.org_id = l.org_id limit 1) as item
           from public.locations l where l.id = $1`, [w.firstDept]);
      const [orgId, itemId] = [org[0].org_id, org[0].item];
      // Batches, each received into the first department: written directly, as
      // the owner, so the count of movements is exact.
      await client.query(
        `with b as (
           insert into public.batches (org_id, item_id, lot_number, expiry_date)
           select $1, $2, 'L-' || n, current_date + n from generate_series(1, ${DEPARTMENTS}) n
           returning id)
         insert into public.stock_movements
           (org_id, item_id, batch_id, to_location_id, quantity, movement_type, reason_code, client_generated_id)
         select $1, $2, b.id, $3, 1, 'receipt', 'purchase', gen_random_uuid() from b`,
        [orgId, itemId, w.firstDept]);
      for (const [label, sql] of [
        ['visible_batch_ids()', `select cardinality(steward_private.visible_batch_ids()) as n`],
        ['a client read of batches', `select count(*)::int as n from public.batches`],
      ] as Array<[string, string]>) {
        let n = -1;
        const calls = await helperCalls(client, () => asUser(client, w.scoped, async () => {
          n = (await client.query(sql)).rows[0].n;
        }));
        expect(`${label}: ${n}`).toBe(`${label}: ${DEPARTMENTS}`);
        expect(`${label}: ${calls.current_org_id <= 6 && calls.detail_org_wide <= 3}`).toBe(`${label}: true`);
      }
    });
  });

  it('never builds the visible set in a list function for an organisation-wide viewer', async () => {
    // The organisation-wide short circuit (2026-10-15). After R1-R4 each list
    // function built an array of every location for an organisation-wide
    // viewer, only to test every row against it; asking "organisation-wide?"
    // first makes that unnecessary. A department member still builds its set
    // once. The short circuit was also put into the batches, serials and
    // snapshots policies, and measured at volume it made a department member's
    // batch read walk the organisation's batches (the next test), so the
    // policies were put back: an organisation-wide viewer's read of batches
    // builds the set again, once.
    await withRollback(async (client) => {
      await client.query(`set local track_functions = 'all'`);
      const w = await seedWorld(client);
      const { rows: org } = await client.query(
        `select org_id, (select id from public.items i where i.org_id = l.org_id limit 1) as item
           from public.locations l where l.id = $1`, [w.firstDept]);
      const [orgId, itemId] = [org[0].org_id, org[0].item];
      await client.query(
        `insert into public.batches (org_id, item_id, lot_number, expiry_date)
         select $1, $2, 'L-' || n, current_date + n from generate_series(1, 5) n`, [orgId, itemId]);
      await client.query(
        `insert into public.stock_movements
           (org_id, item_id, batch_id, to_location_id, quantity, movement_type, reason_code, client_generated_id)
         select $1, $2, b.id, $3, 1, 'receipt', 'purchase', gen_random_uuid()
           from public.batches b where b.org_id = $1 and b.lot_number in ('L-1', 'L-2')`,
        [orgId, itemId, w.firstDept]);

      const read = async (user: string, sql: string, params: unknown[] = []) => {
        let n = -1;
        const calls = await helperCalls(client, () => asUser(client, user, async () => {
          n = (await client.query(sql, params)).rows[0]?.n ?? 0;
        }));
        return { n, calls };
      };
      const batches = `select count(*)::int as n from public.batches`;
      const holdings = `select count(*)::int as n from public.list_stock_holdings(null, null, null, 50)`;
      const atDept = `select count(*)::int as n from public.list_stock_holdings(null, $1::uuid, null, 50)`;

      // The organisation-wide viewer: every batch, its set built once by the
      // policy; no location set built by a list function.
      const wideBatches = await read(w.orgWide, batches);
      expect(wideBatches.n).toBe(5);
      expect(wideBatches.calls.visible_batch_ids).toBe(1);
      const wideList = await read(w.orgWide, holdings);
      expect(wideList.calls.visible_location_ids).toBe(0);
      // A named location of the organisation is still accepted, and one that
      // does not exist still refused as before.
      expect((await read(w.orgWide, atDept, [w.firstDept])).calls.visible_location_ids).toBe(0);
      await asUser(client, w.orgWide, async () => {
        await client.query('savepoint absent');
        const refused = await client
          .query(atDept, [randomUUID()])
          .then(() => null, (e: Error & { code?: string }) => e.code);
        await client.query('rollback to savepoint absent');
        expect(refused).toBe('42704');
      });

      // Positive control: the department member builds its set once, and sees
      // only the batches brought to its department.
      const scopedBatches = await read(w.scoped, batches);
      expect(scopedBatches.n).toBe(2);
      expect(scopedBatches.calls.visible_batch_ids).toBe(1);
      expect((await read(w.scoped, holdings)).calls.visible_location_ids).toBe(1);
    });
  });

  it('reads a department member\'s batches through the index, however many the organisation holds', async () => {
    // Measured 2026-10-15 (docs/superpowers/plans/2026-10-15-org-wide-short-circuit.md
    // §7): with the policy as org_id = ... and (detail_org_wide() or id = any
    // (visible_batch_ids())), the set test inside the OR could not be an index
    // condition, so a quiet department's 50-row read walked all 29,981 of the
    // organisation's other batches to return its 19. Counting helper calls
    // could not see it. This test reads the plan, against its own copy of
    // batches in which the organisation holds FILLER batches the member has
    // never had, analysed and swapped in under the real name inside the
    // rolled-back transaction (the method of the tracking-mode test in
    // movements.test.ts). A rename leaves the policies, RLS flags and grant on
    // the original table, so they are recreated on the copy from the catalogue.
    type PlanNode = {
      'Node Type': string;
      'Relation Name'?: string;
      'Index Cond'?: string;
      'Rows Removed by Filter'?: number;
      'Actual Rows'?: number;
      Plans?: PlanNode[];
    };
    const FILLER = 5000;
    await withRollback(async (client) => {
      const w = await seedWorld(client);
      const { rows: org } = await client.query(
        `select org_id, (select id from public.items i where i.org_id = l.org_id limit 1) as item
           from public.locations l where l.id = $1`, [w.firstDept]);
      const [orgId, itemId] = [org[0].org_id, org[0].item];
      // Two batches received into the member's department through the ledger,
      // so the ledger trigger records where they have been.
      await client.query(
        `with b as (
           insert into public.batches (org_id, item_id, lot_number, expiry_date)
           select $1, $2, 'L-' || n, current_date + n from generate_series(1, 2) n
           returning id)
         insert into public.stock_movements
           (org_id, item_id, batch_id, to_location_id, quantity, movement_type, reason_code, client_generated_id)
         select $1, $2, b.id, $3, 1, 'receipt', 'purchase', gen_random_uuid() from b`,
        [orgId, itemId, w.firstDept]);

      const { rows: policies } = await client.query(
        `select policyname, cmd, roles::text[] as roles, qual, with_check, permissive
           from pg_policies where schemaname = 'public' and tablename = 'batches' order by policyname`);
      expect(policies.length).toBeGreaterThanOrEqual(1);
      await client.query(`create table public.batches_vc (like public.batches including all)`);
      await client.query(`insert into public.batches_vc select * from public.batches where org_id = $1`, [orgId]);
      await client.query(
        `insert into public.batches_vc (org_id, item_id, lot_number, expiry_date)
         select $1, $2, 'F-' || n, current_date + (n % 700) from generate_series(1, ${FILLER}) n`,
        [orgId, itemId]);
      await client.query(`analyze public.batches_vc`);
      await client.query(`alter table public.batches rename to batches_vc_real`);
      await client.query(`alter table public.batches_vc rename to batches`);
      await client.query(`alter table public.batches enable row level security`);
      await client.query(`alter table public.batches force row level security`);
      for (const p of policies) {
        const to = (p.roles as string[]).map((r) => (r === 'public' ? 'public' : `"${r}"`)).join(', ');
        await client.query(
          `create policy ${p.policyname} on public.batches as ${p.permissive.toLowerCase()}` +
          ` for ${p.cmd.toLowerCase()} to ${to}` +
          `${p.qual ? ` using (${p.qual})` : ''}${p.with_check ? ` with check (${p.with_check})` : ''}`);
      }
      await client.query(`grant select on public.batches to authenticated`);

      // The organisation-wide viewer sees every batch of the copy: the swap
      // carried the policy.
      const wide = await asUser(client, w.orgWide, async () =>
        (await client.query(`select count(*)::int as n from public.batches`)).rows[0].n);
      expect(wide).toBe(FILLER + 2);

      const plan = await asUser(client, w.scoped, async () =>
        (await client.query(`explain (analyze, format json) select id from public.batches limit 50`))
          .rows[0]['QUERY PLAN'][0].Plan as PlanNode);
      // Each scan of batches, with the index conditions of the nodes beneath it
      // (a bitmap heap scan carries its index condition on its child).
      const scans: Array<{ node: PlanNode; conds: string[] }> = [];
      const conds = (n: PlanNode): string[] =>
        [n['Index Cond'] ?? '', ...(n.Plans ?? []).flatMap(conds)].filter(Boolean);
      const walk = (n: PlanNode) => {
        if (n['Relation Name'] === 'batches') scans.push({ node: n, conds: conds(n) });
        (n.Plans ?? []).forEach(walk);
      };
      walk(plan);
      // Positive control: the read reached the copy and returned the member's
      // two batches, so the assertions below are about a real scan.
      expect(scans.length).toBeGreaterThanOrEqual(1);
      expect(scans.reduce((s, x) => s + (x.node['Actual Rows'] ?? 0), 0)).toBe(2);
      // The set test is an index condition, and nothing is read only to be
      // discarded.
      const summary = scans.map(({ node, conds: c }) =>
        `${node['Node Type']} cond=${c.join(' & ') || '-'} removed=${node['Rows Removed by Filter'] ?? 0}`);
      expect(`${scans.some((x) => x.conds.some((c) => /= ANY/.test(c)))}: ${summary}`)
        .toBe(`true: ${summary}`);
      expect(scans.map((x) => x.node['Rows Removed by Filter'] ?? 0)).toEqual(scans.map(() => 0));
    });
  });
});

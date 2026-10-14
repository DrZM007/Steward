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

const HELPERS = ['current_org_id', 'detail_org_wide', 'is_member_of'];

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
});

/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Axis E remedy R4 (2026-10-14). A member without organisation-wide reach sees
 * the batches and serials that some movement has brought to a location they can
 * see (Task 8 A4, the author's rule). visible_batch_ids() worked that out by
 * walking every movement ever made into those locations: 187 ms for a busy
 * department at 278,520 movements, on every client read of batches or serials.
 * The answer is now kept as it happens, in steward_private.batch_locations and
 * serial_locations, written by a trigger on the ledger, so it holds on every
 * path. These tests hold the kept set to the ledger's own derivation.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'manage_item_catalogue', 'manage_locations', 'receive_stock', 'issue_stock',
  'transfer_within_site', 'adjust_stock',
];

async function seedMember(client: PoolClient) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(`insert into public.memberships (org_id,user_id) values ($1,$2)`, [orgId, userId]);
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions) values ($1,'Seeded',$2::public.permission_key[]) returning id`,
    [orgId, ALL]);
  await client.query(`insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id]);
  return { orgId, userId };
}

/** Rows in one set and not the other, both ways, for one organisation. */
async function drift(client: PoolClient, orgId: string, kind: 'batch' | 'serial') {
  const col = `${kind}_id`;
  return asOwner(client, async () => (await client.query(`
    with ledger as (
      select distinct org_id, to_location_id as location_id, ${col} as id
      from public.stock_movements
      where org_id = $1 and to_location_id is not null and ${col} is not null),
    kept as (
      select org_id, location_id, ${col} as id from steward_private.${kind}_locations where org_id = $1)
    select (select count(*) from (select * from ledger except select * from kept) a)::int as missing,
           (select count(*) from (select * from kept except select * from ledger) b)::int as extra,
           (select count(*) from kept)::int as kept`, [orgId])).rows[0]);
}

describe('what has been at a location is kept as it happens', () => {
  it('matches the ledger after receipts, transfers, issues, reversals and a direct insert', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      const ids = await asUser(client, userId, async () => {
        const unit = (await client.query(`select public.create_unit_of_measure('U-HBA','Unit',true) as id`)).rows[0].id;
        const reagent = (await client.query(
          `select public.create_item('HBA-B','Reagent',null,null,$1,'batch') as id`, [unit])).rows[0].id;
        const scope = (await client.query(
          `select public.create_item('HBA-S','Scope',null,null,$1,'serial') as id`, [unit])).rows[0].id;
        const site = (await client.query(
          `select public.create_location(null,'site','Site HBA','Africa/Johannesburg') as id`)).rows[0].id;
        const dept = async (name: string) => (await client.query(
          `select public.create_location($1,'department',$2) as id`, [site, name])).rows[0].id as string;
        const [lab, ward, store] = [await dept('Lab'), await dept('Ward'), await dept('Store')];
        const batch = (await client.query(
          `select public.create_batch($1,'LOT-1','2099-12-31',null) as id`, [reagent])).rows[0].id;
        const serial = (await client.query(
          `select public.create_serial($1,'SN-1',null) as id`, [scope])).rows[0].id;
        const mv = (sql: string, p: unknown[]) => client.query(sql, p);
        await mv(`select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [reagent, lab, batch, randomUUID()]);
        const t = (await mv(`select public.dispatch_transfer($1,$2,$3,4,'transfer',$4,null,$5) as id`,
          [reagent, lab, ward, batch, randomUUID()])).rows[0].id;
        await mv(`select public.receive_transfer($1,4,$2)`, [t, randomUUID()]);
        const issue = (await mv(`select public.record_movement($1,$2,null,1,'issue','used',$3,null,$4) as id`,
          [reagent, ward, batch, randomUUID()])).rows[0].id;
        await mv(`select public.reverse_movement($1)`, [issue]);
        await mv(`select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [scope, lab, serial, randomUUID()]);
        const ts = (await mv(`select public.dispatch_transfer($1,$2,$3,1,'transfer',null,$4,$5) as id`,
          [scope, lab, store, serial, randomUUID()])).rows[0].id;
        await mv(`select public.receive_transfer($1,1,$2)`, [ts, randomUUID()]);
        return { reagent, store, unit };
      });
      // A direct insert into the ledger, as the owner, bypassing every
      // function: the trigger must still keep the set.
      await asOwner(client, async () => {
        const b2 = (await client.query(
          `insert into public.batches (org_id, item_id, lot_number, expiry_date)
           values ($1, $2, 'LOT-2', '2099-06-30') returning id`, [orgId, ids.reagent])).rows[0].id;
        await client.query(
          `insert into public.stock_movements
             (org_id, item_id, batch_id, to_location_id, quantity, movement_type, reason_code, client_generated_id)
           values ($1, $2, $3, $4, 1, 'receipt', 'purchase', gen_random_uuid())`,
          [orgId, ids.reagent, b2, ids.store]);
      });

      const batches = await drift(client, orgId, 'batch');
      const serials = await drift(client, orgId, 'serial');
      // Batch LOT-1 at the Lab, in transit and at the Ward; LOT-2 at the Store.
      // Serial SN-1 at the Lab, in transit and at the Store.
      expect(batches).toEqual({ missing: 0, extra: 0, kept: 4 });
      expect(serials).toEqual({ missing: 0, extra: 0, kept: 3 });
    });
  });

  it('is internal: no client role may read or write the kept sets', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select t, r, p,
               has_table_privilege(r, 'steward_private.' || t, p) as granted
        from unnest(array['batch_locations', 'serial_locations']) t,
             unnest(array['anon', 'authenticated']) r,
             unnest(array['select', 'insert', 'update', 'delete']) p`);
      expect(rows.length).toBe(16);
      expect(rows.filter((r) => r.granted)).toEqual([]);
    });
  });
});

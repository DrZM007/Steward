/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Follow-up F1 (docs/superpowers/plans/2026-10-16-optional-follow-ups.md §1).
 *
 * reconcile_holdings compares holdings with the ledger, so it cannot see a
 * transfer record that disagrees with the ledger: D1 (Task 8) counted a 3-unit
 * receipt as 6 on the transfer, or closed a transfer with no ledger leg, and
 * reconciliation stayed clean because the ledger was right. The invariant
 * Task 8 axis C checked by hand: what sits at an organisation's in-transit
 * location equals what its open transfers say is outstanding, per placement
 * (item, batch, serial). steward_private.reconcile_in_transit(p_org_id) checks
 * it, internal like reconcile_holdings_full.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = ['view_reports', 'manage_item_catalogue', 'manage_locations', 'receive_stock', 'issue_stock',
  'transfer_within_site', 'adjust_stock'];

// The organisation the Task 8 concurrency subagent committed (axis D). Its
// eight transfers from D1's reproductions disagree with their ledger legs,
// 7 units each left in transit (the review's record).
const CONCURRENCY_ORG = '00000000-0000-4000-8000-0000000008a0';

type Row = { item_id: string; batch_id: string | null; serial_id: string | null; in_transit: string; outstanding: string };

async function seed(client: PoolClient) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(`insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`, [orgId, userId]);
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions) values ($1,'Seeded',$2::public.permission_key[]) returning id`,
    [orgId, ALL]);
  await client.query(`insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id]);
  return asUser(client, userId, async () => {
    const unit = (await client.query(`select public.create_unit_of_measure('U-F1','Unit') as id`)).rows[0].id;
    const item = async (code: string) => (await client.query(
      `select public.create_item($1,'Item',null,null,$2,'quantity') as id`, [code, unit])).rows[0].id as string;
    const site = (await client.query(
      `select public.create_location(null,'site','Site F1','Africa/Johannesburg') as id`)).rows[0].id;
    const lab = (await client.query(`select public.create_location($1,'department','Lab F1') as id`, [site])).rows[0].id;
    return { orgId, userId, site, lab, item };
  });
}

const reconcile = (client: PoolClient, orgId: string) => asOwner(client, async () =>
  (await client.query(`select * from steward_private.reconcile_in_transit($1) order by item_id`, [orgId])).rows as Row[]);

describe('in-transit reconciliation', () => {
  it('finds nothing when every transfer moved through the transfer functions', async () => {
    await withRollback(async (client) => {
      const w = await seed(client);
      const inTransit = await asUser(client, w.userId, async () => {
        const item = await w.item('F1-A');
        await client.query(`select public.record_movement($1,null,$2,100,'receipt','purchase',null,null,$3)`,
          [item, w.site, randomUUID()]);
        const dispatch = async () => (await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4) as id`,
          [item, w.site, w.lab, randomUUID()])).rows[0].id as string;
        await dispatch(); // open: 5 outstanding
        const part = await dispatch(); // part received: 3 outstanding
        await client.query(`select public.receive_transfer($1,2,$2,'short')`, [part, randomUUID()]);
        const cancelled = await dispatch(); // cancelled: nothing outstanding
        await client.query(`select public.cancel_transfer($1,'wrong site',$2)`, [cancelled, randomUUID()]);
        const written = await dispatch(); // part received, then written off
        await client.query(`select public.receive_transfer($1,1,$2,'short')`, [written, randomUUID()]);
        await client.query(`select public.write_off_transfer($1,'discarded',$2)`, [written, randomUUID()]);
        return item;
      });
      // Positive control: stock really is in transit, so a clean answer is a
      // comparison of 8 against 8, not of nothing against nothing.
      const held = await asOwner(client, async () => (await client.query(
        `select coalesce(sum(h.quantity), 0)::numeric as q from public.stock_holdings h
           join public.locations l on l.id = h.location_id
          where h.org_id = $1 and l.kind = 'in_transit' and h.item_id = $2`, [w.orgId, inTransit])).rows[0].q);
      expect(Number(held)).toBe(8);
      expect(await reconcile(client, w.orgId)).toEqual([]);
    });
  });

  it('reports a transfer that counts more as received than its ledger moved, and one closed with no leg', async () => {
    await withRollback(async (client) => {
      const w = await seed(client);
      const [over, closed] = await asUser(client, w.userId, async () => {
        const ids: Array<{ item: string; transfer: string }> = [];
        for (const code of ['F1-OVER', 'F1-CLOSED']) {
          const item = await w.item(code);
          await client.query(`select public.record_movement($1,null,$2,20,'receipt','purchase',null,null,$3)`,
            [item, w.site, randomUUID()]);
          const transfer = (await client.query(
            `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4) as id`,
            [item, w.site, w.lab, randomUUID()])).rows[0].id as string;
          ids.push({ item, transfer });
        }
        await client.query(`select public.receive_transfer($1,1,$2,'short')`, [ids[0].transfer, randomUUID()]);
        return ids;
      });
      expect(await reconcile(client, w.orgId)).toEqual([]);

      // D1's two effects, written directly as the owner: a receipt counted
      // twice over (1 unit moved, 3 recorded), and a transfer closed by a
      // cancellation whose ledger leg never happened.
      await asOwner(client, async () => {
        await client.query(`update public.transfers set quantity_received = 3 where id = $1`, [over.transfer]);
        await client.query(
          `update public.transfers set quantity_returned = 5, status = 'cancelled', closed_at = now() where id = $1`,
          [closed.transfer]);
      });
      const found = await reconcile(client, w.orgId);
      const byItem = Object.fromEntries(found.map((r) => [r.item_id, [Number(r.in_transit), Number(r.outstanding)]]));
      expect(found).toHaveLength(2);
      expect(byItem[over.item]).toEqual([4, 2]);
      expect(byItem[closed.item]).toEqual([5, 0]);
    });
  });

  it('reports the D1 transfers committed in the concurrency organisation', async () => {
    // A positive control on real data: the eight transfers D1's reproductions
    // left disagreeing with their ledger legs before the fix, each on its own
    // item, each with 7 units still in transit. Four counted a 3-unit receipt
    // as 6 (7 in transit, 4 outstanding); four were closed by a cancellation or
    // write-off whose leg never happened (7 in transit, nothing outstanding).
    // Read 2026-10-16; the organisation is the axis D harness's, which nothing
    // in the suite writes to.
    await withRollback(async (client) => {
      const found = await reconcile(client, CONCURRENCY_ORG);
      const shape = found.map((r) => `${Number(r.in_transit)}/${Number(r.outstanding)}`).sort();
      expect(shape).toEqual(['7/0', '7/0', '7/0', '7/0', '7/4', '7/4', '7/4', '7/4']);
    });
  });

  it('reconcile_in_transit is not callable by any client role', async () => {
    // The waiver in invariants.test.ts (an organisation parameter) rests on
    // this, as reconcile_holdings_full's does: called by a client, it would
    // read another organisation's stock in transit.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname = 'reconcile_in_transit'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].authed).toBe(false);
      expect(rows[0].anon).toBe(false);
    });
  });
});

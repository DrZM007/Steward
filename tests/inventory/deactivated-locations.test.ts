/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Task 8 B2 (2026-10-14). Spec 13.3: "A location or item holding non-zero
 * stock cannot be deactivated." The deactivation trigger refused only while
 * active children existed, and the ledger write accepted movements into and
 * out of an inactive location. No client function deactivates a location yet,
 * so these tests deactivate as the owner: the trigger guards every path.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'adjust_stock',
];

async function seedWorld(client: PoolClient, code: string) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions)
     values ($1,'Seeded',$2::public.permission_key[]) returning id`,
    [orgId, ALL],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id],
  );
  return asUser(client, userId, async () => {
    const unit = await client.query(`select public.create_unit_of_measure($1,'Unit') as id`, [`U-${code}`]);
    const item = await client.query(
      `select public.create_item($1,'Item',null,null,$2,'quantity') as id`, [code, unit.rows[0].id]);
    const site = await client.query(
      `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`, [`Site ${code}`]);
    const dept = async (name: string) => (await client.query(
      `select public.create_location($1,'department',$2) as id`, [site.rows[0].id, name])).rows[0].id as string;
    return { userId, itemId: item.rows[0].id as string, siteId: site.rows[0].id as string, dept };
  });
}

const deactivate = (id: string) =>
  `update public.locations set is_active = false where id = '${id}'`;

describe('a location holding stock or ending an open transfer cannot be deactivated', () => {
  it('refuses while stock is held or a transfer is open at either end, and allows it otherwise', async () => {
    await withRollback(async (client) => {
      const w = await seedWorld(client, 'B2-1');
      const [stocked, inbound, outbound, empty] = await asUser(client, w.userId, async () => {
        const ids = [await w.dept('Stocked'), await w.dept('Inbound'), await w.dept('Outbound'), await w.dept('Empty')];
        const [s, i, o] = ids;
        const receive = (to: string, n: number) => client.query(
          `select public.record_movement($1,null,$2,$3,'receipt','purchase',null,null,$4)`,
          [w.itemId, to, n, randomUUID()]);
        await receive(s, 5);
        // An open transfer INTO "Inbound", which holds nothing itself.
        await client.query(`select public.dispatch_transfer($1,$2,$3,2,'transfer',null,null,$4)`,
          [w.itemId, s, i, randomUUID()]);
        // An open transfer OUT of "Outbound", which then holds nothing.
        await receive(o, 1);
        await client.query(`select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4)`,
          [w.itemId, o, s, randomUUID()]);
        return ids;
      });

      await asOwner(client, async () => {
        for (const [id, reason] of [
          [stocked, /holds stock/],
          [inbound, /open transfer/],
          [outbound, /open transfer/],
        ] as Array<[string, RegExp]>) {
          const error = await expectRejection(client, deactivate(id));
          expect((error as Error & { code?: string }).code).toBe('55000');
          expect(error.message).toMatch(reason);
        }
        // Positive control: no stock, no open transfer, no active children.
        await client.query(deactivate(empty));
        const { rows } = await client.query(
          `select is_active from public.locations where id = $1`, [empty]);
        expect(rows[0].is_active).toBe(false);
      });
    });
  });
});

describe('a deactivated location takes no stock and gives none', () => {
  it('refuses receipts, issues, dispatches either way and reversals at a deactivated location', async () => {
    await withRollback(async (client) => {
      const w = await seedWorld(client, 'B2-2');
      const { active, closed, drained, issueId } = await asUser(client, w.userId, async () => {
        const a = await w.dept('Active');
        const c = await w.dept('Closed');
        const d = await w.dept('Drained');
        await client.query(`select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [w.itemId, a, randomUUID()]);
        await client.query(`select public.record_movement($1,null,$2,3,'receipt','purchase',null,null,$3)`,
          [w.itemId, d, randomUUID()]);
        // Drain "Drained", so it may be deactivated; reversing this issue later
        // would put the stock back into a deactivated location.
        const issue = await client.query(
          `select public.record_movement($1,$2,null,3,'issue','used',null,null,$3) as id`,
          [w.itemId, d, randomUUID()]);
        return { active: a, closed: c, drained: d, issueId: issue.rows[0].id as string };
      });
      await asOwner(client, async () => {
        await client.query(deactivate(closed));
        await client.query(deactivate(drained));
      });

      await asUser(client, w.userId, async () => {
        for (const [label, sql, params] of [
          ['receipt into', `select public.record_movement($1,null,$2,1,'receipt','purchase',null,null,$3)`,
            [w.itemId, closed, randomUUID()]],
          ['issue from', `select public.record_movement($1,$2,null,1,'issue','used',null,null,$3)`,
            [w.itemId, closed, randomUUID()]],
          ['dispatch to', `select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4)`,
            [w.itemId, active, closed, randomUUID()]],
          ['dispatch from', `select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4)`,
            [w.itemId, closed, active, randomUUID()]],
          ['reversal back into', `select public.reverse_movement($1)`, [issueId]],
        ] as Array<[string, string, unknown[]]>) {
          const error = await expectRejection(client, sql, params);
          expect(`${label}: ${(error as Error & { code?: string }).code} ${error.message}`)
            .toBe(`${label}: 55000 location is deactivated`);
        }
        // Positive control: the active location still moves stock.
        await client.query(`select public.record_movement($1,$2,null,1,'issue','used',null,null,$3)`,
          [w.itemId, active, randomUUID()]);
      });
      const held = await asOwner(client, async () => (await client.query(
        `select coalesce(sum(quantity),0)::int as q from public.stock_holdings where location_id = $1`,
        [active])).rows[0].q);
      expect(held).toBe(9);
    });
  });
});

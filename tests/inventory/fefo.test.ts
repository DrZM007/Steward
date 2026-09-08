/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'view_reports', 'manage_item_catalogue', 'manage_locations',
  'receive_stock', 'issue_stock', 'transfer_within_site', 'adjust_stock',
];

async function seedWith(client: PoolClient, permissions: string[]) {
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
    [orgId, permissions],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id],
  );
  return { orgId, userId };
}

/** A batch-tracked item at a site. Caller must be asUser. */
async function seedBatchItem(client: PoolClient, code: string) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
  );
  const item = await client.query(
    `select public.create_item($1,'Reagent',null,null,$2,'batch') as id`,
    [code, unit.rows[0].id],
  );
  const site = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [`Site ${code}`],
  );
  return { itemId: item.rows[0].id as string, siteId: site.rows[0].id as string };
}

/** Receives `qty` of a batch expiring on `expiry`. Returns the batch id. */
async function receiveBatch(
  client: PoolClient,
  itemId: string,
  siteId: string,
  lot: string,
  expiry: string,
  qty: number,
) {
  const batch = await client.query(
    `select public.create_batch($1,$2,$3,null) as id`,
    [itemId, lot, expiry],
  );
  await client.query(
    `select public.record_movement($1,null,$2,$3,'receipt','purchase',$4,null,$5)`,
    [itemId, siteId, qty, batch.rows[0].id, randomUUID()],
  );
  return batch.rows[0].id as string;
}

describe('FEFO batch selection', () => {
  it('picks the first-expiring batch first', async () => {
    // Spec 9: "The system picks the batch, not the user." Before this,
    // record_movement required the caller to name a batch, which is exactly
    // the user picking.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FE-01');
        const later = await receiveBatch(client, itemId, siteId, 'LOT-LATE', '2099-12-31', 10);
        const sooner = await receiveBatch(client, itemId, siteId, 'LOT-SOON', '2099-01-31', 10);

        const { rows } = await client.query(
          `select batch_id, quantity::int as q from public.select_batches_fefo($1,$2,4)`,
          [itemId, siteId],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].batch_id).toBe(sooner);
        expect(rows[0].q).toBe(4);
        expect(later).toBeTruthy();
      });
    });
  });

  it('spans batches in expiry order when one is not enough', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FE-02');
        const sooner = await receiveBatch(client, itemId, siteId, 'LOT-SOON', '2099-01-31', 5);
        const later = await receiveBatch(client, itemId, siteId, 'LOT-LATE', '2099-12-31', 10);

        const { rows } = await client.query(
          `select batch_id, quantity::int as q from public.select_batches_fefo($1,$2,8)`,
          [itemId, siteId],
        );
        expect(rows).toHaveLength(2);
        expect(rows[0].batch_id).toBe(sooner);
        expect(rows[0].q).toBe(5);
        expect(rows[1].batch_id).toBe(later);
        expect(rows[1].q).toBe(3);
      });
    });
  });

  it('excludes expired batches from selection', async () => {
    // FEFO exists to issue stock before it expires. Proposing expired stock
    // for issue would contradict the rule record_movement enforces on the very
    // next call.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FE-03');
        await receiveBatch(client, itemId, siteId, 'LOT-DEAD', '2020-01-31', 100);
        const good = await receiveBatch(client, itemId, siteId, 'LOT-GOOD', '2099-12-31', 10);

        const { rows } = await client.query(
          `select batch_id from public.select_batches_fefo($1,$2,5)`,
          [itemId, siteId],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].batch_id).toBe(good);
      });
    });
  });

  it('refuses a short allocation rather than returning a partial one', async () => {
    // A caller acting on a short allocation would issue less than asked and
    // believe it had succeeded.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FE-04');
        await receiveBatch(client, itemId, siteId, 'LOT-A', '2099-01-31', 3);
        const error = await expectRejection(
          client,
          `select * from public.select_batches_fefo($1,$2,10)`,
          [itemId, siteId],
        );
        expect(error.message).toMatch(/insufficient|only 3/i);
      });
    });
  });

  it('will not select from another organisation\'s location', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let foreignSite = '';
      await asUser(client, b.userId, async () => {
        const ctx = await seedBatchItem(client, 'FE-05');
        await receiveBatch(client, ctx.itemId, ctx.siteId, 'LOT-B', '2099-01-31', 10);
        foreignSite = ctx.siteId;
      });
      await asUser(client, a.userId, async () => {
        const { itemId } = await seedBatchItem(client, 'FE-06');
        const error = await expectRejection(
          client,
          `select * from public.select_batches_fefo($1,$2,1)`,
          [itemId, foreignSite],
        );
        expect(error.message).toMatch(/not found|insufficient/i);
      });
    });
  });
});

describe('issuing by FEFO', () => {
  it('issues across batches in expiry order', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FI-01');
        const sooner = await receiveBatch(client, itemId, siteId, 'LOT-SOON', '2099-01-31', 5);
        const later = await receiveBatch(client, itemId, siteId, 'LOT-LATE', '2099-12-31', 10);

        const { rows } = await client.query(
          `select public.issue_stock_fefo($1,$2,8,'used',$3) as id`,
          [itemId, siteId, randomUUID()],
        );
        expect(rows).toHaveLength(2);

        const held = await asOwner(client, async () => {
          const { rows: h } = await client.query(
            `select batch_id, quantity::int as q from public.stock_holdings
             where location_id = $1 order by quantity`,
            [siteId],
          );
          return h;
        });
        // Sooner batch fully consumed; later batch down to 7.
        expect(held).toHaveLength(1);
        expect(held[0].batch_id).toBe(later);
        expect(held[0].q).toBe(7);
        expect(sooner).toBeTruthy();
      });
    });
  });

  it('is idempotent across the WHOLE operation, not just each leg', async () => {
    // The single most important property here. An idempotent wrapper around
    // non-idempotent legs is not idempotent: a naive gen_random_uuid() per leg
    // would make a retry duplicate the entire issue. Per-leg keys are derived
    // deterministically from the caller's key.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FI-02');
        await receiveBatch(client, itemId, siteId, 'LOT-SOON', '2099-01-31', 5);
        await receiveBatch(client, itemId, siteId, 'LOT-LATE', '2099-12-31', 10);

        const key = randomUUID();
        const first = await client.query(
          `select public.issue_stock_fefo($1,$2,8,'used',$3) as id`,
          [itemId, siteId, key],
        );
        const second = await client.query(
          `select public.issue_stock_fefo($1,$2,8,'used',$3) as id`,
          [itemId, siteId, key],
        );

        expect(second.rows.map((r) => r.id).sort()).toEqual(
          first.rows.map((r) => r.id).sort(),
        );

        // 15 received, 8 issued once. A double-issue would leave 7 or fewer.
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select coalesce(sum(quantity),0)::int as q from public.stock_holdings
             where location_id = $1`,
            [siteId],
          );
          return r;
        });
        expect(rows[0].q).toBe(7);
      });
    });
  });

  it('refuses to issue more than is held', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FI-03');
        await receiveBatch(client, itemId, siteId, 'LOT-A', '2099-01-31', 3);
        const error = await expectRejection(
          client,
          `select public.issue_stock_fefo($1,$2,10,'used',$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(error.message).toMatch(/insufficient/i);
      });
    });
  });

  it('refuses without issue_stock', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
      ]);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FI-04');
        await receiveBatch(client, itemId, siteId, 'LOT-A', '2099-01-31', 10);
        const error = await expectRejection(
          client,
          `select public.issue_stock_fefo($1,$2,1,'used',$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('leaves record_movement able to name an explicit batch', async () => {
    // FEFO is the default path, not a replacement. A quarantine or recall
    // movement must be able to name a specific batch.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FI-05');
        await receiveBatch(client, itemId, siteId, 'LOT-SOON', '2099-01-31', 5);
        const later = await receiveBatch(client, itemId, siteId, 'LOT-LATE', '2099-12-31', 10);

        // Deliberately the later-expiring batch, against FEFO order.
        const { rows } = await client.query(
          `select public.record_movement($1,$2,null,2,'issue','used',$3,null,$4) as id`,
          [itemId, siteId, later, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

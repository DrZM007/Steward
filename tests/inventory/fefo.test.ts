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

/**
 * Seeds `n` batches of `qtyEach` at one location, as the owner, in one
 * statement each. 200+ record_movement calls would be ~30 s of round trips to
 * Ireland, past the test timeout. select_batches_fefo reads only holdings and
 * batches, so the ledger is not needed for the selection cases, and the
 * transaction rolls back regardless. Expiry dates ascend with g, so FEFO order
 * is the seeding order.
 */
async function seedManyBatches(
  client: PoolClient,
  orgId: string,
  itemId: string,
  siteId: string,
  n: number,
  qtyEach: number,
) {
  await asOwner(client, async () => {
    await client.query(
      `insert into public.batches (org_id,item_id,lot_number,expiry_date)
       select $1, $2, 'BULK-' || g, date '2099-01-01' + g
       from generate_series(1, $3) g`,
      [orgId, itemId, n],
    );
    await client.query(
      `insert into public.stock_holdings (org_id,location_id,item_id,batch_id,quantity)
       select $1, $2, $3, b.id, $4 from public.batches b where b.item_id = $3`,
      [orgId, siteId, itemId, qtyEach],
    );
  });
}

async function heldTotal(client: PoolClient, siteId: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select coalesce(sum(quantity),0)::int as q from public.stock_holdings
       where location_id = $1`,
      [siteId],
    );
    return rows[0].q as number;
  });
}

describe('FEFO allocation bound (D6)', () => {
  // The allocation reads at most 200 batches, so that one bad distribution
  // cannot make it the slowest thing in the system. The bound must REFUSE,
  // never clamp: issue_stock_fefo issues whatever legs it is handed and never
  // checks they add up, so a clamped allocation would issue less than asked
  // and report success.

  it('refuses an allocation that would need more than 200 batches', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FB-01');
        await seedManyBatches(client, orgId, itemId, siteId, 250, 1);
        const error = await expectRejection(
          client,
          `select * from public.select_batches_fefo($1,$2,201)`,
          [itemId, siteId],
        );
        // Prove the function exists and refused, not that it is absent.
        expect(error.code).not.toBe('42883');
        expect(error.code).toBe('22023');
        expect(error.message).toMatch(/more than 200 batches/i);
      });
    });
  });

  it('still allocates exactly 200 batches, summing to the request', async () => {
    // A guard that only ever blocks is an outage: the largest permitted
    // allocation must go through, and add up.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FB-02');
        await seedManyBatches(client, orgId, itemId, siteId, 250, 1);
        for (const q of [199, 200]) {
          const { rows } = await client.query(
            `select count(*)::int as legs, sum(quantity)::int as total
             from public.select_batches_fefo($1,$2,$3)`,
            [itemId, siteId, q],
          );
          expect(rows[0].legs).toBe(q);
          expect(rows[0].total).toBe(q);
        }
      });
    });
  });

  it('reports insufficient stock, not the bound, when stock is short', async () => {
    // Insufficiency is the more useful answer and was the function's answer
    // before the bound existed, so it takes precedence.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FB-03');
        await seedManyBatches(client, orgId, itemId, siteId, 201, 1);
        const error = await expectRejection(
          client,
          `select * from public.select_batches_fefo($1,$2,500)`,
          [itemId, siteId],
        );
        expect(error.code).toBe('22023');
        expect(error.message).toMatch(/insufficient unexpired stock/i);
        expect(error.message).toMatch(/only 201/);
      });
    });
  });

  it('refuses a FEFO issue past the bound and moves no stock', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedBatchItem(client, 'FB-04');
        await seedManyBatches(client, orgId, itemId, siteId, 250, 1);
        const error = await expectRejection(
          client,
          `select public.issue_stock_fefo($1,$2,201,'used',$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(error.code).not.toBe('42883');
        expect(error.message).toMatch(/more than 200 batches/i);
        expect(await heldTotal(client, siteId)).toBe(250);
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

  it("will not issue from another organisation's location through issue_stock_fefo", async () => {
    // Task 7 (W4). This function's waiver cited "refuses without issue_stock"
    // and the selection test, neither of which hands it a foreign identifier.
    // The victim's item and the victim's location are each substituted alone,
    // because with both foreign only whichever check runs first is exercised.
    // Each must be refused exactly as an absent one is (no existence oracle),
    // and the victim's stock must not move.
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let victim = { itemId: '', siteId: '' };
      await asUser(client, b.userId, async () => {
        victim = await seedBatchItem(client, 'FE-X1');
        await receiveBatch(client, victim.itemId, victim.siteId, 'LOT-V', '2099-01-31', 10);
      });
      await asUser(client, a.userId, async () => {
        const own = await seedBatchItem(client, 'FE-X2');
        await receiveBatch(client, own.itemId, own.siteId, 'LOT-A', '2099-01-31', 10);
        // Positive control: the same call on the attacker's own stock succeeds,
        // so the refusals below come from the scope checks, not from something
        // upstream of them such as the reason code or the permission.
        const issued = await client.query(
          `select public.issue_stock_fefo($1,$2,1,'used',$3) as id`,
          [own.itemId, own.siteId, randomUUID()],
        );
        expect(issued.rows).toHaveLength(1);

        const issue = (itemId: string, siteId: string) =>
          expectRejection(
            client,
            `select * from public.issue_stock_fefo($1,$2,1,'used',$3)`,
            [itemId, siteId, randomUUID()],
          );
        const foreignItem = await issue(victim.itemId, own.siteId);
        const absentItem = await issue(randomUUID(), own.siteId);
        const foreignSite = await issue(own.itemId, victim.siteId);
        const absentSite = await issue(own.itemId, randomUUID());
        for (const e of [foreignItem, absentItem, foreignSite, absentSite]) {
          expect((e as Error & { code?: string }).code).not.toBe('42883');
        }
        expect(foreignItem.message).toBe(absentItem.message);
        expect(foreignSite.message).toBe(absentSite.message);
      });
      const held = await asOwner(client, async () => {
        const { rows } = await client.query(
          `select coalesce(sum(quantity), 0)::int as q from public.stock_holdings
            where location_id = $1 and item_id = $2`,
          [victim.siteId, victim.itemId],
        );
        return rows[0].q as number;
      });
      expect(held).toBe(10);
    });
  });
});

// Concurrency: committed fixtures in one fixed organisation, never deleted
// (the ledger pins them); each run receives fresh stock.
const FEFO_RACE_ORG_ID = '00000000-0000-4000-8000-0000000071fa';
const FEFO_RACE_USER_ID = '00000000-0000-4000-8000-0000000071fb';

describe('FEFO replays under concurrency', () => {
  it('refuses a second FEFO issue racing the first with the same key but a different request', async () => {
    // Task 8 (2026-10-13), found by the concurrency review. The "key reused
    // with different arguments" check ran against committed legs only, and two
    // calls for different items allocate different batches, so nothing made
    // the second wait: both committed under one key, one caller's replay was
    // then refused and the other's returned both callers' legs.
    const orgId = FEFO_RACE_ORG_ID;
    const claims = JSON.stringify({ sub: FEFO_RACE_USER_ID, role: 'authenticated' });
    const setup = await pool.connect();
    const asCaller = async (cx: PoolClient) => {
      await cx.query('begin');
      await cx.query('set local role authenticated');
      await cx.query(`select set_config('request.jwt.claims',$1,true)`, [claims]);
    };
    try {
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'FEFO replay race harness')
         on conflict (id) do nothing`, [orgId]);
      await setup.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
         on conflict do nothing`, [orgId, FEFO_RACE_USER_ID]);
      let role = await setup.query(
        `select id from public.roles where org_id = $1 and name = 'Seeded'`, [orgId]);
      if (role.rowCount === 0) {
        role = await setup.query(
          `insert into public.roles (org_id,name,permissions)
           values ($1,'Seeded',$2::public.permission_key[]) returning id`, [orgId, ALL]);
      }
      await setup.query(
        `insert into public.role_assignments (org_id,user_id,role_id)
         select $1,$2,$3
         where not exists (select 1 from public.role_assignments
                           where org_id = $1 and user_id = $2 and role_id = $3)`,
        [orgId, FEFO_RACE_USER_ID, role.rows[0].id]);

      await asCaller(setup);
      const items: Array<{ itemId: string; siteId: string }> = [];
      for (const code of ['FEFO-RACE-1', 'FEFO-RACE-2']) {
        const found = await setup.query(
          `select i.id as item_id, l.id as site_id from public.items i, public.locations l
            where i.org_id = $1 and i.code = $2 and l.org_id = $1 and l.name = 'Site ' || $2`,
          [orgId, code]);
        if (found.rowCount === 0) {
          items.push(await seedBatchItem(setup, code));
        } else {
          items.push({ itemId: found.rows[0].item_id, siteId: found.rows[0].site_id });
        }
      }
      for (const { itemId, siteId } of items) {
        await receiveBatch(setup, itemId, siteId, `LOT-${randomUUID().slice(0, 8)}`, '2099-01-31', 5);
      }
      await setup.query('commit');

      const key = randomUUID();
      const a = await pool.connect();
      const b = await pool.connect();
      let outcome = { ok: false, error: '' };
      try {
        await asCaller(a);
        await asCaller(b);
        const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid as number;
        await a.query(`select * from public.issue_stock_fefo($1,$2,2,'used',$3)`,
          [items[0].itemId, items[0].siteId, key]);
        let settled = false;
        const second = b.query(`select * from public.issue_stock_fefo($1,$2,2,'used',$3)`,
          [items[1].itemId, items[1].siteId, key])
          .then(() => ({ ok: true, error: '' }), (e: Error) => ({ ok: false, error: `${(e as Error & { code?: string }).code} ${e.message}` }))
          .finally(() => { settled = true; });
        // With the fix, B waits on the key's lock until A commits. Without it, B
        // has nothing to wait for and finishes on its own; allow up to 3 s.
        for (let i = 0; i < 30 && !settled; i += 1) {
          const w = await setup.query(`select wait_event_type from pg_stat_activity where pid = $1`, [bPid]);
          if (w.rows[0]?.wait_event_type === 'Lock') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        await a.query('commit');
        outcome = await second;
        await b.query(outcome.ok ? 'commit' : 'rollback');
      } finally {
        a.release();
        b.release();
      }

      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatch(/^22023 idempotency key reused with different arguments/);
      const legs = await setup.query(
        `select count(distinct item_id)::int as items, count(*)::int as n
           from public.stock_movements where org_id = $1 and operation_id = $2`, [orgId, key]);
      expect(legs.rows[0].items).toBe(1);
    } finally {
      await setup.query('rollback').catch(() => {});
      setup.release();
    }
  });
});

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
  'view_reports',
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'adjust_stock',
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

/** Item + site, the minimum needed to move anything. Caller must be asUser. */
async function seedStockContext(
  client: PoolClient,
  code: string,
  mode: 'quantity' | 'batch' | 'serial' | 'batch_and_serial' = 'quantity',
) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
  );
  const item = await client.query(
    `select public.create_item($1,'Item',null,null,$2,$3) as id`,
    [code, unit.rows[0].id, mode],
  );
  // Named after the item code: location names are unique per organisation, so
  // a fixed name breaks any test needing two contexts in one organisation.
  const site = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [`Site ${code}`],
  );
  return { itemId: item.rows[0].id as string, siteId: site.rows[0].id as string };
}

async function countMovements(client: PoolClient, itemId: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select count(*)::int as n from public.stock_movements where item_id = $1`,
      [itemId],
    );
    return rows[0].n as number;
  });
}

async function heldAt(client: PoolClient, locationId: string, itemId: string) {
  // Reads as the owner: this asks "is the row there", a fact about data, and
  // authenticated lost its direct SELECT on stock_holdings in 20260907120000.
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select coalesce(sum(quantity),0)::int as q from public.stock_holdings
       where location_id = $1 and item_id = $2`,
      [locationId, itemId],
    );
    return rows[0].q as number;
  });
}

describe('recording movements', () => {
  it('records a receipt and raises the holding', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-01');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(await heldAt(client, siteId, itemId)).toBe(10);
      });
    });
  });

  it('records an issue and lowers the holding', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-02');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,4,'issue','used',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(await heldAt(client, siteId, itemId)).toBe(6);
      });
    });
  });

  it('refuses to issue more than is held', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-03');
        await client.query(
          `select public.record_movement($1,null,$2,3,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,5,'issue','used',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(error.message).toMatch(/insufficient|negative/i);
      });
    });
  });

  it('writes the ledger row and the holding in one transaction', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-04');
        await client.query(
          `select public.record_movement($1,null,$2,7,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(await countMovements(client, itemId)).toBe(1);
        expect(await heldAt(client, siteId, itemId)).toBe(7);
      });
    });
  });

  it('rejects a movement with neither source nor destination', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId } = await seedStockContext(client, 'Q-05');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,null,5,'receipt','purchase',null,null,$2)`,
          [itemId, randomUUID()],
        );
        expect(error.message).toMatch(/source|destination/i);
      });
    });
  });

  it('rejects a zero or negative quantity', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-06');
        for (const q of [0, -5]) {
          const error = await expectRejection(
            client,
            `select public.record_movement($1,null,$2,$3,'receipt','purchase',null,null,$4)`,
            [itemId, siteId, q, randomUUID()],
          );
          expect(error.message).toMatch(/positive|greater than zero/i);
        }
      });
    });
  });

  it('requires a batch for a batch-tracked item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'B-01', 'batch');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(error.message).toMatch(/batch is required|requires a batch/i);
      });
    });
  });

  it('requires a serial for a serial-tracked item, at quantity one', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'S-01', 'serial');
        const serial = await client.query(
          `select public.create_serial($1,'SN-1',null) as id`,
          [itemId],
        );
        const missing = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(missing.message).toMatch(/serial is required|requires a serial/i);

        const wrongQty = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,2,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serial.rows[0].id, randomUUID()],
        );
        expect(wrongQty.message).toMatch(/exactly one|quantity one/i);
      });
    });
  });

  it('rejects a batch belonging to a different item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const first = await seedStockContext(client, 'B-02', 'batch');
        const other = await seedStockContext(client, 'B-03', 'batch');
        const batch = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [other.itemId],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','purchase',$3,null,$4)`,
          [first.itemId, first.siteId, batch.rows[0].id, randomUUID()],
        );
        expect(error.message).toMatch(/batch/i);
      });
    });
  });

  it('refuses to record without the matching permission', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-07');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        // issue_stock was not granted.
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,1,'issue','used',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('will not move stock at another organisation\'s location', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let foreignSite = '';
      await asUser(client, b.userId, async () => {
        const ctx = await seedStockContext(client, 'B-04');
        foreignSite = ctx.siteId;
      });
      await asUser(client, a.userId, async () => {
        const { itemId } = await seedStockContext(client, 'A-01');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`,
          [itemId, foreignSite, randomUUID()],
        );
        expect(error.message).toMatch(/not found|not permitted/i);
      });
    });
  });
});

describe('the ledger is append-only', () => {
  it('rejects UPDATE, DELETE and TRUNCATE, even as the table owner', async () => {
    // Same reasoning as the audit log: revoking privileges is insufficient
    // because a table owner keeps full rights regardless, and security
    // definer functions run as the owner. Only a trigger constrains every
    // role. TRUNCATE needs its own statement-level trigger — a row-level
    // trigger does not fire on it, so the entire ledger could otherwise be
    // erased in one statement while every row-level protection looked intact.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      let itemId = '';
      await asUser(client, userId, async () => {
        const ctx = await seedStockContext(client, 'Q-08');
        itemId = ctx.itemId;
        await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`,
          [itemId, ctx.siteId, randomUUID()],
        );
      });

      const update = await expectRejection(
        client,
        `update public.stock_movements set quantity = 999 where item_id = $1`,
        [itemId],
      );
      expect(update.message).toMatch(/append-only/i);

      const del = await expectRejection(
        client,
        `delete from public.stock_movements where item_id = $1`,
        [itemId],
      );
      expect(del.message).toMatch(/append-only/i);

      // Since Task 6 (20261013120000) transfers and transfer_discrepancies hold
      // foreign keys to the ledger, so a plain TRUNCATE is refused by Postgres's
      // foreign-key rule before any trigger runs. That still refuses it, but it
      // no longer proves the trigger works. TRUNCATE ... CASCADE gets past the
      // foreign-key rule, so it is the form that exercises the trigger itself.
      const truncate = await expectRejection(
        client,
        `truncate public.stock_movements`,
      );
      expect((truncate as Error & { code?: string }).code).toBe('0A000');

      const cascade = await expectRejection(
        client,
        `truncate public.stock_movements cascade`,
      );
      expect(cascade.message).toMatch(/append-only/i);
    });
  });
});

describe('idempotency', () => {
  it('applies the same client_generated_id only once', async () => {
    // Design spec 8.3. A movement retried after a dropped connection must not
    // move the stock twice — safe by construction rather than by client
    // discipline, because the client is exactly what was unreliable.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-09');
        const key = randomUUID();
        const first = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, key],
        );
        const second = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, key],
        );
        expect(second.rows[0].id).toBe(first.rows[0].id);
        expect(await heldAt(client, siteId, itemId)).toBe(10);

        expect(await countMovements(client, itemId)).toBe(1);
      });
    });
  });

  it('scopes the idempotency key per organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      const sharedKey = randomUUID();
      await asUser(client, a.userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'A-02');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, sharedKey],
        );
      });
      await asUser(client, b.userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'B-05');
        // The same key in a different organisation is a different movement.
        await client.query(
          `select public.record_movement($1,null,$2,4,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, sharedKey],
        );
        expect(await heldAt(client, siteId, itemId)).toBe(4);
      });
    });
  });
});

describe('reversal', () => {
  it('reverses a movement while its effect is intact', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-10');
        const receipt = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(`select public.reverse_movement($1,'correction')`, [
          receipt.rows[0].id,
        ]);
        expect(await heldAt(client, siteId, itemId)).toBe(0);
      });
    });
  });

  it('corrects by reversing rather than erasing', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-11');
        const receipt = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(`select public.reverse_movement($1,'correction')`, [
          receipt.rows[0].id,
        ]);
        // Both the original and its reversal survive: the trail shows what
        // happened and what corrected it.
        expect(await countMovements(client, itemId)).toBe(2);

        const rev = await asOwner(client, async () => {
          const { rows } = await client.query(
            `select reverses_id from public.stock_movements
             where item_id = $1 and reverses_id is not null`,
            [itemId],
          );
          return rows;
        });
        expect(rev[0].reverses_id).toBe(receipt.rows[0].id);
      });
    });
  });

  it('refuses to reverse once the stock has moved on', async () => {
    // Design spec 6.6: reversal is only valid while the reversed movement's
    // effect is intact. Reversing a receipt whose stock has since been issued
    // would drive the holding negative.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-12');
        const receipt = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,8,'issue','used',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.reverse_movement($1,'correction')`,
          [receipt.rows[0].id],
        );
        expect(error.message).toMatch(/insufficient|no longer intact|negative/i);
      });
    });
  });

  it('refuses to reverse the same movement twice', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-13');
        const receipt = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(`select public.reverse_movement($1,'correction')`, [
          receipt.rows[0].id,
        ]);
        const error = await expectRejection(
          client,
          `select public.reverse_movement($1,'correction')`,
          [receipt.rows[0].id],
        );
        expect(error.message).toMatch(/already been reversed/i);
      });
    });
  });

  it('will not reverse another organisation\'s movement', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let foreignMovement = '';
      await asUser(client, b.userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'B-06');
        const m = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [itemId, siteId, randomUUID()],
        );
        foreignMovement = m.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.reverse_movement($1,'correction')`,
          [foreignMovement],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });
});

describe('reconciliation', () => {
  it('will not reconcile another organisation\'s holdings', async () => {
    // REGRESSION, 2026-08-20. reconcile_holdings shipped taking the
    // organisation as a parameter, filtering on it, checking nothing, running
    // security definer (so bypassing RLS) and granted to authenticated. A
    // user in organisation A holding an EMPTY permission set could read
    // organisation B's location ids, item ids and stock quantities. Confirmed
    // live before the fix.
    //
    // The signature no longer accepts an organisation at all, so the attack
    // has no way to express itself: this test asserts the old shape is gone
    // AND that the new one is scoped to the caller.
    await withRollback(async (client) => {
      const victim = await seedWith(client, ALL);
      await asUser(client, victim.userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'V-01');
        await client.query(
          `select public.record_movement($1,null,$2,42,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
      });
      // Tamper so reconciliation would have something to report.
      await client.query(`update public.stock_holdings set quantity = 7 where org_id = $1`, [
        victim.orgId,
      ]);

      // An attacker with no permissions at all.
      const attacker = await seedWith(client, []);
      await asUser(client, attacker.userId, async () => {
        // Handing it an ORGANISATION id is refused. Note the assertion has
        // moved from "does not exist" to "not found": when this regression was
        // first written no single-argument signature existed at all, so the
        // uuid could not be passed. 20260820280000 introduced
        // reconcile_holdings(location, item), so the call now type-checks and
        // is refused on scope instead — a different message for the same
        // correct outcome. Asserting the refusal rather than the old wording
        // keeps the test about the behaviour it exists to protect.
        const gone = await expectRejection(
          client,
          `select * from steward_private.reconcile_holdings($1)`,
          [victim.orgId],
        );
        expect(gone.message).toMatch(/not found in this organisation/i);

        // And the unscoped form is refused for lack of permission, before it
        // can reach the whole-ledger scan.
        const denied = await expectRejection(
          client,
          `select * from steward_private.reconcile_holdings()`,
        );
        expect(denied.message).toMatch(/not permitted/i);
      });
    });
  });

  it('reconciles only within the caller\'s own organisation', async () => {
    await withRollback(async (client) => {
      const other = await seedWith(client, ALL);
      await asUser(client, other.userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'O-01');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
      });
      // Break the other organisation's holdings; the caller must not see it.
      await client.query(`update public.stock_holdings set quantity = 1 where org_id = $1`, [
        other.orgId,
      ]);

      const mine = await seedWith(client, [...ALL, 'view_reports']);
      await asUser(client, mine.userId, async () => {
        // Scoped to my OWN location. Reconciliation now requires a scope
        // (20260820280000): the unbounded whole-organisation form scans the
        // entire ledger and is reserved for scheduled and owner-tier use.
        const { itemId, siteId } = await seedStockContext(client, 'O-02');
        await client.query(
          `select public.record_movement($1,null,$2,4,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        const { rows } = await client.query(
          `select count(*)::int as n from steward_private.reconcile_holdings($1)`,
          [siteId],
        );
        expect(rows[0].n).toBe(0);
      });
    });
  });

  it('agrees with the ledger after a series of movements', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-14');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,3,'issue','used',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        // Reconciliation derives the organisation from auth.uid(), so it must
        // be called as the user rather than as postgres — and must name a
        // scope, since 20260820280000 refuses the unbounded whole-ledger form.
        const { rows } = await client.query(
          `select count(*)::int as discrepancies
           from steward_private.reconcile_holdings($1)`,
          [siteId],
        );
        expect(rows[0].discrepancies).toBe(0);
      });
      // Sanity: 10 - 3 + 5.
      const { rows: held } = await client.query(
        `select sum(quantity)::int as q from public.stock_holdings where org_id = $1`,
        [orgId],
      );
      expect(held[0].q).toBe(12);
    });
  });

  it('reports a discrepancy when a holding is tampered with directly', async () => {
    // Proves the reconciliation actually compares rather than always
    // returning "clean" — the failure mode that makes an integrity check
    // worse than none at all.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let siteId = '';
      let itemId = '';
      await asUser(client, userId, async () => {
        const ctx = await seedStockContext(client, 'Q-15');
        siteId = ctx.siteId;
        itemId = ctx.itemId;
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
      });
      // Tampered as postgres, which is the only way to reach the holdings
      // table directly — no client role can write it.
      await client.query(
        `update public.stock_holdings set quantity = 99
         where location_id = $1 and item_id = $2`,
        [siteId, itemId],
      );
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select count(*)::int as discrepancies
           from steward_private.reconcile_holdings($1)`,
          [siteId],
        );
        expect(rows[0].discrepancies).toBe(1);
      });
    });
  });
});

describe('item rules that depend on the ledger', () => {
  // Deferred here from tests/inventory/items.test.ts (Task 2), which could not
  // exercise them before stock_movements existed.
  it('refuses to change the tracking mode once a movement exists', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-16');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.update_item($1,'Item',null,null,'batch')`,
          [itemId],
        );
        expect((error as Error & { code?: string }).code).toBe('42501');
        expect(error.message).toMatch(/tracking mode|immutable/i);
      });
    });
  });

  it('checks for movements with an index probe on organisation and item, not a ledger scan', async () => {
    // D2 follow-up H6 (docs/superpowers/plans/2026-10-12-d2-index-selection-measurement.md
    // §8.3). The check used to probe by item_id alone, which no index leads
    // with, so at 400k movements it scanned every tenant's ledger: 1.4 s, worst
    // on the PERMITTED path, where nothing is found and everything is read.
    //
    // The trigger's own query is captured through auto_explain, which is
    // preloaded on this project (LOAD is refused; its settings are not). On a
    // near-empty table the planner would rightly scan, so sequential and bitmap
    // scans are switched off to make its index choice visible. The claim is
    // that an index condition on (org_id, item_id) exists for this query; the
    // 400k-row measurement showed the planner then takes it (0.04 ms).
    //
    // Task 8 (2026-10-13): the planner's choice used to rest on the SHARED
    // ledger's statistics. Once another organisation held most of the ledger's
    // rows, a new organisation was estimated at one row whichever index led
    // with org_id, and the tie went to the narrower org_time index. The test
    // now plans against its own copy of the ledger, in which this
    // organisation holds 5,000 movements of other items, so org_id alone is
    // not selective and item_id is, as in production. The copy is swapped in
    // under the real name inside the rolled-back transaction, which leaves no
    // residue (the method of scripts/measure-movement-index-selection.cjs).
    type PlanNode = {
      'Relation Name'?: string;
      'Index Name'?: string;
      'Index Cond'?: string;
      Plans?: PlanNode[];
    };
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let itemId = '';
      await asUser(client, userId, async () => {
        ({ itemId } = await seedStockContext(client, 'Q-18'));
      });
      await client.query(
        `create table public.stock_movements_h6
           (like public.stock_movements including defaults including indexes)`);
      await client.query(
        `insert into public.stock_movements_h6
           (org_id, item_id, quantity, movement_type, reason_code, acting_user_id,
            client_generated_id, occurred_at, seq)
         select $1, gen_random_uuid(), 1, 'receipt', 'purchase', $2, gen_random_uuid(), now(), g
           from generate_series(1, 5000) g`,
        [orgId, userId]);
      await client.query(`analyze public.stock_movements_h6`);
      await client.query(`alter table public.stock_movements rename to stock_movements_h6_real`);
      await client.query(`alter table public.stock_movements_h6 rename to stock_movements`);

      for (const setting of [
        'enable_seqscan = off',
        'enable_bitmapscan = off',
        'auto_explain.log_min_duration = 0',
        'auto_explain.log_nested_statements = on',
        `auto_explain.log_format = 'json'`,
        'auto_explain.log_level = notice',
      ]) {
        await client.query(`set local ${setting}`);
      }
      const notices: string[] = [];
      const collect = (n: { message?: string }) => notices.push(n.message ?? '');
      client.on('notice', collect);
      try {
        // No movement exists, so the change is permitted: the expensive path.
        await asUser(client, userId, () =>
          client.query(`select public.update_item($1,'Item',null,null,'batch')`, [itemId]),
        );
      } finally {
        client.off('notice', collect);
      }

      // Positive control: the trigger's probe must have been captured, or every
      // assertion below would pass over nothing.
      const probes = notices
        .map((message) => {
          const at = message.indexOf('{');
          if (at < 0) return null;
          try {
            return JSON.parse(message.slice(at)) as { 'Query Text': string; Plan: PlanNode };
          } catch {
            return null;
          }
        })
        .filter((p) => p !== null && /from public\.stock_movements m/.test(p['Query Text']));
      expect(probes).toHaveLength(1);

      const scans: PlanNode[] = [];
      const walk = (node: PlanNode) => {
        if (node['Relation Name'] === 'stock_movements') scans.push(node);
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(probes[0]!.Plan);
      expect(scans).toHaveLength(1);
      // The copy's indexes carry generated names, so the claim is about shape:
      // the index chosen must be defined exactly as stock_movements_item_time_idx.
      const shape = async (name: string) => (await client.query(
        `select regexp_replace(pg_get_indexdef(c.oid), '^.* USING ', '') as d
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = $1`, [name])).rows[0]?.d as string;
      const itemTime = await shape('stock_movements_item_time_idx');
      expect(itemTime).toMatch(/^btree \(org_id, item_id/);
      expect(await shape(scans[0]['Index Name']!)).toBe(itemTime);
      expect(scans[0]['Index Cond']).toMatch(/org_id = /);
      expect(scans[0]['Index Cond']).toMatch(/item_id = /);
    });
  });

  it('permits a non-tracking-mode edit after a movement exists', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-17');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        await client.query(
          `select public.update_item($1,'Renamed','New description',null,'quantity')`,
          [itemId],
        );
        const { rows } = await client.query(
          `select name from public.items where id = $1`,
          [itemId],
        );
        expect(rows[0].name).toBe('Renamed');
      });
    });
  });

  it('blocks deactivating an item that still holds stock', async () => {
    // Deferred here from Task 2 as well: it needs a real holding, which needs
    // a real movement.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'Q-18');
        await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.deactivate_item($1)`,
          [itemId],
        );
        expect(error.message).toMatch(/holds stock|non-zero/i);
      });
    });
  });
});

describe('quantities are numbers', () => {
  it('refuses NaN as a quantity or a conversion factor, on every path', async () => {
    // Task 8 (2026-10-13). numeric accepts 'NaN', and Postgres sorts NaN above
    // every number, so `quantity <= 0` and the CHECK (quantity > 0) both let
    // it through. One receipt of NaN made a holding NaN; issuing 10^12 from
    // it, or dispatching 10^9, then succeeded, the NaN spread through
    // in-transit to the destination, and reconcile_holdings saw nothing,
    // because NaN = NaN. The ledger is append-only, so it could never have
    // been undone. A NaN conversion factor was accepted too.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(`select public.create_unit_of_measure('U-NAN','ml',false) as id`);
        const box = await client.query(`select public.create_unit_of_measure('U-NAN-B','box',true) as id`);
        const item = await client.query(
          `select public.create_item('NAN-1','Liquid',null,null,$1,'quantity') as id`, [unit.rows[0].id]);
        const site = await client.query(
          `select public.create_location(null,'site','Site NAN','Africa/Johannesburg') as id`);
        const lab = await client.query(
          `select public.create_location($1,'department','Lab NAN') as id`, [site.rows[0].id]);
        const [itemId, siteId, labId] = [item.rows[0].id, site.rows[0].id, lab.rows[0].id];
        // Positive control: a fractional quantity of a non-discrete unit is fine.
        await client.query(
          `select public.record_movement($1,null,$2,1.5,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()]);
        for (const [label, sql, params] of [
          ['receipt', `select public.record_movement($1,null,$2,'NaN','receipt','purchase',null,null,$3)`,
            [itemId, siteId, randomUUID()]],
          ['issue', `select public.record_movement($1,$2,null,'NaN','issue','used',null,null,$3)`,
            [itemId, siteId, randomUUID()]],
          ['dispatch', `select public.dispatch_transfer($1,$2,$3,'NaN','transfer',null,null,$4)`,
            [itemId, siteId, labId, randomUUID()]],
          ['conversion factor', `select public.set_unit_conversion($1,$2,'NaN')`,
            [unit.rows[0].id, box.rows[0].id]],
        ] as Array<[string, string, unknown[]]>) {
          const error = await expectRejection(client, sql, params);
          expect(`${label}: ${(error as Error & { code?: string }).code}`).toMatch(/: (23514|22023)$/);
        }
      });
      const held = await client.query(
        `select count(*) filter (where quantity = 'NaN')::int as nan, count(*)::int as n
           from public.stock_holdings h join public.items i on i.id = h.item_id
          where i.code = 'NAN-1'`);
      expect(held.rows[0]).toEqual({ nan: 0, n: 1 });
    });
  });
});

describe('a replay is the same movement', () => {
  it('refuses a key reused for a different movement instead of answering with the first', async () => {
    // Task 8 (2026-10-13). record_movement_impl answered any call whose key
    // already existed with the existing movement's id, whatever the call
    // asked for. A receipt of 5 replayed as 6, or at another location,
    // returned the first receipt's id: the second movement was never
    // recorded, and the caller was told it had been. Spec 8.3 promises that
    // the SAME submission applies once.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'RP-1');
        const lab = await client.query(
          `select public.create_location($1,'department','Lab RP') as id`, [siteId]);
        const key = randomUUID();
        const receipt = (to: string, n: number, at = 'now()') => client.query(
          `select public.record_movement($1,null,$2,$3,'receipt','purchase',null,null,$4,null,${at}) as id`,
          [itemId, to, n, key]);
        const first = await receipt(siteId, 5);
        // Positive control: the same movement, retried later, replays.
        const again = await receipt(siteId, 5, `now() + interval '1 minute'`);
        expect(again.rows[0].id).toBe(first.rows[0].id);
        for (const [to, n] of [[siteId, 6], [lab.rows[0].id, 5]] as Array<[string, number]>) {
          const error = await expectRejection(
            client,
            `select public.record_movement($1,null,$2,$3,'receipt','purchase',null,null,$4)`,
            [itemId, to, n, key]);
          expect((error as Error & { code?: string }).code).toBe('22023');
          expect(error.message).toMatch(/idempotency key already used for a different movement/);
        }
        expect(await countMovements(client, itemId)).toBe(1);
      });
    });
  });
});

describe('reason codes fit the movement', () => {
  it('refuses a reason code whose system type does not fit the movement type, and accepts one that does', async () => {
    // Task 8 (2026-10-14), the author's strict mapping. Any active code was
    // accepted on any movement, so an issue could be booked as a purchase and
    // a receipt as issued for use, and reporting by system type, which spec
    // 8.5 relies on for consistency across departments, was fooled.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId } = await seedStockContext(client, 'RT-1');
        const lab = (await client.query(
          `select public.create_location($1,'department','Lab RT') as id`, [siteId])).rows[0].id;
        const mv = (from: string | null, to: string | null, type: string, reason: string) =>
          `select public.record_movement('${itemId}',${from ? `'${from}'` : 'null'},${to ? `'${to}'` : 'null'},1,'${type}','${reason}',null,null,gen_random_uuid()) as id`;
        // Positive controls: every movement type with a code of its own type.
        await client.query(`select public.record_movement($1,null,$2,20,'receipt','purchase',null,null,$3)`,
          [itemId, siteId, randomUUID()]);
        const issued = await client.query(mv(siteId, null, 'issue', 'used'));
        await client.query(mv(null, siteId, 'return', 'returned'));
        await client.query(mv(siteId, null, 'disposal', 'discarded'));
        await client.query(mv(siteId, null, 'adjustment', 'adjustment'));
        await client.query(`select public.reverse_movement($1)`, [issued.rows[0].id]);
        await client.query(`select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4)`,
          [itemId, siteId, lab, randomUUID()]);
        const before = await countMovements(client, itemId);
        for (const sql of [
          mv(null, siteId, 'receipt', 'used'),
          mv(siteId, null, 'issue', 'purchase'),
          mv(siteId, null, 'issue', 'transfer'),
          mv(siteId, null, 'issue', 'correction'),
          mv(null, siteId, 'return', 'used'),
          mv(siteId, null, 'disposal', 'purchase'),
          mv(siteId, null, 'adjustment', 'used'),
          `select public.dispatch_transfer('${itemId}','${siteId}','${lab}',1,'used',null,null,gen_random_uuid())`,
        ]) {
          const error = await expectRejection(client, sql);
          expect(`${(error as Error & { code?: string }).code} ${error.message}`)
            .toMatch(/^22023 reason code \S+ is a \w+ code; an? \w+ movement needs an? \w+ code$/);
        }
        const issueToReverse = await client.query(mv(siteId, null, 'issue', 'used'));
        const wrongReversal = await expectRejection(
          client, `select public.reverse_movement($1,'used')`, [issueToReverse.rows[0].id]);
        expect((wrongReversal as Error & { code?: string }).code).toBe('22023');
        expect(await countMovements(client, itemId)).toBe(before + 1);
      });
    });
  });
});

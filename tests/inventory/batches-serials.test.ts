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

/** Organisation with one member holding `permissions` organisation-wide. */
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
  return { orgId, userId, roleId: rows[0].id as string };
}

/** An item to hang batches and serials off. Caller must already be `asUser`. */
async function seedItem(
  client: PoolClient,
  code: string,
  mode: 'quantity' | 'batch' | 'serial' | 'batch_and_serial',
) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
  );
  const { rows } = await client.query(
    `select public.create_item($1,'Item',null,null,$2,$3) as id`,
    [code, unit.rows[0].id, mode],
  );
  return rows[0].id as string;
}

describe('batches', () => {
  it('creates a batch', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'R-01', 'batch');
        const { rows } = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [itemId],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('returns the existing batch for the same lot number and expiry', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'R-02', 'batch');
        const first = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [itemId],
        );
        const again = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [itemId],
        );
        expect(again.rows[0].id).toBe(first.rows[0].id);
      });
    });
  });

  it('creates a distinct flagged batch when the same lot number carries a different expiry', async () => {
    // Design spec 6.4: an existing lot number with a differing expiry creates
    // a distinct batch and is flagged for review. It must NOT be rejected —
    // the receipt still has to succeed, because the stock is physically on
    // the loading bay either way.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'R-03', 'batch');
        const first = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [itemId],
        );
        const conflicting = await client.query(
          `select public.create_batch($1,'LOT-A','2028-06-30',null) as id`,
          [itemId],
        );
        expect(conflicting.rows[0].id).not.toBe(first.rows[0].id);

        const { rows } = await client.query(
          `select created_from_conflicting_lot from public.batches where id = $1`,
          [conflicting.rows[0].id],
        );
        expect(rows[0].created_from_conflicting_lot).toBe(true);

        // The original is not retrospectively flagged; it was never in doubt.
        const { rows: original } = await client.query(
          `select created_from_conflicting_lot from public.batches where id = $1`,
          [first.rows[0].id],
        );
        expect(original[0].created_from_conflicting_lot).toBe(false);
      });
    });
  });

  it('records an audit entry when a conflicting lot is created', async () => {
    await withRollback(async (client) => {
      // export_audit_log is required to READ the log — reading it is itself a
      // privileged act. Without it this test sees zero rows even though the
      // entry was written, which is the policy working, not a missing write.
      const { userId } = await seedWith(client, [
        'manage_item_catalogue',
        'receive_stock',
        'export_audit_log',
      ]);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'R-04', 'batch');
        await client.query(`select public.create_batch($1,'LOT-A','2027-01-31',null)`, [itemId]);
        await client.query(`select public.create_batch($1,'LOT-A','2028-06-30',null)`, [itemId]);
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select count(*)::int as n from public.audit_log
             where action = 'create_batch_conflicting_lot'`,
          );
          return r;
        });
        expect(rows[0].n).toBe(1);
      });
    });
  });

  it('refuses a batch on a quantity-tracked item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'Q-01', 'quantity');
        const error = await expectRejection(
          client,
          `select public.create_batch($1,'LOT-A','2027-01-31',null)`,
          [itemId],
        );
        expect(error.message).toMatch(/not batch.tracked|tracking mode/i);
      });
    });
  });

  it('requires an expiry date', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'R-05', 'batch');
        const error = await expectRejection(
          client,
          `select public.create_batch($1,'LOT-A',null,null)`,
          [itemId],
        );
        expect(error.message).toMatch(/expiry/i);
      });
    });
  });

  it('will not create a batch against another organisation\'s item', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      const b = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      let foreignItemId = '';
      await asUser(client, b.userId, async () => {
        foreignItemId = await seedItem(client, 'B-01', 'batch');
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_batch($1,'LOT-A','2027-01-31',null)`,
          [foreignItemId],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });

  it('lets two organisations hold the same lot number independently', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      const b = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, a.userId, async () => {
        const itemId = await seedItem(client, 'SHARED', 'batch');
        await client.query(`select public.create_batch($1,'LOT-A','2027-01-31',null)`, [itemId]);
      });
      await asUser(client, b.userId, async () => {
        const itemId = await seedItem(client, 'SHARED', 'batch');
        const { rows } = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [itemId],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

describe('serials', () => {
  it('creates a serial in the held state', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'S-01', 'serial');
        const { rows } = await client.query(
          `select public.create_serial($1,'SN-0001',null) as id`,
          [itemId],
        );
        const { rows: state } = await client.query(
          `select state from public.serials where id = $1`,
          [rows[0].id],
        );
        expect(state[0].state).toBe('held');
      });
    });
  });

  it('rejects a duplicate serial for the same item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'S-02', 'serial');
        await client.query(`select public.create_serial($1,'SN-0001',null)`, [itemId]);
        const error = await expectRejection(
          client,
          `select public.create_serial($1,'SN-0001',null)`,
          [itemId],
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('allows the same serial string on two different items', async () => {
    // Design spec 6.4: unique per organisation AND item, not globally. Two
    // manufacturers legitimately reuse the same serial string.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const first = await seedItem(client, 'S-03', 'serial');
        const second = await seedItem(client, 'S-04', 'serial');
        await client.query(`select public.create_serial($1,'SN-SHARED',null)`, [first]);
        const { rows } = await client.query(
          `select public.create_serial($1,'SN-SHARED',null) as id`,
          [second],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses a serial on a quantity-tracked item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'Q-02', 'quantity');
        const error = await expectRejection(
          client,
          `select public.create_serial($1,'SN-0001',null)`,
          [itemId],
        );
        expect(error.message).toMatch(/not serial.tracked|tracking mode/i);
      });
    });
  });

  it('holds disposed as a terminal state, even for the table owner', async () => {
    // Design spec 6.4: a disposed serial cannot return to circulation except
    // through an explicit, audited repair transition. Enforced by trigger, so
    // it constrains the owner too — a grant-based control would not.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'receive_stock',
      ]);
      let serialId = '';
      await asUser(client, userId, async () => {
        const itemId = await seedItem(client, 'S-05', 'serial');
        const created = await client.query(
          `select public.create_serial($1,'SN-0001',null) as id`,
          [itemId],
        );
        serialId = created.rows[0].id;
      });
      await client.query(`update public.serials set state = 'disposed' where id = $1`, [
        serialId,
      ]);
      const error = await expectRejection(
        client,
        `update public.serials set state = 'held' where id = $1`,
        [serialId],
      );
      expect(error.message).toMatch(/disposed|terminal/i);
      expect(orgId).toBeTruthy();
    });
  });

  it('rejects a serial whose batch belongs to a different item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      await asUser(client, userId, async () => {
        const batchItem = await seedItem(client, 'BS-01', 'batch_and_serial');
        const otherItem = await seedItem(client, 'BS-02', 'batch_and_serial');
        const batch = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [batchItem],
        );
        const error = await expectRejection(
          client,
          `select public.create_serial($1,'SN-0001',$2)`,
          [otherItem, batch.rows[0].id],
        );
        expect(error.message).toMatch(/batch .*item|does not belong/i);
      });
    });
  });

  it('will not create a serial against another organisation\'s item', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      const b = await seedWith(client, ['manage_item_catalogue', 'receive_stock']);
      let foreignItemId = '';
      await asUser(client, b.userId, async () => {
        foreignItemId = await seedItem(client, 'B-02', 'serial');
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_serial($1,'SN-0001',null)`,
          [foreignItemId],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });
});

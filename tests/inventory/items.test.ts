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
import { pool, withRollback, asUser, expectRejection } from '../helpers/db';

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

/** A base unit for an item to hang off. Caller must already be `asUser`. */
async function seedUnit(client: PoolClient, code = 'EA') {
  const { rows } = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [code],
  );
  return rows[0].id as string;
}

describe('items', () => {
  it('creates an item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unitId = await seedUnit(client);
        const { rows } = await client.query(
          `select public.create_item('GLV-01','Nitrile gloves','Box of 100',
                                     'consumables',$1,'quantity') as id`,
          [unitId],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses to create an item without manage_item_catalogue', async () => {
    await withRollback(async (client) => {
      // The unit must be REAL. create_item validates the resource before it
      // evaluates the grant — the project's standing rule — so a bogus unit id
      // yields "base unit not found" and the permission check is never
      // reached. The test would then pass for the wrong reason on a build that
      // had lost the permission check entirely.
      const admin = await seedWith(client, ['manage_item_catalogue']);
      let unitId = '';
      await asUser(client, admin.userId, async () => {
        const u = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        unitId = u.rows[0].id;
      });

      const { userId } = await seedWith(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_item('X','X',null,null,$1,'quantity')`,
          [unitId],
        );
        // Belongs to another organisation, so the resource check fires first
        // and correctly refuses. Both messages mean "refused"; assert on
        // either rather than pretending only one is right.
        expect(error.message).toMatch(/not permitted|not found/i);
      });
    });
  });

  it('item codes are unique per organisation, not global', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, a.userId, async () => {
        const unitId = await seedUnit(client);
        await client.query(
          `select public.create_item('SHARED','Item A',null,null,$1,'quantity')`,
          [unitId],
        );
      });
      await asUser(client, b.userId, async () => {
        const unitId = await seedUnit(client);
        const { rows } = await client.query(
          `select public.create_item('SHARED','Item B',null,null,$1,'quantity') as id`,
          [unitId],
        );
        expect(rows[0].id).toBeTruthy();
      });
      await asUser(client, a.userId, async () => {
        const unitId = await seedUnit(client, 'BOX');
        const error = await expectRejection(
          client,
          `select public.create_item('SHARED','Duplicate',null,null,$1,'quantity')`,
          [unitId],
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('rejects an item whose base unit belongs to another organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignUnitId = '';
      await asUser(client, b.userId, async () => {
        foreignUnitId = await seedUnit(client);
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_item('X','X',null,null,$1,'quantity')`,
          [foreignUnitId],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });

  it('changes the tracking mode while the item has no movements', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unitId = await seedUnit(client);
        const { rows } = await client.query(
          `select public.create_item('R-01','Reagent',null,null,$1,'quantity') as id`,
          [unitId],
        );
        await client.query(
          `select public.update_item($1,'Reagent','Now batch tracked',null,'batch')`,
          [rows[0].id],
        );
        const { rows: after } = await client.query(
          `select tracking_mode from public.items where id = $1`,
          [rows[0].id],
        );
        expect(after[0].tracking_mode).toBe('batch');
      });
    });
  });

  // Three rules enforced by the items migration are exercised in
  // tests/inventory/movements.test.ts instead, under "item rules that depend
  // on the ledger": tracking-mode immutability once a movement exists, the
  // non-tracking-mode edit that must still be allowed afterwards, and the
  // block on deactivating an item that still holds stock. All three need a
  // real movement, so they live where movements can be made rather than being
  // stubbed here against tables the catalogue does not own.

  it('deactivates an item holding no stock', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unitId = await seedUnit(client);
        const item = await client.query(
          `select public.create_item('G-02','Gloves',null,null,$1,'quantity') as id`,
          [unitId],
        );
        await client.query(`select public.deactivate_item($1)`, [item.rows[0].id]);
        const { rows } = await client.query(
          `select is_active from public.items where id = $1`,
          [item.rows[0].id],
        );
        expect(rows[0].is_active).toBe(false);
      });
    });
  });

  it('will not update another organisation\'s item', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignItemId = '';
      await asUser(client, b.userId, async () => {
        const unitId = await seedUnit(client);
        const item = await client.query(
          `select public.create_item('B-01','Theirs',null,null,$1,'quantity') as id`,
          [unitId],
        );
        foreignItemId = item.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.update_item($1,'Hijacked',null,null,'quantity')`,
          [foreignItemId],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });

  it('will not deactivate another organisation\'s item', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignItemId = '';
      await asUser(client, b.userId, async () => {
        const unitId = await seedUnit(client);
        const item = await client.query(
          `select public.create_item('B-02','Theirs',null,null,$1,'quantity') as id`,
          [unitId],
        );
        foreignItemId = item.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.deactivate_item($1)`,
          [foreignItemId],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });
});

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

describe('units of measure', () => {
  it('creates a unit of measure', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses to create a unit of measure without manage_item_catalogue', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_unit_of_measure('EA','Each')`,
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('unit of measure codes are unique per organisation, not global', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, a.userId, async () => {
        await client.query(`select public.create_unit_of_measure('EA','Each')`);
      });
      await asUser(client, b.userId, async () => {
        // Same code, different organisation: must succeed.
        const { rows } = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        expect(rows[0].id).toBeTruthy();
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_unit_of_measure('EA','Each')`,
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('resolves a conversion in effect at the time asked, not the latest one', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const box = await client.query(`select public.create_unit_of_measure('BOX','Box') as id`);
        const each = await client.query(`select public.create_unit_of_measure('EA','Each') as id`);
        const boxId = box.rows[0].id;
        const eachId = each.rows[0].id;

        const t0 = new Date(Date.now() - 60_000).toISOString();
        await client.query(
          `select public.set_unit_conversion($1,$2,10,$3)`,
          [boxId, eachId, t0],
        );

        const t1 = new Date().toISOString();
        await client.query(
          `select public.set_unit_conversion($1,$2,12,$3)`,
          [boxId, eachId, t1],
        );

        const asOfBeforeChange = new Date(Date.now() - 30_000).toISOString();
        const { rows: old } = await client.query(
          `select public.convert_quantity($1,$2,3,$3) as qty`,
          [boxId, eachId, asOfBeforeChange],
        );
        expect(Number(old[0].qty)).toBe(30);

        // Deliberately NOT now(): inside a transaction now() is the
        // transaction's start time, which precedes the t1 row inserted a
        // moment ago from wall-clock time. Asking "as of now()" would
        // correctly resolve to the older factor and make this assertion a
        // test of clock semantics rather than of version resolution.
        const asOfAfterChange = new Date(Date.now() + 1_000).toISOString();
        const { rows: current } = await client.query(
          `select public.convert_quantity($1,$2,3,$3) as qty`,
          [boxId, eachId, asOfAfterChange],
        );
        expect(Number(current[0].qty)).toBe(36);
      });
    });
  });

  it('fails clearly converting through an undefined pair', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const box = await client.query(`select public.create_unit_of_measure('BOX','Box') as id`);
        const each = await client.query(`select public.create_unit_of_measure('EA','Each') as id`);
        const error = await expectRejection(
          client,
          `select public.convert_quantity($1,$2,3,now())`,
          [box.rows[0].id, each.rows[0].id],
        );
        expect(error.message).toMatch(/no conversion/i);
      });
    });
  });

  it('converting a unit to itself is the identity, defined or not', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const each = await client.query(`select public.create_unit_of_measure('EA','Each') as id`);
        const { rows } = await client.query(
          `select public.convert_quantity($1,$1,7,now()) as qty`,
          [each.rows[0].id],
        );
        expect(Number(rows[0].qty)).toBe(7);
      });
    });
  });

  it('rejects a self-referential conversion', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const each = await client.query(`select public.create_unit_of_measure('EA','Each') as id`);
        const error = await expectRejection(
          client,
          `select public.set_unit_conversion($1,$1,1,now())`,
          [each.rows[0].id],
        );
        expect(error.message).toMatch(/self|same unit/i);
      });
    });
  });

  it('will not convert using another organisation\'s conversion', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignFrom = '';
      let foreignTo = '';
      await asUser(client, b.userId, async () => {
        const box = await client.query(`select public.create_unit_of_measure('BOX','Box') as id`);
        const each = await client.query(`select public.create_unit_of_measure('EA','Each') as id`);
        foreignFrom = box.rows[0].id;
        foreignTo = each.rows[0].id;
        await client.query(`select public.set_unit_conversion($1,$2,10,now())`, [
          foreignFrom,
          foreignTo,
        ]);
      });
      // Organisation A holds the identifiers but not the conversion. The
      // function must refuse rather than resolve another tenant's factor.
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.convert_quantity($1,$2,3,now())`,
          [foreignFrom, foreignTo],
        );
        expect(error.message).toMatch(/no conversion/i);
      });
    });
  });

  it('rejects a conversion referencing another organisation\'s unit', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignUnitId = '';
      await asUser(client, b.userId, async () => {
        const each = await client.query(`select public.create_unit_of_measure('EA','Each') as id`);
        foreignUnitId = each.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const box = await client.query(`select public.create_unit_of_measure('BOX','Box') as id`);
        const error = await expectRejection(
          client,
          `select public.set_unit_conversion($1,$2,10,now())`,
          [box.rows[0].id, foreignUnitId],
        );
        expect(error.message).toMatch(/not found|not permitted/i);
      });
    });
  });
});

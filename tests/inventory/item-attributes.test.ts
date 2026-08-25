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

async function seedUnit(client: PoolClient, code: string) {
  const { rows } = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [code],
  );
  return rows[0].id as string;
}

describe('validated custom attributes', () => {
  it('accepts an item with no attributes, as before', async () => {
    // The new parameters carry defaults, so every existing caller keeps
    // working unchanged.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A1');
        const { rows } = await client.query(
          `select public.create_item('A1','Item',null,null,$1,'quantity') as id`,
          [unit],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('accepts a declared attribute of the right type', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A2');
        await client.query(
          `select public.define_item_attribute('storage_temp','Storage temperature','number')`,
        );
        const { rows } = await client.query(
          `select public.create_item('A2','Reagent',null,null,$1,'quantity',
                                     '{"storage_temp": -20}'::jsonb) as id`,
          [unit],
        );
        const { rows: item } = await client.query(
          `select attributes from public.items where id = $1`,
          [rows[0].id],
        );
        expect(item[0].attributes).toEqual({ storage_temp: -20 });
      });
    });
  });

  it('rejects an undeclared attribute key', async () => {
    // "Validated" is what distinguishes this from a bare jsonb column: without
    // it, a typo becomes a new attribute nobody notices.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A3');
        const error = await expectRejection(
          client,
          `select public.create_item('A3','Item',null,null,$1,'quantity',
                                     '{"invented_key": 1}'::jsonb)`,
          [unit],
        );
        expect(error.message).toMatch(/not defined/i);
      });
    });
  });

  it('rejects a value of the wrong type', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A4');
        await client.query(
          `select public.define_item_attribute('storage_temp','Storage temperature','number')`,
        );
        const error = await expectRejection(
          client,
          `select public.create_item('A4','Item',null,null,$1,'quantity',
                                     '{"storage_temp": "cold"}'::jsonb)`,
          [unit],
        );
        expect(error.message).toMatch(/must be a number/i);
      });
    });
  });

  it('rejects a malformed date attribute', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A5');
        await client.query(
          `select public.define_item_attribute('validated_on','Validated on','date')`,
        );
        const error = await expectRejection(
          client,
          `select public.create_item('A5','Item',null,null,$1,'quantity',
                                     '{"validated_on": "2026-13-45"}'::jsonb)`,
          [unit],
        );
        expect(error.message).toMatch(/not a valid date/i);
      });
    });
  });

  it('rejects an item missing a required attribute', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A6');
        await client.query(
          `select public.define_item_attribute('coshh_ref','COSHH reference','text',true)`,
        );
        const error = await expectRejection(
          client,
          `select public.create_item('A6','Solvent',null,null,$1,'quantity')`,
          [unit],
        );
        expect(error.message).toMatch(/required attributes are missing/i);
      });
    });
  });

  it('leaves attributes untouched when update_item is given null', async () => {
    // Null means "leave them alone"; '{}' means "clear them". Conflating the
    // two would wipe attributes on every ordinary rename.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-A7');
        await client.query(
          `select public.define_item_attribute('storage_temp','Storage temperature','number')`,
        );
        const item = await client.query(
          `select public.create_item('A7','Reagent',null,null,$1,'quantity',
                                     '{"storage_temp": 4}'::jsonb) as id`,
          [unit],
        );
        await client.query(
          `select public.update_item($1,'Renamed',null,null,'quantity')`,
          [item.rows[0].id],
        );
        const { rows } = await client.query(
          `select name, attributes from public.items where id = $1`,
          [item.rows[0].id],
        );
        expect(rows[0].name).toBe('Renamed');
        expect(rows[0].attributes).toEqual({ storage_temp: 4 });
      });
    });
  });

  it('scopes attribute definitions per organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, a.userId, async () => {
        await client.query(
          `select public.define_item_attribute('storage_temp','Temp','number')`,
        );
      });
      await asUser(client, b.userId, async () => {
        const unit = await seedUnit(client, 'U-A8');
        // Defined for A, not for B.
        const error = await expectRejection(
          client,
          `select public.create_item('A8','Item',null,null,$1,'quantity',
                                     '{"storage_temp": 4}'::jsonb)`,
          [unit],
        );
        expect(error.message).toMatch(/not defined/i);
      });
    });
  });
});

describe('category exclusion from availability', () => {
  it('makes exclusion a property of the category', async () => {
    // Spec 6.2: "a deliberate exclusion, not something an administrator must
    // remember to apply." A flag per item would be exactly the thing to
    // forget.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const unit = await seedUnit(client, 'U-C1');
        const cat = await client.query(
          `select public.create_item_category('Controlled drugs', true) as id`,
        );
        const item = await client.query(
          `select public.create_item('C1','Restricted',null,null,$1,'quantity',
                                     '{}'::jsonb,$2) as id`,
          [unit, cat.rows[0].id],
        );
        const { rows } = await client.query(
          `select c.excluded_from_availability
           from public.items i
           join public.item_categories c on c.id = i.category_id
           where i.id = $1`,
          [item.rows[0].id],
        );
        expect(rows[0].excluded_from_availability).toBe(true);
      });
    });
  });

  it('defaults a category to visible', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const cat = await client.query(
          `select public.create_item_category('Consumables') as id`,
        );
        const { rows } = await client.query(
          `select excluded_from_availability from public.item_categories where id = $1`,
          [cat.rows[0].id],
        );
        expect(rows[0].excluded_from_availability).toBe(false);
      });
    });
  });

  it('rejects a category name duplicated within one organisation', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        await client.query(`select public.create_item_category('Consumables')`);
        const error = await expectRejection(
          client,
          `select public.create_item_category('Consumables')`,
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('will not attach another organisation\'s category to an item', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignCat = '';
      await asUser(client, b.userId, async () => {
        const cat = await client.query(
          `select public.create_item_category('Theirs') as id`,
        );
        foreignCat = cat.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const unit = await seedUnit(client, 'U-C2');
        const error = await expectRejection(
          client,
          `select public.create_item('C2','Item',null,null,$1,'quantity','{}'::jsonb,$2)`,
          [unit, foreignCat],
        );
        expect(error.message).toMatch(/category not found/i);
      });
    });
  });

  it('refuses to create a category without manage_item_catalogue', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_item_category('X')`,
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });
});

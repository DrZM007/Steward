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

describe('reason codes', () => {
  it('seeds a usable set the moment an organisation exists', async () => {
    // Without this an organisation's very first movement fails, because
    // reason_code is validated against this table.
    await withRollback(async (client) => {
      const { orgId } = await seedWith(client, []);
      const { rows } = await client.query(
        `select code, system_type from public.reason_codes
         where org_id = $1 order by code`,
        [orgId],
      );
      const codes = rows.map((r) => r.code);
      // Every code the existing test suite already uses must be present, or
      // introducing validation would break tests that predate it.
      expect(codes).toContain('purchase');
      expect(codes).toContain('used');
      expect(codes).toContain('initial');
      expect(codes).toContain('discarded');
      expect(codes).toContain('returned');

      const byCode = Object.fromEntries(rows.map((r) => [r.code, r.system_type]));
      expect(byCode.purchase).toBe('received');
      expect(byCode.used).toBe('issued_for_use');
      expect(byCode.discarded).toBe('discarded');
      expect(byCode.returned).toBe('returned');
    });
  });

  it('scopes seeded codes to their own organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, []);
      const b = await seedWith(client, []);
      const { rows } = await client.query(
        `select count(*)::int as n from public.reason_codes where org_id = $1`,
        [a.orgId],
      );
      const { rows: other } = await client.query(
        `select count(*)::int as n from public.reason_codes where org_id = $1`,
        [b.orgId],
      );
      expect(rows[0].n).toBeGreaterThan(0);
      expect(other[0].n).toBe(rows[0].n);
    });
  });

  it('refuses to change a system code\'s system_type', async () => {
    // Reporting joins on this mapping. An administrator repointing
    // "issued_for_use" silently breaks every reconciliation in spec 8.4.
    await withRollback(async (client) => {
      const { orgId } = await seedWith(client, []);
      const error = await expectRejection(
        client,
        `update public.reason_codes set system_type = 'discarded'
         where org_id = $1 and code = 'used'`,
        [orgId],
      );
      expect(error.message).toMatch(/system reason code|system_type/i);
    });
  });

  it('refuses to delete a system code', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedWith(client, []);
      const error = await expectRejection(
        client,
        `delete from public.reason_codes where org_id = $1 and code = 'used'`,
        [orgId],
      );
      expect(error.message).toMatch(/system reason code/i);
    });
  });

  it('permits an organisation to add its own vocabulary', async () => {
    // Spec 8.5: "A department may use its own vocabulary while 'issued for
    // use' versus 'discarded' versus 'returned' stays consistent."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['configure_departments']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select public.create_reason_code('bench_use','Used at the bench',
                                            'issued_for_use',null) as id`,
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses a custom reason code without configure_departments', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_reason_code('x','X','adjusted',null)`,
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('needs configure_departments organisation-wide for a code with no location', async () => {
    // A code with no location applies at every location of the organisation,
    // so creating one is organisation configuration. has_permission(key,
    // NULL) means "held anywhere", so until 20261024100000 a member holding
    // the key at one site could create one: Task 8 A5's class, missed here.
    await withRollback(async (client) => {
      const admin = await seedWith(client, ['configure_departments', 'manage_locations']);
      let site = '';
      await asUser(client, admin.userId, async () => {
        const s = await client.query(
          `select public.create_location(null,'site','Site','Africa/Johannesburg') as id`,
        );
        site = s.rows[0].id;
      });
      const scoped = randomUUID();
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [admin.orgId, scoped],
      );
      const { rows: role } = await client.query(
        `insert into public.roles (org_id,name,permissions)
         values ($1,'Site configurer','{configure_departments}') returning id`,
        [admin.orgId],
      );
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
         values ($1,$2,$3,$4)`,
        [admin.orgId, scoped, role[0].id, site],
      );
      await asUser(client, scoped, async () => {
        // At its own site, yes.
        await client.query(
          `select public.create_reason_code('site_use','Site use','issued_for_use',$1)`,
          [site],
        );
        const everywhere = await expectRejection(
          client,
          `select public.create_reason_code('everywhere','Everywhere','issued_for_use',null)`,
        );
        expect((everywhere as Error & { code?: string }).code).toBe('42501');
      });
      const { rows } = await client.query(
        `select code from public.reason_codes
          where org_id = $1 and code in ('site_use','everywhere') order by code`,
        [admin.orgId],
      );
      expect(rows.map((r) => r.code)).toEqual(['site_use']);
    });
  });

  it('rejects a duplicate code within one organisation', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['configure_departments']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_reason_code('used','Duplicate','adjusted',null)`,
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('will not scope a reason code to another organisation\'s location', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['configure_departments']);
      const b = await seedWith(client, ['configure_departments', 'manage_locations']);
      let foreignSite = '';
      await asUser(client, b.userId, async () => {
        const s = await client.query(
          `select public.create_location(null,'site','B Site','Africa/Johannesburg') as id`,
        );
        foreignSite = s.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_reason_code('local','Local','adjusted',$1)`,
          [foreignSite],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });
});

describe('discrete units and rounding', () => {
  it('rejects a conversion producing a fraction of a discrete unit', async () => {
    // Spec 6.3: "a factor that yields half a vial is a data error, not a
    // quantity."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const vial = await client.query(
          `select public.create_unit_of_measure('VIAL','Vial',true) as id`,
        );
        const box = await client.query(
          `select public.create_unit_of_measure('BOX','Box',false) as id`,
        );
        await client.query(
          `select public.set_unit_conversion($1,$2,2.5,now() - interval '1 minute')`,
          [box.rows[0].id, vial.rows[0].id],
        );
        const error = await expectRejection(
          client,
          `select public.convert_quantity($1,$2,3,now())`,
          [box.rows[0].id, vial.rows[0].id],
        );
        expect(error.message).toMatch(/discrete|whole/i);
      });
    });
  });

  it('permits a conversion landing exactly on a discrete unit', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const vial = await client.query(
          `select public.create_unit_of_measure('VIAL','Vial',true) as id`,
        );
        const box = await client.query(
          `select public.create_unit_of_measure('BOX','Box',false) as id`,
        );
        await client.query(
          `select public.set_unit_conversion($1,$2,2.5,now() - interval '1 minute')`,
          [box.rows[0].id, vial.rows[0].id],
        );
        const { rows } = await client.query(
          `select public.convert_quantity($1,$2,4,now()) as qty`,
          [box.rows[0].id, vial.rows[0].id],
        );
        expect(Number(rows[0].qty)).toBe(10);
      });
    });
  });

  it('rounds to the declared scale explicitly', async () => {
    // Spec 6.3: "Rounding behaviour is defined explicitly rather than
    // inherited from the database."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const a = await client.query(
          `select public.create_unit_of_measure('A','A',false) as id`,
        );
        const b = await client.query(
          `select public.create_unit_of_measure('B','B',false) as id`,
        );
        // Until Task 8 C5 (20261014112000) this set 0.3333333333 and the column
        // silently rounded it to 0.333333, so converting 1 tested the storage,
        // not the conversion. A factor must now be exact to six decimals; the
        // product 0.5 x 0.333333 = 0.1666665 has seven, so the result proves
        // convert_quantity's own rounding.
        await client.query(
          `select public.set_unit_conversion($1,$2,0.333333,now() - interval '1 minute')`,
          [a.rows[0].id, b.rows[0].id],
        );
        const { rows } = await client.query(
          `select public.convert_quantity($1,$2,0.5,now()) as qty`,
          [a.rows[0].id, b.rows[0].id],
        );
        // Six decimal places, not whatever numeric multiplication produced.
        expect(rows[0].qty).toBe('0.166667');
      });
    });
  });
});

describe('site timezone resolution', () => {
  it('resolves a site timezone from a storage location beneath it', async () => {
    // Spec 8.1: expiry "is evaluated against the current date in the site's
    // timezone", so every location must be able to name its site's timezone
    // however deep it sits.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      let fridgeId = '';
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const dept = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [site.rows[0].id],
        );
        const fridge = await client.query(
          `select public.create_location($1,'storage','Fridge',null) as id`,
          [dept.rows[0].id],
        );
        fridgeId = fridge.rows[0].id;
      });
      const { rows } = await client.query(
        `select steward_private.site_timezone($1) as tz`,
        [fridgeId],
      );
      expect(rows[0].tz).toBe('Africa/Johannesburg');
    });
  });

  it('falls back to UTC for a location with no site ancestor', async () => {
    // Superseded and corrected 2026-08-20. This originally called
    // site_timezone as `postgres` — a caller with no organisation — and
    // asserted the UTC fallback. It passed, and it was the very test cited to
    // waive site_timezone from the cross-scope gate.
    //
    // It was proving the wrong thing. The function did not resolve to UTC
    // because the location was absent; it resolved to UTC because it never
    // consulted the caller at all, and would equally have handed back a
    // FOREIGN organisation's real timezone. That leak is fixed in
    // 20260820250000, and the caller must now belong to an organisation.
    //
    // The fallback's meaning is now narrower and worth asserting honestly:
    // "a location in YOUR organisation that has no site ancestor".
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, []);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.site_timezone($1) as tz`,
          [randomUUID()],
        );
        expect(rows[0].tz).toBe('UTC');
      });
    });
  });
});

describe('backdating window configuration', () => {
  it('gives every organisation a short default window', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedWith(client, []);
      const { rows } = await client.query(
        `select backdating_window from public.organisations where id = $1`,
        [orgId],
      );
      expect(rows[0].backdating_window).toEqual({ hours: 72 });
    });
  });
});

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

const label = (id: string) => id.replace(/-/g, '_');

describe('locations', () => {
  it('creates a root site with a single-label path', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select public.create_location(null,'site','Main Site','Africa/Johannesburg') as id`,
        );
        const siteId = rows[0].id;
        const { rows: loc } = await client.query(
          `select path::text as path, parent_id from public.locations where id = $1`,
          [siteId],
        );
        expect(loc[0].path).toBe(label(siteId));
        expect(loc[0].parent_id).toBeNull();
      });
    });
  });

  it('nests a department beneath its site', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Main','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [site.rows[0].id],
        );
        const { rows } = await client.query(
          `select path::text as path from public.locations where id = $1`,
          [lab.rows[0].id],
        );
        expect(rows[0].path).toBe(`${label(site.rows[0].id)}.${label(lab.rows[0].id)}`);
      });
    });
  });

  it('rolls a site up over every descendant in one subtree query', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Main','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [site.rows[0].id],
        );
        await client.query(`select public.create_location($1,'department','Pharmacy',null)`, [
          site.rows[0].id,
        ]);
        // A fridge inside the lab: the depth a research site actually needs.
        await client.query(`select public.create_location($1,'storage','Fridge 1',null)`, [
          lab.rows[0].id,
        ]);
        const { rows } = await client.query(
          `select count(*)::int as n from public.locations
           where path <@ (select path from public.locations where id = $1)`,
          [site.rows[0].id],
        );
        expect(rows[0].n).toBe(4); // site + 2 departments + 1 storage
      });
    });
  });

  it('refuses to create a location without manage_locations', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_location(null,'site','X','UTC')`,
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('rejects a parent belonging to another organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_locations']);
      const b = await seedWith(client, ['manage_locations']);
      let foreignSite = '';
      await asUser(client, b.userId, async () => {
        const r = await client.query(
          `select public.create_location(null,'site','B Site','UTC') as id`,
        );
        foreignSite = r.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        // security definer functions bypass RLS, so this check inside the
        // function is the only thing preventing a cross-tenant graft.
        const error = await expectRejection(
          client,
          `select public.create_location($1,'department','Sneaky',null)`,
          [foreignSite],
        );
        expect(error.message).toMatch(/parent location not found/i);
      });
    });
  });

  it('requires a timezone on a site', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_location(null,'site','No TZ',null)`,
        );
        expect(error.message).toMatch(/timezone is required/i);
      });
    });
  });

  it('rejects an unknown timezone', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_location(null,'site','Bad','Mars/Olympus_Mons')`,
        );
        expect(error.message).toMatch(/unknown timezone/i);
      });
    });
  });

  it('rewrites descendant paths when a location is reparented', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      let labId = '';
      let fridgeId = '';
      let siteBId = '';
      await asUser(client, userId, async () => {
        const siteA = await client.query(
          `select public.create_location(null,'site','A','UTC') as id`,
        );
        const siteB = await client.query(
          `select public.create_location(null,'site','B','UTC') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [siteA.rows[0].id],
        );
        const fridge = await client.query(
          `select public.create_location($1,'storage','Fridge',null) as id`,
          [lab.rows[0].id],
        );
        labId = lab.rows[0].id;
        fridgeId = fridge.rows[0].id;
        siteBId = siteB.rows[0].id;
      });

      // Reparenting is an administrative write. authenticated holds SELECT
      // only on locations, so this runs as the owner, which is how the future
      // admin function will execute it.
      await client.query(
        `update public.locations
           set parent_id = $2,
               path = (select path from public.locations where id = $2) || subpath(path, nlevel(path)-1)
         where id = $1`,
        [labId, siteBId],
      );
      const { rows } = await client.query(
        `select path::text as path from public.locations where id = $1`,
        [fridgeId],
      );
      expect(rows[0].path).toBe(`${label(siteBId)}.${label(labId)}.${label(fridgeId)}`);
    });
  });

  it('hides locations belonging to another organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_locations']);
      const b = await seedWith(client, ['manage_locations']);
      let foreign = '';
      await asUser(client, b.userId, async () => {
        const r = await client.query(
          `select public.create_location(null,'site','B','UTC') as id`,
        );
        foreign = r.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const { rows } = await client.query('select id from public.locations');
        expect(rows.map((r) => r.id)).not.toContain(foreign);
      });
    });
  });

  it('grants a site-scoped permission over departments beneath it', async () => {
    await withRollback(async (client) => {
      // The subtree case the implementation review left unfinished: a role
      // scoped to a site must cover the departments inside it, otherwise
      // every scoped role has to be assigned department by department.
      const { orgId, userId } = await seedWith(client, ['manage_locations']);
      let siteId = '';
      let labId = '';
      await asUser(client, userId, async () => {
        const s = await client.query(
          `select public.create_location(null,'site','Main','UTC') as id`,
        );
        siteId = s.rows[0].id;
        const l = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [siteId],
        );
        labId = l.rows[0].id;
      });

      const scoped = randomUUID();
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, scoped],
      );
      const { rows: role } = await client.query(
        `insert into public.roles (org_id,name,permissions)
         values ($1,'Site Issuer', array['issue_stock']::public.permission_key[])
         returning id`,
        [orgId],
      );
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
         values ($1,$2,$3,$4)`,
        [orgId, scoped, role[0].id, siteId],
      );

      await asUser(client, scoped, async () => {
        const atLab = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [labId],
        );
        expect(atLab.rows[0].ok).toBe(true);
      });
    });
  });

  it('does not grant a department-scoped permission over its sibling', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ['manage_locations']);
      let labId = '';
      let pharmacyId = '';
      await asUser(client, userId, async () => {
        const s = await client.query(
          `select public.create_location(null,'site','Main','UTC') as id`,
        );
        const l = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [s.rows[0].id],
        );
        const p = await client.query(
          `select public.create_location($1,'department','Pharmacy',null) as id`,
          [s.rows[0].id],
        );
        labId = l.rows[0].id;
        pharmacyId = p.rows[0].id;
      });

      const scoped = randomUUID();
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, scoped],
      );
      const { rows: role } = await client.query(
        `insert into public.roles (org_id,name,permissions)
         values ($1,'Lab Issuer', array['issue_stock']::public.permission_key[])
         returning id`,
        [orgId],
      );
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
         values ($1,$2,$3,$4)`,
        [orgId, scoped, role[0].id, labId],
      );

      await asUser(client, scoped, async () => {
        const atPharmacy = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [pharmacyId],
        );
        expect(atPharmacy.rows[0].ok).toBe(false);
      });
    });
  });

  it('blocks deactivating a location that still has active children', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      let siteId = '';
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Main','UTC') as id`,
        );
        siteId = site.rows[0].id;
        await client.query(`select public.create_location($1,'department','Lab',null)`, [
          siteId,
        ]);
      });
      const error = await expectRejection(
        client,
        `update public.locations set is_active = false where id = $1`,
        [siteId],
      );
      expect(error.message).toMatch(/active child locations/i);
    });
  });
});

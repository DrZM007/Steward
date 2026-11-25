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
import { pool, withRollback, asUser, asDefinerFor, expectRejection } from '../helpers/db';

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
        // security definer functions bypass RLS, so the checks inside the
        // function are the only thing preventing a cross-tenant graft.
        //
        // Refused at the permission gate rather than the parent lookup:
        // since the 2026-08-18 fix, has_permission returns false for a
        // location outside the caller's organisation, so create_location
        // never reaches the lookup. That is the better outcome — the older
        // "parent location not found in this organisation" message revealed
        // whether the foreign identifier corresponded to a real location.
        const error = await expectRejection(
          client,
          `select public.create_location($1,'department','Sneaky',null)`,
          [foreignSite],
        );
        expect(error.message).toMatch(/not permitted|parent location not found/i);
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

  it('refuses to create an in-transit location, because those are system-owned', async () => {
    // Task 6 Phase 0 (docs/superpowers/plans/2026-10-13-task-6-transfers.md §3). The in-transit
    // permission rule treats a null-site location as the system in-transit location, so a
    // caller able to create one could route stock between sites without
    // transfer_between_sites. Reproduced live 2026-10-13 before this fix.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.create_location(null,'in_transit','Home-made transit')`,
        );
        const code = (error as Error & { code?: string }).code;
        expect(code).not.toBe('42883');
        expect(code).toBe('42501');
        expect(error.message).toMatch(/system-owned/);
        // The guard must not block ordinary roots: a site still creates.
        await client.query(`select public.create_location(null,'site','Still fine','Africa/Johannesburg')`);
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

  it('does not grant an organisation-wide permission over another organisation location', async () => {
    await withRollback(async (client) => {
      // Found by adversarial probe 2026-08-17. has_permission short-circuited
      // on `scope_location_id is null`, so an organisation-wide holder
      // returned true for ANY location id — including another
      // organisation's, and including one that does not exist.
      //
      // Latent rather than exploited: no shipped function used it as the sole
      // location gate. It would have become critical the moment the inventory
      // core called has_permission('issue_stock', location_id).
      const a = await seedWith(client, ['manage_locations', 'issue_stock']);
      const b = await seedWith(client, ['manage_locations']);

      let foreignLocation = '';
      await asUser(client, b.userId, async () => {
        const r = await client.query(
          `select public.create_location(null,'site','B Site','UTC') as id`,
        );
        foreignLocation = r.rows[0].id;
      });

      await asUser(client, a.userId, async () => {
        const foreign = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [foreignLocation],
        );
        expect(foreign.rows[0].ok).toBe(false);

        const nonexistent = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [randomUUID()],
        );
        expect(nonexistent.rows[0].ok).toBe(false);
      });
    });
  });

  it('still grants an organisation-wide permission within its own organisation', async () => {
    await withRollback(async (client) => {
      // The fix must not break the ordinary case.
      const { userId } = await seedWith(client, ['manage_locations', 'issue_stock']);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Main','UTC') as id`,
        );
        const own = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [site.rows[0].id],
        );
        expect(own.rows[0].ok).toBe(true);
      });
      // "Anywhere at all" has its own internal helper since the null-scope
      // barrier (2026-11-24); has_permission refuses a null scope.
      await asDefinerFor(client, userId, async () => {
        const anywhere = await client.query(
          `select steward_private.has_permission_anywhere('issue_stock') as ok`,
        );
        expect(anywhere.rows[0].ok).toBe(true);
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

  it('denies an organisation-wide permission at another organisation location', async () => {
    await withRollback(async (client) => {
      // Found by adversarial probe 2026-08-17. An org-wide assignment has a
      // null scope_location_id, and the check short-circuited on that before
      // looking at the target location at all — so has_permission returned
      // true for ANY location id, including another organisation's.
      //
      // Harmless only while no function authorises on location alone. The
      // inventory core's movement functions will do exactly that.
      const a = await seedWith(client, ['manage_locations', 'issue_stock']);
      const b = await seedWith(client, ['manage_locations']);
      let foreignSite = '';
      await asUser(client, b.userId, async () => {
        foreignSite = (
          await client.query(`select public.create_location(null,'site','B','UTC') as id`)
        ).rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [foreignSite],
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('denies an organisation-wide permission at a location that does not exist', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['issue_stock']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('issue_stock',$1) as ok`,
          [randomUUID()],
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('still grants an organisation-wide permission with no location given', async () => {
    await withRollback(async (client) => {
      // The fix must not break the ordinary case: asking "may I do this
      // anywhere at all" with no location. Since the null-scope barrier
      // (2026-11-24) that question is has_permission_anywhere, internal.
      const { userId } = await seedWith(client, ['issue_stock']);
      await asDefinerFor(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission_anywhere('issue_stock') as ok`,
        );
        expect(rows[0].ok).toBe(true);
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

describe('the system in-transit location', () => {
  // Task 6 Phase 1 (docs/superpowers/plans/2026-10-13-task-6-transfers.md §4.1).

  it('is created with every new organisation: exactly one, a root, no timezone', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedWith(client, ['manage_locations']);
      const { rows } = await client.query(
        `select parent_id, timezone from public.locations
          where org_id = $1 and kind = 'in_transit'`,
        [orgId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].parent_id).toBeNull();
      expect(rows[0].timezone).toBeNull();
    });
  });

  it('refuses a second in-transit location for an organisation, however it is inserted', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedWith(client, ['manage_locations']);
      // As the owner, past every function: only the index can stop this.
      const error = await expectRejection(
        client,
        `insert into public.locations (org_id,parent_id,kind,name,path)
         values ($1,null,'in_transit','Second transit',
                 replace(gen_random_uuid()::text,'-','_')::ltree)`,
        [orgId],
      );
      expect((error as Error & { code?: string }).code).toBe('23505');
      expect(error.message).toMatch(/locations_one_in_transit_per_org/);
    });
  });

  it('exists exactly once for every organisation already in the database', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select count(*)::int as orgs,
                count(*) filter (
                  where (select count(*) from public.locations l
                          where l.org_id = o.id and l.kind = 'in_transit') <> 1
                )::int as wrong
           from public.organisations o`,
      );
      // Positive control: a backfill check over no organisations would pass vacuously.
      expect(rows[0].orgs).toBeGreaterThan(0);
      expect(rows[0].wrong).toBe(0);
    });
  });

  it('is never inside a site subtree, so rollups exclude it', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','UTC') as id`,
        );
        const { rows } = await client.query(
          `select count(*)::int as n from public.locations l
            where l.kind = 'in_transit'
              and l.path <@ (select path from public.locations where id = $1)`,
          [site.rows[0].id],
        );
        expect(rows[0].n).toBe(0);
        // Positive control: the member can see their in-transit location at all.
        const seen = await client.query(
          `select count(*)::int as n from public.locations where kind = 'in_transit'`,
        );
        expect(seen.rows[0].n).toBe(1);
      });
    });
  });

  it('refuses a child location under the in-transit location, however it is inserted', async () => {
    // Task 8 (2026-10-13). create_location accepted the system in-transit
    // location as a parent. A child of it has no site above it, and the
    // transfer rule read a missing site as "in transit" and asked only for
    // transfer_within_site, so a holder of manage_locations and
    // transfer_within_site moved stock from one site, through such a child, to
    // another without transfer_between_sites. A trigger now refuses the shape
    // on every path, the owner's included.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ['manage_locations']);
      const transit = (await client.query(
        `select id from public.locations where org_id = $1 and kind = 'in_transit'`, [orgId],
      )).rows[0].id;
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client, `select public.create_location($1,'department','Annex')`, [transit]);
        expect((error as Error & { code?: string }).code).toBe('42501');
        // Positive control: a department under a site is still created.
        const site = await client.query(`select public.create_location(null,'site','S','UTC') as id`);
        const dept = await client.query(
          `select public.create_location($1,'department','D') as id`, [site.rows[0].id]);
        expect(dept.rows[0].id).toBeTruthy();
      });
      const direct = await expectRejection(
        client,
        `insert into public.locations (org_id,parent_id,kind,name,path)
         values ($1,$2,'storage','Shelf',
                 ((select path::text from public.locations where id = $2) || '.'
                   || replace(gen_random_uuid()::text,'-','_'))::ltree)`,
        [orgId, transit],
      );
      expect((direct as Error & { code?: string }).code).toBe('42501');
    });
  });
});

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

/**
 * A caller who belongs to NO organisation.
 *
 * This is the case that actually landed the leak, and the one the previous
 * waiver never considered: current_org_id() returns null, so any check written
 * as "the row's org matches the row's org" passes trivially.
 */
async function asStranger<T>(client: PoolClient, fn: () => Promise<T>): Promise<T> {
  await client.query('set local role authenticated');
  await client.query(`select set_config('request.jwt.claims',$1,true)`, [
    JSON.stringify({ sub: randomUUID(), role: 'authenticated' }),
  ]);
  try {
    return await fn();
  } finally {
    try {
      await client.query('set local role postgres');
    } catch {
      /* transaction already aborted; withRollback cleans up */
    }
  }
}

describe('site_timezone and site_of are tenant-scoped', () => {
  it('refuses a location belonging to another organisation', async () => {
    // REGRESSION, 2026-08-20 (HIGH). Both functions are security definer and
    // granted to authenticated, and their only org predicate was
    // `s.org_id = l.org_id` — the location's organisation compared against
    // itself, which is a tautology rather than a scope.
    //
    // Confirmed live before the fix: a caller in NO organisation retrieved a
    // victim tenant's real timezone (Asia/Tokyo) and converted a child
    // location id into the parent site id they never held.
    await withRollback(async (client) => {
      const victim = await seedWith(client, ['manage_locations']);
      let deptId = '';
      let siteId = '';
      await asUser(client, victim.userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Victim Hospital','Asia/Tokyo') as id`,
        );
        siteId = site.rows[0].id;
        const dept = await client.query(
          `select public.create_location($1,'department','Victim Pharmacy',null) as id`,
          [siteId],
        );
        deptId = dept.rows[0].id;
      });

      const attacker = await seedWith(client, []);
      await asUser(client, attacker.userId, async () => {
        // RLS already hides the row itself; the definer function must not
        // hand over what RLS is withholding.
        const { rows: visible } = await client.query(
          `select count(*)::int as n from public.locations where id = $1`,
          [deptId],
        );
        expect(visible[0].n).toBe(0);

        const tz = await client.query(
          `select steward_private.site_timezone($1) as tz`,
          [deptId],
        );
        expect(tz.rows[0].tz).not.toBe('Asia/Tokyo');

        const site = await client.query(
          `select steward_private.site_of($1) as s`,
          [deptId],
        );
        expect(site.rows[0].s).toBeNull();
      });
    });
  });

  it('refuses a caller who belongs to no organisation at all', async () => {
    // The exact shape that landed. A stranger has no organisation, so a
    // predicate comparing a row to itself cannot exclude them.
    await withRollback(async (client) => {
      const victim = await seedWith(client, ['manage_locations']);
      let deptId = '';
      await asUser(client, victim.userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Victim Hospital','Asia/Tokyo') as id`,
        );
        const dept = await client.query(
          `select public.create_location($1,'department','Victim Pharmacy',null) as id`,
          [site.rows[0].id],
        );
        deptId = dept.rows[0].id;
      });

      await asStranger(client, async () => {
        const tzError = await expectRejection(
          client,
          `select steward_private.site_timezone($1)`,
          [deptId],
        );
        expect(tzError.message).toMatch(/not an active member/i);

        const siteError = await expectRejection(
          client,
          `select steward_private.site_of($1)`,
          [deptId],
        );
        expect(siteError.message).toMatch(/not an active member/i);
      });
    });
  });

  it('still resolves a site timezone within the caller\'s own organisation', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Mine','Africa/Johannesburg') as id`,
        );
        const dept = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [site.rows[0].id],
        );
        const fridge = await client.query(
          `select public.create_location($1,'storage','Fridge',null) as id`,
          [dept.rows[0].id],
        );
        const tz = await client.query(
          `select steward_private.site_timezone($1) as tz`,
          [fridge.rows[0].id],
        );
        expect(tz.rows[0].tz).toBe('Africa/Johannesburg');

        const resolved = await client.query(
          `select steward_private.site_of($1) as s`,
          [fridge.rows[0].id],
        );
        expect(resolved.rows[0].s).toBe(site.rows[0].id);
      });
    });
  });

  it('falls back to UTC only for a location in your own organisation with no site', async () => {
    // The fallback's meaning narrows: it now means "yours, but rootless",
    // which is only the in_transit location. A foreign location raises
    // instead, because silently returning UTC for someone else's location
    // would be the same leak with a quieter voice.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.site_timezone($1) as tz`,
          [randomUUID()],
        );
        expect(rows[0].tz).toBe('UTC');
      });
    });
  });

  // D4 — pinning the parity a subtree-to-equality rewrite must preserve.
  // The random-UUID case above never reaches the join at all (the row does
  // not exist), so it proves nothing about a REAL root location. These two
  // cases are the ones D4's rewrite could silently change: a site asked
  // about itself, and a genuine in_transit root, which the review's "site is
  // subpath(path,0,1)" argument covers but had never been asked directly.

  it('resolves a site location to itself', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Mine','Africa/Johannesburg') as id`,
        );
        const tz = await client.query(
          `select steward_private.site_timezone($1) as tz`,
          [site.rows[0].id],
        );
        expect(tz.rows[0].tz).toBe('Africa/Johannesburg');

        const resolved = await client.query(
          `select steward_private.site_of($1) as s`,
          [site.rows[0].id],
        );
        expect(resolved.rows[0].s).toBe(site.rows[0].id);
      });
    });
  });

  it('falls back to UTC and null site for a real in_transit root, not just an absent location', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ['manage_locations']);
      const transit = await client.query(
        `insert into public.locations (org_id,parent_id,kind,name,path)
         values ($1,null,'in_transit','In transit',
                 replace(gen_random_uuid()::text,'-','_')::ltree)
         returning id`,
        [orgId],
      );
      await asUser(client, userId, async () => {
        const tz = await client.query(
          `select steward_private.site_timezone($1) as tz`,
          [transit.rows[0].id],
        );
        expect(tz.rows[0].tz).toBe('UTC');

        const resolved = await client.query(
          `select steward_private.site_of($1) as s`,
          [transit.rows[0].id],
        );
        expect(resolved.rows[0].s).toBeNull();
      });
    });
  });
});

describe('reversal requires the original movement\'s permission', () => {
  /** Adds a second user to an existing organisation with the given permissions. */
  async function addMember(client: PoolClient, orgId: string, permissions: string[]) {
    const userId = randomUUID();
    await client.query(
      `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
      [orgId, userId],
    );
    const { rows } = await client.query(
      `insert into public.roles (org_id,name,permissions)
       values ($1,$2,$3::public.permission_key[]) returning id`,
      [orgId, `Role-${userId.slice(0, 8)}`, permissions],
    );
    await client.query(
      `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
      [orgId, userId, rows[0].id],
    );
    return userId;
  }

  it('refuses to reverse a receipt without receive_stock', async () => {
    // Confirmed 2026-08-20: reverse_movement always emits movement_type
    // 'reversal', which maps to adjust_stock regardless of what is being
    // undone. A user holding ONLY adjust_stock could not create a receipt but
    // could reverse one — so stock was removable by someone denied
    // receive_stock.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock', 'adjust_stock',
      ]);
      let movementId = '';
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const m = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        movementId = m.rows[0].id;
      });

      const adjustOnly = await addMember(client, orgId, ['adjust_stock']);
      await asUser(client, adjustOnly, async () => {
        const error = await expectRejection(
          client,
          `select public.reverse_movement($1,'correction')`,
          [movementId],
        );
        expect(error.message).toMatch(/receive_stock/i);
      });
    });
  });

  it('permits the reversal when both permissions are held', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock', 'adjust_stock',
      ]);
      let movementId = '';
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const m = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        movementId = m.rows[0].id;
      });

      const both = await addMember(client, orgId, ['adjust_stock', 'receive_stock']);
      await asUser(client, both, async () => {
        const { rows } = await client.query(
          `select public.reverse_movement($1,'correction') as id`,
          [movementId],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('still requires adjust_stock even from the original actor', async () => {
    // Reversal after the fact is a stronger action than the original, because
    // it changes what the record says happened. Holding receive_stock alone
    // is not enough.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock', 'adjust_stock',
      ]);
      let movementId = '';
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const m = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        movementId = m.rows[0].id;
      });

      const receiveOnly = await addMember(client, orgId, ['receive_stock']);
      await asUser(client, receiveOnly, async () => {
        const error = await expectRejection(
          client,
          `select public.reverse_movement($1,'correction')`,
          [movementId],
        );
        expect(error.message).toMatch(/adjust_stock/i);
      });
    });
  });
});

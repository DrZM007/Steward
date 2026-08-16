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

/** Creates an organisation, an active member, and a role holding `permissions`. */
async function seedOrgWithRole(client: PoolClient, permissions: string[]) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id, name) values ($1,'Org')`, [
    orgId,
  ]);
  await client.query(
    `insert into public.memberships (org_id, user_id, is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id, name, permissions)
     values ($1, 'Seeded Role', $2::public.permission_key[]) returning id`,
    [orgId, permissions],
  );
  const roleId = rows[0].id;
  await client.query(
    `insert into public.role_assignments (org_id, user_id, role_id) values ($1,$2,$3)`,
    [orgId, userId, roleId],
  );
  return { orgId, userId, roleId };
}

/** Adds another active member to an existing organisation. */
async function addMember(client: PoolClient, orgId: string) {
  const userId = randomUUID();
  await client.query(
    `insert into public.memberships (org_id, user_id, is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  return userId;
}

/** Creates a role in an organisation without assigning it to anyone. */
async function createRole(client: PoolClient, orgId: string, permissions: string[]) {
  const { rows } = await client.query(
    `insert into public.roles (org_id, name, permissions)
     values ($1, $2, $3::public.permission_key[]) returning id`,
    [orgId, `Role ${randomUUID().slice(0, 8)}`, permissions],
  );
  return rows[0].id as string;
}

/** Creates a real site. role_assignments.scope_location_id has a foreign key. */
async function createSite(client: PoolClient, orgId: string) {
  const id = randomUUID();
  await client.query(
    `insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
     values ($1, $2, null, 'site', $3, steward_private.uuid_to_label($1)::ltree, 'UTC')`,
    [id, orgId, `Site ${id.slice(0, 8)}`],
  );
  return id;
}

describe('permissions', () => {
  it('reports a permission the role holds', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrgWithRole(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('receive_stock') as ok`,
        );
        expect(rows[0].ok).toBe(true);
      });
    });
  });

  it('denies a permission the role does not hold', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrgWithRole(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('manage_users') as ok`,
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('denies everything to a user with no role at all', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrgWithRole(client, ['manage_users']);
      const stranger = await addMember(client, orgId);
      await asUser(client, stranger, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('receive_stock') as ok`,
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('prevents granting a permission the assigner does not hold', async () => {
    await withRollback(async (client) => {
      // Assigner may manage users but cannot receive stock.
      const { orgId, userId } = await seedOrgWithRole(client, ['manage_users']);
      const target = await addMember(client, orgId);
      const escalatedRoleId = await createRole(client, orgId, ['receive_stock']);

      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.assign_role($1, $2)`,
          [target, escalatedRoleId],
        );
        expect(error?.message).toMatch(/cannot grant a permission you do not hold/i);
      });
    });
  });

  it('allows assigning a role whose permissions the assigner holds', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrgWithRole(client, [
        'manage_users',
        'receive_stock',
      ]);
      const target = await addMember(client, orgId);
      const roleId = await createRole(client, orgId, ['receive_stock']);

      await asUser(client, userId, async () => {
        const { rows } = await client.query(`select public.assign_role($1,$2) as id`, [
          target,
          roleId,
        ]);
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses role assignment without the manage_users permission', async () => {
    await withRollback(async (client) => {
      const { orgId, userId, roleId } = await seedOrgWithRole(client, ['receive_stock']);
      const target = await addMember(client, orgId);
      await asUser(client, userId, async () => {
        const error = await expectRejection(client, `select public.assign_role($1,$2)`, [
          target,
          roleId,
        ]);
        expect(error?.message).toMatch(/not permitted/i);
      });
    });
  });

  it('refuses to assign a role belonging to another organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedOrgWithRole(client, ['manage_users', 'receive_stock']);
      const b = await seedOrgWithRole(client, ['receive_stock']);
      const target = await addMember(client, a.orgId);

      await asUser(client, a.userId, async () => {
        // Passing another organisation's role id must be rejected on scope,
        // not merely fail to find rows. security definer functions bypass
        // RLS, so this check inside the function is the only gate.
        const error = await expectRejection(client, `select public.assign_role($1,$2)`, [
          target,
          b.roleId,
        ]);
        expect(error?.message).toMatch(/role not found in this organisation/i);
      });
    });
  });

  it('refuses to assign a role to a user outside the organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedOrgWithRole(client, ['manage_users', 'receive_stock']);
      const b = await seedOrgWithRole(client, ['receive_stock']);
      const roleId = await createRole(client, a.orgId, ['receive_stock']);

      await asUser(client, a.userId, async () => {
        const error = await expectRejection(client, `select public.assign_role($1,$2)`, [
          b.userId,
          roleId,
        ]);
        expect(error?.message).toMatch(/not an active member/i);
      });
    });
  });

  it('refuses role assignment from a caller with no membership', async () => {
    await withRollback(async (client) => {
      const { orgId, roleId } = await seedOrgWithRole(client, ['manage_users']);
      const target = await addMember(client, orgId);
      await asUser(client, randomUUID(), async () => {
        const error = await expectRejection(client, `select public.assign_role($1,$2)`, [
          target,
          roleId,
        ]);
        expect(error?.message).toMatch(/not an active member of any organisation/i);
      });
    });
  });

  it('hides roles belonging to other organisations', async () => {
    await withRollback(async (client) => {
      const a = await seedOrgWithRole(client, ['manage_roles']);
      const b = await seedOrgWithRole(client, ['manage_roles']);
      await asUser(client, a.userId, async () => {
        const { rows } = await client.query('select id from public.roles');
        expect(rows.map((r) => r.id)).not.toContain(b.roleId);
      });
    });
  });

  it('forces RLS on roles and role_assignments', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select relname, relrowsecurity, relforcerowsecurity
        from pg_class
        where relname in ('roles','role_assignments')
          and relnamespace = 'public'::regnamespace
        order by relname
      `);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    });
  });
});

/**
 * Regression tests for the 2026-08-07 implementation review. Each covers a
 * defect that shipped with passing tests, because the original tests did not
 * ask these questions.
 */
describe('scope and tenancy isolation', () => {
  it('prevents a location-scoped admin granting an organisation-wide role', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const admin = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [
        orgId,
      ]);
      const locationId = await createSite(client, orgId);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, admin],
      );
      const roleId = await createRole(client, orgId, ['manage_users', 'receive_stock']);
      // The admin's authority is confined to one location.
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
         values ($1,$2,$3,$4)`,
        [orgId, admin, roleId, locationId],
      );
      const target = await addMember(client, orgId);

      await asUser(client, admin, async () => {
        // Granting organisation-wide authority from a location-scoped grant
        // is escalation: a Lab admin must not confer authority over Pharmacy.
        const error = await expectRejection(
          client,
          `select public.assign_role($1,$2,null)`,
          [target, roleId],
        );
        expect(error?.message).toMatch(/cannot grant a scope you do not hold/i);
      });
    });
  });

  it('allows a location-scoped admin to grant at that same location', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const admin = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [
        orgId,
      ]);
      const locationId = await createSite(client, orgId);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, admin],
      );
      const roleId = await createRole(client, orgId, ['manage_users', 'receive_stock']);
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
         values ($1,$2,$3,$4)`,
        [orgId, admin, roleId, locationId],
      );
      const target = await addMember(client, orgId);

      await asUser(client, admin, async () => {
        const { rows } = await client.query(`select public.assign_role($1,$2,$3) as id`, [
          target,
          roleId,
          locationId,
        ]);
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('rejects a duplicate organisation-wide role assignment', async () => {
    await withRollback(async (client) => {
      const { orgId, userId, roleId } = await seedOrgWithRole(client, ['receive_stock']);
      // scope_location_id is null here. Under a plain UNIQUE constraint nulls
      // compare distinct, so the duplicate is silently accepted.
      const error = await expectRejection(
        client,
        `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
        [orgId, userId, roleId],
      );
      expect(error?.message).toMatch(/duplicate key/i);
    });
  });

  it('does not pool permissions across organisations', async () => {
    await withRollback(async (client) => {
      const userId = randomUUID();
      const orgA = randomUUID();
      const orgB = randomUUID();
      for (const [orgId, permission] of [
        [orgA, 'receive_stock'],
        [orgB, 'manage_users'],
      ] as const) {
        await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [
          orgId,
        ]);
        await client.query(
          `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
          [orgId, userId],
        );
        const roleId = await createRole(client, orgId, [permission]);
        await client.query(
          `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
          [orgId, userId, roleId],
        );
      }
      await asUser(client, userId, async () => {
        // Which organisation is the caller acting in? Guessing would let a
        // permission held at one client be exercised at another.
        const error = await expectRejection(
          client,
          `select steward_private.my_permissions()`,
        );
        expect(error?.message).toMatch(/more than one organisation/i);
      });
    });
  });

  it('refuses to resolve an organisation for a multi-organisation member', async () => {
    await withRollback(async (client) => {
      const userId = randomUUID();
      for (const orgId of [randomUUID(), randomUUID()]) {
        await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [
          orgId,
        ]);
        await client.query(
          `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
          [orgId, userId],
        );
      }
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select steward_private.current_org_id()`,
        );
        expect(error?.message).toMatch(/more than one organisation/i);
      });
    });
  });
});

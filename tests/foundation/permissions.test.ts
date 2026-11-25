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
  // These three asked "held at any scope?" through has_permission(key) with no
  // location. Since the null-scope barrier (2026-11-24 plan) that question has
  // its own internal helper, has_permission_anywhere, called as the owner with
  // the member's identity, as every internal helper is tested.
  it('reports a permission the role holds', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrgWithRole(client, ['receive_stock']);
      await asDefinerFor(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission_anywhere('receive_stock') as ok`,
        );
        expect(rows[0].ok).toBe(true);
      });
    });
  });

  it('denies a permission the role does not hold', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrgWithRole(client, ['receive_stock']);
      await asDefinerFor(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission_anywhere('manage_users') as ok`,
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('denies everything to a user with no role at all', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrgWithRole(client, ['manage_users']);
      const stranger = await addMember(client, orgId);
      await asDefinerFor(client, stranger, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission_anywhere('receive_stock') as ok`,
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

  it('refuses a scope location belonging to another organisation, exactly as an absent one', async () => {
    // Task 8 (2026-10-13), found by the cross-tenant probe. assign_role checked
    // the role, the target member and the caller's own scope, but never that
    // the scope location belongs to the caller's organisation, and the foreign
    // key names locations(id) without org_id. An org-wide manage_users holder
    // could store an assignment in their own organisation scoped to another
    // organisation's location, which then pinned that location against
    // deletion, while an absent id failed on the foreign key instead: an
    // existence oracle over every tenant's location ids.
    await withRollback(async (client) => {
      const a = await seedOrgWithRole(client, ['manage_users', 'receive_stock']);
      const b = await seedOrgWithRole(client, ['receive_stock']);
      const target = await addMember(client, a.orgId);
      const roleId = await createRole(client, a.orgId, ['receive_stock']);
      const ownSite = await createSite(client, a.orgId);
      const foreignSite = await createSite(client, b.orgId);

      await asUser(client, a.userId, async () => {
        const assign = (scope: string) =>
          expectRejection(client, `select public.assign_role($1,$2,$3)`, [target, roleId, scope]);
        const foreign = await assign(foreignSite);
        const absent = await assign(randomUUID());
        expect((foreign as Error & { code?: string }).code).toBe('42704');
        expect(foreign.message).toBe(absent.message);
        // Positive control: the same assignment scoped to the caller's own
        // site succeeds, so the refusals come from the location check.
        const { rows } = await client.query(`select public.assign_role($1,$2,$3) as id`, [
          target,
          roleId,
          ownSite,
        ]);
        expect(rows[0].id).toBeTruthy();
      });
      const { rows } = await client.query(
        `select count(*)::int as n from public.role_assignments where scope_location_id = $1`,
        [foreignSite],
      );
      expect(rows[0].n).toBe(0);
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

  it('lets a site user admin grant at the departments under the site, and nowhere outside it', async () => {
    // Task 8 A6 (2026-10-14). The scope half of assign_role required a
    // manage_users assignment at EXACTLY the target location, so a site's user
    // admin could not grant at a department under the site, though every other
    // check treats a site scope as covering its subtree.
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const siteAdmin = randomUUID();
      const deptAdmin = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      const siteA = await createSite(client, orgId);
      const siteB = await createSite(client, orgId);
      const department = async (parent: string, name: string) => {
        const id = randomUUID();
        await client.query(
          `insert into public.locations (id, org_id, parent_id, kind, name, path)
           values ($1, $2, $3, 'department', $4,
                   ((select path::text from public.locations where id = $3) || '.'
                     || steward_private.uuid_to_label($1))::ltree)`,
          [id, orgId, parent, name],
        );
        return id;
      };
      const deptA = await department(siteA, 'Lab A');
      const deptB = await department(siteB, 'Lab B');
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true),($1,$3,true)`,
        [orgId, siteAdmin, deptAdmin],
      );
      const target = await addMember(client, orgId);
      const adminRole = await createRole(client, orgId, ['manage_users', 'receive_stock']);
      const receiver = await createRole(client, orgId, ['receive_stock']);
      const issuer = await createRole(client, orgId, ['issue_stock']);
      const assign = (user: string, role: string, scope: string) =>
        client.query(
          `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
           values ($1,$2,$3,$4)`,
          [orgId, user, role, scope],
        );
      await assign(siteAdmin, adminRole, siteA);
      await assign(deptAdmin, adminRole, deptA);

      await asUser(client, siteAdmin, async () => {
        // The fix: site A's user admin grants at a department under site A.
        const granted = await client.query(`select public.assign_role($1,$2,$3) as id`, [
          target,
          receiver,
          deptA,
        ]);
        expect(granted.rows[0].id).toBeTruthy();
        // Controls, refused before and after: the sibling site, a department
        // under it, organisation-wide, and a key not held at the department.
        for (const scope of [siteB, deptB]) {
          const error = await expectRejection(client, `select public.assign_role($1,$2,$3)`, [
            target,
            receiver,
            scope,
          ]);
          expect(error.message).toMatch(/cannot grant a scope you do not hold/i);
        }
        const orgWide = await expectRejection(client, `select public.assign_role($1,$2,null)`, [
          target,
          receiver,
        ]);
        expect(orgWide.message).toMatch(/cannot grant a scope you do not hold: organisation-wide/i);
        const notHeld = await expectRejection(client, `select public.assign_role($1,$2,$3)`, [
          target,
          issuer,
          deptA,
        ]);
        expect(notHeld.message).toMatch(/cannot grant a permission you do not hold/i);
      });
      await asUser(client, deptAdmin, async () => {
        // A department's user admin cannot grant at the site above them.
        const error = await expectRejection(client, `select public.assign_role($1,$2,$3)`, [
          target,
          receiver,
          siteA,
        ]);
        expect(error.message).toMatch(/cannot grant a scope you do not hold/i);
      });
    });
  });

  it('refuses to grant a permission at a scope where the assigner does not hold it, even to themselves', async () => {
    // Task 8 (2026-10-13). The escalation check compared the role's keys with
    // every key the assigner held ANYWHERE. A user admin for one location who
    // could issue stock only at another could grant issue_stock where they
    // manage users, to a colleague or to themselves; an organisation-wide
    // user admin could do the same organisation-wide. Spec 7.5 has two halves,
    // no permission you do not hold and no scope you do not hold, and they
    // apply to every key in the role, not only to manage_users.
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const admin = randomUUID();
      const orgAdmin = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      const site = await createSite(client, orgId);
      const lab = await createSite(client, orgId);
      const pharmacy = await createSite(client, orgId);
      const ward = randomUUID();
      await client.query(
        `insert into public.locations (id, org_id, parent_id, kind, name, path)
         values ($1, $2, $3, 'department', 'Ward',
                 ((select path::text from public.locations where id = $3) || '.'
                   || steward_private.uuid_to_label($1))::ltree)`,
        [ward, orgId, site],
      );
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true),($1,$3,true)`,
        [orgId, admin, orgAdmin],
      );
      const target = await addMember(client, orgId);
      const userAdmin = await createRole(client, orgId, ['manage_users']);
      const issuer = await createRole(client, orgId, ['issue_stock']);
      const assign = (user: string, role: string, scope: string | null) =>
        client.query(
          `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
           values ($1,$2,$3,$4)`,
          [orgId, user, role, scope],
        );
      // admin manages users at the lab and the ward, and issues stock only at
      // the pharmacy and at the ward's parent site.
      await assign(admin, userAdmin, lab);
      await assign(admin, userAdmin, ward);
      await assign(admin, issuer, pharmacy);
      await assign(admin, issuer, site);
      // orgAdmin manages users organisation-wide, and issues only at the pharmacy.
      await assign(orgAdmin, userAdmin, null);
      await assign(orgAdmin, issuer, pharmacy);

      await asUser(client, admin, async () => {
        for (const who of [target, admin]) {
          const error = await expectRejection(client, `select public.assign_role($1,$2,$3)`, [
            who,
            issuer,
            lab,
          ]);
          expect(error.message).toMatch(/cannot grant a permission you do not hold/i);
        }
        const { rows } = await client.query(
          `select steward_private.has_permission('issue_stock', $1) as h`,
          [lab],
        );
        expect(rows[0].h).toBe(false);
        // Positive control: issue_stock held at the ward's parent site covers
        // the ward, where admin also manages users, so this grant is allowed.
        const granted = await client.query(`select public.assign_role($1,$2,$3) as id`, [
          target,
          issuer,
          ward,
        ]);
        expect(granted.rows[0].id).toBeTruthy();
      });
      await asUser(client, orgAdmin, async () => {
        const error = await expectRejection(client, `select public.assign_role($1,$2,null)`, [
          target,
          issuer,
        ]);
        expect(error.message).toMatch(/cannot grant a permission you do not hold/i);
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

/**
 * The null-scope barrier (docs/superpowers/plans/2026-11-24-has-permission-null-barrier.md).
 * has_permission(key, NULL) meant "held at ANY scope" and was read, eleven
 * times, as "held organisation-wide". It now refuses a null scope outright, so
 * a caller must say which question it is asking: has_permission_org_wide or
 * has_permission_anywhere.
 */
describe('permissions — the null-scope barrier', () => {
  /** An organisation with a site, a department-scoped holder, an organisation-wide holder and a non-holder. */
  async function seedScopes(client: PoolClient, key: string) {
    const { orgId, userId: wide } = await seedOrgWithRole(client, [key]);
    const siteId = await createSite(client, orgId);
    const scoped = await addMember(client, orgId);
    const roleId = await createRole(client, orgId, [key]);
    await client.query(
      `insert into public.role_assignments (org_id, user_id, role_id, scope_location_id)
       values ($1, $2, $3, $4)`,
      [orgId, scoped, roleId, siteId],
    );
    const none = await addMember(client, orgId);
    return { orgId, siteId, wide, scoped, none };
  }

  it('refuses a null scope for an organisation-wide holder, a site holder and a non-holder', async () => {
    await withRollback(async (client) => {
      const s = await seedScopes(client, 'issue_stock');
      for (const userId of [s.wide, s.scoped, s.none]) {
        await asUser(client, userId, async () => {
          const error = (await expectRejection(
            client,
            `select steward_private.has_permission('issue_stock', null)`,
          )) as Error & { code?: string };
          expect(error.code).toBe('22004');
          expect(error.message).toMatch(/has_permission_org_wide|has_permission_anywhere/);
        });
      }
    });
  });

  it('refuses the one-argument form, whose default is a null scope', async () => {
    await withRollback(async (client) => {
      const s = await seedScopes(client, 'issue_stock');
      await asUser(client, s.scoped, async () => {
        const error = (await expectRejection(
          client,
          `select steward_private.has_permission('issue_stock')`,
        )) as Error & { code?: string };
        expect(error.code).toBe('22004');
      });
    });
  });

  it('still answers with a location exactly as before', async () => {
    await withRollback(async (client) => {
      const s = await seedScopes(client, 'issue_stock');
      const at = async (userId: string) =>
        asUser(client, userId, async () =>
          (await client.query(`select steward_private.has_permission('issue_stock', $1) as ok`, [s.siteId]))
            .rows[0].ok as boolean,
        );
      expect(await at(s.wide)).toBe(true);
      expect(await at(s.scoped)).toBe(true);
      expect(await at(s.none)).toBe(false);
    });
  });

  it('has_permission_anywhere answers held-at-any-scope, and org_wide only organisation-wide', async () => {
    await withRollback(async (client) => {
      const s = await seedScopes(client, 'issue_stock');
      const ask = async (userId: string, fn: string) =>
        asDefinerFor(client, userId, async () =>
          (await client.query(`select steward_private.${fn}('issue_stock') as ok`)).rows[0].ok as boolean,
        );
      expect(await ask(s.wide, 'has_permission_anywhere')).toBe(true);
      expect(await ask(s.scoped, 'has_permission_anywhere')).toBe(true);
      expect(await ask(s.none, 'has_permission_anywhere')).toBe(false);
      // The contrast that the eleven defects missed.
      expect(await ask(s.wide, 'has_permission_org_wide')).toBe(true);
      expect(await ask(s.scoped, 'has_permission_org_wide')).toBe(false);
      expect(await ask(s.none, 'has_permission_org_wide')).toBe(false);
    });
  });

  it('keeps has_permission_anywhere away from every client role', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_function_privilege('authenticated', 'steward_private.has_permission_anywhere(public.permission_key)', 'execute') as authed,
               has_function_privilege('anon', 'steward_private.has_permission_anywhere(public.permission_key)', 'execute') as anon
      `);
      expect(rows[0]).toEqual({ authed: false, anon: false });
    });
  });
});

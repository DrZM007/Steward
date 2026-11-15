/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * The administration surface (docs/superpowers/plans/2026-10-17-administration-surface.md).
 *
 * Phase 0: role assignment and location creation leave an audit entry. A role
 * assignment is a privilege change, and until 20261017090000 it left no trail.
 * Phases 1-4: roles and assignments with a lock-out guard, places, organisation
 * settings and catalogue upkeep, members. Every function validates the
 * resource before the grant, audits, and is idempotent by state.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asDefinerFor, expectRejection } from '../helpers/db';
import { codeOf, addMember, seedSite, seedPlace, seedItem, receive } from '../helpers/collaboration';

afterAll(async () => {
  await pool.end();
});

/** A new organisation and a member holding every key organisation-wide. */
async function adminOrg(client: PoolClient) {
  const orgId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  const admin = await member(client, orgId);
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions)
     values ($1,'Administrator',enum_range(null::public.permission_key)) returning id`,
    [orgId],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id) values ($1,$2,$3,null)`,
    [orgId, admin, rows[0].id],
  );
  return { orgId, admin, adminRole: rows[0].id as string };
}

/** An active member with no role. */
async function member(client: PoolClient, orgId: string) {
  const userId = randomUUID();
  await client.query(`insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`, [
    orgId,
    userId,
  ]);
  return userId;
}

/** A role inserted as the owner, for tests about assigning or editing it. */
async function ownerRole(client: PoolClient, orgId: string, name: string, permissions: string[]) {
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions) values ($1,$2,$3::public.permission_key[]) returning id`,
    [orgId, name, permissions],
  );
  return rows[0].id as string;
}

/** The audit entries for one record, read as the owner. */
async function auditOf(client: PoolClient, entityId: string) {
  const { rows } = await client.query(
    `select action, entity_table, actor_user_id, before, after from public.audit_log
      where entity_id = $1 order by occurred_at, id`,
    [entityId],
  );
  return rows;
}

describe('Phase 0: administration leaves an audit trail', () => {
  it('records every role assignment in the audit log', async () => {
    await withRollback(async (client) => {
      const { orgId, admin } = await adminOrg(client);
      const target = await member(client, orgId);
      const role = await ownerRole(client, orgId, 'Stores', ['receive_stock', 'issue_stock']);
      let site = '';
      let assignment = '';
      await asUser(client, admin, async () => {
        site = await seedSite(client, 'AD0');
        const { rows } = await client.query(`select public.assign_role($1,$2,$3) as id`, [target, role, site]);
        assignment = rows[0].id;
      });
      const entries = await auditOf(client, assignment);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'assign_role',
        entity_table: 'role_assignments',
        actor_user_id: admin,
        after: { user_id: target, role_id: role, scope_location_id: site },
      });
      expect([...entries[0].after.permissions].sort()).toEqual(['issue_stock', 'receive_stock']);
    });
  });

  it('records every new location in the audit log', async () => {
    await withRollback(async (client) => {
      const { admin } = await adminOrg(client);
      let site = '';
      let dept = '';
      await asUser(client, admin, async () => {
        site = await seedSite(client, 'AD0L');
        dept = await seedPlace(client, site, 'Pharmacy');
      });
      expect(await auditOf(client, site)).toMatchObject([
        { action: 'create_location', entity_table: 'locations', actor_user_id: admin,
          after: { kind: 'site', parent_id: null } },
      ]);
      expect(await auditOf(client, dept)).toMatchObject([
        { action: 'create_location', after: { kind: 'department', parent_id: site, name: 'Pharmacy' } },
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 1: roles and assignments, with the lock-out guard.
// ---------------------------------------------------------------------------

/** Assigns `roleId` to `userId` as the owner, past every function. */
async function ownerAssign(client: PoolClient, orgId: string, userId: string, roleId: string, scope: string | null) {
  const { rows } = await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id) values ($1,$2,$3,$4) returning id`,
    [orgId, userId, roleId, scope],
  );
  return rows[0].id as string;
}

async function roleRow(client: PoolClient, id: string) {
  // text[]: node-pg returns an enum array as its literal string otherwise.
  const { rows } = await client.query(`select name, permissions::text[] as permissions from public.roles where id = $1`, [id]);
  return rows[0] as { name: string; permissions: string[] } | undefined;
}

/** A two-place organisation: its administrator, a site, a pharmacy and a lab under it. */
async function adminScene(client: PoolClient, tag: string) {
  const o = await adminOrg(client);
  let site = '';
  let pharmacy = '';
  let lab = '';
  await asUser(client, o.admin, async () => {
    site = await seedSite(client, `Site ${tag}`);
    pharmacy = await seedPlace(client, site, 'Pharmacy');
    lab = await seedPlace(client, site, 'Lab');
  });
  return { ...o, site, pharmacy, lab };
}

/** Every key but one, as a SQL array expression. */
const ALL_BUT = (key: string) =>
  `array(select k from unnest(enum_range(null::public.permission_key)) k where k <> '${key}')`;

describe('Phase 1: roles', () => {
  it('creates a role with manage_roles organisation-wide, and audits it', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RL1');
      const scoped = await addMember(client, s.orgId, ['manage_roles'], s.pharmacy);
      await asUser(client, scoped, async () => {
        const error = await expectRejection(
          client, `select public.create_role('Stores','{receive_stock}'::public.permission_key[])`);
        expect(codeOf(error)).not.toBe('42883');
        expect(codeOf(error)).toBe('42501');
      });
      let id = '';
      await asUser(client, s.admin, async () => {
        const { rows } = await client.query(
          `select public.create_role('Stores','{receive_stock,issue_stock}'::public.permission_key[]) as id`);
        id = rows[0].id;
      });
      expect((await roleRow(client, id))?.permissions.sort()).toEqual(['issue_stock', 'receive_stock']);
      expect(await auditOf(client, id)).toMatchObject([{ action: 'create_role', actor_user_id: s.admin }]);
    });
  });

  it('returns the same role for a repeated create, and refuses the name for different keys', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RL2');
      await asUser(client, s.admin, async () => {
        const make = `select public.create_role('Stores', $1::public.permission_key[]) as id`;
        const first = (await client.query(make, [['receive_stock']])).rows[0].id;
        expect((await client.query(make, [['receive_stock']])).rows[0].id).toBe(first);
        const other = await expectRejection(client, make, [['issue_stock']]);
        expect(codeOf(other)).toBe('22023');
      });
    });
  });

  it('removes keys freely, and adds only keys the editor holds organisation-wide', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RL3');
      const editor = await addMember(client, s.orgId, ['manage_roles', 'issue_stock'], null);
      const role = await ownerRole(client, s.orgId, 'Stores', ['receive_stock']);
      await asUser(client, editor, async () => {
        await client.query(`select public.update_role($1,null,'{}'::public.permission_key[])`, [role]);
        await client.query(`select public.update_role($1,null,'{issue_stock}'::public.permission_key[])`, [role]);
        const error = await expectRejection(
          client, `select public.update_role($1,null,'{issue_stock,adjust_stock}'::public.permission_key[])`, [role]);
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/adjust_stock/);
      });
      expect((await roleRow(client, role))?.permissions).toEqual(['issue_stock']);
      expect((await auditOf(client, role)).map((e) => e.action)).toEqual(['update_role', 'update_role']);
    });
  });

  it('needs manage_users organisation-wide to add keys to an assigned role', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RL4');
      const editor = await addMember(client, s.orgId, ['manage_roles', 'issue_stock'], null);
      const role = await ownerRole(client, s.orgId, 'Stores', ['receive_stock']);
      await ownerAssign(client, s.orgId, await member(client, s.orgId), role, s.pharmacy);
      const add = `select public.update_role($1,null,'{receive_stock,issue_stock}'::public.permission_key[])`;
      await asUser(client, editor, async () => {
        const error = await expectRejection(client, add, [role]);
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/manage_users/);
        // Renaming stays open to it.
        await client.query(`select public.update_role($1,'Stores (Lab)',null)`, [role]);
      });
      await asUser(client, s.admin, async () => {
        await client.query(add, [role]);
      });
      expect(await roleRow(client, role)).toMatchObject({ name: 'Stores (Lab)' });
      expect((await roleRow(client, role))?.permissions.sort()).toEqual(['issue_stock', 'receive_stock']);
    });
  });

  it('changes nothing and records nothing when a role is updated to what it already is', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RL4B');
      const role = await ownerRole(client, s.orgId, 'Stores', ['receive_stock']);
      await asUser(client, s.admin, async () => {
        await client.query(`select public.update_role($1,'Stores','{receive_stock}'::public.permission_key[])`, [role]);
      });
      expect(await auditOf(client, role)).toEqual([]);
    });
  });

  it('deletes an unassigned role and refuses an assigned one', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RL5');
      const spare = await ownerRole(client, s.orgId, 'Spare', ['view_reports']);
      const used = await ownerRole(client, s.orgId, 'Used', ['view_reports']);
      await ownerAssign(client, s.orgId, await member(client, s.orgId), used, null);
      await asUser(client, s.admin, async () => {
        await client.query(`select public.delete_role($1)`, [spare]);
        const error = await expectRejection(client, `select public.delete_role($1)`, [used]);
        expect(codeOf(error)).toBe('55000');
      });
      expect(await roleRow(client, spare)).toBeUndefined();
      expect(await auditOf(client, spare)).toMatchObject([{ action: 'delete_role', before: { name: 'Spare' } }]);
    });
  });
});

describe('Phase 1: assignments and the lock-out guard', () => {
  it("revokes with manage_users covering the assignment's scope, and audits it", async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RV1');
      const deptAdmin = await addMember(client, s.orgId, ['manage_users'], s.pharmacy);
      const role = await ownerRole(client, s.orgId, 'Stores', ['receive_stock']);
      const user = await member(client, s.orgId);
      const atPharmacy = await ownerAssign(client, s.orgId, user, role, s.pharmacy);
      const atLab = await ownerAssign(client, s.orgId, user, role, s.lab);
      const orgWide = await ownerAssign(client, s.orgId, user, role, null);
      await asUser(client, deptAdmin, async () => {
        await client.query(`select public.revoke_role_assignment($1)`, [atPharmacy]);
        for (const other of [atLab, orgWide]) {
          const error = await expectRejection(client, `select public.revoke_role_assignment($1)`, [other]);
          expect(codeOf(error)).toBe('42501');
        }
      });
      const { rows } = await client.query(`select id from public.role_assignments where user_id = $1`, [user]);
      expect(rows.map((r) => r.id).sort()).toEqual([atLab, orgWide].sort());
      expect(await auditOf(client, atPharmacy)).toMatchObject([
        { action: 'revoke_role_assignment', before: { user_id: user, role_id: role, scope_location_id: s.pharmacy } },
      ]);
    });
  });

  it('refuses to leave the organisation without an organisation-wide user or role administrator', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RV2');
      const { rows } = await client.query(
        `select id from public.role_assignments where user_id = $1 and role_id = $2`, [s.admin, s.adminRole]);
      const own = rows[0].id as string;
      await asUser(client, s.admin, async () => {
        // The only administrator cannot revoke their own assignment, nor strip
        // manage_users or manage_roles from the role it rests on.
        const revoke = await expectRejection(client, `select public.revoke_role_assignment($1)`, [own]);
        expect(codeOf(revoke)).toBe('55000');
        for (const key of ['manage_users', 'manage_roles']) {
          const strip = await expectRejection(
            client, `select public.update_role($1,null,${ALL_BUT(key)})`, [s.adminRole]);
          expect(codeOf(strip), key).toBe('55000');
        }
      });
      // With a second administrator, the same revocation is allowed.
      const second = await member(client, s.orgId);
      await ownerAssign(client, s.orgId, second, s.adminRole, null);
      await asUser(client, s.admin, async () => {
        await client.query(`select public.revoke_role_assignment($1)`, [own]);
      });
    });
  });

  it('does not block an organisation that has no organisation-wide role administrator', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      const users = await ownerRole(client, orgId, 'Users', ['manage_users', 'view_reports']);
      const a = await member(client, orgId);
      const b = await member(client, orgId);
      await ownerAssign(client, orgId, a, users, null);
      const bAssignment = await ownerAssign(client, orgId, b, users, null);
      await asUser(client, a, async () => {
        await client.query(`select public.revoke_role_assignment($1)`, [bAssignment]);
      });
    });
  });

  it("refuses another organisation's role or assignment to every role function exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await adminScene(client, 'RV4V');
      const theirRole = await ownerRole(client, victim.orgId, 'Theirs', ['view_reports']);
      const theirAssignment = await ownerAssign(client, victim.orgId, await member(client, victim.orgId), theirRole, null);
      const me = await adminScene(client, 'RV4A');
      await asUser(client, me.admin, async () => {
        const cases: Array<[string, string]> = [
          [`select public.update_role($1,'Renamed',null)`, theirRole],
          [`select public.delete_role($1)`, theirRole],
          [`select public.revoke_role_assignment($1)`, theirAssignment],
        ];
        for (const [sql, id] of cases) {
          const foreign = await expectRejection(client, sql, [id]);
          const absent = await expectRejection(client, sql, [randomUUID()]);
          expect(codeOf(foreign), sql).not.toBe('42883');
          expect(codeOf(foreign), sql).toBe('42704');
          expect(foreign.message, sql).toBe(absent.message);
        }
      });
      expect(await roleRow(client, theirRole)).toMatchObject({ name: 'Theirs' });
    });
  });

  it('keeps the lock-out helpers away from every client role', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname,
               has_function_privilege('authenticated', p.oid, 'execute')
                 or has_function_privilege('anon', p.oid, 'execute') as client
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname in ('org_wide_holders', 'refuse_lockout')
        order by 1`);
      expect(rows.map((r) => r.proname)).toEqual(['org_wide_holders', 'refuse_lockout']);
      expect(rows.filter((r) => r.client).map((r) => r.proname)).toEqual([]);
    });
  });

  it('counts only active organisation-wide holders of a key', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RV6');
      await addMember(client, s.orgId, ['manage_users'], s.pharmacy); // scoped: not counted
      const lapsed = await addMember(client, s.orgId, ['manage_users'], null);
      await client.query(`update public.memberships set is_active = false where user_id = $1`, [lapsed]);
      await asDefinerFor(client, s.admin, async () => {
        const { rows } = await client.query(`select steward_private.org_wide_holders('manage_users') as n`);
        expect(rows[0].n).toBe(1);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Concurrency: two administrators revoking each other at once. Cannot use
// withRollback: each must see the other's committed effect. A fixed
// organisation, its two administrators' assignments recreated before each run.
// ---------------------------------------------------------------------------

const ADMIN_RACE_ORG_ID = '00000000-0000-4000-8000-00000000ad01';
const ADMIN_RACE_A = '00000000-0000-4000-8000-00000000ad0a';
const ADMIN_RACE_B = '00000000-0000-4000-8000-00000000ad0b';

describe('the lock-out guard under concurrency', () => {
  it('lets only one of two administrators revoke the other at the same time', async () => {
    const setup = await pool.connect();
    try {
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Admin race harness') on conflict (id) do nothing`,
        [ADMIN_RACE_ORG_ID]);
      for (const u of [ADMIN_RACE_A, ADMIN_RACE_B]) {
        await setup.query(
          `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
           on conflict (org_id,user_id) do update set is_active = true`,
          [ADMIN_RACE_ORG_ID, u]);
      }
      await setup.query(`delete from public.role_assignments where org_id = $1`, [ADMIN_RACE_ORG_ID]);
      let role = await setup.query(`select id from public.roles where org_id = $1 and name = 'Admins'`, [ADMIN_RACE_ORG_ID]);
      if (role.rowCount === 0) {
        role = await setup.query(
          `insert into public.roles (org_id,name,permissions) values ($1,'Admins','{manage_users}') returning id`,
          [ADMIN_RACE_ORG_ID]);
      }
      const ids: Record<string, string> = {};
      for (const u of [ADMIN_RACE_A, ADMIN_RACE_B]) {
        ids[u] = (await setup.query(
          `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3) returning id`,
          [ADMIN_RACE_ORG_ID, u, role.rows[0].id])).rows[0].id;
      }

      const a = await pool.connect();
      const b = await pool.connect();
      let succeeded = 0;
      let refused = '';
      try {
        for (const [cx, u] of [[a, ADMIN_RACE_A], [b, ADMIN_RACE_B]] as const) {
          await cx.query('begin');
          await cx.query('set local role authenticated');
          await cx.query(`select set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: u, role: 'authenticated' })]);
        }
        // A revokes B and holds the organisation's admin lock; B's revocation
        // of A waits on it; A commits; only then does B proceed. Awaiting both
        // together would deadlock the TEST, not exercise the code.
        await a.query(`select public.revoke_role_assignment($1)`, [ids[ADMIN_RACE_B]]);
        succeeded += 1;
        const bRevoke = b
          .query(`select public.revoke_role_assignment($1)`, [ids[ADMIN_RACE_A]])
          .then(() => { succeeded += 1; })
          .catch((e: Error) => { refused = `${codeOf(e)} ${e.message}`; });
        await a.query('commit');
        await bRevoke;
        await b.query('rollback');
      } finally {
        a.release();
        b.release();
      }
      expect(succeeded).toBe(1);
      // B's own assignment is gone, so B holds nothing now: refused for want of
      // the key, or by the guard; either way not applied, and A remains.
      expect(refused).toMatch(/^(42501|55000) /);
      const left = await setup.query(
        `select user_id from public.role_assignments where org_id = $1`, [ADMIN_RACE_ORG_ID]);
      expect(left.rows.map((r) => r.user_id)).toEqual([ADMIN_RACE_A]);
    } finally {
      setup.release();
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 2: places. Renaming and privacy are decided at the place; deactivation
// and reactivation at its parent, as create_location decides creation there,
// and organisation-wide for a site (the author, 2026-10-24). The in-transit
// location is system-owned (spec 6.7): no place function changes it.
// ---------------------------------------------------------------------------

async function placeRow(client: PoolClient, id: string) {
  const { rows } = await client.query(
    `select name, is_private, is_active from public.locations where id = $1`, [id]);
  return rows[0] as { name: string; is_private: boolean; is_active: boolean };
}

async function inTransitOf(client: PoolClient, orgId: string) {
  const { rows } = await client.query(
    `select id from public.locations where org_id = $1 and kind = 'in_transit'`, [orgId]);
  return rows[0].id as string;
}

// Sorted: entries written in one transaction share now() and their ids are
// random, so their order within a test's transaction means nothing.
const actions = async (client: PoolClient, id: string) => (await auditOf(client, id)).map((e) => e.action).sort();

describe('Phase 2: places', () => {
  it('renames a place with manage_locations at it or above, and audits it', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'PL1');
      let fridge = '';
      await asUser(client, s.admin, async () => {
        fridge = await seedPlace(client, s.pharmacy, 'Fridge', 'storage');
      });
      const keeper = await addMember(client, s.orgId, ['manage_locations'], s.pharmacy);
      await asUser(client, keeper, async () => {
        await client.query(`select public.rename_location($1,'Dispensary')`, [s.pharmacy]);
        await client.query(`select public.rename_location($1,'Fridge 1')`, [fridge]);
        const elsewhere = await expectRejection(client, `select public.rename_location($1,'Bench')`, [s.lab]);
        expect(codeOf(elsewhere)).not.toBe('42883');
        expect(codeOf(elsewhere)).toBe('42501');
      });
      await asUser(client, s.admin, async () => {
        // A name stays unique under its parent.
        const taken = await expectRejection(client, `select public.rename_location($1,'Dispensary')`, [s.lab]);
        expect(codeOf(taken)).toBe('23505');
      });
      expect(await placeRow(client, s.pharmacy)).toMatchObject({ name: 'Dispensary' });
      expect(await placeRow(client, fridge)).toMatchObject({ name: 'Fridge 1' });
      expect(await actions(client, s.pharmacy)).toEqual(['create_location', 'rename_location']);
      expect(await auditOf(client, s.pharmacy)).toContainEqual(expect.objectContaining({
        action: 'rename_location', entity_table: 'locations', actor_user_id: keeper,
        before: { name: 'Pharmacy' }, after: { name: 'Dispensary' } }));
    });
  });

  it('hides a place from the availability directory with configure_departments at it', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'PL2');
      let item = '';
      await asUser(client, s.admin, async () => {
        item = await seedItem(client, 'PL2-ITEM');
        await receive(client, item, s.pharmacy, 5);
        await receive(client, item, s.lab, 5);
      });
      const directory = () =>
        asUser(client, s.admin, async () => {
          const { rows } = await client.query(`select location_id from public.list_item_availability($1,null,50)`, [item]);
          return rows.map((r) => r.location_id as string);
        });
      expect(await directory()).toEqual(expect.arrayContaining([s.pharmacy, s.lab]));

      const keeper = await addMember(client, s.orgId, ['manage_locations'], s.pharmacy);
      const configurer = await addMember(client, s.orgId, ['configure_departments'], s.pharmacy);
      await asUser(client, keeper, async () => {
        const wrongKey = await expectRejection(client, `select public.set_location_private($1,true)`, [s.pharmacy]);
        expect(codeOf(wrongKey)).not.toBe('42883');
        expect(codeOf(wrongKey)).toBe('42501');
      });
      await asUser(client, configurer, async () => {
        const elsewhere = await expectRejection(client, `select public.set_location_private($1,true)`, [s.lab]);
        expect(codeOf(elsewhere)).toBe('42501');
        await client.query(`select public.set_location_private($1,true)`, [s.pharmacy]);
      });
      const hidden = await directory();
      expect(hidden).not.toContain(s.pharmacy);
      expect(hidden).toContain(s.lab);

      await asUser(client, configurer, async () => {
        await client.query(`select public.set_location_private($1,false)`, [s.pharmacy]);
      });
      expect(await directory()).toContain(s.pharmacy);
      expect(await actions(client, s.pharmacy))
        .toEqual(['create_location', 'set_location_private', 'set_location_private']);
      const trail = await auditOf(client, s.pharmacy);
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'set_location_private', actor_user_id: configurer, before: { is_private: false }, after: { is_private: true } }));
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'set_location_private', before: { is_private: true }, after: { is_private: false } }));
    });
  });

  it('deactivates and reactivates a place with manage_locations at its parent, organisation-wide for a site', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'PL3');
      let fridge = '';
      let empty = '';
      await asUser(client, s.admin, async () => {
        fridge = await seedPlace(client, s.pharmacy, 'Fridge', 'storage');
        empty = await seedSite(client, 'Empty PL3');
      });
      const pharmacyKeeper = await addMember(client, s.orgId, ['manage_locations'], s.pharmacy);
      const siteKeeper = await addMember(client, s.orgId, ['manage_locations'], s.site);
      const emptyKeeper = await addMember(client, s.orgId, ['manage_locations'], empty);
      const labKeeper = await addMember(client, s.orgId, ['manage_locations'], s.lab);

      await asUser(client, pharmacyKeeper, async () => {
        // What lies beneath its scope, yes; its own place, no.
        await client.query(`select public.deactivate_location($1)`, [fridge]);
        await client.query(`select public.reactivate_location($1)`, [fridge]);
        await client.query(`select public.deactivate_location($1)`, [fridge]);
        const own = await expectRejection(client, `select public.deactivate_location($1)`, [s.pharmacy]);
        expect(codeOf(own)).not.toBe('42883');
        expect(codeOf(own)).toBe('42501');
      });
      // A site needs manage_locations organisation-wide, as creating one does.
      for (const keeper of [emptyKeeper, siteKeeper]) {
        await asUser(client, keeper, async () => {
          const site = await expectRejection(client, `select public.deactivate_location($1)`, [empty]);
          expect(codeOf(site)).toBe('42501');
        });
      }
      await asUser(client, s.admin, async () => {
        await client.query(`select public.deactivate_location($1)`, [empty]);
      });
      // A place's own keeper cannot undo its parent's decision.
      await asUser(client, siteKeeper, async () => {
        await client.query(`select public.deactivate_location($1)`, [s.lab]);
      });
      await asUser(client, labKeeper, async () => {
        const undo = await expectRejection(client, `select public.reactivate_location($1)`, [s.lab]);
        expect(codeOf(undo)).toBe('42501');
      });
      await asUser(client, siteKeeper, async () => {
        await client.query(`select public.reactivate_location($1)`, [s.lab]);
      });

      expect(await placeRow(client, fridge)).toMatchObject({ is_active: false });
      expect(await placeRow(client, empty)).toMatchObject({ is_active: false });
      expect(await placeRow(client, s.lab)).toMatchObject({ is_active: true });
      expect(await actions(client, fridge))
        .toEqual(['create_location', 'deactivate_location', 'deactivate_location', 'reactivate_location']);
      const trail = await auditOf(client, fridge);
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'deactivate_location', actor_user_id: pharmacyKeeper, before: { is_active: true }, after: { is_active: false } }));
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'reactivate_location', actor_user_id: pharmacyKeeper, before: { is_active: false }, after: { is_active: true } }));
      expect(await auditOf(client, s.lab)).toContainEqual(expect.objectContaining({
        action: 'reactivate_location', actor_user_id: siteKeeper }));
    });
  });

  it('still refuses deactivation for stock, active children and open transfers, and every change to the in-transit location', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'PL4');
      const transit = await inTransitOf(client, s.orgId);
      await asUser(client, s.admin, async () => {
        await seedPlace(client, s.pharmacy, 'Fridge', 'storage');
        const ward = await seedPlace(client, s.site, 'Ward');
        const item = await seedItem(client, 'PL4-ITEM');
        await receive(client, item, s.lab, 5);
        await client.query(
          `select public.dispatch_transfer($1,$2,$3,2,'transfer',null,null,$4,null)`,
          [item, s.lab, ward, randomUUID()]);

        const refusals: Array<[string, string, RegExp]> = [
          [s.lab, '55000', /holds stock/],
          [ward, '55000', /open transfer/],
          [s.pharmacy, '23503', /active child/],
        ];
        for (const [place, code, message] of refusals) {
          const error = await expectRejection(client, `select public.deactivate_location($1)`, [place]);
          expect(codeOf(error), message.source).toBe(code);
          expect(error.message).toMatch(message);
        }
        for (const sql of [
          `select public.rename_location($1,'Elsewhere')`,
          `select public.set_location_private($1,true)`,
          `select public.deactivate_location($1)`,
          `select public.reactivate_location($1)`,
        ]) {
          const error = await expectRejection(client, sql, [transit]);
          expect(codeOf(error), sql).not.toBe('42883');
          expect(codeOf(error), sql).toBe('42501');
        }
      });
      expect(await placeRow(client, transit)).toMatchObject({ name: 'In transit', is_private: false, is_active: true });
    });
  });

  it('refuses to reactivate a place beneath an inactive parent', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'PL5');
      await asUser(client, s.admin, async () => {
        const fridge = await seedPlace(client, s.pharmacy, 'Fridge', 'storage');
        await client.query(`select public.deactivate_location($1)`, [fridge]);
        await client.query(`select public.deactivate_location($1)`, [s.pharmacy]);
        const orphaned = await expectRejection(client, `select public.reactivate_location($1)`, [fridge]);
        expect(codeOf(orphaned)).not.toBe('42883');
        expect(codeOf(orphaned)).toBe('55000');
        await client.query(`select public.reactivate_location($1)`, [s.pharmacy]);
        await client.query(`select public.reactivate_location($1)`, [fridge]);
      });
    });
  });

  it('changes nothing and records nothing when a place is already as asked', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'PL6');
      await asUser(client, s.admin, async () => {
        await client.query(`select public.rename_location($1,'Lab')`, [s.lab]);
        await client.query(`select public.set_location_private($1,false)`, [s.lab]);
        await client.query(`select public.reactivate_location($1)`, [s.lab]);
        await client.query(`select public.deactivate_location($1)`, [s.lab]);
        await client.query(`select public.deactivate_location($1)`, [s.lab]);
      });
      expect(await actions(client, s.lab)).toEqual(['create_location', 'deactivate_location']);
    });
  });

  it("refuses another organisation's place to every place function exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await adminScene(client, 'PL7V');
      const me = await adminScene(client, 'PL7A');
      await asUser(client, me.admin, async () => {
        for (const sql of [
          `select public.rename_location($1,'Renamed')`,
          `select public.set_location_private($1,true)`,
          `select public.deactivate_location($1)`,
          `select public.reactivate_location($1)`,
        ]) {
          const foreign = await expectRejection(client, sql, [victim.lab]);
          const absent = await expectRejection(client, sql, [randomUUID()]);
          expect(codeOf(foreign), sql).not.toBe('42883');
          expect(codeOf(foreign), sql).toBe('42704');
          expect(foreign.message, sql).toBe(absent.message);
        }
      });
      expect(await placeRow(client, victim.lab)).toEqual({ name: 'Lab', is_private: false, is_active: true });
      expect(await actions(client, victim.lab)).toEqual(['create_location']);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 2 under concurrency. A deactivation must not race a creation beneath
// the place, a reactivation beneath it, or a movement into it: each pair once
// in each order. Committed, so each side sees the other's work: a fixed
// organisation whose administrator is reset before each run, and fresh places
// per run (places that once held stock cannot be removed, so they accumulate,
// as the transfer race's ledger rows do).
// ---------------------------------------------------------------------------

const PLACES_RACE_ORG_ID = '00000000-0000-4000-8000-00000000ad02';
const PLACES_RACE_ADMIN = '00000000-0000-4000-8000-00000000ad2a';

async function placesRaceOrg(setup: PoolClient) {
  await setup.query(
    `insert into public.organisations (id,name) values ($1,'Places race harness') on conflict (id) do nothing`,
    [PLACES_RACE_ORG_ID]);
  await setup.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
     on conflict (org_id,user_id) do update set is_active = true`,
    [PLACES_RACE_ORG_ID, PLACES_RACE_ADMIN]);
  let role = await setup.query(`select id from public.roles where org_id = $1 and name = 'Admins'`, [PLACES_RACE_ORG_ID]);
  if (role.rowCount === 0) {
    role = await setup.query(
      `insert into public.roles (org_id,name,permissions)
       values ($1,'Admins',enum_range(null::public.permission_key)) returning id`,
      [PLACES_RACE_ORG_ID]);
  }
  await setup.query(`delete from public.role_assignments where org_id = $1`, [PLACES_RACE_ORG_ID]);
  await setup.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [PLACES_RACE_ORG_ID, PLACES_RACE_ADMIN, role.rows[0].id]);
}

/** A connection inside an open transaction, acting as `user` (the places race administrator by default). */
async function begunAsRaceAdmin(user: string = PLACES_RACE_ADMIN) {
  const cx = await pool.connect();
  const pid = (await cx.query('select pg_backend_pid() as pid')).rows[0].pid as number;
  await cx.query('begin');
  await cx.query('set local role authenticated');
  await cx.query(`select set_config('request.jwt.claims',$1,true)`,
    [JSON.stringify({ sub: user, role: 'authenticated' })]);
  return { cx, pid };
}

/** Runs one statement as the race administrator and commits it. */
async function committed(sql: string, params: unknown[] = []) {
  const { cx } = await begunAsRaceAdmin();
  try {
    const { rows } = await cx.query(sql, params);
    await cx.query('commit');
    return rows[0];
  } catch (e) {
    await cx.query('rollback');
    throw e;
  } finally {
    cx.release();
  }
}

/** Waits until a backend waits on a lock, so the race is run, not two calls in sequence. */
async function blockedOnLock(setup: PoolClient, pid: number) {
  // A deadline, not a count: each poll is a round trip to the database, and the
  // refusal must arrive well inside the test's own timeout.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { rows } = await setup.query(`select wait_event_type from pg_stat_activity where pid = $1`, [pid]);
    if (rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`backend ${pid} never waited on a lock: the race was not run`);
}

/**
 * Runs `first` and leaves it open; starts `second`, which must wait on it;
 * commits `first`; returns `second`'s outcome ('ok', or 'code message') and
 * rolls `second` back whatever it did. Awaiting both together would deadlock
 * the TEST, not exercise the code.
 */
async function race(
  setup: PoolClient,
  first: [string, unknown[]],
  second: [string, unknown[]],
  users: [string, string] = [PLACES_RACE_ADMIN, PLACES_RACE_ADMIN],
) {
  const a = await begunAsRaceAdmin(users[0]);
  const b = await begunAsRaceAdmin(users[1]);
  let pending: Promise<string> | null = null;
  try {
    await a.cx.query(first[0], first[1]);
    pending = b.cx.query(second[0], second[1]).then(
      () => 'ok',
      (e: Error) => `${codeOf(e)} ${e.message}`);
    await blockedOnLock(setup, b.pid);
    await a.cx.query('commit');
    return await pending;
  } finally {
    await a.cx.query('rollback').catch(() => {});
    if (pending) await pending.catch(() => {});
    await b.cx.query('rollback').catch(() => {});
    a.cx.release();
    b.cx.release();
  }
}

describe('Phase 2: places under concurrency', () => {
  /** A fresh site with a Lab beneath it, committed. */
  async function freshSite(setup: PoolClient) {
    await placesRaceOrg(setup);
    const tag = randomUUID().slice(0, 8);
    const site = (await committed(
      `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`, [`Race ${tag}`])).id as string;
    const place = async (parent: string, name: string, kind = 'department') =>
      (await committed(`select public.create_location($1,$2::public.location_kind,$3,null) as id`, [parent, kind, name])).id as string;
    return { tag, site, place };
  }
  const activeChildren = async (setup: PoolClient, parent: string) =>
    (await setup.query(`select count(*)::int as n from public.locations where parent_id = $1 and is_active`, [parent])).rows[0].n;

  it('refuses to create a place beneath one being deactivated, and to deactivate one while a place is created beneath it', async () => {
    const setup = await pool.connect();
    try {
      const r = await freshSite(setup);
      const first = await r.place(r.site, 'Lab A');
      const created = await race(setup,
        [`select public.deactivate_location($1)`, [first]],
        [`select public.create_location($1,'storage','Shelf',null)`, [first]]);
      expect(created).toMatch(/^42704 /);
      expect(await placeRow(setup, first)).toMatchObject({ is_active: false });
      expect(await activeChildren(setup, first)).toBe(0);

      const second = await r.place(r.site, 'Lab B');
      const deactivated = await race(setup,
        [`select public.create_location($1,'storage','Shelf',null)`, [second]],
        [`select public.deactivate_location($1)`, [second]]);
      expect(deactivated).toMatch(/^23503 /);
      expect(await placeRow(setup, second)).toMatchObject({ is_active: true });
    } finally {
      setup.release();
    }
  });

  it('refuses to reactivate a place beneath one being deactivated, and the reverse', async () => {
    const setup = await pool.connect();
    try {
      const r = await freshSite(setup);
      const first = await r.place(r.site, 'Lab A');
      const firstShelf = await r.place(first, 'Shelf', 'storage');
      await committed(`select public.deactivate_location($1)`, [firstShelf]);
      const reactivated = await race(setup,
        [`select public.deactivate_location($1)`, [first]],
        [`select public.reactivate_location($1)`, [firstShelf]]);
      expect(reactivated).toMatch(/^55000 /);
      expect(await activeChildren(setup, first)).toBe(0);

      const second = await r.place(r.site, 'Lab B');
      const secondShelf = await r.place(second, 'Shelf', 'storage');
      await committed(`select public.deactivate_location($1)`, [secondShelf]);
      const deactivated = await race(setup,
        [`select public.reactivate_location($1)`, [secondShelf]],
        [`select public.deactivate_location($1)`, [second]]);
      expect(deactivated).toMatch(/^23503 /);
      expect(await placeRow(setup, second)).toMatchObject({ is_active: true });
    } finally {
      setup.release();
    }
  });

  it('refuses a movement into a place being deactivated, and to deactivate one while stock arrives', async () => {
    const setup = await pool.connect();
    try {
      const r = await freshSite(setup);
      const unit = (await committed(`select public.create_unit_of_measure($1,'Unit',false) as id`, [`U-RACE-${r.tag}`])).id;
      const item = (await committed(
        `select public.create_item($1,'Item',null,null,$2,'quantity','{}'::jsonb,null) as id`, [`RACE-${r.tag}`, unit])).id;
      const receipt = `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3)`;

      const first = await r.place(r.site, 'Lab A');
      const received = await race(setup,
        [`select public.deactivate_location($1)`, [first]],
        [receipt, [item, first, randomUUID()]]);
      expect(received).toMatch(/^55000 .*deactivated/);
      expect((await setup.query(`select count(*)::int as n from public.stock_holdings where location_id = $1`, [first])).rows[0].n).toBe(0);

      const second = await r.place(r.site, 'Lab B');
      const deactivated = await race(setup,
        [receipt, [item, second, randomUUID()]],
        [`select public.deactivate_location($1)`, [second]]);
      expect(deactivated).toMatch(/^55000 .*holds stock/);
      expect(await placeRow(setup, second)).toMatchObject({ is_active: true });
    } finally {
      setup.release();
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 3: organisation settings and catalogue upkeep. Settings need
// configure_departments organisation-wide, within bounds held by CHECKs on the
// columns; a reason code is edited or retired with configure_departments at its
// place (organisation-wide for one with no place), and a system code not at all;
// a category is edited with manage_item_catalogue organisation-wide.
// ---------------------------------------------------------------------------

async function settingsOf(client: PoolClient, orgId: string) {
  const { rows } = await client.query(
    `select backdating_window::text as backdating, transfer_ageing_threshold::text as ageing
       from public.organisations where id = $1`, [orgId]);
  return rows[0] as { backdating: string; ageing: string };
}

async function codeRow(client: PoolClient, id: string) {
  const { rows } = await client.query(`select label, is_active from public.reason_codes where id = $1`, [id]);
  return rows[0] as { label: string; is_active: boolean };
}

async function systemCode(client: PoolClient, orgId: string, code: string) {
  const { rows } = await client.query(
    `select id from public.reason_codes where org_id = $1 and code = $2 and is_system`, [orgId, code]);
  return rows[0].id as string;
}

describe('Phase 3: organisation settings', () => {
  it('configures the settings with configure_departments organisation-wide, a null keeping a setting, and audits it', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'ST1');
      const siteConfigurer = await addMember(client, s.orgId, ['configure_departments'], s.site);
      await asUser(client, siteConfigurer, async () => {
        const scoped = await expectRejection(client, `select public.configure_organisation('1 day'::interval, null)`);
        expect(codeOf(scoped)).not.toBe('42883');
        expect(codeOf(scoped)).toBe('42501');
      });
      await asUser(client, s.admin, async () => {
        await client.query(`select public.configure_organisation('1 day'::interval, null)`);
        expect(await settingsOf(client, s.orgId)).toEqual({ backdating: '1 day', ageing: '7 days' });
        await client.query(`select public.configure_organisation(null, '2 days'::interval)`);
      });
      expect(await settingsOf(client, s.orgId)).toEqual({ backdating: '1 day', ageing: '2 days' });
      const trail = await auditOf(client, s.orgId);
      expect(trail.map((e) => e.action)).toEqual(['configure_organisation', 'configure_organisation']);
      expect(trail).toContainEqual(expect.objectContaining({
        entity_table: 'organisations', actor_user_id: s.admin,
        before: { backdating_window: '72:00:00', transfer_ageing_threshold: '7 days' },
        after: { backdating_window: '1 day', transfer_ageing_threshold: '7 days' } }));
    });
  });

  it('holds the settings within bounds on every path, the owner included', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'ST2');
      await asUser(client, s.admin, async () => {
        // The bounds themselves are allowed.
        await client.query(`select public.configure_organisation('0'::interval, '1 hour'::interval)`);
        await client.query(`select public.configure_organisation('30 days'::interval, '90 days'::interval)`);
        for (const [backdating, ageing] of [
          ['31 days', null], ['-1 hour', null], [null, '30 minutes'], [null, '91 days'],
        ]) {
          const error = await expectRejection(
            client, `select public.configure_organisation($1::interval, $2::interval)`, [backdating, ageing]);
          expect(codeOf(error), `${backdating} ${ageing}`).toBe('23514');
        }
      });
      for (const sql of [
        `update public.organisations set backdating_window = '31 days' where id = $1`,
        `update public.organisations set transfer_ageing_threshold = '91 days' where id = $1`,
      ]) {
        const error = await expectRejection(client, sql, [s.orgId]);
        expect(codeOf(error), sql).toBe('23514');
      }
      expect(await settingsOf(client, s.orgId)).toEqual({ backdating: '30 days', ageing: '90 days' });
    });
  });
});

describe('Phase 3: catalogue upkeep', () => {
  it('retires a reason code so it no longer resolves for a new movement, and restores it', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RC1');
      await asUser(client, s.admin, async () => {
        const code = (await client.query(
          `select public.create_reason_code('bench_use','Used at the bench','issued_for_use',null) as id`)).rows[0].id;
        const item = await seedItem(client, 'RC1-ITEM');
        await receive(client, item, s.lab, 10);
        const issue = `select public.record_movement($1,$2,null,1,'issue','bench_use',null,null,$3)`;
        await client.query(issue, [item, s.lab, randomUUID()]);

        await client.query(`select public.set_reason_code_active($1,false)`, [code]);
        const retired = await expectRejection(client, issue, [item, s.lab, randomUUID()]);
        expect(retired.message).toMatch(/not an active reason code/);

        await client.query(`select public.set_reason_code_active($1,true)`, [code]);
        await client.query(issue, [item, s.lab, randomUUID()]);
      });
    });
  });

  it('edits a reason code with configure_departments at its place, organisation-wide for one with no place, and audits it', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RC2');
      let pharmacyCode = '';
      let labCode = '';
      let orgCode = '';
      await asUser(client, s.admin, async () => {
        const make = `select public.create_reason_code($1,$2,'discarded',$3) as id`;
        pharmacyCode = (await client.query(make, ['spill', 'Spilt', s.pharmacy])).rows[0].id;
        labCode = (await client.query(make, ['spill', 'Spilt', s.lab])).rows[0].id;
        orgCode = (await client.query(make, ['broken', 'Broken', null])).rows[0].id;
      });
      const pharmacyConfigurer = await addMember(client, s.orgId, ['configure_departments'], s.pharmacy);
      const keeper = await addMember(client, s.orgId, ['manage_locations'], s.pharmacy);
      await asUser(client, keeper, async () => {
        const wrongKey = await expectRejection(client, `select public.update_reason_code($1,'Spilled')`, [pharmacyCode]);
        expect(codeOf(wrongKey)).not.toBe('42883');
        expect(codeOf(wrongKey)).toBe('42501');
      });
      await asUser(client, pharmacyConfigurer, async () => {
        await client.query(`select public.update_reason_code($1,'Spilled')`, [pharmacyCode]);
        await client.query(`select public.set_reason_code_active($1,false)`, [pharmacyCode]);
        for (const other of [labCode, orgCode]) {
          for (const sql of [`select public.update_reason_code($1,'Mine now')`, `select public.set_reason_code_active($1,false)`]) {
            const error = await expectRejection(client, sql, [other]);
            expect(codeOf(error), sql).toBe('42501');
          }
        }
      });
      await asUser(client, s.admin, async () => {
        await client.query(`select public.update_reason_code($1,'Broken in use')`, [orgCode]);
      });
      expect(await codeRow(client, pharmacyCode)).toEqual({ label: 'Spilled', is_active: false });
      expect(await codeRow(client, labCode)).toEqual({ label: 'Spilt', is_active: true });
      expect(await codeRow(client, orgCode)).toEqual({ label: 'Broken in use', is_active: true });
      const trail = await auditOf(client, pharmacyCode);
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'update_reason_code', actor_user_id: pharmacyConfigurer,
        before: { label: 'Spilt' }, after: { label: 'Spilled' } }));
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'set_reason_code_active', before: { is_active: true }, after: { is_active: false } }));
    });
  });

  it('refuses to relabel or retire a system reason code', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'RC3');
      const used = await systemCode(client, s.orgId, 'used');
      await asUser(client, s.admin, async () => {
        for (const sql of [`select public.update_reason_code($1,'Consumed')`, `select public.set_reason_code_active($1,false)`]) {
          const error = await expectRejection(client, sql, [used]);
          expect(codeOf(error), sql).not.toBe('42883');
          expect(codeOf(error), sql).toBe('42501');
        }
      });
      expect(await codeRow(client, used)).toEqual({ label: 'Used', is_active: true });
    });
  });

  it('edits a category with manage_item_catalogue organisation-wide, and an excluded one leaves the directory', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'CT1');
      let category = '';
      let item = '';
      await asUser(client, s.admin, async () => {
        category = (await client.query(`select public.create_item_category('Consumables') as id`)).rows[0].id;
        await client.query(`select public.create_item_category('Controlled')`);
        item = await seedItem(client, 'CT1-ITEM', 'quantity', { categoryId: category });
        await receive(client, item, s.pharmacy, 5);
      });
      const directory = `select location_id from public.list_item_availability($1,null,50)`;
      await asUser(client, s.admin, async () => {
        expect((await client.query(directory, [item])).rows.map((r) => r.location_id)).toContain(s.pharmacy);
      });

      const siteCataloguer = await addMember(client, s.orgId, ['manage_item_catalogue'], s.site);
      await asUser(client, siteCataloguer, async () => {
        const scoped = await expectRejection(client, `select public.update_item_category($1,null,true)`, [category]);
        expect(codeOf(scoped)).not.toBe('42883');
        expect(codeOf(scoped)).toBe('42501');
      });
      await asUser(client, s.admin, async () => {
        await client.query(`select public.update_item_category($1,null,true)`, [category]);
        // An excluded category's item answers exactly as an absent one.
        const excluded = await expectRejection(client, directory, [item]);
        expect(codeOf(excluded)).toBe('42704');
        const taken = await expectRejection(client, `select public.update_item_category($1,'Controlled',null)`, [category]);
        expect(codeOf(taken)).toBe('23505');
        await client.query(`select public.update_item_category($1,'Clinical consumables',false)`, [category]);
        expect((await client.query(directory, [item])).rows.map((r) => r.location_id)).toContain(s.pharmacy);
      });
      const trail = await auditOf(client, category);
      expect(trail.map((e) => e.action).sort())
        .toEqual(['create_item_category', 'update_item_category', 'update_item_category']);
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'update_item_category',
        before: { name: 'Consumables', excluded_from_availability: false },
        after: { name: 'Consumables', excluded_from_availability: true } }));
    });
  });

  it('changes nothing and records nothing when settings, a code or a category are already as asked', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'NC1');
      let code = '';
      let category = '';
      await asUser(client, s.admin, async () => {
        code = (await client.query(
          `select public.create_reason_code('spill','Spilt','discarded',null) as id`)).rows[0].id;
        category = (await client.query(`select public.create_item_category('Consumables') as id`)).rows[0].id;
        await client.query(`select public.configure_organisation(null, null)`);
        await client.query(`select public.configure_organisation('72 hours'::interval, '7 days'::interval)`);
        await client.query(`select public.update_reason_code($1,'Spilt')`, [code]);
        await client.query(`select public.set_reason_code_active($1,true)`, [code]);
        await client.query(`select public.update_item_category($1,null,null)`, [category]);
        await client.query(`select public.update_item_category($1,'Consumables',false)`, [category]);
      });
      expect(await actions(client, s.orgId)).toEqual([]);
      expect(await actions(client, code)).toEqual(['create_reason_code']);
      expect(await actions(client, category)).toEqual(['create_item_category']);
    });
  });

  it("refuses another organisation's reason code or category to every catalogue function exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await adminScene(client, 'CT7V');
      let theirCode = '';
      let theirCategory = '';
      await asUser(client, victim.admin, async () => {
        theirCode = (await client.query(
          `select public.create_reason_code('spill','Spilt','discarded',null) as id`)).rows[0].id;
        theirCategory = (await client.query(`select public.create_item_category('Theirs') as id`)).rows[0].id;
      });
      const me = await adminScene(client, 'CT7A');
      await asUser(client, me.admin, async () => {
        const cases: Array<[string, string]> = [
          [`select public.update_reason_code($1,'Mine')`, theirCode],
          [`select public.set_reason_code_active($1,false)`, theirCode],
          [`select public.update_item_category($1,'Mine',true)`, theirCategory],
        ];
        for (const [sql, id] of cases) {
          const foreign = await expectRejection(client, sql, [id]);
          const absent = await expectRejection(client, sql, [randomUUID()]);
          expect(codeOf(foreign), sql).not.toBe('42883');
          expect(codeOf(foreign), sql).toBe('42704');
          expect(foreign.message, sql).toBe(absent.message);
        }
      });
      expect(await codeRow(client, theirCode)).toEqual({ label: 'Spilt', is_active: true });
      expect(await actions(client, theirCategory)).toEqual(['create_item_category']);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 4: members. Deactivation needs manage_users organisation-wide, never
// of oneself (the author, 2026-11-15), and is held to the lock-out guard under
// the admin lock. Reactivation restores the member's assignments, so it is a
// grant: the reactivator must hold every key they carry at its scope
// (assign_role's rule; the author, 2026-11-15). A member already active in
// another organisation is not reactivated, since current_org_id refuses a
// member active in two.
// ---------------------------------------------------------------------------

async function membershipOf(client: PoolClient, orgId: string, userId: string) {
  const { rows } = await client.query(
    `select id, is_active from public.memberships where org_id = $1 and user_id = $2`, [orgId, userId]);
  return rows[0] as { id: string; is_active: boolean };
}

async function assignmentsOf(client: PoolClient, userId: string) {
  const { rows } = await client.query(`select id from public.role_assignments where user_id = $1 order by id`, [userId]);
  return rows.map((r) => r.id as string);
}

describe('Phase 4: members', () => {
  it('deactivates a member with manage_users organisation-wide: their next call is refused, their assignments kept, and reactivation restores them', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'MB1');
      const keeper = await addMember(client, s.orgId, ['manage_locations'], s.pharmacy);
      const siteAdmin = await addMember(client, s.orgId, ['manage_users'], s.site);
      const before = await assignmentsOf(client, keeper);
      await asUser(client, siteAdmin, async () => {
        const scoped = await expectRejection(client, `select public.deactivate_member($1)`, [keeper]);
        expect(codeOf(scoped)).not.toBe('42883');
        expect(codeOf(scoped)).toBe('42501');
      });
      await asUser(client, s.admin, async () => {
        await client.query(`select public.deactivate_member($1)`, [keeper]);
      });
      await asUser(client, keeper, async () => {
        const refused = await expectRejection(client, `select public.create_location($1,'storage','Shelf',null)`, [s.pharmacy]);
        expect(codeOf(refused)).toBe('42501');
        const { rows } = await client.query(`select count(*)::int as n from public.locations`);
        expect(rows[0].n).toBe(0);
      });
      expect(await assignmentsOf(client, keeper)).toEqual(before);

      await asUser(client, s.admin, async () => {
        await client.query(`select public.reactivate_member($1)`, [keeper]);
      });
      await asUser(client, keeper, async () => {
        await client.query(`select public.create_location($1,'storage','Shelf',null)`, [s.pharmacy]);
      });
      const membership = await membershipOf(client, s.orgId, keeper);
      expect(membership.is_active).toBe(true);
      const trail = await auditOf(client, membership.id);
      expect(trail.map((e) => e.action).sort()).toEqual(['deactivate_member', 'reactivate_member']);
      expect(trail).toContainEqual(expect.objectContaining({
        action: 'deactivate_member', entity_table: 'memberships', actor_user_id: s.admin,
        before: { user_id: keeper, is_active: true }, after: { user_id: keeper, is_active: false } }));
    });
  });

  it('refuses to deactivate oneself, or the last organisation-wide administrator', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'MB2');
      const usersOnly = await addMember(client, s.orgId, ['manage_users'], null);
      await asUser(client, s.admin, async () => {
        const self = await expectRejection(client, `select public.deactivate_member($1)`, [s.admin]);
        expect(codeOf(self)).not.toBe('42883');
        expect(codeOf(self)).toBe('42501');
      });
      await asUser(client, usersOnly, async () => {
        // The administrator is the only organisation-wide holder of manage_roles.
        const last = await expectRejection(client, `select public.deactivate_member($1)`, [s.admin]);
        expect(codeOf(last)).toBe('55000');
      });
      await asUser(client, s.admin, async () => {
        // manage_users stays held by the administrator: allowed.
        await client.query(`select public.deactivate_member($1)`, [usersOnly]);
      });
      expect((await membershipOf(client, s.orgId, s.admin)).is_active).toBe(true);
      expect((await membershipOf(client, s.orgId, usersOnly)).is_active).toBe(false);
    });
  });

  it("reactivates a member only for a reactivator holding every key of the member's assignments at its scope", async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'MB3');
      const target = await addMember(client, s.orgId, ['adjust_stock'], s.pharmacy);
      // manage_users organisation-wide, and adjust_stock at the lab only.
      const labAdmin = await member(client, s.orgId);
      await ownerAssign(client, s.orgId, labAdmin, await ownerRole(client, s.orgId, 'Users', ['manage_users']), null);
      await ownerAssign(client, s.orgId, labAdmin, await ownerRole(client, s.orgId, 'Adjust', ['adjust_stock']), s.lab);
      // manage_users organisation-wide, and adjust_stock at the site above the pharmacy.
      const siteAdjuster = await member(client, s.orgId);
      await ownerAssign(client, s.orgId, siteAdjuster, await ownerRole(client, s.orgId, 'Users 2', ['manage_users']), null);
      await ownerAssign(client, s.orgId, siteAdjuster, await ownerRole(client, s.orgId, 'Adjust 2', ['adjust_stock']), s.site);

      await asUser(client, s.admin, async () => {
        await client.query(`select public.deactivate_member($1)`, [target]);
      });
      await asUser(client, labAdmin, async () => {
        const missing = await expectRejection(client, `select public.reactivate_member($1)`, [target]);
        expect(codeOf(missing)).not.toBe('42883');
        expect(codeOf(missing)).toBe('42501');
        expect(missing.message).toMatch(/adjust_stock/);
      });
      expect((await membershipOf(client, s.orgId, target)).is_active).toBe(false);
      await asUser(client, siteAdjuster, async () => {
        await client.query(`select public.reactivate_member($1)`, [target]);
      });
      expect((await membershipOf(client, s.orgId, target)).is_active).toBe(true);
    });
  });

  it('refuses to reactivate a member who is active in another organisation', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'MB4');
      const elsewhere = await adminScene(client, 'MB4E');
      const mover = await member(client, elsewhere.orgId);
      await client.query(`insert into public.memberships (org_id,user_id,is_active) values ($1,$2,false)`, [s.orgId, mover]);
      await asUser(client, s.admin, async () => {
        const twice = await expectRejection(client, `select public.reactivate_member($1)`, [mover]);
        expect(codeOf(twice)).not.toBe('42883');
        expect(codeOf(twice)).toBe('55000');
      });
      expect((await membershipOf(client, s.orgId, mover)).is_active).toBe(false);
    });
  });

  it('changes nothing and records nothing when a member is already as asked', async () => {
    await withRollback(async (client) => {
      const s = await adminScene(client, 'MB5');
      const user = await addMember(client, s.orgId, ['view_reports'], null);
      await asUser(client, s.admin, async () => {
        await client.query(`select public.reactivate_member($1)`, [user]);
        await client.query(`select public.deactivate_member($1)`, [user]);
        await client.query(`select public.deactivate_member($1)`, [user]);
      });
      expect(await actions(client, (await membershipOf(client, s.orgId, user)).id)).toEqual(['deactivate_member']);
    });
  });

  it("refuses another organisation's member to every member function exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await adminScene(client, 'MB6V');
      const theirs = await addMember(client, victim.orgId, ['view_reports'], null);
      const me = await adminScene(client, 'MB6A');
      await asUser(client, me.admin, async () => {
        for (const sql of [`select public.deactivate_member($1)`, `select public.reactivate_member($1)`]) {
          const foreign = await expectRejection(client, sql, [theirs]);
          const absent = await expectRejection(client, sql, [randomUUID()]);
          expect(codeOf(foreign), sql).not.toBe('42883');
          expect(codeOf(foreign), sql).toBe('42704');
          expect(foreign.message, sql).toBe(absent.message);
        }
      });
      expect((await membershipOf(client, victim.orgId, theirs)).is_active).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 4 under concurrency: two administrators deactivating each other at
// once. The admin lock makes the second wait; it then finds itself
// deactivated, or the guard refuses it. A fixed organisation, reset each run.
// ---------------------------------------------------------------------------

const MEMBERS_RACE_ORG_ID = '00000000-0000-4000-8000-00000000ad03';
const MEMBERS_RACE_A = '00000000-0000-4000-8000-00000000ad3a';
const MEMBERS_RACE_B = '00000000-0000-4000-8000-00000000ad3b';

describe('Phase 4: members under concurrency', () => {
  it('lets only one of two administrators deactivate the other at the same time', async () => {
    const setup = await pool.connect();
    try {
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Members race harness') on conflict (id) do nothing`,
        [MEMBERS_RACE_ORG_ID]);
      for (const u of [MEMBERS_RACE_A, MEMBERS_RACE_B]) {
        await setup.query(
          `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
           on conflict (org_id,user_id) do update set is_active = true`,
          [MEMBERS_RACE_ORG_ID, u]);
      }
      await setup.query(`delete from public.role_assignments where org_id = $1`, [MEMBERS_RACE_ORG_ID]);
      let role = await setup.query(`select id from public.roles where org_id = $1 and name = 'Admins'`, [MEMBERS_RACE_ORG_ID]);
      if (role.rowCount === 0) {
        role = await setup.query(
          `insert into public.roles (org_id,name,permissions)
           values ($1,'Admins',enum_range(null::public.permission_key)) returning id`,
          [MEMBERS_RACE_ORG_ID]);
      }
      for (const u of [MEMBERS_RACE_A, MEMBERS_RACE_B]) {
        await setup.query(`insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
          [MEMBERS_RACE_ORG_ID, u, role.rows[0].id]);
      }

      const outcome = await race(setup,
        [`select public.deactivate_member($1)`, [MEMBERS_RACE_B]],
        [`select public.deactivate_member($1)`, [MEMBERS_RACE_A]],
        [MEMBERS_RACE_A, MEMBERS_RACE_B]);
      expect(outcome).toMatch(/^(42501|55000) /);
      const { rows } = await setup.query(
        `select user_id from public.memberships where org_id = $1 and is_active`, [MEMBERS_RACE_ORG_ID]);
      expect(rows.map((r) => r.user_id)).toEqual([MEMBERS_RACE_A]);
    } finally {
      setup.release();
    }
  });
});

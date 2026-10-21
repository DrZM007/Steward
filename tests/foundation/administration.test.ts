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
import { codeOf, addMember, seedSite, seedPlace } from '../helpers/collaboration';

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

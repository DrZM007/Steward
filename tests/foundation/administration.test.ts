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
import { pool, withRollback, asUser } from '../helpers/db';
import { seedSite, seedPlace } from '../helpers/collaboration';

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

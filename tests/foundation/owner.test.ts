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

/**
 * The owner tier is the highest-value target in the system: one account that
 * crosses every organisation. These tests attack it from both directions —
 * can an outsider reach it, and can an organisation administrator tamper
 * with, hide, or revoke it.
 */

async function seedOrg(client: PoolClient, permissions: string[] = []) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  if (permissions.length) {
    const { rows } = await client.query(
      `insert into public.roles (org_id,name,permissions)
       values ($1,'Admin',$2::public.permission_key[]) returning id`,
      [orgId, permissions],
    );
    await client.query(
      `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
      [orgId, userId, rows[0].id],
    );
  }
  return { orgId, userId };
}

async function makeOwner(client: PoolClient) {
  const ownerId = randomUUID();
  await client.query(`insert into steward_private.platform_owners (user_id) values ($1)`, [
    ownerId,
  ]);
  return ownerId;
}

describe('owner tier — elevation', () => {
  it('refuses elevation to a non-owner', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client, ['manage_users']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select public.begin_owner_elevation($1,'looking around',30)`,
          [orgId],
        );
        expect(error.message).toMatch(/not a platform owner/i);
      });
    });
  });

  it('grants a time-boxed elevation to an owner and audits it distinctly', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, ownerId],
      );
      await asUser(client, ownerId, async () => {
        await client.query(
          `select public.begin_owner_elevation($1,'investigating a reported discrepancy',30)`,
          [orgId],
        );
        const { rows } = await client.query(
          `select steward_private.is_elevated_for($1) as ok`,
          [orgId],
        );
        expect(rows[0].ok).toBe(true);
      });
      const { rows } = await client.query(
        `select action, is_owner_action, after from public.audit_log where org_id = $1`,
        [orgId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].action).toBe('owner_elevation_granted');
      expect(rows[0].is_owner_action).toBe(true);
      expect(rows[0].after.reason).toBe('investigating a reported discrepancy');
    });
  });

  it('requires a reason', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await asUser(client, ownerId, async () => {
        const error = await expectRejection(
          client,
          `select public.begin_owner_elevation($1,'   ',30)`,
          [orgId],
        );
        expect(error.message).toMatch(/reason is required/i);
      });
    });
  });

  it('bounds the elevation duration', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await asUser(client, ownerId, async () => {
        const tooLong = await expectRejection(
          client,
          `select public.begin_owner_elevation($1,'support',10000)`,
          [orgId],
        );
        expect(tooLong.message).toMatch(/between 1 and 480 minutes/i);
      });
    });
  });

  it('treats an expired elevation as inactive', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await client.query(
        `insert into public.owner_elevations
           (org_id, owner_user_id, reason, granted_at, expires_at)
         values ($1,$2,'old', now() - interval '2 hours', now() - interval '1 hour')`,
        [orgId, ownerId],
      );
      await asUser(client, ownerId, async () => {
        const { rows } = await client.query(
          `select steward_private.is_elevated_for($1) as ok`,
          [orgId],
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('does not elevate an owner for a different organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedOrg(client);
      const b = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await client.query(
        `insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
         values ($1,$2,'support', now() + interval '1 hour')`,
        [a.orgId, ownerId],
      );
      await asUser(client, ownerId, async () => {
        const { rows } = await client.query(
          `select steward_private.is_elevated_for($1) as ok`,
          [b.orgId],
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('refuses elevation from a member of the target organisation who is not an owner', async () => {
    await withRollback(async (client) => {
      // The cross-scope rejection test the structural gate requires for
      // every security definer function taking an identifier. Passing a
      // valid org_id must not be enough on its own.
      const a = await seedOrg(client, ['manage_users']);
      const b = await seedOrg(client);
      await asUser(client, a.userId, async () => {
        const own = await expectRejection(
          client,
          `select public.begin_owner_elevation($1,'reaching my own org',30)`,
          [a.orgId],
        );
        expect(own.message).toMatch(/not a platform owner/i);

        const foreign = await expectRejection(
          client,
          `select public.begin_owner_elevation($1,'reaching another org',30)`,
          [b.orgId],
        );
        expect(foreign.message).toMatch(/not a platform owner/i);
      });
    });
  });

  it('refuses elevation into an organisation that does not exist', async () => {
    await withRollback(async (client) => {
      const ownerId = await makeOwner(client);
      await asUser(client, ownerId, async () => {
        const error = await expectRejection(
          client,
          `select public.begin_owner_elevation($1,'support',30)`,
          [randomUUID()],
        );
        expect(error.message).toMatch(/organisation not found/i);
      });
    });
  });
});

describe('owner tier — tamper resistance', () => {
  it('hides the platform owners table from authenticated users', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select
          has_table_privilege('authenticated','steward_private.platform_owners','select') as sel,
          has_table_privilege('authenticated','steward_private.platform_owners','insert') as ins,
          has_table_privilege('anon','steward_private.platform_owners','select') as anon_sel
      `);
      expect(rows[0].sel).toBe(false);
      expect(rows[0].ins).toBe(false);
      expect(rows[0].anon_sel).toBe(false);
    });
  });

  it('stops an organisation administrator granting themselves owner status', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client, ['manage_users', 'manage_roles']);
      await asUser(client, userId, async () => {
        // Anything an organisation administrator can edit they can also
        // grant. The owner tier must be unreachable from inside a tenant.
        const error = await expectRejection(
          client,
          `insert into steward_private.platform_owners (user_id) values ($1)`,
          [userId],
        );
        expect(error.message).toMatch(/permission denied/i);
      });
    });
  });

  it('stops an organisation administrator revoking owner status', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client, ['manage_users', 'manage_roles']);
      const ownerId = await makeOwner(client);
      await asUser(client, userId, async () => {
        // Maintenance access a customer can revoke is not maintenance access.
        const error = await expectRejection(
          client,
          `delete from steward_private.platform_owners where user_id = $1`,
          [ownerId],
        );
        expect(error.message).toMatch(/permission denied/i);
      });
    });
  });

  it('lets an organisation see every elevation raised against it', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await client.query(
        `insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
         values ($1,$2,'support call 4821', now() + interval '1 hour')`,
        [orgId, ownerId],
      );
      await asUser(client, userId, async () => {
        // Visibility is what makes break-glass meaningful. An ordinary
        // member sees it — this is not gated behind an admin permission.
        const { rows } = await client.query(`select reason from public.owner_elevations`);
        expect(rows).toHaveLength(1);
        expect(rows[0].reason).toBe('support call 4821');
      });
    });
  });

  it('does not show one organisation the elevations raised against another', async () => {
    await withRollback(async (client) => {
      const a = await seedOrg(client);
      const b = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await client.query(
        `insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
         values ($1,$2,'private', now() + interval '1 hour')`,
        [b.orgId, ownerId],
      );
      await asUser(client, a.userId, async () => {
        const { rows } = await client.query(`select id from public.owner_elevations`);
        expect(rows).toHaveLength(0);
      });
    });
  });

  it('refuses a directly inserted elevation from an authenticated user', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client, ['manage_users']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
           values ($1,$2,'self-granted', now() + interval '1 hour')`,
          [orgId, userId],
        );
        expect(error.message).toMatch(/permission denied|violates row-level security/i);
      });
    });
  });

  it('records owner actions in the audit log as owner actions', async () => {
    await withRollback(async (client) => {
      const { orgId } = await seedOrg(client);
      const ownerId = await makeOwner(client);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, ownerId],
      );
      await asDefinerFor(client, ownerId, async () => {
        // is_owner_action was a stub returning false until this task. An
        // owner's ordinary writes must now be flagged, not just elevations.
        await client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]);
      });
      const { rows } = await client.query(
        `select is_owner_action from public.audit_log
         where org_id = $1 and action = 'create'`,
        [orgId],
      );
      expect(rows[0].is_owner_action).toBe(true);
    });
  });

  it('does not flag an ordinary member action as an owner action', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client);
      await asDefinerFor(client, userId, async () => {
        await client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]);
      });
      const { rows } = await client.query(
        `select is_owner_action from public.audit_log where org_id = $1`,
        [orgId],
      );
      expect(rows[0].is_owner_action).toBe(false);
    });
  });

  it('forces RLS on both owner tables', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname, c.relrowsecurity, c.relforcerowsecurity
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where (n.nspname = 'steward_private' and c.relname = 'platform_owners')
           or (n.nspname = 'public' and c.relname = 'owner_elevations')
        order by c.relname
      `);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    });
  });
});

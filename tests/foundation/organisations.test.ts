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
import { pool, withRollback, asUser, asAnon, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

/** Creates an organisation with one active member. */
async function seedOrg(client: PoolClient) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id, name) values ($1, $2)`, [
    orgId,
    'Test Org',
  ]);
  await client.query(
    `insert into public.memberships (org_id, user_id, is_active) values ($1, $2, true)`,
    [orgId, userId],
  );
  return { orgId, userId };
}

describe('organisations', () => {
  it('lets a member read their own organisation', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select id from public.organisations');
        expect(rows.map((r) => r.id)).toEqual([orgId]);
      });
    });
  });

  it('hides other organisations from a member', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client);
      const other = await seedOrg(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select id from public.organisations');
        expect(rows.map((r) => r.id)).not.toContain(other.orgId);
      });
    });
  });

  it('shows nothing to an unauthenticated caller', async () => {
    await withRollback(async (client) => {
      await seedOrg(client);
      await asAnon(client, async () => {
        // anon holds no privileges on public at all, so this is a hard
        // permission error rather than an empty result.
        const error = await expectRejection(
          client,
          'select id from public.organisations',
        );
        expect(error?.message).toMatch(/permission denied/i);
      });
    });
  });

  it('excludes deactivated members', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client);
      await client.query(
        `update public.memberships set is_active = false where user_id = $1`,
        [userId],
      );
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select id from public.organisations');
        expect(rows).toHaveLength(0);
      });
    });
  });

  it('resolves current_org_id for a member and null for a stranger', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          'select steward_private.current_org_id() as id',
        );
        expect(rows[0].id).toBe(orgId);
      });
      await asUser(client, randomUUID(), async () => {
        const { rows } = await client.query(
          'select steward_private.current_org_id() as id',
        );
        expect(rows[0].id).toBeNull();
      });
    });
  });

  it('lets a member read only their own membership rows', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client);
      const other = await seedOrg(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select org_id from public.memberships');
        expect(rows.map((r) => r.org_id)).not.toContain(other.orgId);
      });
    });
  });

  it('refuses direct writes from an authenticated user', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client);
      await asUser(client, userId, async () => {
        // There are no INSERT policies and no INSERT grants: all writes go
        // through security definer functions. Both doors are shut.
        const error = await expectRejection(
          client,
          `insert into public.organisations (name) values ('Rogue')`,
        );
        expect(error?.message).toMatch(/permission denied|violates row-level security/i);
      });
    });
  });

  it('forces RLS on both tables so the owner is not exempt', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select relname, relrowsecurity, relforcerowsecurity
        from pg_class
        where relname in ('organisations','memberships')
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

  it('answers alike for a foreign organisation and one that does not exist', async () => {
    // Task 7 (W4). is_member_of is a predicate about the CALLER. Asked about
    // another organisation it must answer exactly as for one that does not
    // exist, or it is an existence oracle over organisations.
    await withRollback(async (client) => {
      const mine = randomUUID();
      const theirs = randomUUID();
      const userId = randomUUID();
      await client.query(
        `insert into public.organisations (id,name) values ($1,'Mine'),($2,'Theirs')`,
        [mine, theirs],
      );
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [mine, userId],
      );
      await asUser(client, userId, async () => {
        const ask = async (org: string) =>
          (await client.query(`select steward_private.is_member_of($1) as m`, [org])).rows[0].m;
        expect(await ask(mine)).toBe(true); // positive control
        expect(await ask(theirs)).toBe(false);
        expect(await ask(randomUUID())).toBe(false);
      });
    });
  });
});

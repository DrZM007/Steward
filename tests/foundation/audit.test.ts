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
import { pool, withRollback, asUser, asAnon, asOwner, asDefinerFor, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

/**
 * The audit log is the record an inspector relies on. These tests attack it
 * rather than merely exercise it: the questions are "can this be forged,
 * erased, or read by the wrong person", not "does it store a row".
 */

async function seedMember(client: PoolClient, permissions: string[] = []) {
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
       values ($1,'Seeded',$2::public.permission_key[]) returning id`,
      [orgId, permissions],
    );
    await client.query(
      `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
      [orgId, userId, rows[0].id],
    );
  }
  return { orgId, userId };
}

describe('audit log — recording', () => {
  it('records an entry attributed to the acting user', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      const entityId = randomUUID();
      await asDefinerFor(client, userId, async () => {
        await client.query(
          `select steward_private.write_audit('create','locations',$1,null,'{"n":1}'::jsonb)`,
          [entityId],
        );
      });
      const { rows } = await client.query(
        `select actor_user_id, action, entity_table, entity_id, org_id, module, is_owner_action
         from public.audit_log where org_id = $1`,
        [orgId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].actor_user_id).toBe(userId);
      expect(rows[0].action).toBe('create');
      expect(rows[0].entity_table).toBe('locations');
      expect(rows[0].entity_id).toBe(entityId);
      expect(rows[0].module).toBeNull(); // core event
      expect(rows[0].is_owner_action).toBe(false);
    });
  });

  it('accepts a module name so module events share the central log', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asDefinerFor(client, userId, async () => {
        await client.query(
          `select steward_private.write_audit(
             'excursion_recorded','cold_chain_readings',$1,null,null,'cold_chain')`,
          [randomUUID()],
        );
      });
      const { rows } = await client.query(
        `select module, entity_table from public.audit_log where org_id = $1`,
        [orgId],
      );
      expect(rows[0].module).toBe('cold_chain');
      // entity_table is text, not an enum, precisely so a module can name
      // its own tables without a core migration.
      expect(rows[0].entity_table).toBe('cold_chain_readings');
    });
  });

  it('stamps occurred_at server-side rather than trusting the caller', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asDefinerFor(client, userId, async () => {
        await client.query(
          `select steward_private.write_audit('create','locations',$1)`,
          [randomUUID()],
        );
      });
      const { rows } = await client.query(
        `select occurred_at, now() - occurred_at as age from public.audit_log where org_id = $1`,
        [orgId],
      );
      expect(rows[0].occurred_at).toBeTruthy();
      // Within a few seconds of now: the caller cannot backdate an audit row.
      expect(Number(rows[0].age.seconds ?? 0)).toBeLessThan(10);
    });
  });

  it('refuses to record an action outside any organisation', async () => {
    await withRollback(async (client) => {
      await asDefinerFor(client, randomUUID(), async () => {
        const error = await expectRejection(
          client,
          `select steward_private.write_audit('create','locations',$1)`,
          [randomUUID()],
        );
        expect(error.message).toMatch(/outside an organisation/i);
      });
    });
  });
});

describe('audit log — tamper resistance', () => {
  it('rejects an update even as the table owner', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asDefinerFor(client, userId, async () => {
        await client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]);
      });
      // Still connected as postgres, the table owner. Revoking privileges
      // would not stop this; only a trigger does.
      const error = await expectRejection(
        client,
        `update public.audit_log set action = 'tampered' where org_id = $1`,
        [orgId],
      );
      expect(error.message).toMatch(/append-only/i);
    });
  });

  it('rejects a delete even as the table owner', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asDefinerFor(client, userId, async () => {
        await client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]);
      });
      const error = await expectRejection(
        client,
        `delete from public.audit_log where org_id = $1`,
        [orgId],
      );
      expect(error.message).toMatch(/append-only/i);
    });
  });

  it('rejects TRUNCATE, which a row-level trigger would not catch', async () => {
    await withRollback(async (client) => {
      // TRUNCATE does not fire row-level DELETE triggers. Without a statement
      // level trigger the entire audit trail could be erased in one statement
      // while every row-level protection appeared to be in place.
      const error = await expectRejection(client, `truncate table public.audit_log`);
      expect(error.message).toMatch(/append-only/i);
    });
  });

  it('cannot be forged: actor_user_id is derived, never supplied', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedMember(client);
      const victim = randomUUID();
      await asUser(client, userId, async () => {
        // There is no parameter through which to attribute an action to
        // someone else. Confirm the signature offers none.
        const { rows } = await client.query(`
          select pg_get_function_arguments(p.oid) as args
          from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'steward_private' and p.proname = 'write_audit'
        `);
        expect(rows[0].args).not.toMatch(/actor|user_id|performed_by/i);
      });
      expect(victim).toBeTruthy();
    });
  });

  it('grants no insert, update or delete on the table to any client role', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select grantee, privilege_type
        from information_schema.role_table_grants
        where table_name = 'audit_log'
          and grantee in ('anon','authenticated')
          and privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE')
      `);
      expect(rows).toEqual([]);
    });
  });

  it('refuses a direct insert from an authenticated user', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asUser(client, userId, async () => {
        // Writing straight to the table would allow a forged actor.
        const error = await expectRejection(
          client,
          `insert into public.audit_log (org_id, actor_user_id, action, entity_table)
           values ($1, $2, 'forged', 'locations')`,
          [orgId, randomUUID()],
        );
        expect(error.message).toMatch(/permission denied|violates row-level security/i);
      });
    });
  });

  it('keeps write_audit away from every client role', async () => {
    // Task 8 (W1, 2026-10-14). write_audit was client-callable, so any member
    // could write audit entries in their own name with any action, table,
    // before and after values and module, mimicking system events. Every
    // legitimate caller is a security definer function running as the owner,
    // modules included, so no client role needs it.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname = 'write_audit'`);
      expect(rows).toEqual([{ authed: false, anon: false }]);
      const { orgId, userId } = await seedMember(client);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select steward_private.write_audit('record_movement','stock_movements',$1,
             null,'{"quantity":999}'::jsonb,'cold_chain')`,
          [randomUUID()],
        );
        expect((error as Error & { code?: string }).code).toBe('42501');
      });
      // Positive control: its real callers still write, attributed to the member.
      await asDefinerFor(client, userId, () =>
        client.query(`select steward_private.write_audit('create','locations',$1)`, [randomUUID()]),
      );
      const written = await client.query(
        `select actor_user_id from public.audit_log where org_id = $1`, [orgId]);
      expect(written.rows).toEqual([{ actor_user_id: userId }]);
    });
  });
});

describe('audit log — visibility', () => {
  it('does not let a member read another organisation entries', async () => {
    await withRollback(async (client) => {
      const a = await seedMember(client, ['export_audit_log']);
      const b = await seedMember(client, ['export_audit_log']);
      await asDefinerFor(client, b.userId, async () => {
        await client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]);
      });
      await asUser(client, a.userId, async () => {
        // Reads through the list function: 20260907120000 revoked the direct
        // SELECT, so this is now the only client path to the log, and it is
        // the path whose scoping must be proven.
        const { rows } = await client.query(
          `select id from public.list_audit_log(p_limit => 200)`,
        );
        const foreign = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select id from public.audit_log where org_id = $1`,
            [b.orgId],
          );
          return r.map((x) => x.id as string);
        });
        expect(foreign.length).toBeGreaterThan(0);
        expect(rows.some((r) => foreign.includes(r.id as string))).toBe(false);
      });
    });
  });

  it('hides the log from a member lacking export_audit_log', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedMember(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        await asDefinerFor(client, userId, () => client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]));
        // The member generated the entry but may not read the log. The
        // refusal now comes from list_audit_log's own export_audit_log check:
        // its RLS policy cannot fire on a security definer path, because
        // BYPASSRLS beats FORCE ROW LEVEL SECURITY.
        const error = await expectRejection(
          client,
          `select id from public.list_audit_log()`,
        );
        expect(error.message).toMatch(/export_audit_log/i);
      });
    });
  });

  it('shows the log to a member holding export_audit_log', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedMember(client, ['export_audit_log']);
      await asUser(client, userId, async () => {
        await asDefinerFor(client, userId, () => client.query(`select steward_private.write_audit('create','locations',$1)`, [
          randomUUID(),
        ]));
        const { rows } = await client.query(
          `select id from public.list_audit_log(p_limit => 200)`,
        );
        expect(rows).toHaveLength(1);
      });
    });
  });

  it('refuses the log to an unauthenticated caller', async () => {
    await withRollback(async (client) => {
      await asAnon(client, async () => {
        // Both doors: the table is not readable, and neither is the function
        // that replaced it. The second half matters because every new function
        // is granted to PUBLIC by default, which is how all five D2 functions
        // first shipped.
        const table = await expectRejection(client, `select id from public.audit_log`);
        expect(table.message).toMatch(/permission denied/i);
        const fn = await expectRejection(client, `select id from public.list_audit_log()`);
        expect(fn.message).toMatch(/permission denied/i);
      });
    });
  });

  it('keeps the audit_log policy organisation-wide, should a client SELECT grant ever be added', async () => {
    // The null-scope barrier (2026-11-24). The policy asked
    // has_permission('export_audit_log') with no location, "held at ANY
    // scope", so a holder scoped to one site would read the whole
    // organisation's log. Dormant: authenticated has no SELECT on the table,
    // and list_audit_log has required the key organisation-wide since Task 8
    // A5. The grant is simulated here, inside the rolled-back transaction, to
    // show the policy itself now refuses, not only the missing grant.
    await withRollback(async (client) => {
      const { orgId, userId: wide } = await seedMember(client, ['export_audit_log']);
      const siteId = randomUUID();
      await client.query(
        `insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
         values ($1, $2, null, 'site', 'Site', steward_private.uuid_to_label($1)::ltree, 'UTC')`,
        [siteId, orgId],
      );
      const scoped = randomUUID();
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, scoped],
      );
      const { rows: role } = await client.query(
        `insert into public.roles (org_id,name,permissions)
         values ($1,'Site auditor',array['export_audit_log']::public.permission_key[]) returning id`,
        [orgId],
      );
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
         values ($1,$2,$3,$4)`,
        [orgId, scoped, role[0].id, siteId],
      );
      await asDefinerFor(client, wide, () =>
        client.query(`select steward_private.write_audit('create','locations',$1)`, [randomUUID()]),
      );

      await client.query(`grant select on public.audit_log to authenticated`);
      const seen = async (userId: string) =>
        asUser(client, userId, async () =>
          (await client.query(`select count(*)::int as n from public.audit_log`)).rows[0].n as number,
        );
      // Positive control: the simulated grant and the policy do admit someone.
      expect(await seen(wide)).toBe(1);
      expect(await seen(scoped)).toBe(0);
    });
  });

  it('forces RLS so the owner is not exempt by policy', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select relrowsecurity, relforcerowsecurity
        from pg_class
        where relname = 'audit_log' and relnamespace = 'public'::regnamespace
      `);
      expect(rows[0].relrowsecurity).toBe(true);
      expect(rows[0].relforcerowsecurity).toBe(true);
    });
  });
});

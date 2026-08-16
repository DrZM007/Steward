/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

/**
 * These assertions are the ground the whole design stands on. They were first
 * run against steward-dev on 2026-08-03; results and the one refuted
 * assumption are recorded in
 * docs/superpowers/specs/2026-08-03-platform-verification-findings.md
 *
 * They exist as standing tests so a future platform change is caught rather
 * than silently assumed away.
 */
describe('platform assumptions', () => {
  it('runs Postgres 15 or later, so NULLS NOT DISTINCT is available', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query('show server_version_num');
      expect(Number(rows[0].server_version_num)).toBeGreaterThanOrEqual(150000);
    });
  });

  it('rejects a duplicate under NULLS NOT DISTINCT', async () => {
    await withRollback(async (client) => {
      // The stock holdings table depends on this. Batch and serial are null
      // for quantity-tracked items, so without it the constraint never fires
      // for the highest-volume stock in the building.
      await client.query(`
        create temp table nn_probe (a int, b int, unique nulls not distinct (a, b))
        on commit drop
      `);
      await client.query('insert into nn_probe values (1, null)');
      await expect(
        client.query('insert into nn_probe values (1, null)'),
      ).rejects.toThrow(/duplicate key/);
    });
  });

  it('accepts the same duplicate under a plain UNIQUE — the trap being avoided', async () => {
    await withRollback(async (client) => {
      await client.query(`
        create temp table plain_probe (a int, b int, unique (a, b)) on commit drop
      `);
      await client.query('insert into plain_probe values (1, null)');
      // No rejection: nulls are distinct by default.
      await client.query('insert into plain_probe values (1, null)');
      const { rows } = await client.query('select count(*)::int as n from plain_probe');
      expect(rows[0].n).toBe(2);
    });
  });

  it('has the anon, authenticated and service_role roles policies depend on', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select rolname from pg_roles
         where rolname in ('anon','authenticated','service_role')
         order by rolname`,
      );
      expect(rows.map((r) => r.rolname)).toEqual([
        'anon',
        'authenticated',
        'service_role',
      ]);
    });
  });

  it('connects as a role that can seed data despite forced RLS', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select rolbypassrls, rolsuper from pg_roles where rolname = current_user`,
      );
      // Every later test seeds rows with direct inserts. Tables have FORCE
      // ROW LEVEL SECURITY and deliberately carry no INSERT policies — all
      // writes go through security definer functions — so direct seeding
      // only works if the connecting role bypasses RLS.
      //
      // If this fails, change the seeding strategy: add a security definer
      // steward_private.seed_* function owned by a role that does bypass RLS
      // and call it from the helpers. Do NOT add INSERT policies to make
      // seeding work; that would weaken production to satisfy tests.
      expect(rows[0].rolbypassrls || rows[0].rolsuper).toBe(true);
    });
  });

  it('can enable and force RLS', async () => {
    await withRollback(async (client) => {
      await client.query('create temp table force_probe (id int) on commit drop');
      await client.query('alter table force_probe enable row level security');
      await client.query('alter table force_probe force row level security');
      const { rows } = await client.query(`
        select relrowsecurity, relforcerowsecurity
        from pg_class where oid = 'force_probe'::regclass
      `);
      expect(rows[0].relrowsecurity).toBe(true);
      expect(rows[0].relforcerowsecurity).toBe(true);
    });
  });

  it('confirms BYPASSRLS defeats FORCE RLS, so functions are not backstopped', async () => {
    await withRollback(async (client) => {
      await client.query('create temp table bypass_probe (id int) on commit drop');
      await client.query('insert into bypass_probe values (1)');
      await client.query('alter table bypass_probe enable row level security');
      await client.query('alter table bypass_probe force row level security');

      // RLS is on, forced, and there are NO policies. A role subject to RLS
      // would see nothing. postgres carries BYPASSRLS, which takes precedence
      // over FORCE, so the row is still returned.
      //
      // Asserted rather than merely observed because the security model
      // depends on knowing it: security definer functions run as postgres and
      // therefore bypass RLS. Their own permission checks are the ONLY gate
      // on that path, with no second net.
      //
      // If this ever returns 0 the platform has changed in a way that would
      // permit genuine layering — a welcome change, but one to adopt
      // deliberately rather than drift into.
      const { rows } = await client.query('select count(*)::int as n from bypass_probe');
      expect(rows[0].n).toBe(1);
    });
  });

  it('exposes auth.uid() from the injected JWT claim', async () => {
    await withRollback(async (client) => {
      // The mechanism every RLS test relies on to impersonate a user.
      const userId = '00000000-0000-0000-0000-000000000001';
      await client.query('set local role authenticated');
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: userId, role: 'authenticated' }),
      ]);
      const { rows } = await client.query('select auth.uid()::text as uid');
      expect(rows[0].uid).toBe(userId);
      await client.query('set local role postgres');
    });
  });

  it('can create the ltree extension used by the location hierarchy', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select 1 from pg_available_extensions where name = 'ltree'`,
      );
      expect(rows).toHaveLength(1);
    });
  });
});

/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool, withRollback } from '../helpers/db';

const ROOT = join(import.meta.dirname, '..', '..');

afterAll(async () => {
  await pool.end();
});

/**
 * Structural gates asserted across EVERY object, not just the ones a given
 * task created. Pulled forward from Task 6 of the foundation plan after the
 * 2026-08-07 implementation review: tasks 2 and 3 shipped a live defect in
 * the gap between the control being written and the proof being written.
 *
 * A failure here names a specific object violating a design invariant. Fix
 * the object, never the test.
 */
/**
 * Tables deliberately unreadable by any client role, each mapped to the list
 * function that replaces the direct read.
 *
 * Module-scoped so the two gates below cannot diverge. They are complements —
 * one permits a table to be unreadable, the other keeps it that way — and if
 * a fourth table were added to one list and not the other, the second gate
 * would silently stop covering it. That is the shape of the schema blind spot
 * that let a cross-tenant leak through on 2026-08-20.
 */
const FUNCTION_READ_ONLY: Record<string, string> = {
  // Unbounded growth: every row is history that only accumulates, so a direct
  // SELECT is an unbounded read of a tenant's whole past.
  stock_movements: 'list_stock_movements',
  stock_holdings: 'list_stock_holdings',
  audit_log: 'list_audit_log',
  // Task 6 (20261013120000): the transfer state machine and its evidence. Both
  // grow with every transfer, so they were born function-read-only.
  transfers: 'list_transfers',
  transfer_discrepancies: 'list_transfer_discrepancies',
  // Collaboration Part B (20261016120000): one row per recipient per event, so
  // it grows without bound and was born function-read-only.
  notifications: 'list_notifications',
  // Collaboration Part C (20261016130000): requests accumulate with every
  // raise and are never deleted.
  requests: 'list_requests',
};

describe('structural invariants', () => {
  it('grants execute to neither anon nor public on any routine', async () => {
    // Since Task 7 (2026-10-13) every catalogue gate here proves it can fail:
    // one query text serves the gate, a coverage floor (a filter matching
    // nothing would otherwise pass) and a negative control (a deliberately
    // violating object, created inside the rolled-back transaction, which the
    // same query must flag).
    const ROUTINES = `
      select n.nspname || '.' || p.proname as fn,
             (has_function_privilege('anon', p.oid, 'execute')
               or has_function_privilege('public', p.oid, 'execute')) as open
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','steward_private')
        -- Exclude functions owned by an extension. ltree and pgcrypto
        -- install dozens of pure helper functions into public that are
        -- executable by PUBLIC by design; they hold no data and are not
        -- ours to lock down.
        and not exists (
          select 1 from pg_depend d
          where d.objid = p.oid and d.deptype = 'e'
        )
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(ROUTINES);
      expect(rows.length).toBeGreaterThanOrEqual(50); // 61 on 2026-10-13
      expect(rows.filter((r) => r.open).map((r) => r.fn)).toEqual([]);

      // Negative control: a new function is executable by PUBLIC by default.
      await client.query(`create function public.t7_open_probe() returns int language sql as 'select 1'`);
      const { rows: caught } = await client.query(ROUTINES);
      expect(caught.filter((r) => r.open).map((r) => r.fn)).toEqual(['public.t7_open_probe']);
    });
  });

  it('grants authenticated execute on every client function', async () => {
    // D8 (2026-10-06). The complement of the gate above: anonymous callers
    // reach nothing, and signed-in callers reach every function written for
    // them. Each migration grants only what it creates, so a forgotten grant
    // would otherwise surface as a client call failing in use, not as a
    // failing build. This is the risk the repeated grant ceremony in the
    // early migrations was guarding against, ineffectively.
    //
    // A client function is any function in public that an extension does not
    // own and that is not a trigger or event trigger (rls_auto_enable is
    // Supabase's automatic-RLS event trigger; no client calls it).
    // steward_private is deliberately out of scope: its client-executable
    // helpers were argued one by one in the 2026-08-20 review, and the Data
    // API does not expose that schema.
    //
    // ONE query text serves the gate, the coverage check and the negative
    // control, so the control cannot drift from the thing it controls.
    const CLIENT_FUNCTIONS = `
      select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as fn,
             has_function_privilege('authenticated', p.oid, 'execute') as can_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.prokind = 'f'
        and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
        and not exists (
          select 1 from pg_depend d
          where d.objid = p.oid and d.deptype = 'e'
        )
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(CLIENT_FUNCTIONS);
      // Coverage: a filter that matched nothing would pass vacuously. There
      // were 23 client functions on 2026-10-06.
      expect(rows.length).toBeGreaterThanOrEqual(20);
      expect(rows.filter((r) => !r.can_execute).map((r) => r.fn)).toEqual([]);

      // Negative control: a client function shipped without its grant must be
      // flagged by the very same query.
      await client.query(`
        create function public.d8_ungranted_probe() returns integer
        language sql stable set search_path = '' as 'select 1'
      `);
      await client.query(
        'revoke execute on function public.d8_ungranted_probe() from public, anon, authenticated',
      );
      const { rows: caught } = await client.query(CLIENT_FUNCTIONS);
      expect(caught.filter((r) => !r.can_execute).map((r) => r.fn)).toEqual(['d8_ungranted_probe()']);
    });
  });

  it('grants client roles nothing beyond SELECT on any table', async () => {
    // RLS does NOT apply to TRUNCATE. On 2026-08-16 `authenticated` held
    // TRUNCATE, TRIGGER and REFERENCES on every table from Supabase's
    // platform defaults, and an ordinary user could destroy locations and
    // roles across every organisation. Privileges were the only possible
    // control and they were wrong.
    //
    // TRIGGER would also let a user attach chosen code to a table, and
    // REFERENCES lets foreign keys reveal the existence of unreadable rows.
    //
    // Spans steward_private since Task 7 (W6): its one table, platform_owners,
    // is correct today, but a gate looking at public alone would not notice.
    //
    // Asks has_table_privilege rather than reading role_table_grants, since
    // Task 7: that view lists only DIRECT grants and spells PUBLIC in capitals,
    // so a grant to PUBLIC, which every client role inherits, was invisible to
    // a filter on 'anon' and 'authenticated'.
    const CLIENT_TABLE_GRANTS = `
      select n.nspname || '.' || c.relname || ' / ' || r.role || ' / ' || p.priv as grant_found,
             p.priv as privilege_type
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join (values ('anon'), ('authenticated')) as r(role)
      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                         ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as p(priv)
      where n.nspname in ('public','steward_private')
        and c.relkind = 'r'
        and has_table_privilege(r.role, c.oid, p.priv)
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(CLIENT_TABLE_GRANTS);
      // Coverage: the reference tables grant authenticated SELECT (15 on
      // 2026-10-13), so a query that saw no grants at all would be blind.
      expect(rows.filter((r) => r.privilege_type === 'SELECT').length).toBeGreaterThanOrEqual(10);
      expect(rows.filter((r) => r.privilege_type !== 'SELECT').map((r) => r.grant_found)).toEqual([]);

      // Negative control: INSERT granted to a client role.
      await client.query(`create table public.t7_grant_probe (org_id uuid not null)`);
      await client.query(`grant insert on public.t7_grant_probe to authenticated`);
      const { rows: caught } = await client.query(CLIENT_TABLE_GRANTS);
      expect(caught.filter((r) => r.privilege_type !== 'SELECT').map((r) => r.grant_found)).toEqual([
        'public.t7_grant_probe / authenticated / INSERT',
      ]);
    });
  });

  it('validates the resource before evaluating the grant, in every function', async () => {
    // THE ORDERING RULE, now enforced rather than merely written down.
    //
    // "A permission check that takes a resource identifier must validate the
    // resource before it evaluates the grant" has been documented since the
    // 2026-08-17 cross-tenant fix, restated in two plans, and BROKEN FOUR
    // SEPARATE TIMES since: create_location (2026-08-17), create_reason_code
    // (20260820191500), update_item (20260820241000), and the ordering inside
    // create_item that only came right on the third attempt.
    //
    // A convention written four times and broken four times is not a
    // convention. This gate converts it into a build failure.
    //
    // It is a TEXT HEURISTIC and says so plainly: it reads each function body
    // from pg_get_functiondef and asserts that where a has_permission call is
    // HANDED A RESOURCE, an org-scoped existence check appears before it. It
    // cannot understand control flow, so it will not catch every ordering
    // mistake — but it catches the exact shape that has recurred, which beats
    // a perfect check nobody writes.
    //
    // Only a has_permission carrying a real resource argument counts. A null
    // second argument once meant "held at ANY scope" (never "organisation-wide",
    // which is what eleven callers took it for); since 2026-11-24 has_permission
    // refuses it outright and the gate below forbids writing one, so there is
    // no resource to order and nothing for this gate to examine there.
    //
    // TWO CONTROLS, because this gate was BROKEN AND PASSING when first
    // written. The original pattern contained `{0,400?}` — a malformed
    // quantifier — so the regex never matched, resourceAt was always -1, and
    // the gate could not fire. It reported success over ground it never
    // examined: precisely the failure that let the site_timezone waiver hide a
    // live cross-tenant leak. A gate must prove it can FAIL before its passing
    // means anything, so both controls below run every time.
    await withRollback(async (client) => {
      // Positive control: an ordering violation the gate must catch.
      await client.query(`
        create function pg_temp._ordering_probe_bad(p_location_id uuid) returns void
        language plpgsql security definer set search_path = '' as $fn$
        declare v_org_id uuid; begin
          v_org_id := steward_private.current_org_id();
          if not steward_private.has_permission('manage_locations', p_location_id) then
            raise exception 'not permitted'; end if;
          if not exists (select 1 from public.locations l
                         where l.id = p_location_id and l.org_id = v_org_id) then
            raise exception 'not found'; end if;
        end; $fn$;
      `);
      // Negative control: the same function, correctly ordered.
      await client.query(`
        create function pg_temp._ordering_probe_good(p_location_id uuid) returns void
        language plpgsql security definer set search_path = '' as $fn$
        declare v_org_id uuid; begin
          v_org_id := steward_private.current_org_id();
          if not exists (select 1 from public.locations l
                         where l.id = p_location_id and l.org_id = v_org_id) then
            raise exception 'not found'; end if;
          if not steward_private.has_permission('manage_locations', p_location_id) then
            raise exception 'not permitted'; end if;
        end; $fn$;
      `);
      // Task 7 (W2) controls. A violation whose key is a VARIABLE, the shape of
      // every call in the functions that move stock, which the literal-only
      // pattern could not see.
      await client.query(`
        create function pg_temp._ordering_probe_bad_var(p_location_id uuid) returns void
        language plpgsql security definer set search_path = '' as $fn$
        declare v_org_id uuid; v_key public.permission_key := 'issue_stock'; begin
          v_org_id := steward_private.current_org_id();
          if not steward_private.has_permission(v_key, p_location_id) then
            raise exception 'not permitted'; end if;
          if not exists (select 1 from public.locations l
                         where l.id = p_location_id and l.org_id = v_org_id) then
            raise exception 'not found'; end if;
        end; $fn$;
      `);
      // And a resource handed to the grant with no resource check at all, which
      // the gate previously let through: it only compared positions when it
      // found a check.
      await client.query(`
        create function pg_temp._ordering_probe_missing(p_location_id uuid) returns void
        language plpgsql security definer set search_path = '' as $fn$
        begin
          if not steward_private.has_permission('manage_locations', p_location_id) then
            raise exception 'not permitted'; end if;
        end; $fn$;
      `);

      const { rows } = await client.query(`
        select n.nspname, p.proname, pg_get_functiondef(p.oid) as body
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where (n.nspname in ('public','steward_private') or n.nspname like 'pg_temp%')
          and p.prosecdef
          and pg_get_functiondef(p.oid) like '%has_permission%'
        order by p.proname
      `);

      // An org-scoped resource check: an existence test or a select-into
      // constrained by the caller's DERIVED organisation.
      const RESOURCE =
        /not\s+exists\s*\([\s\S]{0,600}?org_id\s*=\s*v_org_id|select[\s\S]{0,200}?\sinto\s[\s\S]{0,600}?org_id\s*=\s*v_org_id/;
      // The second argument is CAPTURED and compared, not excluded with a
      // lookahead: `\s*` backtracks past the whitespace and a lookahead then
      // succeeds against " null)", which silently spared five correct
      // functions in an earlier attempt at this gate.
      //
      // The KEY may be a literal or an identifier since Task 7 (W2). The
      // literal-only pattern never matched has_permission(v_key, ...), so
      // record_movement_impl, reverse_movement, dispatch_transfer,
      // receive_transfer and cancel_transfer had never been examined.
      const GRANT_CALL = /has_permission\s*\(\s*(?:'[^']*'|[a-z_][a-z0-9_.]*)\s*,\s*([^)\s]+)\s*\)/g;

      const flagged: string[] = [];
      const examined: string[] = [];
      for (const fn of rows as Array<{ proname: string; body: string }>) {
        let firstScoped = -1;
        for (const m of fn.body.matchAll(GRANT_CALL)) {
          if (m[1].toLowerCase() !== 'null') {
            firstScoped = m.index ?? -1;
            break;
          }
        }
        if (firstScoped < 0) continue;
        examined.push(fn.proname);
        // No resource check at all is a violation too (Task 7): previously a
        // missing check passed, because positions were compared only when a
        // check was found.
        const r = fn.body.match(RESOURCE);
        if (!r || (r.index ?? 0) > firstScoped) flagged.push(fn.proname);
      }

      // The gate must demonstrate it works before its verdict counts.
      expect(flagged).toContain('_ordering_probe_bad');
      expect(flagged).toContain('_ordering_probe_bad_var');
      expect(flagged).toContain('_ordering_probe_missing');
      expect(flagged).not.toContain('_ordering_probe_good');
      // Coverage: the functions that move stock must actually be examined.
      expect(examined).toEqual(expect.arrayContaining([
        'record_movement_impl', 'reverse_movement',
        'dispatch_transfer', 'receive_transfer', 'cancel_transfer', 'write_off_transfer',
      ]));

      expect(flagged.filter((n) => !n.startsWith('_ordering_probe'))).toEqual([]);
    });
  });

  it('passes no null scope to has_permission, in any function or policy', async () => {
    // THE NULL-SCOPE BARRIER (docs/superpowers/plans/2026-11-24-has-permission-null-barrier.md).
    // has_permission(key, NULL) meant "held at ANY scope" and was taken for
    // "organisation-wide" eleven times: nine fixed in Task 8 A5, one in
    // create_reason_code (20261024100000), one dormant in the audit_log
    // policy. Writing the lesson down did not hold. has_permission now raises
    // on a null scope at run time; this gate refuses the two shapes that can
    // be seen in text before any test reaches them: a call with one argument
    // (the default is null) and a literal null, cast or not. A sometimes-null
    // VARIABLE cannot be judged from text; the run-time refusal covers it.
    // Say which question is meant: has_permission_org_wide or
    // has_permission_anywhere.
    await withRollback(async (client) => {
      // Positive controls: each must be flagged.
      const bad: Record<string, string> = {
        _nullscope_one_arg: `perform steward_private.has_permission('issue_stock');`,
        _nullscope_literal: `perform steward_private.has_permission('issue_stock', null);`,
        _nullscope_cast: `perform steward_private.has_permission('issue_stock', NULL::uuid);`,
        _nullscope_split: `perform steward_private.has_permission(
           'issue_stock'
         );`,
      };
      // Negative controls: none may be flagged.
      const good: Record<string, string> = {
        _nullscope_variable: `perform steward_private.has_permission('issue_stock', p_location_id);`,
        _nullscope_helpers: `perform steward_private.has_permission_org_wide('issue_stock');
           perform steward_private.has_permission_anywhere('issue_stock');`,
        _nullscope_commented: `-- steward_private.has_permission('issue_stock') was the old shape
           /* so was has_permission('issue_stock', null) */
           perform steward_private.has_permission('issue_stock', coalesce(p_location_id, p_location_id));`,
      };
      for (const [name, stmt] of Object.entries({ ...bad, ...good })) {
        await client.query(`
          create function pg_temp.${name}(p_location_id uuid) returns void
          language plpgsql security definer set search_path = '' as $fn$
          begin ${stmt} end; $fn$;
        `);
      }
      // A policy-shaped control: policies are scanned too (the eleventh
      // instance lived in one).
      await client.query(`create temp table _nullscope_t (x int)`);
      await client.query(`alter table pg_temp._nullscope_t enable row level security`);
      await client.query(
        `create policy _nullscope_policy on pg_temp._nullscope_t
           using ((select steward_private.has_permission('export_audit_log')))`,
      );

      const { rows: fnRows } = await client.query(`
        select p.proname as name, pg_get_functiondef(p.oid) as body
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where (n.nspname in ('public','steward_private') or n.nspname like 'pg_temp%')
          and p.prokind = 'f'
      `);
      const { rows: polRows } = await client.query(`
        select policyname as name, coalesce(qual, '') || ' ' || coalesce(with_check, '') as body
        from pg_policies
      `);

      // Comments out, then each has_permission( call's top-level arguments.
      const strip = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
      const calls = (sql: string): string[][] => {
        const out: string[][] = [];
        const re = /\bhas_permission\s*\(/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(sql))) {
          let depth = 1, cur = '', quoted = false;
          const args: string[] = [];
          for (let i = m.index + m[0].length; i < sql.length && depth > 0; i++) {
            const ch = sql[i];
            if (ch === "'") quoted = !quoted;
            if (!quoted && ch === '(') depth++;
            if (!quoted && ch === ')') depth--;
            if (depth === 0) break;
            if (!quoted && ch === ',' && depth === 1) { args.push(cur.trim()); cur = ''; continue; }
            cur += ch;
          }
          args.push(cur.trim());
          out.push(args);
        }
        return out;
      };
      const NULLISH = /^null(\s*::\s*uuid)?$/i;
      const examined: string[] = [];
      const flagged: string[] = [];
      for (const r of [...fnRows, ...polRows] as Array<{ name: string; body: string }>) {
        const found = calls(strip(r.body));
        if (!found.length) continue;
        examined.push(r.name);
        if (found.some((a) => a.length < 2 || NULLISH.test(a[1]))) flagged.push(r.name);
      }

      // The gate must show it can fail, and not fail on what is allowed.
      expect(flagged).toEqual(expect.arrayContaining([...Object.keys(bad), '_nullscope_policy']));
      for (const name of Object.keys(good)) expect(flagged).not.toContain(name);
      expect(examined).toEqual(expect.arrayContaining([...Object.keys(good).filter((n) => n !== '_nullscope_helpers'), '_nullscope_policy']));
      // Coverage: the scoped callers (classes A and B of the plan, 24 on
      // 2026-11-24) must actually be examined, so a broken parser cannot
      // pass on nothing.
      const real = examined.filter((n) => !n.startsWith('_nullscope'));
      expect(real).toEqual(expect.arrayContaining([
        'assign_role', 'create_location', 'record_movement_impl', 'reverse_movement',
        'dispatch_transfer', 'reactivate_member', 'set_reason_code_active',
      ]));
      expect(real.length).toBeGreaterThanOrEqual(24);

      expect(flagged.filter((n) => !n.startsWith('_nullscope'))).toEqual([]);
    });
  });

  it('grants authenticated SELECT on every org-scoped table, or routes it through a list function', async () => {
    // The complement of the gate above, and the half that was missing when
    // units_of_measure, unit_conversions and items shipped with a correct
    // org-scoped SELECT policy but no SELECT grant. A policy decides WHICH
    // rows a role may see; the grant decides whether it may look at all.
    // Reading the migration, the two are indistinguishable — the table looks
    // readable either way. Only asking the database separates them.
    //
    // Scoped to tables carrying org_id, which is every table holding tenant
    // data by the project's own rule.
    //
    // AMENDED 20260907120000 (D2). Three tables are now deliberately
    // unreadable by any client role, so the original "every org-scoped table
    // grants SELECT" form would fail on the change that made them safe. The
    // gate keeps its value by distinguishing unreadable BY ACCIDENT — the
    // failure it was written for — from unreadable BY DECISION: a table may
    // opt out only by naming the function that replaces the direct read, and
    // that function must exist and be executable by authenticated. An entry
    // naming a function that does not exist fails, so the allowlist cannot
    // become a place to park a table and forget it.
    const ORG_TABLES = `
      select c.relname,
             has_table_privilege('authenticated', c.oid, 'select') as readable
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind = 'r'
        and exists (
          select 1 from pg_attribute a
          where a.attrelid = c.oid
            and a.attname = 'org_id'
            and a.attnum > 0
            and not a.attisdropped
        )
      order by 1
    `;
    const unreadableByAccident = (rows: Array<{ relname: string; readable: boolean }>) =>
      rows.filter((r) => !r.readable && !(r.relname in FUNCTION_READ_ONLY)).map((r) => r.relname);
    await withRollback(async (client) => {
      const { rows } = await client.query(ORG_TABLES);
      expect(rows.length).toBeGreaterThanOrEqual(15); // 19 on 2026-10-13
      expect(unreadableByAccident(rows)).toEqual([]);

      // Negative control: an org-scoped table shipped with no SELECT grant and
      // no list function, the exact accident this gate exists for.
      await client.query(`create table public.t7_unreadable_probe (org_id uuid not null)`);
      await client.query(`revoke all on public.t7_unreadable_probe from authenticated, anon`);
      const { rows: caught } = await client.query(ORG_TABLES);
      expect(unreadableByAccident(caught)).toEqual(['t7_unreadable_probe']);
      await client.query(`drop table public.t7_unreadable_probe`);

      // The replacement must actually be reachable. Without this the
      // allowlist would be a way to make a table unreadable full stop, which
      // is a worse outcome than the accident the gate was written to catch.
      for (const [table, fn] of Object.entries(FUNCTION_READ_ONLY)) {
        const { rows: found } = await client.query(
          `select p.proname
             from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname = $1
              and has_function_privilege('authenticated', p.oid, 'execute')`,
          [fn],
        );
        expect(
          found.length,
          `${table} is function-read-only but ${fn} is missing or not executable by authenticated`,
        ).toBeGreaterThan(0);
      }
    });
  });

  it('lets no client role read a function-read-only table directly', async () => {
    // The complement of the allowlist above. That gate permits a table to be
    // unreadable; this one makes sure it STAYS unreadable, so a later
    // migration cannot quietly re-grant what D2 revoked and leave the
    // pagination in place as decoration.
    //
    // Since Task 7 this asks has_table_privilege, which counts grants to PUBLIC
    // and inherited ones. It previously filtered role_table_grants on
    // 'public', a spelling that view never uses (it writes PUBLIC), so a
    // re-grant to PUBLIC would have passed.
    const DIRECT_READS = `
      select t.name,
             to_regclass('public.' || t.name) is not null as exists,
             coalesce(has_table_privilege('authenticated', to_regclass('public.' || t.name), 'select'), false)
               or coalesce(has_table_privilege('anon', to_regclass('public.' || t.name), 'select'), false)
               as client_readable
      from unnest($1::text[]) as t(name)
      order by 1
    `;
    await withRollback(async (client) => {
      const tables = Object.keys(FUNCTION_READ_ONLY);
      const { rows } = await client.query(DIRECT_READS, [tables]);
      // Coverage: every listed table must exist, or a renamed table would
      // leave this gate checking a name that matches nothing.
      expect(rows.filter((r) => !r.exists).map((r) => r.name)).toEqual([]);
      expect(rows.filter((r) => r.client_readable).map((r) => r.name)).toEqual([]);

      // Negative control: re-grant what D2 revoked.
      await client.query(`grant select on public.transfers to public`);
      const { rows: caught } = await client.query(DIRECT_READS, [tables]);
      expect(caught.filter((r) => r.client_readable).map((r) => r.name)).toEqual(['transfers']);
    });
  });

  it('bounds every client-callable list function by a page ceiling', async () => {
    // A list function without a ceiling is the unbounded read wearing a
    // function signature. Carries its own controls: the negative control is a
    // deliberately unbounded function, which must be flagged, and the
    // positive is the real set, which must be spared. A gate that cannot fail
    // has been shipped in this repo before, passing over ground it never
    // examined.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname like 'list\\_%'
          and not pg_get_function_arguments(p.oid) like '%p_limit%'
        order by 1
      `);
      expect(rows.map((r) => r.proname)).toEqual([]);

      // Negative control: the gate must flag a list function with no p_limit.
      await client.query(`
        create function public.list_unbounded_probe()
        returns setof public.stock_movements
        language sql stable security definer set search_path = ''
        as 'select * from public.stock_movements'
      `);
      const { rows: caught } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname like 'list\\_%'
          and not pg_get_function_arguments(p.oid) like '%p_limit%'
      `);
      expect(caught.map((r) => r.proname)).toEqual(['list_unbounded_probe']);
    });
  });

  it('grants anon nothing at all on any table', async () => {
    // has_table_privilege rather than role_table_grants since Task 7, so a grant
    // to PUBLIC (which anon inherits) is seen; and both schemas (W6).
    const ANON_ACCESS = `
      select n.nspname || '.' || c.relname as tbl,
             has_table_privilege('anon', c.oid,
               'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as anon_access
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public','steward_private')
        and c.relkind = 'r'
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(ANON_ACCESS);
      expect(rows.length).toBeGreaterThanOrEqual(18); // 21 tables on 2026-10-13
      expect(rows.filter((r) => r.anon_access).map((r) => r.tbl)).toEqual([]);

      // Negative control: anon reaches a table through PUBLIC.
      await client.query(`create table public.t7_anon_probe (org_id uuid not null)`);
      await client.query(`grant select on public.t7_anon_probe to public`);
      const { rows: caught } = await client.query(ANON_ACCESS);
      expect(caught.filter((r) => r.anon_access).map((r) => r.tbl)).toEqual(['public.t7_anon_probe']);
    });
  });

  it('protects every append-only table against TRUNCATE by trigger', async () => {
    // A row-level DELETE trigger does not fire on TRUNCATE, so an append-only
    // table needs a statement-level trigger as well or the whole trail can be
    // erased in one statement.
    //
    // FROM THE CATALOGUE since Task 7 (2026-10-13). This gate used to check a
    // maintained list, which named one table until Task 6 added two, and never
    // named unit_conversions at all. A table is append-only here if it carries a
    // row-level reject_mutation trigger; it must then carry a statement-level
    // TRUNCATE trigger too. One query text serves the gate, its coverage floor
    // and its negative control.
    const APPEND_ONLY = `
      select c.relname,
             exists (
               select 1 from pg_trigger t2
               where t2.tgrelid = c.oid and not t2.tgisinternal
                 and t2.tgfoid = 'steward_private.reject_mutation'::regproc
                 and (t2.tgtype & 32) <> 0
             ) as truncate_protected
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public','steward_private')
        and c.relkind = 'r'
        and exists (
          select 1 from pg_trigger t
          where t.tgrelid = c.oid and not t.tgisinternal
            and t.tgfoid = 'steward_private.reject_mutation'::regproc
            and (t.tgtype & 1) <> 0
        )
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(APPEND_ONLY);
      // Coverage: audit_log, stock_movements, transfer_discrepancies and
      // unit_conversions on 2026-10-13. A filter matching nothing would pass.
      expect(rows.length).toBeGreaterThanOrEqual(4);
      expect(rows.filter((r) => !r.truncate_protected).map((r) => r.relname)).toEqual([]);

      // Negative control: an append-only table with only the row-level trigger.
      await client.query(`create table public.t7_append_only_probe (org_id uuid not null, x int)`);
      await client.query(`
        create trigger t7_append_only_probe_no_update before update on public.t7_append_only_probe
        for each row execute function steward_private.reject_mutation()
      `);
      const { rows: caught } = await client.query(APPEND_ONLY);
      expect(caught.filter((r) => !r.truncate_protected).map((r) => r.relname)).toEqual([
        't7_append_only_probe',
      ]);
    });
  });

  it('pins search_path on every security definer function', async () => {
    const DEFINERS = `
      select n.nspname || '.' || p.proname as fn,
             coalesce(exists (
               select 1 from unnest(p.proconfig) cfg where cfg like 'search_path=%'
             ), false) as pinned
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','steward_private')
        and p.prosecdef
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(DEFINERS);
      expect(rows.length).toBeGreaterThanOrEqual(50); // 58 on 2026-10-13
      expect(rows.filter((r) => !r.pinned).map((r) => r.fn)).toEqual([]);

      // Negative control: a definer function with no pinned search_path.
      await client.query(
        `create function public.t7_unpinned_probe() returns int language sql security definer as 'select 1'`,
      );
      const { rows: caught } = await client.query(DEFINERS);
      expect(caught.filter((r) => !r.pinned).map((r) => r.fn)).toEqual(['public.t7_unpinned_probe']);
    });
  });

  it('carries a rationale comment on every security definer function', async () => {
    // Standing rule 11: rationale belongs in `comment on function`, because a
    // body is replaced wholesale by every migration and the reasoning is what
    // gets lost. Copy-paste rewrites deleted the in-transit permission
    // explanation twice before this rule existed.
    //
    // Task 7 (W5), approved as a FREEZE: these functions had no comment on
    // 2026-10-13. Each gains one when it is next touched. The list may only
    // shrink: a function that gains a comment, or is dropped, must leave it, so
    // the list cannot quietly go stale. No new definer function may join it.
    const FROZEN_UNCOMMENTED = [
      'public.begin_owner_elevation',
      'public.create_batch',
      'public.create_serial',
      'steward_private.block_disposed_serial_revival',
      'steward_private.current_org_id',
      'steward_private.is_elevated_for',
      'steward_private.is_member_of',
      'steward_private.is_platform_owner',
      'steward_private.is_platform_owner_safe',
      'steward_private.my_permissions',
      'steward_private.protect_system_reason_codes',
      'steward_private.reparent_descendants',
      'steward_private.seed_reason_codes',
      'steward_private.validate_item_attributes',
    ];
    const DEFINER_COMMENTS = `
      select n.nspname || '.' || p.proname as fn,
             obj_description(p.oid, 'pg_proc') is not null as commented
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','steward_private')
        and p.prosecdef
        -- Supabase's automatic-RLS event-trigger function, not ours.
        and p.proname <> 'rls_auto_enable'
      order by 1
    `;
    const newlyUncommented = (rows: Array<{ fn: string; commented: boolean }>) =>
      rows.filter((r) => !r.commented && !FROZEN_UNCOMMENTED.includes(r.fn)).map((r) => r.fn);
    await withRollback(async (client) => {
      const { rows } = await client.query(DEFINER_COMMENTS);
      expect(rows.length).toBeGreaterThanOrEqual(50); // 57 on 2026-10-13
      expect(newlyUncommented(rows)).toEqual([]);
      const stillUncommented = new Set(rows.filter((r) => !r.commented).map((r) => r.fn));
      expect(FROZEN_UNCOMMENTED.filter((f) => !stillUncommented.has(f))).toEqual([]);

      // Negative control: a new definer function shipped without a comment.
      await client.query(
        `create function public.t7_uncommented_probe() returns int
         language sql security definer set search_path = '' as 'select 1'`,
      );
      const { rows: caught } = await client.query(DEFINER_COMMENTS);
      expect(newlyUncommented(caught)).toEqual(['public.t7_uncommented_probe']);
    });
  });

  it('enables and forces RLS on every table, in both schemas', async () => {
    // Both schemas since Task 7 (W6).
    const TABLES = `
      select n.nspname || '.' || c.relname as tbl,
             c.relrowsecurity and c.relforcerowsecurity as forced
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public','steward_private') and c.relkind = 'r'
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(TABLES);
      expect(rows.length).toBeGreaterThanOrEqual(18); // 21 on 2026-10-13
      expect(rows.filter((r) => !r.forced).map((r) => r.tbl)).toEqual([]);

      // Negative control. Supabase's ensure_rls event trigger enables RLS on
      // every new table, so the probe must switch it off explicitly.
      await client.query(`create table public.t7_rls_probe (org_id uuid not null)`);
      await client.query(`alter table public.t7_rls_probe disable row level security`);
      const { rows: caught } = await client.query(TABLES);
      expect(caught.filter((r) => !r.forced).map((r) => r.tbl)).toEqual(['public.t7_rls_probe']);
    });
  });

  it('gives every public table an org_id column', async () => {
    // public only, by design: steward_private.platform_owners is the platform
    // tier, above every organisation.
    const PUBLIC_TABLES = `
      select c.relname,
             exists (
               select 1 from pg_attribute a
               where a.attrelid = c.oid and a.attname = 'org_id'
                 and a.attnum > 0 and not a.attisdropped
             ) as has_org
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and c.relname <> 'organisations'
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(PUBLIC_TABLES);
      expect(rows.length).toBeGreaterThanOrEqual(15); // 19 on 2026-10-13
      expect(rows.filter((r) => !r.has_org).map((r) => r.relname)).toEqual([]);

      // Negative control: a table with no org_id.
      await client.query(`create table public.t7_no_org_probe (id int)`);
      const { rows: caught } = await client.query(PUBLIC_TABLES);
      expect(caught.filter((r) => !r.has_org).map((r) => r.relname)).toEqual(['t7_no_org_probe']);
    });
  });

  it('runs no scheduled database job beyond the reviewed ones', async () => {
    // pg_cron since 20261125090000 (docs/superpowers/plans/2026-11-25-keepalive.md).
    // A scheduled job runs as its owner, outside every function's checks, so
    // each one is reviewed and named here with its exact schedule and command.
    // A new job fails this gate until it is.
    const REVIEWED: Record<string, { schedule: string; command: RegExp }> = {
      'steward-heartbeat': {
        schedule: '0 3 * * *',
        command: /^\s*update steward_private\.heartbeat set beat_at = now\(\) where id = 1;?\s*$/i,
      },
    };
    const unreviewed = (rows: Array<{ jobname: string; schedule: string; command: string }>) =>
      rows
        .filter((r) => {
          const ok = REVIEWED[r.jobname];
          return !ok || ok.schedule !== r.schedule || !ok.command.test(r.command);
        })
        .map((r) => r.jobname);
    await withRollback(async (client) => {
      const { rows } = await client.query(`select jobname, schedule, command from cron.job order by jobname`);
      // Coverage: every reviewed job is present, so an empty cron.job cannot pass.
      expect(rows.map((r) => r.jobname)).toEqual(expect.arrayContaining(Object.keys(REVIEWED)));
      expect(unreviewed(rows)).toEqual([]);

      // Negative control: a job scheduled inside the rolled-back transaction is caught.
      await client.query(`select cron.schedule('t-unreviewed-probe', '* * * * *', 'select 1')`);
      const { rows: caught } = await client.query(`select jobname, schedule, command from cron.job`);
      expect(unreviewed(caught)).toEqual(['t-unreviewed-probe']);
    });
  });

  it('uses timestamptz rather than timestamp everywhere', async () => {
    const TIMESTAMP_COLUMNS = `
      select table_schema || '.' || table_name || '.' || column_name as col, data_type
      from information_schema.columns
      where table_schema in ('public','steward_private')
        and data_type in ('timestamp without time zone', 'timestamp with time zone')
      order by 1
    `;
    await withRollback(async (client) => {
      const { rows } = await client.query(TIMESTAMP_COLUMNS);
      // Coverage: there must be timestamptz columns to see (25 on 2026-10-13).
      expect(rows.filter((r) => r.data_type === 'timestamp with time zone').length).toBeGreaterThanOrEqual(20);
      expect(rows.filter((r) => r.data_type === 'timestamp without time zone').map((r) => r.col)).toEqual([]);

      // Negative control: a plain timestamp column.
      await client.query(`create table public.t7_timestamp_probe (org_id uuid not null, at timestamp)`);
      const { rows: caught } = await client.query(TIMESTAMP_COLUMNS);
      expect(caught.filter((r) => r.data_type === 'timestamp without time zone').map((r) => r.col)).toEqual([
        'public.t7_timestamp_probe.at',
      ]);
    });
  });

  it('has a scope-violation test for every security definer function', async () => {
    // security definer functions bypass RLS entirely, so their own checks are
    // the ONLY gate on that path — there is no second net. Every one that
    // accepts an entity identifier therefore needs a test proving a caller
    // from one scope cannot act on another scope's data by passing its
    // identifiers.
    //
    // This gate lists the functions requiring such coverage. When a new
    // security definer function is added, this test fails until the
    // corresponding cross-scope rejection test is written and the name added
    // here in the same commit.
    //
    // SPANS BOTH SCHEMAS. It previously filtered on 'public' alone, and
    // steward_private.reconcile_holdings shipped on 2026-08-20 with a live
    // cross-tenant leak that this gate would otherwise have caught on the day
    // it was written. A gate with a schema blind spot is not a weaker control,
    // it is a false one: it reports success over the ground it never looked at.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public','steward_private')
          and p.prosecdef
          -- Only functions that accept arguments can be handed an identifier
          -- belonging to another scope. This also excludes Supabase's own
          -- rls_auto_enable event-trigger function, which takes none.
          and p.pronargs > 0
        order by p.proname
      `);
      // Cross-scope coverage for the inventory core's unit functions lives in
      // tests/inventory/units-of-measure.test.ts:
      //   set_unit_conversion  — "rejects a conversion referencing another
      //                           organisation's unit"
      //   convert_quantity     — "will not convert using another
      //                           organisation's conversion"; and, for the
      //                           p_item_id added by C4 (20261006090000),
      //                           "refuses an item from another organisation"
      //   create_unit_of_measure — takes no entity identifier, so there is no
      //                           foreign identifier to hand it; its scoping is
      //                           proven by "unit of measure codes are unique
      //                           per organisation, not global".
      // Cross-scope coverage for the item functions lives in
      // tests/inventory/items.test.ts:
      //   create_item     — "rejects an item whose base unit belongs to
      //                      another organisation"
      //   update_item     — "will not update another organisation's item"
      //   deactivate_item — "will not deactivate another organisation's item"
      // Cross-scope coverage for the batch and serial functions lives in
      // tests/inventory/batches-serials.test.ts:
      //   create_batch  — "will not create a batch against another
      //                    organisation's item"
      //   create_serial — "will not create a serial against another
      //                    organisation's item", plus "rejects a serial whose
      //                    batch belongs to a different item"
      // Cross-scope coverage for the ledger functions lives in
      // tests/inventory/movements.test.ts:
      //   record_movement  — "will not move stock at another organisation's
      //                       location", plus the batch and serial
      //                       wrong-item checks
      //   reverse_movement — "will not reverse another organisation's
      //                       movement"
      // steward_private helpers, now in scope for this gate:
      //   apply_holding_delta — not granted to any client role; reachable only
      //                         from the movement functions, which have
      //                         already derived the organisation. Its
      //                         p_org_id exception is argued in
      //                         20260820180000 and in its function comment.
      //   has_permission      — the scope check itself. Its cross-scope
      //                         coverage is tests/foundation/locations.test.ts
      //                         "denies an organisation-wide permission at
      //                         another organisation location".
      //   is_member_of, is_elevated_for — boolean predicates about the
      //                         CALLER's own relationship to an organisation.
      //                         Covered by tests/foundation/organisations.test.ts
      //                         and owner.test.ts.
      //   write_audit         — derives the organisation itself and takes no
      //                         entity identifier it does not also write.
      //                         Covered by tests/foundation/audit.test.ts.
      // Spec-gap remediation additions:
      //   create_reason_code — "will not scope a reason code to another
      //                        organisation's location", in
      //                        tests/inventory/reason-codes.test.ts.
      //   site_timezone, site_of
      //                      — covered by tests/inventory/tenant-isolation.test.ts
      //                        "refuses a location belonging to another
      //                        organisation" and "refuses a caller who belongs
      //                        to no organisation at all".
      //
      //     THE PREVIOUS WAIVER HERE WAS FALSE, and is kept on the record
      //     because the way it failed matters more than the bug it hid.
      //     It read: "a foreign or absent location yields the 'UTC' fallback,
      //     proven by 'falls back to UTC for a location with no site
      //     ancestor'". Absent, yes. Foreign, NO — and the test cited as proof
      //     only ever exercised the absent case. A caller belonging to no
      //     organisation retrieved a victim tenant's real timezone
      //     (Asia/Tokyo) and pivoted a child location id to the parent site id
      //     they never held. Neither function consulted current_org_id() at
      //     all; the org predicate compared the location's org to itself.
      //     Fixed in 20260820250000.
      //
      //     The lesson this list now enforces: a waiver is only as strong as
      //     the probe behind it. Prose that sounds careful, citing a test that
      //     exercises a different case, is worse than no waiver — it makes the
      //     gate report success over ground nobody looked at. Every entry
      //     below must name a test that exercises THE CROSS-ORG CASE
      //     specifically, not merely a nearby one.
      //
      //     RE-VERIFIED BY PROBE on 2026-08-20, not by re-reading. An attacker
      //     in a different organisation holding no permissions called each
      //     waived function against victim identifiers:
      //       is_member_of / is_elevated_for  -> false (answer about the
      //             CALLER; the only fact revealed is one they already know)
      //       has_permission at a foreign site -> false (the 2026-08-17
      //             location fix holds)
      //       uuid_to_label -> a label derived from the uuid the caller
      //             themselves supplied; no lookup, nothing revealed
      //       apply_holding_delta -> permission denied for function
      //       validate_item_attributes -> permission denied for function
      //     The last two confirm the "not granted to any client role"
      //     argument empirically rather than by assertion. No victim row was
      //     written or read.
      // TASK 7 (W4), 2026-10-13: the list above was prose. Each entry is now a
      // CHECKED CLAIM in one of four forms, and the gate verifies every one:
      //   test               — an it(...) title that must exist in the named file
      //   notClientCallable  — a test title, AND the catalogue must confirm no
      //                        client role can execute the function
      //   noEntityId         — a reason, AND the catalogue must confirm the
      //                        function takes no uuid parameter at all
      //   argued             — a written argument, plus the title of the test
      //                        that pins the behaviour the argument rests on
      // The audit that produced this map found three client-callable helpers
      // that read another organisation's rows (fixed in 20261013140000) and
      // four functions whose waiver had no test behind it (tests added).
      type Coverage =
        | { test: string; file: string }
        | { notClientCallable: string; file: string }
        | { noEntityId: string }
        | { argued: string; test: string; file: string };
      const F = {
        adm: 'tests/foundation/administration.test.ts',
        audit: 'tests/foundation/audit.test.ts',
        av: 'tests/collaboration/availability.test.ts',
        bs: 'tests/inventory/batches-serials.test.ts',
        fefo: 'tests/inventory/fefo.test.ts',
        items: 'tests/inventory/items.test.ts',
        li: 'tests/inventory/ledger-integrity.test.ts',
        loc: 'tests/foundation/locations.test.ts',
        nt: 'tests/collaboration/notifications.test.ts',
        rq: 'tests/collaboration/requests.test.ts',
        mh: 'tests/inventory/movement-helpers.test.ts',
        mov: 'tests/inventory/movements.test.ts',
        orgs: 'tests/foundation/organisations.test.ts',
        owner: 'tests/foundation/owner.test.ts',
        pag: 'tests/inventory/pagination.test.ts',
        perm: 'tests/foundation/permissions.test.ts',
        rc: 'tests/inventory/reason-codes.test.ts',
        rs: 'tests/inventory/reconciliation-scale.test.ts',
        itr: 'tests/inventory/in-transit-reconciliation.test.ts',
        sc: 'tests/inventory/spec-conformance.test.ts',
        sl: 'tests/inventory/serial-lifecycle.test.ts',
        ti: 'tests/inventory/tenant-isolation.test.ts',
        tr: 'tests/inventory/transfers.test.ts',
        uom: 'tests/inventory/units-of-measure.test.ts',
      };
      const EVERY_TRANSFER_FN =
        'refuses another organisation transfer to every transfer function, as it refuses an absent one';
      const EVERY_REQUEST_FN =
        "refuses another organisation's request to every request function exactly as an absent one";
      const EVERY_ROLE_FN =
        "refuses another organisation's role or assignment to every role function exactly as an absent one";
      const EVERY_PLACE_FN =
        "refuses another organisation's place to every place function exactly as an absent one";
      const EVERY_MEMBER_FN =
        "refuses another organisation's member to every member function exactly as an absent one";
      const EVERY_CATALOGUE_FN =
        "refuses another organisation's reason code or category to every catalogue function exactly as an absent one";
      const LOCKOUT_HELPERS = 'keeps the lock-out helpers away from every client role';
      const MOVEMENT_HELPERS = 'keeps the movement helpers that read rows by id away from every client role';
      const OTHER_INTERNAL = 'keeps the other internal helpers away from every client role';
      const SCOPE_COVERAGE: Record<string, Coverage[]> = {
        // Takes p_org_id; the exception is argued in 20260820180000 and in its
        // function comment. Reachable only from the movement functions, which
        // have already derived the organisation.
        apply_holding_delta: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        // Collaboration Part C (20261016140000). The every-function test hands
        // each a foreign request and an absent one, and fulfil_request a foreign
        // source place; its batch and serial are re-validated by dispatch.
        approve_request: [{ test: EVERY_REQUEST_FN, file: F.rq }],
        assign_role: [
          { test: 'refuses to assign a role belonging to another organisation', file: F.perm },
          // Task 8 (20261013150000): the scope location was never checked
          // against the caller's organisation.
          {
            test: 'refuses a scope location belonging to another organisation, exactly as an absent one',
            file: F.perm,
          },
        ],
        begin_owner_elevation: [
          {
            argued:
              'Takes p_org_id because an owner entering an organisation is by definition not a '
              + 'member of it; the caller must be in steward_private.platform_owners instead.',
            test: 'refuses elevation to a non-owner',
            file: F.owner,
          },
          { test: 'refuses elevation from a member of the target organisation who is not an owner', file: F.owner },
        ],
        // Task 6 transfer write functions (20261013131000). The every-function
        // test demands that a foreign id and an absent one produce the same
        // message (the oracle case). dispatch_transfer's item, batch and serial
        // are re-validated by record_movement_impl, covered as for
        // record_movement.
        cancel_request: [{ test: EVERY_REQUEST_FN, file: F.rq }],
        cancel_transfer: [{ test: EVERY_TRANSFER_FN, file: F.tr }],
        // The D7 helpers (20260820300000) were granted to authenticated on the
        // argument that they "reveal nothing a caller could not already reach".
        // Three of them looked rows up by id with no organisation filter and
        // did reveal another organisation's rows; they are internal since
        // 20261013140000, and movement-helpers.test.ts calls them through
        // asDefinerFor.
        check_batch_expiry: [{ notClientCallable: MOVEMENT_HELPERS, file: F.li }],
        convert_quantity: [
          { test: "will not convert using another organisation's conversion", file: F.uom },
          // The p_item_id added by C4 (20261006090000).
          { test: 'refuses an item from another organisation', file: F.uom },
        ],
        create_batch: [{ test: "will not create a batch against another organisation's item", file: F.bs }],
        create_item: [{ test: 'rejects an item whose base unit belongs to another organisation', file: F.items }],
        create_item_category: [{ noEntityId: 'Takes a name and a flag; the organisation is derived.' }],
        create_location: [{ test: 'rejects a parent belonging to another organisation', file: F.loc }],
        create_reason_code: [
          { test: "will not scope a reason code to another organisation's location", file: F.rc },
        ],
        // Administration Phase 1 (20261021090000).
        create_role: [{ noEntityId: 'Takes a name and keys; the organisation is derived.' }],
        delete_role: [{ test: EVERY_ROLE_FN, file: F.adm }],
        create_serial: [{ test: "will not create a serial against another organisation's item", file: F.bs }],
        decline_request: [{ test: EVERY_REQUEST_FN, file: F.rq }],
        create_unit_of_measure: [
          { noEntityId: 'Takes a code, a name and a flag; scoping proven by "unit of measure codes are unique per organisation, not global".' },
        ],
        deactivate_item: [{ test: "will not deactivate another organisation's item", file: F.items }],
        // Administration Phase 2 (20261024090000): the every-function test hands
        // each a foreign place and an absent one.
        deactivate_location: [{ test: EVERY_PLACE_FN, file: F.adm }],
        reactivate_location: [{ test: EVERY_PLACE_FN, file: F.adm }],
        rename_location: [{ test: EVERY_PLACE_FN, file: F.adm }],
        set_location_private: [{ test: EVERY_PLACE_FN, file: F.adm }],
        // Administration Phase 3 (20261024110000). configure_organisation acts
        // on the caller's own organisation, derived; the others are handed a
        // foreign and an absent record by the every-function test.
        configure_organisation: [{ noEntityId: 'Takes two intervals; the organisation is derived.' }],
        set_reason_code_active: [{ test: EVERY_CATALOGUE_FN, file: F.adm }],
        update_item_category: [{ test: EVERY_CATALOGUE_FN, file: F.adm }],
        update_reason_code: [{ test: EVERY_CATALOGUE_FN, file: F.adm }],
        // Administration Phase 4 (20261115090000).
        deactivate_member: [{ test: EVERY_MEMBER_FN, file: F.adm }],
        reactivate_member: [{ test: EVERY_MEMBER_FN, file: F.adm }],
        define_item_attribute: [
          { noEntityId: 'Takes a key, label, type and flag; scoping proven by "scopes attribute definitions per organisation".' },
        ],
        dispatch_transfer: [{ test: 'refuses a destination belonging to another organisation at dispatch', file: F.tr }],
        fulfil_request: [{ test: EVERY_REQUEST_FN, file: F.rq }],
        // The scope check itself.
        // Task 8 A5 (20261014100000): organisation-wide checks; internal.
        // Client-callable since 2026-11-24, because the audit_log policy calls
        // it and a policy runs with the querying user's privileges.
        has_permission_org_wide: [
          { noEntityId: 'Takes a permission key only and answers about the caller alone, like detail_org_wide.' },
        ],
        // The null-scope barrier (2026-11-24): "held at any scope", internal.
        has_permission_anywhere: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        has_permission: [
          { test: 'denies an organisation-wide permission at another organisation location', file: F.loc },
          { test: 'refuses a null scope for an organisation-wide holder, a site holder and a non-holder', file: F.perm },
        ],
        is_elevated_for: [
          {
            argued: 'A predicate about the CALLER ("am I elevated into X"): one boolean the caller already knows.',
            test: 'does not elevate an owner for a different organisation',
            file: F.owner,
          },
        ],
        is_member_of: [
          {
            argued: 'A predicate about the CALLER ("am I a member of X"): one boolean the caller already knows.',
            test: 'answers alike for a foreign organisation and one that does not exist',
            file: F.orgs,
          },
        ],
        // Its earlier waiver cited "refuses without issue_stock" and the
        // selection test, neither of which hands it a foreign identifier.
        issue_stock_fefo: [
          { test: "will not issue from another organisation's location through issue_stock_fefo", file: F.fefo },
        ],
        // D2 pagination (20260907100000, 20260907110000). list_audit_log (and
        // list_transfers below) take no foreign id for their row filter, so the
        // risk is a missing predicate: running as postgres under BYPASSRLS,
        // nothing outside the body limits what they return, and the test seeds
        // a second organisation and asserts none of its rows come back. The
        // others are the oracle case: foreign and absent must answer alike. seq
        // is GLOBALLY unique, so a cursor harvested from a victim's movement is
        // meaningful input to list_stock_movements_by_seq.
        list_audit_log: [{ test: 'shows list_audit_log only the caller organisation rows', file: F.pag }],
        // Collaboration Part A (20261016110000): the oracle case for both the
        // item and the cursor.
        list_item_availability: [
          { test: "refuses another organisation's item or cursor exactly as absent ones", file: F.av },
        ],
        // Collaboration Part B (20261016120000): a user's own notifications. The
        // risk is another user's id handed in as a cursor or a target.
        list_notifications: [
          { test: "refuses another user's notification as a cursor exactly as an absent one", file: F.nt },
        ],
        mark_notification_read: [
          {
            test: "marks a notification read, harmlessly twice, and refuses another user's exactly as an absent one",
            file: F.nt,
          },
        ],
        notify: [{ notClientCallable: 'keeps the notification helpers away from every client role', file: F.nt }],
        org_wide_holders: [{ notClientCallable: LOCKOUT_HELPERS, file: F.adm }],
        refuse_lockout: [{ notClientCallable: LOCKOUT_HELPERS, file: F.adm }],
        revoke_role_assignment: [{ test: EVERY_ROLE_FN, file: F.adm }],
        list_requests: [
          { test: 'shows list_requests only the caller organisation requests, and pages by keyset', file: F.rq },
          { test: "refuses another organisation's request as a cursor exactly as an absent one", file: F.rq },
        ],
        raise_request: [
          { test: "refuses another organisation's item or place to raise_request exactly as absent ones", file: F.rq },
        ],
        list_stock_holdings: [
          { test: 'refuses a foreign location to list_stock_holdings, indistinguishably from an absent one', file: F.pag },
        ],
        list_stock_movements: [
          { test: 'answers identically for a foreign item and an item that does not exist', file: F.pag },
        ],
        list_stock_movements_by_seq: [
          { test: 'does not leak another organisation via a seq cursor harvested from it', file: F.pag },
        ],
        list_transfer_discrepancies: [
          {
            test: 'refuses another organisation transfer to list_transfer_discrepancies, indistinguishably from an absent one',
            file: F.tr,
          },
        ],
        list_transfers: [
          { test: 'shows list_transfers only the caller organisation transfers', file: F.tr },
          { test: 'refuses a cursor from another organisation exactly as it refuses an absent one', file: F.tr },
        ],
        next_serial_state: [{ notClientCallable: MOVEMENT_HELPERS, file: F.li }],
        reactivate_serial: [{ test: "will not reactivate another organisation's serial", file: F.sl }],
        receive_transfer: [{ test: EVERY_TRANSFER_FN, file: F.tr }],
        reconcile_holdings: [
          { test: "will not reconcile another organisation's location", file: F.rs },
          { test: "will not reconcile another organisation's holdings", file: F.mov },
        ],
        // A whole-organisation scan taking p_org_id.
        reconcile_holdings_full: [
          { notClientCallable: 'reconcile_holdings_full is not callable by any client role', file: F.rs },
        ],
        // Follow-up F1 (20261016100000): the same shape, over the in-transit
        // location and the open transfers.
        reconcile_in_transit: [
          { notClientCallable: 'reconcile_in_transit is not callable by any client role', file: F.itr },
        ],
        record_movement: [{ test: "will not move stock at another organisation's location", file: F.mov }],
        // Task 8 C4 (20261014113000): takes a key and a kind, derives the
        // organisation itself; internal.
        refuse_foreign_key_use: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        // The full ledger write, carrying p_operation_id and p_transfer_id. Its
        // cross-scope behaviour is record_movement's, which delegates to it.
        record_movement_impl: [
          { notClientCallable: 'record_movement_impl is not callable by any client role', file: F.li },
        ],
        // It briefly took p_org_id and was a cross-tenant existence oracle over
        // another organisation's reason-code vocabulary; this gate caught it
        // before it reached a passing suite.
        resolve_reason_code: [
          { test: "does not reveal another organisation's reason-code vocabulary", file: F.sc },
        ],
        resolve_required_permission: [{ test: 'answers a foreign location exactly as an absent one', file: F.mh }],
        reverse_movement: [{ test: "will not reverse another organisation's movement", file: F.mov }],
        select_batches_fefo: [{ test: "will not select from another organisation's location", file: F.fefo }],
        set_unit_conversion: [
          { test: "rejects a conversion referencing another organisation's unit", file: F.uom },
        ],
        site_of: [{ test: 'refuses a location belonging to another organisation', file: F.ti }],
        site_timezone: [{ test: 'refuses a location belonging to another organisation', file: F.ti }],
        update_item: [{ test: "will not update another organisation's item", file: F.items }],
        update_role: [{ test: EVERY_ROLE_FN, file: F.adm }],
        users_with_key_at: [
          { notClientCallable: 'keeps the notification helpers away from every client role', file: F.nt },
          {
            test: "refuses another organisation's location to users_with_key_at exactly as an absent one",
            file: F.nt,
          },
        ],
        validate_item_attributes: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        // A pure function of its integer argument. Both halves of its behaviour
        // are covered in pagination.test.ts ("refuses a limit above the ceiling
        // rather than clamping it", "accepts a limit at the ceiling"), because a
        // guard that only ever blocks is an outage.
        validate_page_limit: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        validate_serial_placement: [{ notClientCallable: MOVEMENT_HELPERS, file: F.li }],
        // Collaboration Part A (20261016110000): answers for the caller's own
        // grants; internal all the same.
        visible_locations_for_key: [
          { notClientCallable: 'keeps visible_locations_for_key away from every client role', file: F.av },
        ],
        // Argued until Task 8 (it derives the organisation and the actor
        // itself); internal since 20261014091000, the author's decision, so a
        // member can no longer write entries mimicking system events.
        write_audit: [{ notClientCallable: 'keeps write_audit away from every client role', file: F.audit }],
        write_off_transfer: [{ test: EVERY_TRANSFER_FN, file: F.tr }],
      };

      // Exact equality with the catalogue: a new definer function fails this
      // gate until it is mapped.
      expect(rows.map((r) => r.proname)).toEqual(Object.keys(SCOPE_COVERAGE).sort());

      // Every cited title must exist, as an it(...) title in the named file.
      const TITLE = /\bit\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
      const titles = new Map<string, Set<string>>();
      const titlesIn = (file: string) => {
        if (!titles.has(file)) {
          const src = readFileSync(join(ROOT, file), 'utf8');
          titles.set(file, new Set([...src.matchAll(TITLE)].map((m) => m[2].replace(/\\(.)/g, '$1'))));
        }
        return titles.get(file)!;
      };
      const uncited = (map: Record<string, Coverage[]>) => {
        const missing: string[] = [];
        for (const [fn, entries] of Object.entries(map)) {
          for (const e of entries) {
            const title = 'notClientCallable' in e ? e.notClientCallable : 'test' in e ? e.test : null;
            if (title !== null && 'file' in e && !titlesIn(e.file).has(title)) {
              missing.push(`${fn}: "${title}" is not a test in ${e.file}`);
            }
          }
        }
        return missing;
      };
      expect(uncited(SCOPE_COVERAGE)).toEqual([]);
      // Negative control: a citation of a test that does not exist is caught.
      expect(uncited({ probe: [{ test: 'no test has this title', file: F.mov }] })).toHaveLength(1);

      // The two catalogue-checkable claims are checked against the catalogue.
      const facts = new Map(
        (
          await client.query(`
            select p.proname,
                   has_function_privilege('authenticated', p.oid, 'execute')
                     or has_function_privilege('anon', p.oid, 'execute') as client_callable,
                   exists (select 1 from unnest(p.proargtypes) t where t = 'uuid'::regtype) as takes_uuid
            from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public','steward_private') and p.prosecdef and p.pronargs > 0
          `)
        ).rows.map((r) => [r.proname as string, r]),
      );
      expect(facts.size).toBe(rows.length);
      const falseClaims = (map: Record<string, Coverage[]>) =>
        Object.entries(map).flatMap(([fn, entries]) =>
          entries.flatMap((e) => {
            const f = facts.get(fn);
            if (!f) return [`${fn} has no catalogue facts to check its claim against`];
            if ('notClientCallable' in e && f.client_callable) return [`${fn} claims not client-callable but is`];
            if ('noEntityId' in e && f.takes_uuid) return [`${fn} claims no entity identifier but takes a uuid`];
            return [];
          }),
        );
      expect(falseClaims(SCOPE_COVERAGE)).toEqual([]);
      // Negative control: two deliberate lies about a function that IS
      // client-callable and DOES take a uuid must both be caught, so the check
      // above cannot pass because the facts query matched nothing.
      expect(
        falseClaims({
          record_movement: [{ notClientCallable: 'x', file: F.mov }, { noEntityId: 'x' }],
        }),
      ).toEqual([
        'record_movement claims not client-callable but is',
        'record_movement claims no entity identifier but takes a uuid',
      ]);
    });
  });

  it('accepts no function taking an acting user or organisation parameter', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public','steward_private')
          and p.prosecdef
          and (pg_get_function_arguments(p.oid) ~ 'p_org_id'
            or pg_get_function_arguments(p.oid) ~ 'p_actor'
            or pg_get_function_arguments(p.oid) ~ 'p_performed_by')
        order by 1
      `);

      // Two documented exceptions, and only two. Both must argue their case.
      //
      // apply_holding_delta takes p_org_id and is NOT granted to any client
      // role. Only the movement functions call it, and they run as the owner
      // having already derived the organisation from auth.uid(), so the
      // parameter is a value a trusted caller stamps onto an INSERT rather
      // than a scope trusted from an untrusted one. Granting this to
      // authenticated would turn the parameter into an instruction from the
      // attacker and must never be done.
      //
      // begin_owner_elevation must take p_org_id because a platform owner
      // entering an organisation is by definition NOT a member of it, so
      // there is no membership to derive it from. The rule it breaks —
      // "never trust a caller-supplied organisation" — is replaced by a
      // stricter one: the caller must be in steward_private.platform_owners,
      // a table no client role can read or write. The actor is still derived
      // from auth.uid() and never accepted.
      //
      // steward_private.reconcile_holdings(uuid) was a THIRD entry here until
      // 2026-08-20, when it was found to be granted to authenticated with no
      // check of any kind — a confirmed cross-tenant read of another
      // organisation's stock. It had no argument because none existed. That
      // is the standard: an exception without a written argument is an
      // oversight wearing an exemption.
      //
      // is_member_of(p_org_id) and is_elevated_for(p_org_id) are boolean
      // PREDICATES about the caller's own relationship to an organisation:
      // "am I a member of X", "am I elevated into X". They answer a question
      // rather than acting on the organisation, and the only fact they can
      // reveal is one about the caller themselves, which the caller already
      // knows. They are the primitives from which the real scope checks are
      // built, so they cannot themselves derive the organisation — that would
      // make them unable to express the question.
      //
      // The distinction that separates these from the reconcile_holdings
      // breach: a predicate returns one boolean about the CALLER; that
      // function returned another organisation's DATA.
      //
      // Renaming a parameter to slip past this gate would be the wrong fix.
      // reconcile_holdings_full(p_org_id) is the fourth exception, and it
      // carries the same argument as apply_holding_delta: it is granted to NO
      // client role, so the parameter is a value supplied by a trusted
      // scheduled caller rather than a scope asserted by an untrusted one.
      // Granting it to authenticated would restore BOTH the denial of service
      // (a full-ledger scan, measured at ~5s per 2M movements) and a
      // cross-tenant read, in one step. Asserted by test, not by this comment.
      //
      // reconcile_in_transit(p_org_id) (Follow-up F1, 20261016100000) joins it
      // on the same argument: an owner-tier whole-organisation check,
      // granted to no client role ("reconcile_in_transit is not callable by
      // any client role", in-transit-reconciliation.test.ts). Called by a
      // client it would read another organisation's stock in transit.
      const allowed = [
        'apply_holding_delta',
        'begin_owner_elevation',
        'is_elevated_for',
        'is_member_of',
        'reconcile_holdings_full',
        'reconcile_in_transit',
      ];
      expect(rows.map((r) => r.proname)).toEqual(allowed);
    });
  });

  it('declares every nullable-column unique constraint as NULLS NOT DISTINCT', async () => {
    await withRollback(async (client) => {
      // Postgres treats nulls as distinct by default, so a unique constraint
      // spanning a nullable column silently never fires. This bit the stock
      // holdings design (caught in review) and then role_assignments (caught
      // in production code). Asserted globally so it cannot recur.
      // The NULLS NOT DISTINCT flag lives on pg_index, not pg_constraint.
      const UNIQUE_CONSTRAINTS = `
        select c.relname || '.' || con.conname as constraint_name,
               (not i.indnullsnotdistinct
                and exists (
                  select 1
                  from unnest(con.conkey) as k(attnum)
                  join pg_attribute a
                    on a.attrelid = con.conrelid and a.attnum = k.attnum
                  where not a.attnotnull
                )) as nulls_slip_through
        from pg_constraint con
        join pg_class c on c.oid = con.conrelid
        join pg_namespace n on n.oid = c.relnamespace
        join pg_index i on i.indexrelid = con.conindid
        where n.nspname in ('public','steward_private')
          and con.contype = 'u'
        order by 1
      `;
      const { rows } = await client.query(UNIQUE_CONSTRAINTS);
      expect(rows.length).toBeGreaterThanOrEqual(12); // 16 on 2026-10-13
      expect(rows.filter((r) => r.nulls_slip_through).map((r) => r.constraint_name)).toEqual([]);

      // Negative control: a plain UNIQUE over a nullable column.
      await client.query(`create table public.t7_unique_probe (org_id uuid not null, code text)`);
      await client.query(
        `alter table public.t7_unique_probe add constraint t7_unique_probe_key unique (org_id, code)`,
      );
      const { rows: caught } = await client.query(UNIQUE_CONSTRAINTS);
      expect(caught.filter((r) => r.nulls_slip_through).map((r) => r.constraint_name)).toEqual([
        't7_unique_probe.t7_unique_probe_key',
      ]);
    });
  });

  it('carries org_id in every foreign key between organisation-scoped tables', async () => {
    // Task 8 A3 (2026-10-14). Every one of these keys used to reference its
    // target by id alone, so only each function's own checks stopped a row in
    // one organisation pointing into another, and assign_role's scope location
    // did not check (20261013150000). A key on (org_id, column) referencing
    // (org_id, id) makes that impossible on every path (20261014092000). One
    // query text serves the gate, its coverage floor and its negative control.
    await withRollback(async (client) => {
      const TENANT_KEYS = `
        select src.relname || '.' || con.conname as fk,
               exists (
                 select 1 from unnest(con.conkey) k(attnum)
                 join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
                 where a.attname = 'org_id'
               ) as carries_org
        from pg_constraint con
        join pg_class src on src.oid = con.conrelid
        join pg_class tgt on tgt.oid = con.confrelid
        join pg_namespace n on n.oid = src.relnamespace
        where con.contype = 'f' and n.nspname in ('public','steward_private')
          and exists (select 1 from pg_attribute a where a.attrelid = src.oid
                        and a.attname = 'org_id' and not a.attisdropped)
          and exists (select 1 from pg_attribute a where a.attrelid = tgt.oid
                        and a.attname = 'org_id' and not a.attisdropped)
        order by 1
      `;
      const { rows } = await client.query(TENANT_KEYS);
      expect(rows.length).toBeGreaterThanOrEqual(33); // 33 on 2026-10-14
      expect(rows.filter((r) => !r.carries_org).map((r) => r.fk)).toEqual([]);

      // Negative control: two organisation-scoped probe tables joined by id alone.
      await client.query(`create table public.t8_fk_target (id uuid primary key, org_id uuid not null)`);
      await client.query(`
        create table public.t8_fk_source (
          id uuid primary key, org_id uuid not null,
          target_id uuid constraint t8_fk_source_target_fk references public.t8_fk_target (id))`);
      const { rows: caught } = await client.query(TENANT_KEYS);
      expect(caught.filter((r) => !r.carries_org).map((r) => r.fk)).toEqual(['t8_fk_source.t8_fk_source_target_fk']);
    });
  });

  it('takes the ledger lock before any row lock in every function that writes the ledger', async () => {
    // Task 8 D3-D6 (20261014093000). Ledger writes in one organisation must
    // run one at a time, so movements commit in seq order and no two writers
    // lock holdings in opposite orders. That holds only if EVERY writer takes
    // the organisation's ledger lock before its first row lock or ledger call;
    // one that forgot would reopen all four findings without failing a test.
    // Read from the function bodies; one function serves the gate, its
    // coverage floor and its negative control.
    await withRollback(async (client) => {
      // Wrappers whose first and only act is to call record_movement_impl,
      // which takes the lock itself. public.record_movement was one until
      // 20261014113000 (Task 8 C4); it now takes the lock first, to check the
      // key namespace under it, and is held to the rule like every writer.
      const WRAPPERS: string[] = [];
      const FIRST_LOCK_OR_WRITE =
        /for update|record_movement_impl\(|public\.record_movement\(|select_batches_fefo\(|insert into public\.stock_movements/;
      const check = async () => {
        const { rows } = await client.query(`
          select n.nspname || '.' || p.proname as fn, pg_get_functiondef(p.oid) as def
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public','steward_private') and p.prokind = 'f'`);
        const writers: string[] = [];
        const late: string[] = [];
        for (const { fn, def } of rows as Array<{ fn: string; def: string }>) {
          const at = def.indexOf('AS $function$');
          const body = at >= 0 ? def.slice(at) : def;
          if (!/record_movement_impl\(|public\.record_movement\(|insert into public\.stock_movements/.test(body)) continue;
          writers.push(fn);
          if (WRAPPERS.includes(fn)) {
            if (/for update/.test(body)) late.push(`${fn} (a wrapper that locks)`);
            continue;
          }
          const lockAt = body.indexOf(":ledger'");
          const firstAt = body.search(FIRST_LOCK_OR_WRITE);
          if (lockAt < 0 || (firstAt >= 0 && lockAt > firstAt)) late.push(fn);
        }
        return { writers, late };
      };
      const { writers, late } = await check();
      expect(writers.length).toBeGreaterThanOrEqual(8); // 8 on 2026-10-14
      expect(late).toEqual([]);

      // Negative control: a writer that calls the ledger without the lock.
      await client.query(`
        create function public.t8_ledger_lock_probe() returns void
        language plpgsql security definer set search_path = ''
        as $$ begin
          perform steward_private.record_movement_impl(
            null, null, null, null, null, null, null, null, null);
        end $$`);
      expect((await check()).late).toEqual(['public.t8_ledger_lock_probe']);
    });
  });

  it('refuses NaN in every numeric column', async () => {
    // Task 8 (2026-10-13). numeric accepts 'NaN', and Postgres sorts NaN above
    // every number, so a CHECK (quantity > 0) lets it through. A single NaN
    // receipt made a holding inexhaustible and invisible to reconciliation
    // (20261013171000). numeric(20,6) cannot hold Infinity, so NaN is the
    // only non-number to exclude, and every numeric column must exclude it by
    // a check constraint on that column. One query text serves the gate, its
    // coverage floor and its negative control.
    await withRollback(async (client) => {
      const NUMERIC_COLUMNS = `
        select c.relname || '.' || a.attname as col,
               exists (
                 select 1 from pg_constraint con
                 where con.conrelid = c.oid and con.contype = 'c'
                   and con.conkey = array[a.attnum]
                   and pg_get_constraintdef(con.oid) ~ '''NaN''::numeric'
               ) as excludes_nan
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public','steward_private')
          and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
          and a.atttypid = 'numeric'::regtype
        order by 1
      `;
      const { rows } = await client.query(NUMERIC_COLUMNS);
      expect(rows.length).toBeGreaterThanOrEqual(9); // 9 on 2026-10-13
      expect(rows.filter((r) => !r.excludes_nan).map((r) => r.col)).toEqual([]);

      // Negative control: a numeric column with no such check.
      await client.query(`create table public.t8_nan_probe (org_id uuid not null, q numeric(20,6))`);
      const { rows: caught } = await client.query(NUMERIC_COLUMNS);
      expect(caught.filter((r) => !r.excludes_nan).map((r) => r.col)).toEqual(['t8_nan_probe.q']);
    });
  });

  it('bounds the length and the characters of every text column', async () => {
    // Task 8 C5 (20261014112000). Every text column was unbounded, so
    // 100,000-character names were stored, and a right-to-left override was
    // accepted in an item code. Each text column now carries a length bound
    // and a character rule, as check constraints on that column alone (code
    // 64, name 200, note 2,000, system 64); a new text column without both
    // fails here. One query text serves the gate, its coverage floor and its
    // negative control.
    await withRollback(async (client) => {
      const TEXT_COLUMNS = `
        select c.relname || '.' || a.attname as col,
               exists (
                 select 1 from pg_constraint con
                 where con.conrelid = c.oid and con.contype = 'c' and con.conkey = array[a.attnum]
                   and strpos(pg_get_constraintdef(con.oid), 'char_length(' || a.attname || ') <= ') > 0
               ) as bounded,
               exists (
                 select 1 from pg_constraint con
                 where con.conrelid = c.oid and con.contype = 'c' and con.conkey = array[a.attnum]
                   and strpos(pg_get_constraintdef(con.oid), a.attname || ' !~ ') > 0
               ) as clean
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public','steward_private')
          and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
          and a.atttypid = 'text'::regtype
        order by 1
      `;
      const { rows } = await client.query(TEXT_COLUMNS);
      expect(rows.length).toBeGreaterThanOrEqual(29); // 29 on 2026-10-14
      expect(rows.filter((r) => !r.bounded || !r.clean).map((r) => r.col)).toEqual([]);

      // Negative control: a text column with neither check.
      await client.query(`create table public.t8_text_probe (org_id uuid not null, note text)`);
      const { rows: caught } = await client.query(TEXT_COLUMNS);
      expect(caught.filter((r) => !r.bounded || !r.clean).map((r) => r.col)).toEqual(['t8_text_probe.note']);
    });
  });

  it('checks the key namespace after the ledger lock in every function taking a client key', async () => {
    // Task 8 C4 (20261014113000). A key lived in one of three places and each
    // function looked only in its own, so one key could record two different
    // operations. Every client-callable function taking p_client_generated_id
    // must call steward_private.refuse_foreign_key_use, and after the ledger
    // lock, which is what makes the check race-free. Read from the function
    // bodies; one function serves the gate, its coverage floor and its
    // negative control.
    await withRollback(async (client) => {
      const check = async () => {
        const { rows } = await client.query(`
          select n.nspname || '.' || p.proname as fn, pg_get_functiondef(p.oid) as def
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.prokind = 'f'
            and 'p_client_generated_id' = any (p.proargnames)
            and has_function_privilege('authenticated', p.oid, 'execute')
          order by 1`);
        const missing: string[] = [];
        for (const { fn, def } of rows as Array<{ fn: string; def: string }>) {
          const body = def.slice(Math.max(0, def.indexOf('AS $function$')));
          const lockAt = body.indexOf(":ledger'");
          const callAt = body.indexOf('steward_private.refuse_foreign_key_use(p_client_generated_id');
          if (lockAt < 0 || callAt < 0 || callAt < lockAt) missing.push(fn);
        }
        return { takers: rows.map((r) => r.fn as string), missing };
      };
      const { takers, missing } = await check();
      expect(takers.length).toBeGreaterThanOrEqual(6); // 6 on 2026-10-14
      expect(missing).toEqual([]);

      // Negative control: a client function taking a key that never checks it.
      await client.query(`
        create function public.t8_key_probe(p_client_generated_id uuid) returns uuid
        language sql security definer set search_path = '' as 'select $1'`);
      await client.query('grant execute on function public.t8_key_probe(uuid) to authenticated');
      expect((await check()).missing).toEqual(['public.t8_key_probe']);
    });
  });

  it('records an audit entry in every client function that writes', async () => {
    // Administration plan Phase 0 (20261017090000). Design 6.10: who did what,
    // to which record, in the same transaction as the change. assign_role and
    // create_location wrote no audit entry, so a role assignment, a privilege
    // change, left no trail; nothing checked. Every volatile client-callable
    // definer function must now call write_audit itself or delegate to a
    // function that does, or be an argued exception. Read from the function
    // bodies; one function serves the gate, its coverage floor and its
    // negative control.
    // begin_owner_elevation writes its entry directly: the owner is not a member,
    // and write_audit derives the organisation from membership.
    const AUDITS =
      /steward_private\.write_audit\(|steward_private\.record_movement_impl\(|public\.record_movement\(|insert into public\.audit_log/;
    const EXCEPTIONS: Record<string, string> = {
      // Reading a notice is not an act on the organisation's records
      // (collaboration plan section 4.2); auditing it would double every entry.
      mark_notification_read: 'marks one of the caller\'s own notifications read',
      mark_all_notifications_read: 'marks the caller\'s own notifications read',
    };
    await withRollback(async (client) => {
      const check = async () => {
        const { rows } = await client.query(`
          select p.proname, pg_get_functiondef(p.oid) as def
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.prokind = 'f' and p.prosecdef and p.provolatile = 'v'
            and has_function_privilege('authenticated', p.oid, 'execute')
            and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
          order by 1`);
        const unaudited = (rows as Array<{ proname: string; def: string }>)
          .filter((r) => !AUDITS.test(r.def.slice(Math.max(0, r.def.indexOf('AS $function$')))))
          .filter((r) => !(r.proname in EXCEPTIONS))
          .map((r) => r.proname);
        return { names: rows.map((r) => r.proname as string), unaudited };
      };
      const { names, unaudited } = await check();
      expect(names.length).toBeGreaterThanOrEqual(25); // 31 on 2026-10-17
      // An exception must stay real: still a volatile client function.
      expect(Object.keys(EXCEPTIONS).filter((e) => !names.includes(e))).toEqual([]);
      expect(unaudited).toEqual([]);

      // Negative control: a client function that writes and records nothing.
      await client.query(`
        create function public.t9_unaudited_probe() returns void
        language sql volatile security definer set search_path = ''
        as $fn$ update public.organisations set name = name where false $fn$`);
      await client.query('grant execute on function public.t9_unaudited_probe() to authenticated');
      expect((await check()).unaudited).toEqual(['t9_unaudited_probe']);
    });
  });

  it('evaluates constant-argument helper calls once per query in policies and visibility helpers', async () => {
    // Axis E remedy R1. A helper call written bare in a policy or a query runs
    // once per row: visible_location_ids() ran detail_org_wide() and
    // current_org_id() once per location (2,002 of each, about 85 ms on every
    // list call), and the catalogue policies ran current_org_id() once per
    // row. A call whose arguments are constants can be a scalar subquery,
    // which Postgres evaluates once. A call taking the row's own value, such
    // as is_member_of(org_id), cannot, and is not this gate's concern. Read
    // from pg_policies and the helpers' bodies; one function serves the gate,
    // its coverage floor and its negative control.
    await withRollback(async (client) => {
      const CALL = /steward_private\.\w+\((?:\s*'[^']*'(?:::[\w.]+)?\s*)?\)/g;
      const check = async () => {
        const { rows } = await client.query(`
          select 'policy ' || tablename || '.' || policyname as obj,
                 coalesce(qual, '') || ' ' || coalesce(with_check, '') as text
          from pg_policies where schemaname in ('public','steward_private')
          union all
          select 'function ' || n.nspname || '.' || p.proname,
                 substr(pg_get_functiondef(p.oid), strpos(pg_get_functiondef(p.oid), 'AS $function$'))
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'steward_private'
            and (p.proname like 'visible\\_%' or p.proname = 'detail_org_wide')
          order by 1`);
        const bare: string[] = [];
        let wrapped = 0;
        for (const { obj, text } of rows as Array<{ obj: string; text: string }>) {
          for (const m of text.matchAll(CALL)) {
            if (/\(\s*select\s+$/i.test(text.slice(Math.max(0, m.index! - 30), m.index))) wrapped += 1;
            else bare.push(`${obj}: ${m[0]}`);
          }
        }
        return { objects: rows.length, wrapped, bare };
      };
      const { objects, wrapped, bare } = await check();
      expect(objects).toBeGreaterThanOrEqual(22); // 18 policies and 4 helpers on 2026-10-14
      expect(wrapped).toBeGreaterThanOrEqual(20);
      expect(bare).toEqual([]);

      // Negative control: a policy running current_org_id() once per row.
      await client.query(`create table public.t8_policy_probe (org_id uuid not null)`);
      await client.query(`
        create policy t8_policy_probe_select on public.t8_policy_probe for select
        using (org_id = steward_private.current_org_id())`);
      expect((await check()).bare).toEqual([
        'policy t8_policy_probe.t8_policy_probe_select: steward_private.current_org_id()',
      ]);
    });
  });

  it('keeps every set test in a policy out of an OR, where it cannot be an index condition', async () => {
    // The organisation-wide short circuit (2026-10-15) wrote three policies as
    // org_id = ... and (detail_org_wide() or id = any (visible_batch_ids())).
    // Inside the OR the set test cannot be an index condition, and at volume a
    // department member's 50-row read of batches walked all 29,981 of the
    // organisation's other batches
    // (docs/superpowers/plans/2026-10-15-org-wide-short-circuit.md §7). The gate
    // is coarse on purpose: a policy holding both an OR and an = ANY set test
    // fails it. One that needs both must first show on a seeded copy that its
    // set test is still an index condition (as visibility-cost.test.ts does for
    // batches), and then be named here. One function serves the gate, its
    // coverage floor and its negative control.
    await withRollback(async (client) => {
      const check = async () => {
        const { rows } = await client.query(`
          select tablename || '.' || policyname as policy,
                 coalesce(qual, '') || ' ' || coalesce(with_check, '') as text
          from pg_policies where schemaname in ('public','steward_private')
          order by 1`);
        const sets = (rows as Array<{ policy: string; text: string }>).filter((r) => /= ANY\b/.test(r.text));
        return { sets: sets.length, inOr: sets.filter((r) => /\bOR\b/.test(r.text)).map((r) => r.policy) };
      };
      const { sets, inOr } = await check();
      expect(sets).toBeGreaterThanOrEqual(3); // batches, serials, stock_ledger_snapshots on 2026-10-15
      expect(inOr).toEqual([]);

      // Negative control: the short circuit's shape on a probe table.
      await client.query(`create table public.t8_or_probe (org_id uuid not null, id uuid not null)`);
      await client.query(`
        create policy t8_or_probe_select on public.t8_or_probe for select
        using (org_id = (select steward_private.current_org_id())
               and ((select steward_private.detail_org_wide())
                    or id = any ((select steward_private.visible_batch_ids())::uuid[])))`);
      expect((await check()).inOr).toEqual(['t8_or_probe.t8_or_probe_select']);
    });
  });

  it('plans every list function per call, never generically', async () => {
    // Axis E remedy R3. The list functions filter with catch-alls such as
    // ($1 is null or status = $1). Under a generic plan none of them can be an
    // index condition, and the plan cache switched list_transfers to generic
    // plans at volume, where a department's transfer list walked all 37,110
    // transfers and an index on open transfers went unused. D2 had found
    // list_stock_movements never switching; one that does is enough to pin them
    // all. One query text serves the gate, its coverage floor and its negative
    // control.
    await withRollback(async (client) => {
      const LIST_FUNCTIONS = `
        select p.proname,
               'plan_cache_mode=force_custom_plan' = any (coalesce(p.proconfig, '{}')) as pinned
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'list\\_%'
        order by 1
      `;
      const { rows } = await client.query(LIST_FUNCTIONS);
      expect(rows.length).toBeGreaterThanOrEqual(6); // 6 on 2026-10-14
      expect(rows.filter((r) => !r.pinned).map((r) => r.proname)).toEqual([]);

      // Negative control: a list function left to the plan cache.
      await client.query(`
        create function public.list_unpinned_probe(p_limit int) returns setof int
        language sql stable security definer set search_path = '' as 'select 1'`);
      const { rows: caught } = await client.query(LIST_FUNCTIONS);
      expect(caught.filter((r) => !r.pinned).map((r) => r.proname)).toEqual(['list_unpinned_probe']);
    });
  });
});

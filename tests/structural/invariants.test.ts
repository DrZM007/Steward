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
    // second argument is an organisation-wide check with no resource to
    // validate first, so ordering cannot create the cross-tenant hole there.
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
      'public.assign_role',
      'public.begin_owner_elevation',
      'public.create_batch',
      'public.create_item',
      'public.create_item_category',
      'public.create_reason_code',
      'public.create_serial',
      'public.create_unit_of_measure',
      'public.deactivate_item',
      'public.define_item_attribute',
      'public.issue_stock_fefo',
      'public.reactivate_serial',
      'public.set_unit_conversion',
      'public.update_item',
      'steward_private.block_deactivation_with_children',
      'steward_private.block_disposed_serial_revival',
      'steward_private.current_org_id',
      'steward_private.has_permission',
      'steward_private.is_elevated_for',
      'steward_private.is_member_of',
      'steward_private.is_platform_owner',
      'steward_private.is_platform_owner_safe',
      'steward_private.my_permissions',
      'steward_private.protect_system_reason_codes',
      'steward_private.reconcile_holdings',
      'steward_private.reparent_descendants',
      'steward_private.seed_reason_codes',
      'steward_private.validate_item_attributes',
      'steward_private.write_audit',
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
      const covered = [
        'apply_holding_delta',
        'assign_role',
        'begin_owner_elevation',
        // Task 6 transfer write functions (20261013131000). Cross-scope coverage
        // in tests/inventory/transfers.test.ts:
        //   cancel_transfer, receive_transfer, write_off_transfer
        //       — "refuses another organisation transfer to every transfer
        //         function, as it refuses an absent one" (foreign and absent ids
        //         must produce the same message, the oracle case).
        //   dispatch_transfer
        //       — "refuses a destination belonging to another organisation at
        //         dispatch". Item, batch and serial are re-validated by
        //         record_movement_impl, covered as for record_movement.
        'cancel_transfer',
        // The D7 movement helpers (20260820300000). Each is a pure decision
        // over values the caller already supplied, or an org-scoped lookup
        // through site_timezone; none reveals anything a caller could not
        // already reach. Covered directly by
        // tests/inventory/movement-helpers.test.ts, which is the point of
        // extracting them — the in-transit permission fallback now has a test
        // rather than only a comment.
        'check_batch_expiry',
        'convert_quantity',
        'create_batch',
        'create_item',
        // Item catalogue additions, in tests/inventory/item-attributes.test.ts:
        //   create_item_category  — "will not attach another organisation's
        //                            category to an item"
        //   define_item_attribute — takes no entity identifier; its scoping is
        //                            proven by "scopes attribute definitions
        //                            per organisation"
        //   validate_item_attributes — internal, not granted to any client
        //                            role; derives the organisation itself
        'create_item_category',
        'create_location',
        'create_reason_code',
        'create_serial',
        'create_unit_of_measure',
        'deactivate_item',
        'define_item_attribute',
        'dispatch_transfer',
        'has_permission',
        'is_elevated_for',
        'is_member_of',
        // FEFO, in tests/inventory/fefo.test.ts:
        //   select_batches_fefo — "will not select from another
        //                          organisation's location"
        //   issue_stock_fefo    — issues only through record_movement, which
        //                          re-validates every identifier; its own
        //                          scoping is proven by "refuses without
        //                          issue_stock" and the selection test above.
        'issue_stock_fefo',
        // D2 pagination (20260907100000, 20260907110000). Cross-scope coverage
        // lives in tests/inventory/pagination.test.ts, and each entry names the
        // test exercising THE CROSS-ORG CASE, not a nearby one:
        //   list_audit_log       — "shows list_audit_log only the caller
        //                        organisation rows". It takes no entity
        //                        identifier, so its cross-scope risk is a
        //                        missing predicate rather than a foreign
        //                        argument: running as postgres under BYPASSRLS,
        //                        nothing outside its own body limits what it
        //                        returns. The test seeds a second organisation
        //                        and asserts none of its rows come back.
        //   list_stock_holdings  — "refuses a foreign location to
        //                        list_stock_holdings, indistinguishably from an
        //                        absent one".
        //   list_stock_movements — "answers identically for a foreign item and
        //                        an item that does not exist". The oracle case
        //                        rather than merely the refusal case: a foreign
        //                        identifier and an absent one must produce the
        //                        same message, or the function enumerates
        //                        another tenant's catalogue.
        //   list_stock_movements_by_seq — "does not leak another organisation
        //                        via a seq cursor harvested from it". seq is
        //                        GLOBALLY unique rather than per organisation,
        //                        so a cursor from a victim's movement is
        //                        meaningful input here in a way a per-org
        //                        counter would not be; the test hands the
        //                        attacker exactly that value.
        'list_audit_log',
        'list_stock_holdings',
        'list_stock_movements',
        'list_stock_movements_by_seq',
        // Task 6 list functions (20261013120000), in tests/inventory/transfers.test.ts:
        //   list_transfer_discrepancies — "refuses another organisation transfer
        //                        to list_transfer_discrepancies, indistinguishably
        //                        from an absent one".
        //   list_transfers       — "shows list_transfers only the caller
        //                        organisation transfers" (the missing-predicate
        //                        risk, as for list_audit_log) and "refuses a
        //                        cursor from another organisation exactly as it
        //                        refuses an absent one" (the oracle case).
        'list_transfer_discrepancies',
        'list_transfers',
        'next_serial_state',
        // reactivate_serial — "will not reactivate another organisation's
        //                      serial", in tests/inventory/serial-lifecycle.test.ts
        'reactivate_serial',
        'receive_transfer',
        'reconcile_holdings',
        // reconcile_holdings_full — whole-organisation scan, NOT granted to
        //   any client role. Asserted by "reconcile_holdings_full is not
        //   callable by any client role" in
        //   tests/inventory/reconciliation-scale.test.ts, not claimed here.
        'reconcile_holdings_full',
        'record_movement',
        // record_movement_impl — the full ledger write, carrying
        //   p_operation_id. NOT granted to any client role, which is asserted
        //   by "record_movement_impl is not callable by any client role" in
        //   tests/inventory/ledger-integrity.test.ts rather than claimed here.
        //   Its cross-scope behaviour is the same as record_movement's, which
        //   delegates to it, and is covered by "will not move stock at another
        //   organisation's location" in tests/inventory/movements.test.ts.
        'record_movement_impl',
        // resolve_reason_code — derives the organisation from auth.uid(). It
        //   briefly took p_org_id and was a cross-tenant existence oracle over
        //   another organisation's reason-code vocabulary; the gate below
        //   caught it before it reached a passing suite. Covered by "does not
        //   reveal another organisation's reason-code vocabulary" in
        //   tests/inventory/spec-conformance.test.ts.
        'resolve_reason_code',
        'resolve_required_permission',
        'reverse_movement',
        'select_batches_fefo',
        'set_unit_conversion',
        'site_of',
        'site_timezone',
        'update_item',
        'validate_item_attributes',
        // Pure function of its integer argument: no lookup, no caller state, no
        // entity identifier, so there is no foreign identifier to hand it. Its
        // behaviour is covered by "refuses a limit above the ceiling rather
        // than clamping it" AND "accepts a limit at the ceiling" — both halves,
        // because a guard that only ever blocks is an outage.
        'validate_page_limit',
        'validate_serial_placement',
        'write_audit',
        'write_off_transfer',
      ];
      expect(rows.map((r) => r.proname)).toEqual(covered);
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
      const allowed = [
        'apply_holding_delta',
        'begin_owner_elevation',
        'is_elevated_for',
        'is_member_of',
        'reconcile_holdings_full',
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
});

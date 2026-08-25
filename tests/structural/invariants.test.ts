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
describe('structural invariants', () => {
  it('grants execute to neither anon nor public on any routine', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select n.nspname || '.' || p.proname as fn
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
          and (has_function_privilege('anon', p.oid, 'execute')
            or has_function_privilege('public', p.oid, 'execute'))
        order by 1
      `);
      expect(rows.map((r) => r.fn)).toEqual([]);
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
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select table_name || ' / ' || grantee || ' / ' || privilege_type as grant_found
        from information_schema.role_table_grants
        where table_schema = 'public'
          and grantee in ('anon','authenticated')
          and privilege_type <> 'SELECT'
        order by 1
      `);
      expect(rows.map((r) => r.grant_found)).toEqual([]);
    });
  });

  it('grants authenticated SELECT on every org-scoped table', async () => {
    // The complement of the gate above, and the half that was missing when
    // units_of_measure, unit_conversions and items shipped with a correct
    // org-scoped SELECT policy but no SELECT grant. A policy decides WHICH
    // rows a role may see; the grant decides whether it may look at all.
    // Reading the migration, the two are indistinguishable — the table looks
    // readable either way. Only asking the database separates them.
    //
    // Scoped to tables carrying org_id, which is every table holding tenant
    // data by the project's own rule.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname as table_missing_select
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
          and not has_table_privilege('authenticated', c.oid, 'select')
        order by 1
      `);
      expect(rows.map((r) => r.table_missing_select)).toEqual([]);
    });
  });

  it('grants anon nothing at all on any table', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select table_name || ' / ' || privilege_type as grant_found
        from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'anon'
        order by 1
      `);
      expect(rows.map((r) => r.grant_found)).toEqual([]);
    });
  });

  it('protects every append-only table against TRUNCATE by trigger', async () => {
    // A row-level DELETE trigger does not fire on TRUNCATE, so an append-only
    // table needs a statement-level trigger as well or the whole trail can be
    // erased in one statement.
    await withRollback(async (client) => {
      const appendOnly = ['audit_log'];
      const { rows } = await client.query(
        `select c.relname, t.tgname
         from pg_trigger t
         join pg_class c on c.oid = t.tgrelid
         where c.relname = any($1) and not t.tgisinternal
           and (t.tgtype & 32) <> 0`,
        [appendOnly],
      );
      const covered = new Set(rows.map((r) => r.relname));
      expect([...appendOnly].filter((t) => !covered.has(t))).toEqual([]);
    });
  });

  it('pins search_path on every security definer function', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select n.nspname || '.' || p.proname as fn
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public','steward_private')
          and p.prosecdef
          and (p.proconfig is null
               or not exists (
                 select 1 from unnest(p.proconfig) cfg where cfg like 'search_path=%'
               ))
        order by 1
      `);
      expect(rows.map((r) => r.fn)).toEqual([]);
    });
  });

  it('enables and forces RLS on every public table', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and (c.relrowsecurity = false or c.relforcerowsecurity = false)
        order by 1
      `);
      expect(rows.map((r) => r.relname)).toEqual([]);
    });
  });

  it('gives every public table an org_id column', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and c.relname <> 'organisations'
          and not exists (
            select 1 from information_schema.columns col
            where col.table_schema = 'public'
              and col.table_name = c.relname
              and col.column_name = 'org_id'
          )
        order by 1
      `);
      expect(rows.map((r) => r.relname)).toEqual([]);
    });
  });

  it('uses timestamptz rather than timestamp everywhere', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select table_name || '.' || column_name as col
        from information_schema.columns
        where table_schema = 'public'
          and data_type = 'timestamp without time zone'
        order by 1
      `);
      expect(rows.map((r) => r.col)).toEqual([]);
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
      //                           organisation's conversion"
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
      //   site_timezone      — takes a location id but returns only a
      //                        timezone string, and joins the location to its
      //                        site within one org_id. There is no
      //                        organisation-specific fact in a timezone name;
      //                        a foreign or absent location yields the 'UTC'
      //                        fallback, proven by "falls back to UTC for a
      //                        location with no site ancestor".
      //   site_of            — same shape as site_timezone: joins the location
      //                        to its site within one org_id and returns a
      //                        site id the caller must already be able to see
      //                        to have supplied the location. Exercised by the
      //                        cross-site transfer tests in
      //                        tests/inventory/ledger-rules.test.ts.
      const covered = [
        'apply_holding_delta',
        'assign_role',
        'begin_owner_elevation',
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
        // reactivate_serial — "will not reactivate another organisation's
        //                      serial", in tests/inventory/serial-lifecycle.test.ts
        'reactivate_serial',
        'record_movement',
        'reverse_movement',
        'select_batches_fefo',
        'set_unit_conversion',
        'site_of',
        'site_timezone',
        'update_item',
        'validate_item_attributes',
        'write_audit',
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
      const allowed = [
        'apply_holding_delta',
        'begin_owner_elevation',
        'is_elevated_for',
        'is_member_of',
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
      const { rows } = await client.query(`
        select c.relname || '.' || con.conname as constraint_name
        from pg_constraint con
        join pg_class c on c.oid = con.conrelid
        join pg_namespace n on n.oid = c.relnamespace
        join pg_index i on i.indexrelid = con.conindid
        where n.nspname = 'public'
          and con.contype = 'u'
          and not i.indnullsnotdistinct
          and exists (
            select 1
            from unnest(con.conkey) as k(attnum)
            join pg_attribute a
              on a.attrelid = con.conrelid and a.attnum = k.attnum
            where not a.attnotnull
          )
        order by 1
      `);
      expect(rows.map((r) => r.constraint_name)).toEqual([]);
    });
  });
});

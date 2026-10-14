-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Visibility evaluated once per query, not once per row (axis E remedy R1; plan
-- docs/superpowers/plans/2026-10-14-axis-e-remedies.md, approved 2026-10-14).
--
-- THE COST. visible_location_ids() tested every location of the organisation,
-- calling detail_org_wide() and current_org_id() for each: 2,002 of each and
-- 83-102 ms on every list call, for every reader, at 2,002 locations (85-99% of
-- each call's server time; docs/superpowers/plans/2026-10-14-axis-e-volume.md
-- section 8). visible_batch_ids() and visible_serial_ids() called
-- current_org_id() once per movement row, and twelve policies called a
-- constant-argument helper once per row.
--
-- THE CHANGE. visible_location_ids() reads the organisation and the
-- organisation-wide flag once, as scalar subqueries, and for a scoped member
-- finds the locations under each scope through the path index. Same rule, same
-- result. In detail_org_wide(), visible_batch_ids(), visible_serial_ids() and
-- the twelve policies every helper call whose arguments are constants becomes a
-- scalar subquery, which Postgres evaluates once. is_member_of(org_id) takes the
-- row's own value and is unchanged. Function bodies generated from the live
-- definitions; the policies' expressions are their own deparsed text with only
-- those calls wrapped.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION steward_private.visible_location_ids()
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Evaluated once per query (axis E remedy R1, 20261014120000): the
  -- organisation and the organisation-wide flag as scalar subqueries, and for a
  -- scoped member the locations under each of their scopes found through the
  -- path index, instead of testing every location of the organisation with a
  -- helper call per row (2,002 of each, 83-102 ms on every list call).
  select case
    when (select steward_private.detail_org_wide()) then (
      select coalesce(array_agg(l.id), '{}')
      from public.locations l
      where l.org_id = (select steward_private.current_org_id()))
    else (
      select coalesce(array_agg(distinct l.id), '{}')
      from public.role_assignments ra
      join public.roles r on r.id = ra.role_id
      join public.locations scope on scope.id = ra.scope_location_id and scope.org_id = ra.org_id
      join public.locations l on l.org_id = scope.org_id and l.path operator(public.<@) scope.path
      where ra.user_id = (select auth.uid())
        and ra.org_id = (select steward_private.current_org_id())
        and r.permissions && array[
          'receive_stock', 'issue_stock', 'transfer_within_site',
          'transfer_between_sites', 'adjust_stock', 'view_stock_detail'
        ]::public.permission_key[])
  end;
$function$;

comment on function steward_private.visible_location_ids() is
  'Steward — created by Dr Ziyaad Moolla. The locations at which the caller may see stock detail (Task 8 A4): every location in the organisation for an organisation-wide holder of a stock-handling key or view_stock_detail, otherwise each location at or beneath a scope where they hold one. The list functions filter by it, and the RLS policy on stock_ledger_snapshots reads it once per query; executable by authenticated, no parameter. Since 20261014120000 (axis E remedy R1) it evaluates the organisation and the organisation-wide flag once per query, and finds a scoped member''s locations from their scopes through the path index, rather than calling two helpers once per location of the organisation.';

CREATE OR REPLACE FUNCTION steward_private.detail_org_wide()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (
    select 1
    from public.role_assignments ra
    join public.roles r on r.id = ra.role_id
    where ra.user_id = (select auth.uid())
      and ra.org_id = (select steward_private.current_org_id())
      and ra.scope_location_id is null
      and r.permissions && array[
        'receive_stock', 'issue_stock', 'transfer_within_site',
        'transfer_between_sites', 'adjust_stock', 'view_stock_detail'
      ]::public.permission_key[]
  );
$function$;

comment on function steward_private.detail_org_wide() is
  'Steward — created by Dr Ziyaad Moolla. Whether the caller may see stock detail everywhere in their organisation: a stock-handling key or view_stock_detail held organisation-wide (Task 8 A4). Called by the RLS policies on batches and serials and by visible_location_ids, so it is executable by authenticated; it takes no parameter and answers only about the caller. Since 20261014120000 (axis E remedy R1) its helper calls are scalar subqueries, evaluated once per query rather than once per row.';

CREATE OR REPLACE FUNCTION steward_private.visible_batch_ids()
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case
    when (select steward_private.detail_org_wide()) then (
      select coalesce(array_agg(b.id), '{}')
      from public.batches b
      where b.org_id = (select steward_private.current_org_id()))
    else (
      -- Every location's stock arrives by a movement INTO it, so "has been
      -- at a visible location" is "some movement brought it to one".
      select coalesce(array_agg(distinct m.batch_id), '{}')
      from public.stock_movements m
      where m.org_id = (select steward_private.current_org_id())
        and m.batch_id is not null
        and m.to_location_id = any ((select steward_private.visible_location_ids())::uuid[]))
  end;
$function$;

comment on function steward_private.visible_batch_ids() is
  'Steward — created by Dr Ziyaad Moolla. The batches the caller may see (Task 8 A4, the author chose to restrict them): all of the organisation''s for an organisation-wide detail holder, otherwise those some movement has brought to a location the caller can see. Read once per query by the RLS policy on batches; executable by authenticated, no parameter. Since 20261014120000 (axis E remedy R1) its helper calls are scalar subqueries, evaluated once per query rather than once per row.';

CREATE OR REPLACE FUNCTION steward_private.visible_serial_ids()
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case
    when (select steward_private.detail_org_wide()) then (
      select coalesce(array_agg(s.id), '{}')
      from public.serials s
      where s.org_id = (select steward_private.current_org_id()))
    else (
      select coalesce(array_agg(distinct m.serial_id), '{}')
      from public.stock_movements m
      where m.org_id = (select steward_private.current_org_id())
        and m.serial_id is not null
        and m.to_location_id = any ((select steward_private.visible_location_ids())::uuid[]))
  end;
$function$;

comment on function steward_private.visible_serial_ids() is
  'Steward — created by Dr Ziyaad Moolla. The serials the caller may see (Task 8 A4): all of the organisation''s for an organisation-wide detail holder, otherwise those some movement has brought to a location the caller can see. Read once per query by the RLS policy on serials; executable by authenticated, no parameter. Since 20261014120000 (axis E remedy R1) its helper calls are scalar subqueries, evaluated once per query rather than once per row.';

alter policy audit_log_read_own_org on public.audit_log
  using ((steward_private.is_member_of(org_id) AND (select steward_private.has_permission('export_audit_log'::permission_key))));

alter policy batches_select on public.batches
  using (((org_id = (select steward_private.current_org_id())) AND (id = ANY (( SELECT steward_private.visible_batch_ids() AS visible_batch_ids)::uuid[]))));

alter policy item_attribute_definitions_select on public.item_attribute_definitions
  using ((org_id = (select steward_private.current_org_id())));

alter policy item_categories_select on public.item_categories
  using ((org_id = (select steward_private.current_org_id())));

alter policy items_select on public.items
  using ((org_id = (select steward_private.current_org_id())));

alter policy reason_codes_select on public.reason_codes
  using ((org_id = (select steward_private.current_org_id())));

alter policy serials_select on public.serials
  using (((org_id = (select steward_private.current_org_id())) AND (id = ANY (( SELECT steward_private.visible_serial_ids() AS visible_serial_ids)::uuid[]))));

alter policy stock_holdings_select on public.stock_holdings
  using ((org_id = (select steward_private.current_org_id())));

alter policy stock_ledger_snapshots_select on public.stock_ledger_snapshots
  using (((org_id = (select steward_private.current_org_id())) AND (location_id = ANY (( SELECT steward_private.visible_location_ids() AS visible_location_ids)::uuid[]))));

alter policy stock_movements_select on public.stock_movements
  using ((org_id = (select steward_private.current_org_id())));

alter policy unit_conversions_select on public.unit_conversions
  using ((org_id = (select steward_private.current_org_id())));

alter policy units_of_measure_select on public.units_of_measure
  using ((org_id = (select steward_private.current_org_id())));

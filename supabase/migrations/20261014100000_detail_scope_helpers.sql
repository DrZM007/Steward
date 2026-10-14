-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Who may see stock detail, computed once per call (Task 8 A4 and A5).
--
-- The author's rule (2026-10-14,
-- docs/superpowers/plans/2026-10-14-a4-detail-scoping.md): a member sees stock
-- detail at a location when they hold a stock-handling key (receive_stock,
-- issue_stock, transfer_within_site, transfer_between_sites, adjust_stock) or
-- view_stock_detail at a scope covering it, "covering" being has_permission's
-- rule (organisation-wide, at the location, or at an ancestor). Batches and
-- serials are visible only once they have been at such a location. These
-- helpers take NO parameters: they answer about the caller alone, so they add
-- no identifier to probe, and the read surfaces call them once per query.
-- The next two migrations apply them.
-- ---------------------------------------------------------------------------

create function steward_private.has_permission_org_wide(p_key public.permission_key)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.role_assignments ra
    join public.roles r on r.id = ra.role_id
    where ra.user_id = (select auth.uid())
      and ra.org_id = steward_private.current_org_id()
      and ra.scope_location_id is null
      and p_key = any (r.permissions)
  );
$$;

comment on function steward_private.has_permission_org_wide(public.permission_key) is
  'Steward — created by Dr Ziyaad Moolla. Whether the caller holds a key ORGANISATION-WIDE. has_permission(key, NULL) means "held at any scope", which nine functions used as if it meant organisation-wide, so a holder scoped to one department read the whole audit log, reconciled every location, created new sites and edited the shared catalogue (Task 8 A5). Those checks call this instead. Internal: a client has no use for it.';

revoke execute on function steward_private.has_permission_org_wide(public.permission_key)
  from public, anon, authenticated;

create function steward_private.detail_org_wide()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.role_assignments ra
    join public.roles r on r.id = ra.role_id
    where ra.user_id = (select auth.uid())
      and ra.org_id = steward_private.current_org_id()
      and ra.scope_location_id is null
      and r.permissions && array[
        'receive_stock', 'issue_stock', 'transfer_within_site',
        'transfer_between_sites', 'adjust_stock', 'view_stock_detail'
      ]::public.permission_key[]
  );
$$;

comment on function steward_private.detail_org_wide() is
  'Steward — created by Dr Ziyaad Moolla. Whether the caller may see stock detail everywhere in their organisation: a stock-handling key or view_stock_detail held organisation-wide (Task 8 A4). Called by the RLS policies on batches and serials and by visible_location_ids, so it is executable by authenticated; it takes no parameter and answers only about the caller.';

create function steward_private.visible_location_ids()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(l.id), '{}')
  from public.locations l
  where l.org_id = steward_private.current_org_id()
    and (
      steward_private.detail_org_wide()
      or exists (
        select 1
        from public.role_assignments ra
        join public.roles r on r.id = ra.role_id
        join public.locations scope on scope.id = ra.scope_location_id and scope.org_id = ra.org_id
        where ra.user_id = (select auth.uid())
          and ra.org_id = l.org_id
          and r.permissions && array[
            'receive_stock', 'issue_stock', 'transfer_within_site',
            'transfer_between_sites', 'adjust_stock', 'view_stock_detail'
          ]::public.permission_key[]
          and l.path operator(public.<@) scope.path
      )
    );
$$;

comment on function steward_private.visible_location_ids() is
  'Steward — created by Dr Ziyaad Moolla. The locations at which the caller may see stock detail (Task 8 A4): every location in the organisation for an organisation-wide holder of a stock-handling key or view_stock_detail, otherwise each location at or beneath a scope where they hold one. The list functions filter by it, and the RLS policy on stock_ledger_snapshots reads it once per query; executable by authenticated, no parameter.';

create function steward_private.visible_batch_ids()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when steward_private.detail_org_wide() then (
      select coalesce(array_agg(b.id), '{}')
      from public.batches b
      where b.org_id = steward_private.current_org_id())
    else (
      -- Every location's stock arrives by a movement INTO it, so "has been
      -- at a visible location" is "some movement brought it to one".
      select coalesce(array_agg(distinct m.batch_id), '{}')
      from public.stock_movements m
      where m.org_id = steward_private.current_org_id()
        and m.batch_id is not null
        and m.to_location_id = any ((select steward_private.visible_location_ids())::uuid[]))
  end;
$$;

comment on function steward_private.visible_batch_ids() is
  'Steward — created by Dr Ziyaad Moolla. The batches the caller may see (Task 8 A4, the author chose to restrict them): all of the organisation''s for an organisation-wide detail holder, otherwise those some movement has brought to a location the caller can see. Read once per query by the RLS policy on batches; executable by authenticated, no parameter.';

create function steward_private.visible_serial_ids()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when steward_private.detail_org_wide() then (
      select coalesce(array_agg(s.id), '{}')
      from public.serials s
      where s.org_id = steward_private.current_org_id())
    else (
      select coalesce(array_agg(distinct m.serial_id), '{}')
      from public.stock_movements m
      where m.org_id = steward_private.current_org_id()
        and m.serial_id is not null
        and m.to_location_id = any ((select steward_private.visible_location_ids())::uuid[]))
  end;
$$;

comment on function steward_private.visible_serial_ids() is
  'Steward — created by Dr Ziyaad Moolla. The serials the caller may see (Task 8 A4): all of the organisation''s for an organisation-wide detail holder, otherwise those some movement has brought to a location the caller can see. Read once per query by the RLS policy on serials; executable by authenticated, no parameter.';

revoke execute on function steward_private.detail_org_wide() from public, anon;
revoke execute on function steward_private.visible_location_ids() from public, anon;
revoke execute on function steward_private.visible_batch_ids() from public, anon;
revoke execute on function steward_private.visible_serial_ids() from public, anon;
grant execute on function steward_private.detail_org_wide() to authenticated;
grant execute on function steward_private.visible_location_ids() to authenticated;
grant execute on function steward_private.visible_batch_ids() to authenticated;
grant execute on function steward_private.visible_serial_ids() to authenticated;

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Collaboration stage, Part A: the availability directory
-- (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 3,
-- approved 2026-10-16 with every recommendation, Q1-Q11).
--
-- Design section 7.3: separating "knowing something exists" from "seeing its
-- detail". A holder of view_cross_department_availability sees which
-- departments hold an item, in coarse bands, and nothing else: no quantity,
-- batch, expiry or history. Two bands (Q2): in_stock and none. A low band needs
-- a threshold per item and place, which is stage 2's reorder point.
--
-- What counts: holdings of the item at the department or anywhere beneath it,
-- except at or beneath a private location, and for a batch only while it is
-- unexpired in its site's local date (expired stock cannot be issued, so it is
-- not available). In-transit stock never counts: the in-transit location is a
-- root under no site and no department.
--
-- What is listed: active departments in the caller's availability set (under
-- any scope where they hold the key, or all for an organisation-wide holder),
-- with no private location at or above them. An inactive item, or one whose
-- category is excluded from availability, answers exactly as an absent one.
--
-- The holdings read uses stock_holdings_item_idx (org_id, item_id), which
-- already exists, so no index is added here.
-- ---------------------------------------------------------------------------

create function steward_private.visible_locations_for_key(p_key public.permission_key)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $function$
  -- The locations under any scope where the caller holds p_key, or every
  -- location of the organisation for an organisation-wide holder. The shape of
  -- visible_location_ids() (axis E remedy R1): the organisation and the
  -- caller as scalar subqueries, evaluated once per query, and a scoped
  -- member's locations found through the path index.
  select case
    when exists (
      select 1
      from public.role_assignments ra
      join public.roles r on r.id = ra.role_id
      where ra.user_id = (select auth.uid())
        and ra.org_id = (select steward_private.current_org_id())
        and ra.scope_location_id is null
        and p_key = any (r.permissions)) then (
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
        and p_key = any (r.permissions))
  end;
$function$;

comment on function steward_private.visible_locations_for_key(public.permission_key) is
  'Steward — created by Dr Ziyaad Moolla. The locations under any scope where the caller holds the given key, or every location of the caller''s organisation for an organisation-wide holder (collaboration stage, 20261016110000). Used by the availability directory for view_cross_department_availability and by request visibility for raise_request and approve_request. Evaluated once per query, like visible_location_ids(). INTERNAL: granted to no client role; it answers only for the caller, but is reached only from functions that have already derived the organisation.';

revoke execute on function steward_private.visible_locations_for_key(public.permission_key)
  from public, anon, authenticated;

create function public.list_item_availability(p_item_id uuid, p_after_id uuid, p_limit integer)
returns table (location_id uuid, location_name text, band text)
language plpgsql
stable
security definer
set search_path = ''
set plan_cache_mode = force_custom_plan
as $function$
#variable_conflict use_column
declare
  v_org_id uuid;
  v_limit  int;
  v_set    uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- An inactive item, or one in a category excluded from availability, answers
  -- exactly as an absent one: exclusion must reveal nothing (design 6.2, 7.3).
  if not exists (
    select 1
    from public.items i
    left join public.item_categories c on c.id = i.category_id and c.org_id = i.org_id
    where i.id = p_item_id and i.org_id = v_org_id and i.is_active
      and not coalesce(c.excluded_from_availability, false)
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- A caller without the key anywhere gets an empty set and so no rows: the
  -- directory degrades like every visibility-filtered read, never by refusing.
  v_set := steward_private.visible_locations_for_key('view_cross_department_availability');

  if p_after_id is not null and not exists (
    select 1 from public.locations d
    where d.id = p_after_id and d.org_id = v_org_id and d.kind = 'department'
      and d.id = any (v_set)
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    with stocked as (
      -- Where the item is available: held, not in a private place, and for a
      -- batch not yet expired in its site's local date. The inner join to the
      -- site also drops the in-transit location, which has none.
      select distinct l.path
      from public.stock_holdings h
      join public.locations l on l.id = h.location_id and l.org_id = h.org_id
      join public.locations s
        on s.org_id = l.org_id and s.kind = 'site'
       and s.path operator(public.=) public.subpath(l.path, 0, 1)
      left join public.batches b on b.id = h.batch_id and b.org_id = h.org_id
      where h.org_id = v_org_id and h.item_id = p_item_id and h.quantity > 0
        and (h.batch_id is null or b.expiry_date >= (timezone(s.timezone, now()))::date)
        and not exists (
          select 1 from public.locations pv
          where pv.org_id = v_org_id and pv.is_private
            and l.path operator(public.<@) pv.path)
    )
    select d.id, d.name,
           case when exists (select 1 from stocked x where x.path operator(public.<@) d.path)
                then 'in_stock' else 'none' end
    from public.locations d
    where d.org_id = v_org_id and d.kind = 'department' and d.is_active
      and d.id = any (v_set)
      and not exists (
        select 1 from public.locations pv
        where pv.org_id = v_org_id and pv.is_private
          and d.path operator(public.<@) pv.path)
      and (p_after_id is null or d.id > p_after_id)
    order by d.id
    limit v_limit;
end;
$function$;

comment on function public.list_item_availability(uuid, uuid, integer) is
  'Steward — created by Dr Ziyaad Moolla. The availability directory (design 7.3; collaboration stage Part A, 20261016110000): one row per active, non-private department in the caller''s availability set (view_cross_department_availability), with a band, in_stock or none, from the item''s holdings at or beneath it, excluding private places, the in-transit location and expired batches. No quantity, batch, expiry or history leaves it: enough to know who to ask. An inactive or availability-excluded item, another organisation''s item and an absent one answer alike (42704), as do a foreign and an absent cursor. Keyset-paged by location id, ceiling 200, planned per call.';

revoke execute on function public.list_item_availability(uuid, uuid, integer) from public, anon;
grant execute on function public.list_item_availability(uuid, uuid, integer) to authenticated;

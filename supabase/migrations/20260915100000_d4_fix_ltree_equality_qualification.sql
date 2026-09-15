-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Fix for 20260915090000 (D4): the equality rewrite used a bare `=` between
-- two ltree values. Under search_path = '' that operator cannot be resolved,
-- and every call raised:
--
--   operator does not exist: public.ltree = public.ltree
--
-- 33 tests failed — every path through site_of and site_timezone, which is
-- record_movement, reverse_movement, select_batches_fefo and the expiry check.
--
-- FOURTH instance of this root cause. 20260816180028 recorded the third and
-- warned "worth remembering when the inventory core adds more ltree work".
-- It was not remembered. The two new parity tests caught it immediately, but
-- only after the push, because they passed against the old implementation
-- before it — a parity test cannot fail until the rewrite exists.
--
-- WHY operator(public.=) AND NOT ::text: 20260816180028 sidestepped the
-- operator by comparing text forms. That is exact for ltree, but a cast on
-- the column side prevents the planner using an index on path, and an index
-- probe is the entire point of D4. The schema-qualified operator keeps the
-- comparison on the ltree type.

create or replace function steward_private.site_timezone(p_location_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_tz     text;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select s.timezone into v_tz
  from public.locations l
  join public.locations s
    on s.path operator(public.=) public.subpath(l.path, 0, 1)
   and s.org_id = v_org_id
   and s.kind = 'site'
  where l.id = p_location_id
    and l.org_id = v_org_id;

  return coalesce(v_tz, 'UTC');
end;
$$;

create or replace function steward_private.site_of(p_location_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_site   uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select s.id into v_site
  from public.locations l
  join public.locations s
    on s.path operator(public.=) public.subpath(l.path, 0, 1)
   and s.org_id = v_org_id
   and s.kind = 'site'
  where l.id = p_location_id
    and l.org_id = v_org_id;

  return v_site;
end;
$$;

comment on function steward_private.site_timezone(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Derives the caller organisation from auth.uid(); a foreign location resolves to nothing. Previously leaked foreign timezones — see 20260820250000. D4 (20260915090000, fixed 20260915100000): equality probe on subpath(path,0,1) instead of a GiST subtree join — a site can never have a parent (root_kinds_have_no_parent), so this is provably equivalent. ltree equality must be written operator(public.=) under search_path = ''. Behaviour, including the in_transit UTC fallback, is unchanged.';

comment on function steward_private.site_of(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Derives the caller organisation from auth.uid(); a foreign location resolves to null. Previously pivoted a child location id to a foreign parent site id — see 20260820250000. D4 (20260915090000, fixed 20260915100000): equality probe on subpath(path,0,1) instead of a GiST subtree join — a site can never have a parent (root_kinds_have_no_parent), so this is provably equivalent. ltree equality must be written operator(public.=) under search_path = ''. Behaviour, including the in_transit null fallback, is unchanged.';

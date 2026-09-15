-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D4 (round-two review, R2) — site_of and site_timezone rewritten from a
-- GiST subtree containment join to an equality probe on the first path
-- label. Behaviour-identical rewrite; no signature change, no grant change.
--
-- WHY THE EQUALITY FORM IS SAFE, not merely convenient: a site can never
-- have a parent —
--
--   constraint root_kinds_have_no_parent check (
--     (kind in ('site','in_transit') and parent_id is null) or
--     (kind not in ('site','in_transit') and parent_id is not null)
--   )
--
-- — so a site is always a path root, so a location's site ancestor is
-- always its path's first label, subpath(l.path, 0, 1). This follows from
-- the constraint the table enforces, not from how create_location happens
-- to build paths today.
--
-- THE CASE THAT MUST NOT MOVE: in_transit is also a root, by the same
-- constraint, so its first label is itself — a location of kind
-- 'in_transit', not 'site'. The join below still finds nothing for it, and
-- site_timezone still falls through to the 'UTC' fallback exactly as the
-- subtree form did. That fallback's narrowed meaning ("yours, but
-- rootless") was the subject of the 2026-08-20 cross-tenant fix
-- (20260820250000) and is untouched here — both organisation predicates
-- stay bound to the CALLER's derived v_org_id, not to each other.
--
-- Pinned by two new direct tests (tests/inventory/tenant-isolation.test.ts):
-- a site asked about itself, and a genuine in_transit root — the random-UUID
-- fallback test already in that file never reaches the join at all, since
-- the row does not exist, so it proved nothing about either real case.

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
    on s.path = public.subpath(l.path, 0, 1)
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
    on s.path = public.subpath(l.path, 0, 1)
   and s.org_id = v_org_id
   and s.kind = 'site'
  where l.id = p_location_id
    and l.org_id = v_org_id;

  return v_site;
end;
$$;

comment on function steward_private.site_timezone(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Derives the caller organisation from auth.uid(); a foreign location resolves to nothing. Previously leaked foreign timezones — see 20260820250000. D4 (20260915090000): rewritten from a GiST subtree join to an equality probe on subpath(path,0,1) — a site can never have a parent (root_kinds_have_no_parent), so this is provably equivalent, not merely faster. Behaviour, including the in_transit UTC fallback, is unchanged.';

comment on function steward_private.site_of(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Derives the caller organisation from auth.uid(); a foreign location resolves to null. Previously pivoted a child location id to a foreign parent site id — see 20260820250000. D4 (20260915090000): rewritten from a GiST subtree join to an equality probe on subpath(path,0,1) — a site can never have a parent (root_kinds_have_no_parent), so this is provably equivalent, not merely faster. Behaviour, including the in_transit null fallback, is unchanged.';

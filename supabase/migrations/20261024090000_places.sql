-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Administration plan, Phase 2: places
-- (docs/superpowers/plans/2026-10-17-administration-surface.md section 5,
-- approved 2026-10-17 with every recommendation, Q1-Q10).
--
-- Who needs what:
--   rename_location           manage_locations at the place, or above it
--   set_location_private      configure_departments at the place, or above it
--                             (Q5: discovery visibility is per-department
--                             configuration, design 12)
--   deactivate_location,      manage_locations at the place's PARENT, and
--   reactivate_location       organisation-wide for a site. A refinement of the
--                             plan, which said "at the place", chosen by the
--                             author on 2026-10-24 and recorded in the plan's
--                             section 14: create_location decides at the parent
--                             (and organisation-wide for a new site, Task 8 A5),
--                             so whoever may create a place under its parent may
--                             retire and restore it. At the place, a keeper
--                             scoped to a department could deactivate that
--                             department, or reactivate one a higher scope had
--                             deactivated.
--
-- The in-transit location is system-owned and not user-manageable (spec 6.7):
-- every function here refuses it (42501), as create_location refuses creating
-- one. A private place leaves the availability directory at once, with
-- everything beneath it (list_item_availability already reads is_private by
-- subtree). Deactivation keeps the trigger's refusals (active children 23503;
-- stock, open transfers 55000); reactivation is refused beneath an inactive
-- parent (55000), so an active place never sits under an inactive one.
--
-- CONCURRENCY. Deactivation is client-reachable for the first time, so three
-- races the trigger cannot see on its own are closed here:
--   - a place created beneath one being deactivated: create_location now reads
--     the parent FOR SHARE (one counted edit to its live definition), and
--     deactivate_location locks the place FOR UPDATE, so whichever comes second
--     waits and then sees the first;
--   - a place reactivated beneath one being deactivated: reactivate_location
--     reads the parent FOR SHARE, the same way;
--   - stock moved into, or a transfer opened at, a place being deactivated:
--     deactivate_location takes the organisation's ledger lock before any row
--     lock, as every ledger writer does, so a movement either commits first
--     (and the trigger sees its stock) or waits and then finds the place
--     deactivated (record_movement_impl and dispatch_transfer refuse it).
--
-- Every function audits (the Phase 0 gate checks it), validates the place
-- against the caller's organisation before any grant (a foreign place answers
-- as an absent one, 42704), and is idempotent by state: a rename to the current
-- name, hiding a hidden place, deactivating an inactive one and the like change
-- nothing and record nothing.
-- ---------------------------------------------------------------------------

-- create_location, generated from its live definition with one counted edit:
-- the parent read takes FOR SHARE.
CREATE OR REPLACE FUNCTION public.create_location(p_parent_id uuid, p_kind location_kind, p_name text, p_timezone text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_id          uuid := gen_random_uuid();
  v_parent_path public.ltree;
  v_path        public.ltree;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- In-transit locations are system-owned. The in-transit permission rule
  -- reads a null-site location as the system one, so a caller able to create
  -- one could route stock between sites without transfer_between_sites
  -- (reproduced 2026-10-13, Task 6 plan section 3).
  if p_kind = 'in_transit' then
    raise exception 'in-transit locations are system-owned and cannot be created'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST. The parent must exist, be active, and belong to the
  -- caller's organisation before any permission on it is evaluated.
  if p_parent_id is not null then
    -- FOR SHARE (administration plan Phase 2, 20261024090000): a
    -- deactivation of the parent waits for this creation to commit and then
    -- sees the new child; a creation that waited on a deactivation reads the
    -- parent inactive here and refuses. Without the lock both could commit
    -- and leave an active place beneath an inactive one.
    select l.path into v_parent_path
    from public.locations l
    where l.id = p_parent_id and l.org_id = v_org_id and l.is_active
    for share;

    if v_parent_path is null then
      raise exception 'parent location not found in this organisation'
        using errcode = '42704';
    end if;
  end if;

  -- GRANT SECOND.
  -- A new root (a site) belongs to the whole organisation, so it needs
  -- manage_locations organisation-wide, not merely somewhere (Task 8 A5).
  if not (case when p_parent_id is null
               then steward_private.has_permission_org_wide('manage_locations')
               else steward_private.has_permission('manage_locations', p_parent_id) end) then
    raise exception 'not permitted: manage_locations is required'
      using errcode = '42501';
  end if;

  if p_kind = 'site' and p_timezone is null then
    raise exception 'timezone is required for a site' using errcode = '22004';
  end if;

  if p_timezone is not null and not exists (
    select 1 from pg_catalog.pg_timezone_names tz where tz.name = p_timezone
  ) then
    raise exception 'unknown timezone: %', p_timezone using errcode = '22023';
  end if;

  if p_parent_id is null then
    v_path := steward_private.uuid_to_label(v_id)::public.ltree;
  else
    -- v_parent_path was resolved above; the ltree concatenation operator must
    -- be schema-qualified because search_path is pinned to ''.
    v_path := v_parent_path operator(public.||)
              steward_private.uuid_to_label(v_id)::public.ltree;
  end if;

  insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
  values (v_id, v_org_id, p_parent_id, p_kind, p_name, v_path, p_timezone);

  -- Design 6.10: every place is recorded as it is created; the structure
  -- every scope hangs from is not changed silently (administration plan
  -- Phase 0, 20261017090000).
  perform steward_private.write_audit(
    'create_location', 'locations', v_id, null,
    jsonb_build_object('kind', p_kind, 'parent_id', p_parent_id, 'name', p_name,
                       'timezone', p_timezone));

  return v_id;
end;
$function$;

comment on function public.create_location(uuid, public.location_kind, text, text) is
  'Steward — created by Dr Ziyaad Moolla. Creates a location in the caller''s organisation. The parent is validated as the caller''s before manage_locations is evaluated (resource before grant). Refuses kind in_transit (42501): in-transit locations are system-owned, and the in-transit permission rule depends on it. A caller-made in-transit location turned a cross-site transfer into two intra-site ones (Task 6 Phase 0, 2026-10-13). Since 20261014102000 a new site (no parent) needs manage_locations organisation-wide. Since 20261017090000 every new location is audited (administration plan Phase 0). Since 20261024090000 the parent is read FOR SHARE, so a creation and a deactivation of the parent cannot both commit: whichever comes second waits and sees the first (administration plan Phase 2).';

-- ---------------------------------------------------------------------------
-- Rename and privacy: decided at the place.
-- ---------------------------------------------------------------------------

create function public.rename_location(p_location_id uuid, p_name text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_l      public.locations;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the place must be the caller's organisation's.
  select * into v_l
  from public.locations l
  where l.id = p_location_id and l.org_id = v_org_id
  for update;

  if v_l.id is null then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  -- The in-transit location is system-owned (spec 6.7).
  if v_l.kind = 'in_transit' then
    raise exception 'the in-transit location is system-owned and cannot be changed'
      using errcode = '42501';
  end if;

  -- GRANT SECOND: manage_locations at the place, or above it.
  if not steward_private.has_permission('manage_locations', v_l.id) then
    raise exception 'not permitted: manage_locations is required at this place'
      using errcode = '42501';
  end if;

  if p_name is null then
    raise exception 'a place needs a name' using errcode = '22023';
  end if;

  -- Nothing to change: nothing done, nothing recorded.
  if p_name = v_l.name then
    return;
  end if;

  -- The name's length, characters and uniqueness under the parent are the
  -- column's own constraints (23514, 23505), which hold on every path.
  update public.locations l set name = p_name where l.id = v_l.id;

  perform steward_private.write_audit(
    'rename_location', 'locations', v_l.id,
    jsonb_build_object('name', v_l.name),
    jsonb_build_object('name', p_name));
end;
$function$;

comment on function public.rename_location(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Renames a place (administration plan Phase 2, 20261024090000). Needs manage_locations at the place or above it. The name keeps the column''s bounds and stays unique under its parent (23505). The in-transit location is system-owned and refused (42501, spec 6.7). A rename to the current name changes and records nothing. A foreign place answers as an absent one (42704). Audited, before and after.';

create function public.set_location_private(p_location_id uuid, p_private boolean)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_l      public.locations;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the place must be the caller's organisation's.
  select * into v_l
  from public.locations l
  where l.id = p_location_id and l.org_id = v_org_id
  for update;

  if v_l.id is null then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if v_l.kind = 'in_transit' then
    raise exception 'the in-transit location is system-owned and cannot be changed'
      using errcode = '42501';
  end if;

  -- GRANT SECOND: configure_departments at the place, or above it (Q5).
  if not steward_private.has_permission('configure_departments', v_l.id) then
    raise exception 'not permitted: configure_departments is required at this place'
      using errcode = '42501';
  end if;

  if p_private is null then
    raise exception 'a place is private or not: true or false' using errcode = '22023';
  end if;

  if p_private = v_l.is_private then
    return;
  end if;

  update public.locations l set is_private = p_private where l.id = v_l.id;

  perform steward_private.write_audit(
    'set_location_private', 'locations', v_l.id,
    jsonb_build_object('is_private', v_l.is_private),
    jsonb_build_object('is_private', p_private));
end;
$function$;

comment on function public.set_location_private(uuid, boolean) is
  'Steward — created by Dr Ziyaad Moolla. Marks a place private or not (administration plan Phase 2, 20261024090000). Needs configure_departments at the place or above it (Q5: discovery visibility is per-department configuration, design 12). A private place leaves the availability directory at once, with everything beneath it (design 6.1). The in-transit location is system-owned and refused (42501, spec 6.7). Setting what is already set changes and records nothing. A foreign place answers as an absent one (42704). Audited, before and after.';

-- ---------------------------------------------------------------------------
-- Deactivation and reactivation: decided at the parent, as creation is.
-- ---------------------------------------------------------------------------

create function public.deactivate_location(p_location_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_l      public.locations;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock, before any row lock, as every ledger
  -- writer takes it: a movement or transfer at this place either commits
  -- first, and the trigger below sees its stock or its open transfer, or
  -- waits and then finds the place deactivated.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

  -- RESOURCE FIRST. FOR UPDATE: a creation or reactivation beneath this
  -- place holds it FOR SHARE, so this waits for it and then sees the child.
  select * into v_l
  from public.locations l
  where l.id = p_location_id and l.org_id = v_org_id
  for update;

  if v_l.id is null then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if v_l.kind = 'in_transit' then
    raise exception 'the in-transit location is system-owned and cannot be changed'
      using errcode = '42501';
  end if;

  -- GRANT SECOND, at the parent, as create_location decides creation there;
  -- a site, which has none, organisation-wide (the author, 2026-10-24).
  if not (case when v_l.parent_id is null
               then steward_private.has_permission_org_wide('manage_locations')
               else steward_private.has_permission('manage_locations', v_l.parent_id) end) then
    raise exception 'not permitted: manage_locations is required at the place''s parent, or organisation-wide for a site'
      using errcode = '42501';
  end if;

  if not v_l.is_active then
    return;
  end if;

  -- locations_block_deactivation refuses active children (23503), stock and
  -- open transfers (55000).
  update public.locations l set is_active = false where l.id = v_l.id;

  perform steward_private.write_audit(
    'deactivate_location', 'locations', v_l.id,
    jsonb_build_object('is_active', true),
    jsonb_build_object('is_active', false));
end;
$function$;

comment on function public.deactivate_location(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Deactivates a place (administration plan Phase 2, 20261024090000). Needs manage_locations at the place''s parent, or organisation-wide for a site: the rule create_location applies to creation, chosen by the author on 2026-10-24 over the plan''s "at the place", so a place''s own keeper cannot retire it. The locations_block_deactivation trigger still refuses active children (23503), stock and open transfers (55000). Takes the organisation''s ledger lock before any row lock and holds the place FOR UPDATE, so a concurrent movement, transfer, creation or reactivation at or beneath it either commits first and is seen, or waits and is refused. The in-transit location is system-owned and refused (42501, spec 6.7). Deactivating an inactive place changes and records nothing. A foreign place answers as an absent one (42704). Audited.';

create function public.reactivate_location(p_location_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id        uuid;
  v_l             public.locations;
  v_parent_active boolean;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the place must be the caller's organisation's.
  select * into v_l
  from public.locations l
  where l.id = p_location_id and l.org_id = v_org_id
  for update;

  if v_l.id is null then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if v_l.kind = 'in_transit' then
    raise exception 'the in-transit location is system-owned and cannot be changed'
      using errcode = '42501';
  end if;

  -- GRANT SECOND, at the parent, as for deactivation: a place's own keeper
  -- cannot undo its parent's decision.
  if not (case when v_l.parent_id is null
               then steward_private.has_permission_org_wide('manage_locations')
               else steward_private.has_permission('manage_locations', v_l.parent_id) end) then
    raise exception 'not permitted: manage_locations is required at the place''s parent, or organisation-wide for a site'
      using errcode = '42501';
  end if;

  if v_l.is_active then
    return;
  end if;

  -- Never an active place beneath an inactive one. FOR SHARE: a deactivation
  -- of the parent waits for this to commit and then sees the active child
  -- (23503); a reactivation that waited on the parent's deactivation reads it
  -- inactive here.
  if v_l.parent_id is not null then
    select p.is_active into v_parent_active
    from public.locations p
    where p.id = v_l.parent_id and p.org_id = v_org_id
    for share;

    if not v_parent_active then
      raise exception 'cannot reactivate a place beneath an inactive one: reactivate its parent first'
        using errcode = '55000';
    end if;
  end if;

  update public.locations l set is_active = true where l.id = v_l.id;

  perform steward_private.write_audit(
    'reactivate_location', 'locations', v_l.id,
    jsonb_build_object('is_active', false),
    jsonb_build_object('is_active', true));
end;
$function$;

comment on function public.reactivate_location(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Reactivates a place (administration plan Phase 2, 20261024090000). Needs manage_locations at the place''s parent, or organisation-wide for a site, as deactivation does, so a place''s own keeper cannot undo its parent''s decision. Refused beneath an inactive parent (55000), which it reads FOR SHARE so that a concurrent deactivation of the parent and this cannot both commit. The in-transit location is system-owned and refused (42501, spec 6.7). Reactivating an active place changes and records nothing. A foreign place answers as an absent one (42704). Audited.';

revoke execute on function public.rename_location(uuid, text) from public, anon;
revoke execute on function public.set_location_private(uuid, boolean) from public, anon;
revoke execute on function public.deactivate_location(uuid) from public, anon;
revoke execute on function public.reactivate_location(uuid) from public, anon;
grant execute on function public.rename_location(uuid, text) to authenticated;
grant execute on function public.set_location_private(uuid, boolean) to authenticated;
grant execute on function public.deactivate_location(uuid) to authenticated;
grant execute on function public.reactivate_location(uuid) to authenticated;

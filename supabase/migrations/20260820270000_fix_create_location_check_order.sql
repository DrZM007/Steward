-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- create_location evaluated the grant before validating the parent.
--
-- Found by the new ordering gate on the day it was written — and it is the
-- ORIGINAL instance of this defect, the one that started the pattern.
--
-- HANDOFF section 12 records create_location as having been "saved by
-- independently re-checking the parent's organisation". That is accurate, and
-- it is also the whole problem: it was MITIGATED, never fixed. The function
-- passed p_parent_id to has_permission first and only afterwards confirmed the
-- parent belonged to the caller's organisation, so its safety depended
-- entirely on has_permission having been repaired in 20260818064002. Safety by
-- inheritance, again.
--
-- Four later functions repeated the same shape (create_reason_code,
-- update_item, and two earlier drafts), each time because the original was
-- left standing as the example to copy. Fixing the example matters more than
-- fixing any single copy.
--
-- The reordering is behaviour-preserving for a legitimate caller: a valid
-- parent in the caller's organisation reaches the same permission check and
-- the same insert. What changes is the FOREIGN-parent case, which now returns
-- "parent location not found in this organisation" rather than
-- "not permitted: manage_locations is required" — the honest answer, and one
-- that does not send a user to an administrator to be granted a permission
-- they already hold.

create or replace function public.create_location(
  p_parent_id uuid,
  p_kind public.location_kind,
  p_name text,
  p_timezone text default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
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

  -- RESOURCE FIRST. The parent must exist, be active, and belong to the
  -- caller's organisation before any permission on it is evaluated.
  if p_parent_id is not null then
    select l.path into v_parent_path
    from public.locations l
    where l.id = p_parent_id and l.org_id = v_org_id and l.is_active;

    if v_parent_path is null then
      raise exception 'parent location not found in this organisation'
        using errcode = '42704';
    end if;
  end if;

  -- GRANT SECOND.
  if not steward_private.has_permission('manage_locations', p_parent_id) then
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

  return v_id;
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;

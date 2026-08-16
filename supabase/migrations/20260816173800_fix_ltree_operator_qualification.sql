-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Fix: ltree operators must be schema-qualified under search_path = ''.
--
-- Pinning search_path to '' is required on every security definer function,
-- but it applies to OPERATOR resolution as well as function and table names.
-- `path || label` failed with "operator does not exist: public.ltree ||
-- public.ltree" because there is no search path in which to find it.
--
-- The subtree operator <@ was already written as operator(public.<@); the
-- concatenation operator was missed. Anywhere an operator from an extension
-- is used inside a pinned-search_path function, it needs the same treatment.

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
    select l.path into v_parent_path
    from public.locations l
    where l.id = p_parent_id and l.org_id = v_org_id and l.is_active;

    if v_parent_path is null then
      raise exception 'parent location not found in this organisation'
        using errcode = '42704';
    end if;

    v_path := v_parent_path operator(public.||)
              steward_private.uuid_to_label(v_id)::public.ltree;
  end if;

  insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
  values (v_id, v_org_id, p_parent_id, p_kind, p_name, v_path, p_timezone);

  return v_id;
end;
$$;

create or replace function steward_private.reparent_descendants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.path is distinct from old.path then
    update public.locations l
    set path = new.path operator(public.||)
               public.subpath(l.path, public.nlevel(old.path))
    where l.path operator(public.<@) old.path
      and l.id <> new.id;
  end if;
  return new;
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function steward_private.is_member_of(uuid)                        to authenticated;
grant execute on function steward_private.current_org_id()                          to authenticated;
grant execute on function steward_private.my_permissions()                          to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid) to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                       to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)                      to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;

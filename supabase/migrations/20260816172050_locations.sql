-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The location hierarchy: sites, departments, storage locations, in-transit.
--
-- One self-referencing table rather than separate tables per kind. This
-- handles the motivating example (Lab and Pharmacy under one site, with site
-- totals summing everything beneath) and the depth a research site actually
-- needs, such as a specific temperature-monitored fridge inside the lab.

create type public.location_kind as enum ('site','department','storage','in_transit');

create table public.locations (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete restrict,
  parent_id   uuid references public.locations(id) on delete restrict,
  kind        public.location_kind not null,
  name        text not null check (length(trim(name)) > 0),
  -- Materialised path. ltree labels permit only alphanumerics and
  -- underscore, so uuids are stored with hyphens replaced.
  path        ltree not null,
  -- Sites carry the timezone that defines report boundaries and the moment
  -- a batch counts as expired. Without it "the daily Pharmacy log" has no
  -- defined start and end.
  timezone    text,
  is_private  boolean not null default false,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),

  constraint locations_name_unique
    unique nulls not distinct (org_id, parent_id, name),

  constraint site_has_timezone check (
    (kind = 'site'  and timezone is not null) or
    (kind <> 'site' and timezone is null)
  ),

  -- Sites and the in-transit holding are roots; everything else hangs off a
  -- parent.
  constraint root_kinds_have_no_parent check (
    (kind in ('site','in_transit') and parent_id is null) or
    (kind not in ('site','in_transit') and parent_id is not null)
  )
);

-- GiST index makes subtree queries indexed rather than sequential scans.
-- Without it the site rollup degrades badly as locations accumulate.
create index locations_path_gist_idx on public.locations using gist (path);
create index locations_org_idx       on public.locations (org_id);
create index locations_parent_idx    on public.locations (parent_id);

create function steward_private.uuid_to_label(p_id uuid)
returns text
language sql
immutable
set search_path = ''
as $$ select replace(p_id::text, '-', '_'); $$;

-- ---------------------------------------------------------------------------
-- Creation.
-- ---------------------------------------------------------------------------

create function public.create_location(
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
    -- Scoping the lookup to the caller's organisation is what stops a caller
    -- grafting a location onto another organisation's tree by passing its id.
    select l.path into v_parent_path
    from public.locations l
    where l.id = p_parent_id and l.org_id = v_org_id and l.is_active;

    if v_parent_path is null then
      raise exception 'parent location not found in this organisation'
        using errcode = '42704';
    end if;

    v_path := v_parent_path || steward_private.uuid_to_label(v_id)::public.ltree;
  end if;

  insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
  values (v_id, v_org_id, p_parent_id, p_kind, p_name, v_path, p_timezone);

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Path maintenance.
--
-- Reparenting must rewrite every descendant path. Stale paths silently break
-- every rollup query, so this is enforced by trigger rather than left to
-- application code to remember.
-- ---------------------------------------------------------------------------

create function steward_private.reparent_descendants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.path is distinct from old.path then
    update public.locations l
    set path = new.path || public.subpath(l.path, public.nlevel(old.path))
    where l.path operator(public.<@) old.path
      and l.id <> new.id;
  end if;
  return new;
end;
$$;

create trigger locations_reparent
  after update of path on public.locations
  for each row execute function steward_private.reparent_descendants();

-- A location holding active children cannot be deactivated: the children
-- would become unreachable while still holding stock.
create function steward_private.block_deactivation_with_children()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.is_active and not new.is_active then
    if exists (
      select 1 from public.locations c
      where c.parent_id = new.id and c.is_active
    ) then
      raise exception 'cannot deactivate a location with active child locations'
        using errcode = '23503';
    end if;
  end if;
  return new;
end;
$$;

create trigger locations_block_deactivation
  before update of is_active on public.locations
  for each row execute function steward_private.block_deactivation_with_children();

-- ---------------------------------------------------------------------------
-- Now that locations exist, role assignment scope can reference them, and
-- permission checks can walk the subtree.
-- ---------------------------------------------------------------------------

alter table public.role_assignments
  add constraint role_assignments_scope_fk
  foreign key (scope_location_id) references public.locations(id) on delete restrict;

-- Completes the scope model the implementation review left partial: a role
-- scoped to a site now covers the departments and storage beneath it.
-- Without this every scoped role would have to be assigned location by
-- location, which staff would work around by over-granting.
create or replace function steward_private.has_permission(
  p_key public.permission_key,
  p_location_id uuid default null
)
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
      and p_key = any (r.permissions)
      and (
        ra.scope_location_id is null
        or p_location_id is null
        or ra.scope_location_id = p_location_id
        or exists (
          select 1
          from public.locations scope_loc, public.locations target_loc
          where scope_loc.id = ra.scope_location_id
            and target_loc.id = p_location_id
            and target_loc.path operator(public.<@) scope_loc.path
        )
      )
  );
$$;

-- ---------------------------------------------------------------------------
-- Row-level security.
-- ---------------------------------------------------------------------------

alter table public.locations enable row level security;
alter table public.locations force  row level security;

create policy locations_read_own_org
  on public.locations for select to authenticated
  using (steward_private.is_member_of(org_id));

grant select on public.locations to authenticated;

-- ---------------------------------------------------------------------------
-- Execution grants.
--
-- ALTER DEFAULT PRIVILEGES does not apply to objects created by the
-- migration runner, so every migration creating functions must revoke
-- explicitly and re-grant. See the 2026-08-07 implementation review.
-- ---------------------------------------------------------------------------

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

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Permission keys, roles, and role assignment.
--
-- Three layers kept separate on purpose:
--   permission keys - system-defined, fixed at deploy time
--   roles           - data, composed by administrators from those keys
--   assignments     - bind a user to a role, optionally scoped to a location

-- The complete capability set. Defining these in code rather than as user
-- data keeps the security surface finite, enumerable, and testable: you can
-- list every capability the system has and write a test for each.
--
-- Keys for features arriving in later stages exist now and simply have
-- nothing to gate until their feature ships. This avoids migrating the
-- permission model every time a stage lands.
create type public.permission_key as enum (
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'transfer_between_sites',
  'view_stock_detail',
  'view_cross_department_availability',
  'raise_request',
  'approve_request',
  'perform_stocktake',
  'adjust_stock',
  'backdate_movement',
  'manage_users',
  'manage_roles',
  'manage_item_catalogue',
  'manage_locations',
  'view_reports',
  'export_audit_log',
  'configure_departments'
);

create table public.roles (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete restrict,
  name         text not null check (length(trim(name)) > 0),
  permissions  public.permission_key[] not null default '{}',
  created_at   timestamptz not null default now(),
  unique (org_id, name)
);

create table public.role_assignments (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references public.organisations(id) on delete restrict,
  user_id            uuid not null,
  role_id            uuid not null references public.roles(id) on delete restrict,
  -- Null means organisation-wide. Otherwise the assignment applies to this
  -- location and, once the hierarchy exists, everything beneath it. The
  -- foreign key is added in the locations migration.
  scope_location_id  uuid,
  created_at         timestamptz not null default now(),
  unique (org_id, user_id, role_id, scope_location_id)
);

create index role_assignments_user_idx on public.role_assignments (user_id);
create index roles_org_idx             on public.roles (org_id);

-- ---------------------------------------------------------------------------
-- Permission resolution.
-- ---------------------------------------------------------------------------

-- Every permission the caller holds, ignoring scope. Used by the escalation
-- check, which asks what the assigner can grant rather than where.
create function steward_private.my_permissions()
returns public.permission_key[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(distinct p order by p), '{}'::public.permission_key[])
  from public.role_assignments ra
  join public.roles r on r.id = ra.role_id
  cross join lateral unnest(r.permissions) as p
  where ra.user_id = (select auth.uid());
$$;

-- Scope-aware check. p_location_id null asks "anywhere at all".
--
-- Location-scoped checking is completed in the locations migration, which
-- extends this to walk the ltree subtree so a role scoped to a site covers
-- the departments beneath it. Until then an assignment with a null scope
-- applies organisation-wide and a non-null scope matches exactly.
create function steward_private.has_permission(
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
      and p_key = any (r.permissions)
      and (
        ra.scope_location_id is null
        or p_location_id is null
        or ra.scope_location_id = p_location_id
      )
  );
$$;

-- ---------------------------------------------------------------------------
-- Role assignment.
--
-- A privileged write, therefore a function rather than a table grant.
--
-- The acting user and the organisation are derived inside the function and
-- are never parameters. Accepting either would let a caller act as anyone,
-- and because security definer functions bypass RLS there is no second gate
-- behind this one.
-- ---------------------------------------------------------------------------

create function public.assign_role(
  p_user_id uuid,
  p_role_id uuid,
  p_scope_location_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id           uuid;
  v_role_permissions public.permission_key[];
  v_my_permissions   public.permission_key[];
  v_missing          public.permission_key;
  v_assignment_id    uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('manage_users') then
    raise exception 'not permitted: manage_users is required'
      using errcode = '42501';
  end if;

  -- Scoping the lookup to the caller's organisation is what stops a caller
  -- assigning another organisation's role by passing its id.
  select r.permissions into v_role_permissions
  from public.roles r
  where r.id = p_role_id and r.org_id = v_org_id;

  if v_role_permissions is null then
    raise exception 'role not found in this organisation' using errcode = '42704';
  end if;

  if not exists (
    select 1 from public.memberships m
    where m.user_id = p_user_id and m.org_id = v_org_id and m.is_active
  ) then
    raise exception 'target user is not an active member of this organisation'
      using errcode = '42704';
  end if;

  -- No privilege escalation: a user may not grant what they do not hold.
  -- Without this, manage_users silently becomes "become an administrator".
  v_my_permissions := steward_private.my_permissions();
  foreach v_missing in array v_role_permissions loop
    if not (v_missing = any (v_my_permissions)) then
      raise exception 'cannot grant a permission you do not hold: %', v_missing
        using errcode = '42501';
    end if;
  end loop;

  insert into public.role_assignments (org_id, user_id, role_id, scope_location_id)
  values (v_org_id, p_user_id, p_role_id, p_scope_location_id)
  returning id into v_assignment_id;

  return v_assignment_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security.
-- ---------------------------------------------------------------------------

alter table public.roles            enable row level security;
alter table public.roles            force  row level security;
alter table public.role_assignments enable row level security;
alter table public.role_assignments force  row level security;

create policy roles_read_own_org
  on public.roles for select to authenticated
  using (steward_private.is_member_of(org_id));

create policy role_assignments_read_own_org
  on public.role_assignments for select to authenticated
  using (steward_private.is_member_of(org_id));

grant select on public.roles            to authenticated;
grant select on public.role_assignments to authenticated;

grant execute on function steward_private.my_permissions() to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid)
  to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid) to authenticated;

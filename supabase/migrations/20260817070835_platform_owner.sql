-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The platform owner tier, with break-glass elevation.
--
-- Lives in steward_private, outside any organisation's role tables and
-- unreachable from inside a tenant. Anything an organisation administrator
-- can edit they can also remove or grant to someone else, so maintenance
-- access held as an ordinary role would not be maintenance access at all.

create table steward_private.platform_owners (
  user_id     uuid primary key,
  note        text,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Break-glass, not standing access.
--
-- The tier holds platform administration permanently — schema, deployment,
-- configuration, system health. It does NOT hold standing read access to any
-- organisation's operational data. Reaching that requires an explicit
-- elevation which is time-boxed, reason-tagged, logged distinctly, and
-- visible to the organisation it targets.
--
-- Rationale: once there are customers, one account with permanent
-- unrestricted access across every organisation is a single compromise away
-- from exposing all of them. Logging an intrusion is not preventing one. It
-- is also difficult to defend "the developer can read everything at any
-- time" to a customer's compliance officer. Break-glass is stronger for the
-- customer and better cover for the Author: a bounded, justified, auditable
-- record rather than an unbounded standing right.
-- ---------------------------------------------------------------------------

create table public.owner_elevations (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organisations(id) on delete restrict,
  owner_user_id   uuid not null,
  reason          text not null check (length(trim(reason)) > 0),
  granted_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  constraint elevation_expires_after_grant check (expires_at > granted_at)
);

create index owner_elevations_active_idx
  on public.owner_elevations (org_id, expires_at desc);
create index owner_elevations_owner_idx
  on public.owner_elevations (owner_user_id, expires_at desc);

-- ---------------------------------------------------------------------------
-- Owner predicates.
-- ---------------------------------------------------------------------------

create function steward_private.is_platform_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from steward_private.platform_owners o
    where o.user_id = (select auth.uid())
  );
$$;

-- Replaces the stub created alongside the audit log, which hard-coded false
-- because this table did not yet exist. Owner actions are now genuinely
-- flagged, so audit_log.is_owner_action can be trusted from here on.
create or replace function steward_private.is_platform_owner_safe()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from steward_private.platform_owners o
    where o.user_id = (select auth.uid())
  );
$$;

create function steward_private.is_elevated_for(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.owner_elevations e
    where e.org_id = p_org_id
      and e.owner_user_id = (select auth.uid())
      and e.expires_at > now()
  );
$$;

-- ---------------------------------------------------------------------------
-- Raising an elevation.
-- ---------------------------------------------------------------------------

create function public.begin_owner_elevation(
  p_org_id uuid,
  p_reason text,
  p_minutes integer default 30
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not steward_private.is_platform_owner() then
    raise exception 'not a platform owner' using errcode = '42501';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a reason is required for owner elevation'
      using errcode = '22004';
  end if;

  if p_minutes is null or p_minutes < 1 or p_minutes > 480 then
    raise exception 'elevation must be between 1 and 480 minutes'
      using errcode = '22023';
  end if;

  if not exists (select 1 from public.organisations o where o.id = p_org_id) then
    raise exception 'organisation not found' using errcode = '42704';
  end if;

  insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
  values (p_org_id, (select auth.uid()), p_reason,
          now() + make_interval(mins => p_minutes))
  returning id into v_id;

  -- Written directly rather than through write_audit, because the target
  -- organisation is the one being entered, not the caller's own — and
  -- write_audit deliberately derives the organisation from membership.
  insert into public.audit_log
    (org_id, actor_user_id, action, entity_table, entity_id, after, is_owner_action)
  values
    (p_org_id, (select auth.uid()), 'owner_elevation_granted', 'owner_elevations', v_id,
     jsonb_build_object('reason', p_reason, 'minutes', p_minutes), true);

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security.
-- ---------------------------------------------------------------------------

alter table steward_private.platform_owners enable row level security;
alter table steward_private.platform_owners force  row level security;
alter table public.owner_elevations         enable row level security;
alter table public.owner_elevations         force  row level security;

-- No policy and no grants on platform_owners: no client role reaches it at
-- all, so an organisation administrator can neither grant nor revoke owner
-- status, nor discover who holds it.

-- An organisation sees every elevation raised against it, and this is
-- deliberately available to any member rather than gated behind an admin
-- permission. Visibility is the control that makes break-glass meaningful:
-- access that only the accessor can see is standing access with extra steps.
create policy owner_elevations_visible_to_org
  on public.owner_elevations for select to authenticated
  using (steward_private.is_member_of(org_id));

grant select on public.owner_elevations to authenticated;

-- ---------------------------------------------------------------------------
-- Privileges. Re-run the revoke because ALTER DEFAULT PRIVILEGES does not
-- apply to objects created by the migration runner, then re-grant SELECT.
-- ---------------------------------------------------------------------------

revoke all on all tables   in schema public from authenticated, anon;
revoke all on all tables   in schema steward_private from authenticated, anon;
revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant select on public.organisations    to authenticated;
grant select on public.memberships      to authenticated;
grant select on public.roles            to authenticated;
grant select on public.role_assignments to authenticated;
grant select on public.locations        to authenticated;
grant select on public.audit_log        to authenticated;
grant select on public.owner_elevations to authenticated;

grant execute on function steward_private.is_member_of(uuid)                        to authenticated;
grant execute on function steward_private.current_org_id()                          to authenticated;
grant execute on function steward_private.my_permissions()                          to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid) to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                       to authenticated;
grant execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text)
  to authenticated;
grant execute on function steward_private.is_platform_owner()      to authenticated;
grant execute on function steward_private.is_platform_owner_safe() to authenticated;
grant execute on function steward_private.is_elevated_for(uuid)    to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)     to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;

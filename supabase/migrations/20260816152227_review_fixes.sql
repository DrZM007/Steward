-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Fixes for the five defects found by the 2026-08-07 implementation review.
-- See docs/superpowers/specs/2026-08-07-implementation-review.md

-- ---------------------------------------------------------------------------
-- R2. Duplicate role assignments were accepted.
--
-- The unique constraint spans scope_location_id, which is nullable, and
-- Postgres treats nulls as distinct by default — so it never fired for
-- organisation-wide assignments, which are the common case. Same trap the
-- second review identified for stock holdings.
-- ---------------------------------------------------------------------------

-- Remove any duplicates before the stricter constraint can be applied.
delete from public.role_assignments a
using public.role_assignments b
where a.ctid > b.ctid
  and a.org_id = b.org_id
  and a.user_id = b.user_id
  and a.role_id = b.role_id
  and a.scope_location_id is not distinct from b.scope_location_id;

alter table public.role_assignments
  drop constraint role_assignments_org_id_user_id_role_id_scope_location_id_key;

alter table public.role_assignments
  add constraint role_assignments_unique
  unique nulls not distinct (org_id, user_id, role_id, scope_location_id);

-- ---------------------------------------------------------------------------
-- R5. current_org_id() picked arbitrarily for a multi-organisation member.
--
-- Every write function derives the organisation from this. Non-deterministic
-- tenancy is worse than a refusal, so raise instead of guessing. One
-- organisation per user is the rule today; stage 4 introduces explicit
-- organisation selection.
-- ---------------------------------------------------------------------------

create or replace function steward_private.current_org_id()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_ids uuid[];
begin
  select array_agg(m.org_id) into v_org_ids
  from public.memberships m
  where m.user_id = (select auth.uid()) and m.is_active;

  if v_org_ids is null then
    return null;
  end if;

  if array_length(v_org_ids, 1) > 1 then
    raise exception
      'caller is an active member of more than one organisation; '
      'explicit organisation selection is not supported yet'
      using errcode = '22023';
  end if;

  return v_org_ids[1];
end;
$$;

-- ---------------------------------------------------------------------------
-- R4. Permissions pooled across organisations.
--
-- Neither function filtered on organisation, so a user holding manage_users
-- at one client could have exercised it at another. Dormant while there is
-- one organisation, but it would have arrived as a security hole rather than
-- a bug.
-- ---------------------------------------------------------------------------

create or replace function steward_private.my_permissions()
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
  where ra.user_id = (select auth.uid())
    and ra.org_id = steward_private.current_org_id();
$$;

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
      )
  );
$$;

-- ---------------------------------------------------------------------------
-- R3. A location-scoped administrator could grant organisation-wide roles.
--
-- Design section 7.5 states the rule in two halves: a user cannot grant a
-- permission they do not hold, AND cannot grant a scope they do not hold.
-- Only the first half was implemented, so a Lab-scoped administrator could
-- confer authority over Pharmacy.
-- ---------------------------------------------------------------------------

create or replace function public.assign_role(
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

  -- Scope check. Granting organisation-wide authority requires holding it
  -- organisation-wide; granting at a location requires holding it either
  -- organisation-wide or at that same location.
  --
  -- The subtree case — a site-scoped grant covering the departments beneath
  -- it — arrives with the location hierarchy, which extends this predicate.
  if p_scope_location_id is null then
    if not exists (
      select 1
      from public.role_assignments ra
      join public.roles r on r.id = ra.role_id
      where ra.user_id = (select auth.uid())
        and ra.org_id = v_org_id
        and 'manage_users' = any (r.permissions)
        and ra.scope_location_id is null
    ) then
      raise exception
        'cannot grant a scope you do not hold: organisation-wide'
        using errcode = '42501';
    end if;
  else
    if not exists (
      select 1
      from public.role_assignments ra
      join public.roles r on r.id = ra.role_id
      where ra.user_id = (select auth.uid())
        and ra.org_id = v_org_id
        and 'manage_users' = any (r.permissions)
        and (ra.scope_location_id is null
             or ra.scope_location_id = p_scope_location_id)
    ) then
      raise exception 'cannot grant a scope you do not hold: %', p_scope_location_id
        using errcode = '42501';
    end if;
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
-- R1. anon could execute every security definer function. CRITICAL.
--
-- ALTER DEFAULT PRIVILEGES applies only to objects created by the role that
-- set it. The migration runner connects as a different role, so the default
-- never applied to functions created in later migrations — the statement
-- looked like a structural control and behaved like a comment.
--
-- Explicit revocation is the control. It must be repeated at the end of
-- every migration that creates functions, and the structural test in
-- tests/structural/invariants.test.ts is the proof.
-- ---------------------------------------------------------------------------

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- Re-grant to the only role that should hold execution.
grant execute on function steward_private.is_member_of(uuid)                        to authenticated;
grant execute on function steward_private.current_org_id()                          to authenticated;
grant execute on function steward_private.my_permissions()                          to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid) to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)                      to authenticated;

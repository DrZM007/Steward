-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Administration plan, Phase 1: roles and assignments, with the lock-out guard
-- (docs/superpowers/plans/2026-10-17-administration-surface.md section 4,
-- approved 2026-10-17 with every recommendation, Q1-Q10).
--
-- Who needs what:
--   create_role, delete_role       manage_roles organisation-wide (Q2): roles
--                                  are organisation-wide objects
--   update_role                    manage_roles organisation-wide; ADDING a key
--                                  is a grant to everyone the role is assigned
--                                  to, so each added key must be held by the
--                                  editor organisation-wide, and an assigned
--                                  role also needs manage_users organisation-
--                                  wide (Q3); removing keys needs nothing more
--   revoke_role_assignment         manage_users at a scope covering the
--                                  assignment's (Q10), the mirror of assign_role
--
-- THE LOCK-OUT GUARD (Q4). A change that would take the number of active
-- members holding manage_users organisation-wide from one or more to none is
-- refused (55000), and likewise for manage_roles. "From one or more", because
-- an organisation may hold no manage_roles at all today and must not be blocked
-- for it. The guard counts after the change, inside the same transaction, and
-- the change is undone by the refusal.
--
-- THE ADMIN LOCK (a refinement of the plan, recorded in its section 14). Every
-- function that can reduce an organisation's administrators first takes a
-- per-organisation advisory lock. Without it, two administrators revoking each
-- other at the same moment would each count the other still present, both
-- commit, and leave nobody; with it the second waits, then sees the first's
-- committed change.
--
-- Every function audits (the Phase 0 gate checks it), validates the resource
-- against the caller's organisation before any grant, and is idempotent by
-- state: a repeated create returns the same role; an update to what a role
-- already is changes nothing and records nothing.
-- ---------------------------------------------------------------------------

create function steward_private.org_wide_holders(p_key public.permission_key)
returns integer
language sql
stable
security definer
set search_path = ''
as $function$
  -- Active members holding the key through an organisation-wide assignment.
  select count(distinct ra.user_id)::integer
  from public.role_assignments ra
  join public.roles r on r.id = ra.role_id
  join public.memberships m on m.org_id = ra.org_id and m.user_id = ra.user_id and m.is_active
  where ra.org_id = (select steward_private.current_org_id())
    and ra.scope_location_id is null
    and p_key = any (r.permissions);
$function$;

comment on function steward_private.org_wide_holders(public.permission_key) is
  'Steward — created by Dr Ziyaad Moolla. The number of active members of the caller''s organisation holding a key through an organisation-wide assignment (administration plan Phase 1, 20261021090000): the count the lock-out guard compares before and after a change. INTERNAL: granted to no client role.';

revoke execute on function steward_private.org_wide_holders(public.permission_key)
  from public, anon, authenticated;

create function steward_private.refuse_lockout(p_users_before integer, p_roles_before integer)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  -- Called after the change, in the same transaction: the counts see it.
  if p_users_before > 0 and steward_private.org_wide_holders('manage_users') = 0 then
    raise exception 'this would leave no active member who can manage users organisation-wide'
      using errcode = '55000';
  end if;
  if p_roles_before > 0 and steward_private.org_wide_holders('manage_roles') = 0 then
    raise exception 'this would leave no active member who can manage roles organisation-wide'
      using errcode = '55000';
  end if;
end;
$function$;

comment on function steward_private.refuse_lockout(integer, integer) is
  'Steward — created by Dr Ziyaad Moolla. The lock-out guard (administration plan Q4, 20261021090000): given the organisation-wide holders of manage_users and manage_roles counted before a change, refuses (55000) when the change took either from one or more to none, so no edit, revocation or deactivation can leave an organisation that no member can administer. From one or more, not always at least one, so an organisation holding no manage_roles is not blocked. Called after the change; the refusal undoes it. INTERNAL: granted to no client role.';

revoke execute on function steward_private.refuse_lockout(integer, integer)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Roles.
-- ---------------------------------------------------------------------------

create function public.create_role(p_name text, p_permissions public.permission_key[])
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id   uuid;
  v_keys     public.permission_key[];
  v_existing public.roles;
  v_id       uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('manage_roles') then
    raise exception 'not permitted: manage_roles is required organisation-wide'
      using errcode = '42501';
  end if;

  if p_name is null or length(trim(p_name)) = 0 then
    raise exception 'a role needs a name' using errcode = '22023';
  end if;

  v_keys := array(select distinct k from unnest(coalesce(p_permissions, '{}')) as k
                  where k is not null order by 1);

  -- A repeated create returns the same role; the name for other keys is refused.
  select * into v_existing
  from public.roles r
  where r.org_id = v_org_id and r.name = p_name;

  if v_existing.id is not null then
    if v_existing.permissions @> v_keys and v_keys @> v_existing.permissions then
      return v_existing.id;
    end if;
    raise exception 'a role named % already exists with other permissions', p_name
      using errcode = '22023';
  end if;

  insert into public.roles (org_id, name, permissions)
  values (v_org_id, p_name, v_keys)
  returning id into v_id;

  perform steward_private.write_audit(
    'create_role', 'roles', v_id, null,
    jsonb_build_object('name', p_name, 'permissions', to_jsonb(v_keys)));

  return v_id;
end;
$function$;

comment on function public.create_role(text, public.permission_key[]) is
  'Steward — created by Dr Ziyaad Moolla. Creates a role, a named set of permission keys, in the caller''s organisation (administration plan Phase 1, 20261021090000). Needs manage_roles organisation-wide (Q2). Creating a role grants nothing; assigning it does, under assign_role''s escalation rules. A repeated create with the same keys returns the same role; the name with other keys is refused (22023). Audited.';

create function public.update_role(
  p_role_id     uuid,
  p_name        text,
  p_permissions public.permission_key[])
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_r      public.roles;
  v_name   text;
  v_keys   public.permission_key[];
  v_added  public.permission_key[];
  v_key    public.permission_key;
  v_users  integer;
  v_roles  integer;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The admin lock: changes that can reduce the administrators run one at a
  -- time per organisation, so the lock-out guard counts committed state.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':admin', 0));

  select * into v_r
  from public.roles r
  where r.id = p_role_id and r.org_id = v_org_id
  for update;

  if v_r.id is null then
    raise exception 'role not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission_org_wide('manage_roles') then
    raise exception 'not permitted: manage_roles is required organisation-wide'
      using errcode = '42501';
  end if;

  v_name := coalesce(p_name, v_r.name);
  if length(trim(v_name)) = 0 then
    raise exception 'a role needs a name' using errcode = '22023';
  end if;

  v_keys := case when p_permissions is null then v_r.permissions
                 else array(select distinct k from unnest(p_permissions) as k
                            where k is not null order by 1) end;

  -- Nothing to change: nothing done, nothing recorded.
  if v_name = v_r.name and v_keys @> v_r.permissions and v_r.permissions @> v_keys then
    return;
  end if;

  -- Adding a key grants it to everyone the role is assigned to (Q3).
  v_added := array(select k from unnest(v_keys) as k where not (k = any (v_r.permissions)));
  if cardinality(v_added) > 0 then
    foreach v_key in array v_added loop
      if not steward_private.has_permission_org_wide(v_key) then
        raise exception 'cannot add a permission you do not hold organisation-wide: %', v_key
          using errcode = '42501';
      end if;
    end loop;
    if exists (
      select 1 from public.role_assignments ra
      where ra.role_id = v_r.id and ra.org_id = v_org_id
    ) and not steward_private.has_permission_org_wide('manage_users') then
      raise exception 'adding permissions to an assigned role grants them: manage_users is required organisation-wide'
        using errcode = '42501';
    end if;
  end if;

  v_users := steward_private.org_wide_holders('manage_users');
  v_roles := steward_private.org_wide_holders('manage_roles');

  update public.roles r
  set name = v_name, permissions = v_keys
  where r.id = v_r.id;

  perform steward_private.refuse_lockout(v_users, v_roles);

  perform steward_private.write_audit(
    'update_role', 'roles', v_r.id,
    jsonb_build_object('name', v_r.name, 'permissions', to_jsonb(v_r.permissions)),
    jsonb_build_object('name', v_name, 'permissions', to_jsonb(v_keys)));
end;
$function$;

comment on function public.update_role(uuid, text, public.permission_key[]) is
  'Steward — created by Dr Ziyaad Moolla. Renames a role or replaces its keys; a null argument keeps that field (administration plan Phase 1, 20261021090000). Needs manage_roles organisation-wide. Removing keys needs nothing more; each ADDED key must be held by the editor organisation-wide, and adding to a role that is assigned also needs manage_users organisation-wide, because it grants the key to every holder (Q3). Refused (55000) when it would leave no active organisation-wide holder of manage_users or manage_roles (the lock-out guard, Q4); takes the organisation''s admin lock first. An update to what the role already is changes and records nothing. A foreign role answers as an absent one (42704). Audited, before and after.';

create function public.delete_role(p_role_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_r      public.roles;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':admin', 0));

  select * into v_r
  from public.roles r
  where r.id = p_role_id and r.org_id = v_org_id
  for update;

  if v_r.id is null then
    raise exception 'role not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission_org_wide('manage_roles') then
    raise exception 'not permitted: manage_roles is required organisation-wide'
      using errcode = '42501';
  end if;

  -- An assigned role is in use: its assignments are revoked first, each under
  -- revoke_role_assignment's scope rule and the lock-out guard.
  if exists (
    select 1 from public.role_assignments ra
    where ra.role_id = v_r.id and ra.org_id = v_org_id
  ) then
    raise exception 'a role that is assigned cannot be deleted; revoke its assignments first'
      using errcode = '55000';
  end if;

  delete from public.roles r where r.id = v_r.id;

  perform steward_private.write_audit(
    'delete_role', 'roles', v_r.id,
    jsonb_build_object('name', v_r.name, 'permissions', to_jsonb(v_r.permissions)),
    null);
end;
$function$;

comment on function public.delete_role(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Deletes a role that has no assignment (administration plan Phase 1, 20261021090000); an assigned one is refused (55000), its assignments to be revoked first under revoke_role_assignment''s rules. Needs manage_roles organisation-wide. A foreign role answers as an absent one (42704). Audited, with the role as it was.';

-- ---------------------------------------------------------------------------
-- Assignments.
-- ---------------------------------------------------------------------------

create function public.revoke_role_assignment(p_assignment_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_a      record;
  v_users  integer;
  v_roles  integer;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':admin', 0));

  select ra.id, ra.user_id, ra.role_id, ra.scope_location_id, r.permissions into v_a
  from public.role_assignments ra
  join public.roles r on r.id = ra.role_id
  where ra.id = p_assignment_id and ra.org_id = v_org_id
  for update of ra;

  if v_a.id is null then
    raise exception 'role assignment not found in this organisation' using errcode = '42704';
  end if;

  -- The mirror of assign_role's scope half (Q10): a revocation needs
  -- manage_users at a scope covering the assignment's.
  if v_a.scope_location_id is null then
    if not steward_private.has_permission_org_wide('manage_users') then
      raise exception 'cannot revoke a scope you do not hold: organisation-wide'
        using errcode = '42501';
    end if;
  elsif not steward_private.has_permission('manage_users', v_a.scope_location_id) then
    raise exception 'cannot revoke a scope you do not hold: %', v_a.scope_location_id
      using errcode = '42501';
  end if;

  v_users := steward_private.org_wide_holders('manage_users');
  v_roles := steward_private.org_wide_holders('manage_roles');

  delete from public.role_assignments ra where ra.id = v_a.id;

  perform steward_private.refuse_lockout(v_users, v_roles);

  perform steward_private.write_audit(
    'revoke_role_assignment', 'role_assignments', v_a.id,
    jsonb_build_object('user_id', v_a.user_id, 'role_id', v_a.role_id,
                       'scope_location_id', v_a.scope_location_id,
                       'permissions', to_jsonb(v_a.permissions)),
    null);
end;
$function$;

comment on function public.revoke_role_assignment(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Revokes a role assignment (administration plan Phase 1, 20261021090000). Needs manage_users at a scope covering the assignment''s: organisation-wide for an organisation-wide assignment, else at the location, an ancestor or organisation-wide (Q10, the mirror of assign_role). Revoking one''s own is allowed, subject to the lock-out guard (55000, Q4); takes the organisation''s admin lock first, so two administrators revoking each other cannot both succeed. A foreign assignment answers as an absent one (42704). Audited, with the assignment and the keys it carried.';

revoke execute on function public.create_role(text, public.permission_key[]) from public, anon;
revoke execute on function public.update_role(uuid, text, public.permission_key[]) from public, anon;
revoke execute on function public.delete_role(uuid) from public, anon;
revoke execute on function public.revoke_role_assignment(uuid) from public, anon;
grant execute on function public.create_role(text, public.permission_key[]) to authenticated;
grant execute on function public.update_role(uuid, text, public.permission_key[]) to authenticated;
grant execute on function public.delete_role(uuid) to authenticated;
grant execute on function public.revoke_role_assignment(uuid) to authenticated;

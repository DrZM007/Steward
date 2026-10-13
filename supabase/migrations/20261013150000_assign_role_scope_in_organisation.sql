-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- SECURITY. Two defects in assign_role, both found by Task 8 on 2026-10-13
-- and both reproduced in rolled-back transactions. They are fixed together
-- because they are the same function and the same rule (spec 7.5, and every
-- identifier scoped to the caller's organisation); nothing else changes.
--
-- 1. A SCOPE LOCATION IN ANOTHER ORGANISATION. Found by the cross-tenant
-- probe. assign_role validated the role, the target
-- member and the caller's own scope, but never that p_scope_location_id
-- belongs to the caller's organisation, and role_assignments_scope_fk names
-- locations(id) without org_id. A member holding manage_users organisation-
-- wide could therefore:
--   - store, in their own organisation, an assignment scoped to another
--     organisation's location;
--   - pin that location: deleting it then fails on the foreign key, even for
--     the owner;
--   - tell real location ids from absent ones in ANY organisation, because a
--     foreign id succeeded where an absent id failed on the foreign key.
-- It conferred no permission at the other organisation's location
-- (has_permission validates the location first), and a location-scoped
-- admin was already refused by the scope check. Exploiting it needs the
-- victim's uuid.
--
-- Fix: the location is checked against the caller's organisation directly
-- after the manage_users check, before the scope and escalation checks, with
-- the message and SQLSTATE every other function uses for a location outside
-- the caller's organisation.
--
-- 2. ESCALATION BY SCOPE. Found by reading the function while fixing 1. The
-- escalation check compared the role's keys with my_permissions(), every key
-- the caller holds at ANY scope, and the scope check covered manage_users
-- alone. A member holding manage_users at the Lab and issue_stock only at
-- the Pharmacy granted issue_stock at the Lab, to a colleague and to
-- themselves (has_permission at the Lab went from false to true). An
-- organisation-wide user admin holding a key at one location could grant it
-- organisation-wide.
-- Fix: every key in the role must be held at the scope being granted,
-- organisation-wide for an organisation-wide grant, otherwise through
-- has_permission's subtree rule (at the location, an ancestor, or
-- organisation-wide). The now-unused v_my_permissions declaration goes.
--
-- The body is generated from the live definition with only those blocks
-- changed, each anchor asserted to match once. Shipped alone, as a security
-- change (standing rule 10). The structural form of rule 1, foreign keys that
-- carry org_id, is a separate decision recorded in the Task 8 review.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.assign_role(p_user_id uuid, p_role_id uuid, p_scope_location_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id           uuid;
  v_role_permissions public.permission_key[];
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

  -- The scope location must belong to the caller's organisation, and a
  -- foreign one is refused exactly as an absent one (Task 8, 2026-10-13).
  -- role_assignments_scope_fk names locations(id) without org_id, so nothing
  -- else stops an assignment here pointing into another organisation's tree.
  if p_scope_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_scope_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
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

  -- No privilege escalation, in both halves (spec 7.5). Every key in the
  -- role must be held by the caller AT the scope being granted: organisation-
  -- wide for an organisation-wide grant; at the location, an ancestor of it,
  -- or organisation-wide for a grant at a location (has_permission's subtree
  -- rule). Until 20261013150000 this compared against every key the caller
  -- held anywhere, so a user admin for one department could extend a key held
  -- only in another department to their own, including to themselves, and an
  -- organisation-wide user admin could make such a key organisation-wide.
  foreach v_missing in array v_role_permissions loop
    if not (
      case
        when p_scope_location_id is null then exists (
          select 1
          from public.role_assignments ra
          join public.roles r on r.id = ra.role_id
          where ra.user_id = (select auth.uid())
            and ra.org_id = v_org_id
            and ra.scope_location_id is null
            and v_missing = any (r.permissions)
        )
        else steward_private.has_permission(v_missing, p_scope_location_id)
      end
    ) then
      raise exception 'cannot grant a permission you do not hold at this scope: %', v_missing
        using errcode = '42501';
    end if;
  end loop;

  insert into public.role_assignments (org_id, user_id, role_id, scope_location_id)
  values (v_org_id, p_user_id, p_role_id, p_scope_location_id)
  returning id into v_assignment_id;

  return v_assignment_id;
end;
$function$;

comment on function public.assign_role(uuid, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 7.5: a user cannot grant a permission they do not hold, nor a scope they do not hold, so "manage users" never quietly becomes "become an administrator". Both halves apply to EVERY key in the role: each must be held at the scope being granted (organisation-wide for an organisation-wide grant, else at the location, an ancestor, or organisation-wide), not merely somewhere. Until 20261013150000 only manage_users was scope-checked and a department admin could extend a key held elsewhere to their own department, including to themselves. The role, the target member and the scope location are each validated against the caller''s organisation, and a foreign scope location is refused exactly as an absent one: the foreign key on role_assignments.scope_location_id does not carry org_id, so this check is the only thing stopping an assignment pointing into another organisation.';

revoke execute on function public.assign_role(uuid, uuid, uuid) from public, anon;
grant execute on function public.assign_role(uuid, uuid, uuid) to authenticated;

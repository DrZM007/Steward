-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- A site's user admin may grant at the departments under the site (Task 8 A6;
-- plan docs/superpowers/plans/2026-10-14-low-findings.md section 4, approved
-- 2026-10-14).
--
-- THE GAP. assign_role's scope half required a manage_users assignment scoped
-- EXACTLY at the target location, so an admin of a site could not grant at a
-- department under it. Every other check in Steward treats a site scope as
-- covering its subtree; the function's own comment said the subtree case would
-- "arrive with the location hierarchy", and it never did.
--
-- THE CHANGE. The scope half becomes has_permission('manage_users', scope)
-- (organisation-wide, at the location, or at an ancestor), and its
-- organisation-wide branch has_permission_org_wide('manage_users'): the same rule
-- written once. The permission half (A1, 20261013150000: every key in the role
-- held at the scope) is unchanged. Body generated from the live definition;
-- both edits anchored and counted.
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

  -- Scope check. Granting organisation-wide authority requires holding
  -- manage_users organisation-wide; granting at a location requires holding it
  -- at a scope covering that location: organisation-wide, at the location, or
  -- at an ancestor. Until 20261014110000 the location case was an exact match,
  -- so a site's user admin could not grant at the departments under the site
  -- (Task 8 A6), though every other check in Steward treats a site scope as
  -- covering its subtree. has_permission is that rule, written once.
  if p_scope_location_id is null then
    if not steward_private.has_permission_org_wide('manage_users') then
      raise exception
        'cannot grant a scope you do not hold: organisation-wide'
        using errcode = '42501';
    end if;
  else
    if not steward_private.has_permission('manage_users', p_scope_location_id) then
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

comment on function assign_role(uuid,uuid,uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 7.5: a user cannot grant a permission they do not hold, nor a scope they do not hold, so "manage users" never quietly becomes "become an administrator". Both halves apply to EVERY key in the role: each must be held at the scope being granted (organisation-wide for an organisation-wide grant, else at the location, an ancestor, or organisation-wide), not merely somewhere. Until 20261013150000 only manage_users was scope-checked and a department admin could extend a key held elsewhere to their own department, including to themselves. The role, the target member and the scope location are each validated against the caller''s organisation, and a foreign scope location is refused exactly as an absent one: the foreign key on role_assignments.scope_location_id does not carry org_id, so this check is the only thing stopping an assignment pointing into another organisation. Since 20261014110000 the scope half for manage_users is has_permission at the scope (organisation-wide, the location, or an ancestor), so a site user admin can grant at the departments under the site (Task 8 A6).';

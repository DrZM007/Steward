-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Administration plan, Phase 0: role assignment and location creation are
-- audited (docs/superpowers/plans/2026-10-17-administration-surface.md
-- section 3, approved 2026-10-17). Shipped alone.
--
-- THE GAP. Design 6.10: a separate append-only log of who did what, to which
-- record, written in the same transaction as the change. Of the client
-- functions that write, only assign_role and create_location neither recorded
-- an entry nor delegated to a function that does; the audit log held none for
-- either. A role assignment is a privilege change: an administrator could
-- grant a role, themselves included, and the log would not show it.
--
-- THE FIX. Both regenerated from their live definitions with one edit each,
-- required to match exactly once: a write_audit call after the insert. A
-- structural gate (invariants.test.ts, "records an audit entry in every client
-- function that writes") now fails any client function that writes without
-- auditing, outside two argued exceptions, so the class cannot recur.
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

  -- Design 6.10: a privilege change is recorded, with the keys it granted
  -- (administration plan Phase 0, 20261017090000). Until then a role
  -- assignment left no trail.
  perform steward_private.write_audit(
    'assign_role', 'role_assignments', v_assignment_id, null,
    jsonb_build_object('user_id', p_user_id, 'role_id', p_role_id,
                       'scope_location_id', p_scope_location_id,
                       'permissions', to_jsonb(v_role_permissions)));

  return v_assignment_id;
end;
$function$;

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
    select l.path into v_parent_path
    from public.locations l
    where l.id = p_parent_id and l.org_id = v_org_id and l.is_active;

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

comment on function public.assign_role(uuid, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 7.5: a user cannot grant a permission they do not hold, nor a scope they do not hold, so "manage users" never quietly becomes "become an administrator". Both halves apply to EVERY key in the role: each must be held at the scope being granted (organisation-wide for an organisation-wide grant, else at the location, an ancestor, or organisation-wide), not merely somewhere. Until 20261013150000 only manage_users was scope-checked and a department admin could extend a key held elsewhere to their own department, including to themselves. The role, the target member and the scope location are each validated against the caller''s organisation, and a foreign scope location is refused exactly as an absent one: the foreign key on role_assignments.scope_location_id does not carry org_id, so this check is the only thing stopping an assignment pointing into another organisation. Since 20261014110000 the scope half for manage_users is has_permission at the scope (organisation-wide, the location, or an ancestor), so a site user admin can grant at the departments under the site (Task 8 A6). Since 20261017090000 every assignment is audited, with the keys it granted (administration plan Phase 0).';

comment on function public.create_location(uuid, public.location_kind, text, text) is
  'Steward — created by Dr Ziyaad Moolla. Creates a location in the caller''s organisation. The parent is validated as the caller''s before manage_locations is evaluated (resource before grant). Refuses kind in_transit (42501): in-transit locations are system-owned, and the in-transit permission rule depends on it. A caller-made in-transit location turned a cross-site transfer into two intra-site ones (Task 6 Phase 0, 2026-10-13). Since 20261014102000 a new site (no parent) needs manage_locations organisation-wide. Since 20261017090000 every new location is audited (administration plan Phase 0).';

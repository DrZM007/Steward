-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- CROSS-TENANT AUTHORISATION FIX.
--
-- Found by adversarial probe on 2026-08-17, verified live:
--
--   org-wide holder asked about a FOREIGN organisation's location -> true
--   org-wide holder asked about a NONEXISTENT location            -> true
--
-- Cause: the scope predicate short-circuited on
-- `ra.scope_location_id is null`, which is satisfied by every
-- organisation-wide assignment. Once that branch matched, p_location_id was
-- never examined at all — so the function answered "yes" for any identifier
-- the caller cared to pass.
--
-- Why a location-scoped holder was NOT affected: their assignment has a
-- non-null scope_location_id, so evaluation continued to the equality and
-- subtree checks, both of which compare against locations in their own
-- organisation.
--
-- Severity: latent, not exploited. No shipped function relies on
-- has_permission as its sole location gate — create_location passes
-- p_parent_id but independently re-checks that the parent belongs to the
-- caller's organisation, which is what saved it.
--
-- It would have become critical the moment the inventory core shipped
-- `record_movement(p_location_id, ...)`, whose natural implementation calls
-- has_permission('issue_stock', p_location_id) and trusts the answer. A
-- staff member at one customer could then have moved stock belonging to
-- another.
--
-- Fix: when a location is named, it must exist AND belong to the caller's
-- organisation, evaluated before any scope branch is considered.
--
-- Lesson worth keeping: a permission check that takes a resource identifier
-- must validate the resource before it evaluates the grant. Checking "do you
-- hold this permission" and "is this resource yours" in the wrong order makes
-- the second check unreachable.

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
  select
    -- Guard first: a named location must be real and must be ours. A null
    -- location means "anywhere at all" and skips the guard by design.
    (
      p_location_id is null
      or exists (
        select 1 from public.locations tgt
        where tgt.id = p_location_id
          and tgt.org_id = steward_private.current_org_id()
      )
    )
    and exists (
      select 1
      from public.role_assignments ra
      join public.roles r on r.id = ra.role_id
      where ra.user_id = (select auth.uid())
        and ra.org_id = steward_private.current_org_id()
        and p_key = any (r.permissions)
        and (
          -- Organisation-wide grant: covers any location, but only now that
          -- the location has been confirmed to belong to this organisation.
          ra.scope_location_id is null
          or p_location_id is null
          or ra.scope_location_id = p_location_id
          -- A grant at a site covers the departments and storage beneath it.
          or exists (
            select 1
            from public.locations scope_loc, public.locations target_loc
            where scope_loc.id = ra.scope_location_id
              and target_loc.id = p_location_id
              and scope_loc.org_id = steward_private.current_org_id()
              and target_loc.org_id = steward_private.current_org_id()
              and target_loc.path operator(public.<@) scope_loc.path
          )
        )
    );
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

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

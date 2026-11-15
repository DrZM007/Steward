-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Administration plan, Phase 4: members
-- (docs/superpowers/plans/2026-10-17-administration-surface.md section 7,
-- approved 2026-10-17 with every recommendation, Q1-Q10; two refinements
-- chosen by the author on 2026-11-15, recorded in the plan's section 14).
--
--   deactivate_member   manage_users organisation-wide (Q8). Never of oneself
--                       (the author, 2026-11-15): every deactivation involves a
--                       second person, and the caller's audit entry and the
--                       lock-out guard both read the caller's organisation from
--                       an active membership. Held to the lock-out guard (Q4)
--                       under the organisation's admin lock, as Phase 1's
--                       revocations are, so two administrators deactivating
--                       each other cannot both succeed.
--   reactivate_member   manage_users organisation-wide, AND every key carried by
--                       the member's assignments held by the reactivator at
--                       each assignment's scope (organisation-wide for an
--                       organisation-wide one): reactivation restores those
--                       assignments, which is a grant, so assign_role's rule
--                       applies (spec 7.5; the author, 2026-11-15). Refused
--                       (55000) for a member active in another organisation:
--                       current_org_id refuses a member active in two, so
--                       reactivating would lock them out everywhere.
--
-- Deactivation keeps the member's assignments; every function and policy
-- derives the organisation from an active membership, so a deactivated member's
-- next call is refused (42501) and their reads return nothing. Invitations and
-- session termination stay with the interface stage's server function (Q8).
-- Both functions audit, validate the member against the caller's organisation
-- before any grant (a foreign member answers as an absent one, 42704), and are
-- idempotent by state.
-- ---------------------------------------------------------------------------

create function public.deactivate_member(p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_m      public.memberships;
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

  -- RESOURCE FIRST: the member must be the caller's organisation's.
  select * into v_m
  from public.memberships m
  where m.user_id = p_user_id and m.org_id = v_org_id
  for update;

  if v_m.id is null then
    raise exception 'member not found in this organisation' using errcode = '42704';
  end if;

  -- GRANT SECOND: deactivation removes all of a member's access (Q8).
  if not steward_private.has_permission_org_wide('manage_users') then
    raise exception 'not permitted: manage_users is required organisation-wide'
      using errcode = '42501';
  end if;

  if v_m.user_id = (select auth.uid()) then
    raise exception 'a member cannot deactivate themselves; another administrator must'
      using errcode = '42501';
  end if;

  if not v_m.is_active then
    return;
  end if;

  v_users := steward_private.org_wide_holders('manage_users');
  v_roles := steward_private.org_wide_holders('manage_roles');

  update public.memberships m set is_active = false where m.id = v_m.id;

  perform steward_private.refuse_lockout(v_users, v_roles);

  perform steward_private.write_audit(
    'deactivate_member', 'memberships', v_m.id,
    jsonb_build_object('user_id', v_m.user_id, 'is_active', true),
    jsonb_build_object('user_id', v_m.user_id, 'is_active', false));
end;
$function$;

comment on function public.deactivate_member(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Deactivates a member of the caller''s organisation (administration plan Phase 4, 20261115090000). Needs manage_users organisation-wide (Q8); never of oneself (42501; the author, 2026-11-15). Refused (55000) when it would leave no active organisation-wide holder of manage_users or manage_roles (the lock-out guard, Q4); takes the organisation''s admin lock first, so two administrators deactivating each other cannot both succeed. The member''s assignments stay, and their next call is refused because every function and policy derives the organisation from an active membership. Deactivating an inactive member changes and records nothing. A foreign member answers as an absent one (42704). Audited.';

create function public.reactivate_member(p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_m      public.memberships;
  v_a      record;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the member must be the caller's organisation's.
  select * into v_m
  from public.memberships m
  where m.user_id = p_user_id and m.org_id = v_org_id
  for update;

  if v_m.id is null then
    raise exception 'member not found in this organisation' using errcode = '42704';
  end if;

  -- GRANT SECOND.
  if not steward_private.has_permission_org_wide('manage_users') then
    raise exception 'not permitted: manage_users is required organisation-wide'
      using errcode = '42501';
  end if;

  if v_m.is_active then
    return;
  end if;

  -- Reactivation restores the member's assignments as they were, which is a
  -- grant: the reactivator must hold every key each one carries, at its scope
  -- (assign_role's rule, spec 7.5; the author, 2026-11-15).
  for v_a in
    select ra.scope_location_id, k.key
    from public.role_assignments ra
    join public.roles r on r.id = ra.role_id and r.org_id = ra.org_id
    cross join lateral unnest(r.permissions) as k(key)
    where ra.org_id = v_org_id and ra.user_id = v_m.user_id
  loop
    if not (case when v_a.scope_location_id is null
                 then steward_private.has_permission_org_wide(v_a.key)
                 else steward_private.has_permission(v_a.key, v_a.scope_location_id) end) then
      raise exception 'cannot restore a permission you do not hold where it was assigned: %', v_a.key
        using errcode = '42501';
    end if;
  end loop;

  -- One active organisation per member: current_org_id refuses a member active
  -- in two, so reactivating here would lock them out everywhere.
  if exists (
    select 1 from public.memberships o
    where o.user_id = v_m.user_id and o.org_id <> v_org_id and o.is_active
  ) then
    raise exception 'this member is active in another organisation; a member is active in one at a time'
      using errcode = '55000';
  end if;

  update public.memberships m set is_active = true where m.id = v_m.id;

  perform steward_private.write_audit(
    'reactivate_member', 'memberships', v_m.id,
    jsonb_build_object('user_id', v_m.user_id, 'is_active', false),
    jsonb_build_object('user_id', v_m.user_id, 'is_active', true));
end;
$function$;

comment on function public.reactivate_member(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Reactivates a member of the caller''s organisation, restoring their assignments as they were (administration plan Phase 4, 20261115090000). Needs manage_users organisation-wide (Q8) and, because restoring assignments is a grant, every key they carry held by the reactivator at each assignment''s scope, organisation-wide for an organisation-wide one (assign_role''s rule, spec 7.5; the author, 2026-11-15), refused 42501 naming the key. Refused (55000) for a member active in another organisation, since current_org_id refuses a member active in two. Reactivating an active member changes and records nothing. A foreign member answers as an absent one (42704). Audited.';

revoke execute on function public.deactivate_member(uuid) from public, anon;
revoke execute on function public.reactivate_member(uuid) from public, anon;
grant execute on function public.deactivate_member(uuid) to authenticated;
grant execute on function public.reactivate_member(uuid) to authenticated;

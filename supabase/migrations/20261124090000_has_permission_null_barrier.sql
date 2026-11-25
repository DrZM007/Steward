-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The null-scope barrier for has_permission
-- (docs/superpowers/plans/2026-11-24-has-permission-null-barrier.md, approved
-- 2026-11-25 with every recommendation, Q1-Q6). A security change, shipped
-- alone (the standing rule).
--
-- THE CLASS. has_permission(key, NULL) meant "held at ANY scope". Callers kept
-- reading it as "held organisation-wide": Task 8 A5 fixed nine such checks
-- (20261014100000-102000), create_reason_code was the tenth (20261024100000),
-- and the RLS policy audit_log_read_own_org is the eleventh, dormant only
-- because authenticated holds no SELECT on audit_log. Each was fixed at its
-- call site; the lesson was written down and broken again. This migration
-- makes the dangerous call fail instead.
--
-- THE CHANGE.
--   has_permission           raises 22004 on a null location, from the
--                            default, a literal or a variable. With a location
--                            its answer is unchanged. Now plpgsql so it can
--                            raise; nothing is lost, as a security definer
--                            function is never inlined. Signature and default
--                            kept, so nothing that calls it is dropped.
--   has_permission_anywhere  new, internal: the old null answer under a name
--                            that says what it means.
--   create_batch,            the three deliberate "anywhere" checks move to
--   create_serial,           has_permission_anywhere. Each generated from its
--   assign_role              live definition with one counted edit.
--   audit_log_read_own_org   membership and export_audit_log ORGANISATION-WIDE,
--                            as list_audit_log has required since A5.
--   has_permission_org_wide  executable by authenticated, because the policy
--                            calls it and a policy runs with the querying
--                            user's privileges. It takes a key only and answers
--                            about the caller alone (the detail_org_wide
--                            argument).
--
-- Every other caller was read live on 2026-11-24 (63 calls in 40 functions and
-- 1 policy): eleven branch on a null scope to has_permission_org_wide, thirteen
-- can never pass null (a NOT NULL column or an earlier not-found refusal), and
-- fourteen call has_permission_org_wide only. None changes. A structural gate
-- (invariants.test.ts, "passes no null scope to has_permission") refuses a
-- one-argument or literal-null call in any function or policy from now on.
-- ---------------------------------------------------------------------------

create function steward_private.has_permission_anywhere(p_key public.permission_key)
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
  );
$$;

CREATE OR REPLACE FUNCTION steward_private.has_permission(p_key permission_key, p_location_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  -- The null-scope barrier (20261124090000). A null location used to mean
  -- "held at ANY scope", and eleven callers took it for "organisation-wide"
  -- (nine in Task 8 A5, create_reason_code on 2026-10-24, the audit_log
  -- policy). A caller must now say which question it asks.
  if p_location_id is null then
    raise exception 'has_permission needs a location: a null scope meant "held at any scope", not "organisation-wide"; use has_permission_org_wide(key) or has_permission_anywhere(key)'
      using errcode = '22004';
  end if;

  return (
  select
    -- Guard first: the named location must be real and must be ours.
    (
      exists (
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
    ));
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_batch(p_item_id uuid, p_lot_number text, p_expiry_date date, p_manufacture_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id        uuid;
  v_tracking      public.tracking_mode;
  v_existing      uuid;
  v_conflicting   boolean := false;
  v_id            uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- receive_stock held at any scope, deliberately: a batch is an
  -- organisation-level record made on the way to a receipt, and the receipt
  -- itself checks the key at its location (null-scope barrier, 20261124090000).
  if not steward_private.has_permission_anywhere('receive_stock') then
    raise exception 'not permitted: receive_stock is required'
      using errcode = '42501';
  end if;

  -- Validate the resource before trusting the grant.
  select i.tracking_mode into v_tracking
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_tracking is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if v_tracking not in ('batch', 'batch_and_serial') then
    raise exception 'item is not batch-tracked: its tracking mode is %', v_tracking
      using errcode = '22023';
  end if;

  if p_expiry_date is null then
    raise exception 'expiry date is required for a batch' using errcode = '22004';
  end if;

  select b.id into v_existing
  from public.batches b
  where b.org_id = v_org_id
    and b.item_id = p_item_id
    and b.lot_number = p_lot_number
    and b.expiry_date = p_expiry_date;

  if v_existing is not null then
    return v_existing;
  end if;

  -- Same lot number, different expiry: a distinct batch, flagged rather than
  -- refused. The stock is physically present either way; refusing would only
  -- push staff into recording it as something it is not.
  select exists (
    select 1 from public.batches b
    where b.org_id = v_org_id
      and b.item_id = p_item_id
      and b.lot_number = p_lot_number
  ) into v_conflicting;

  insert into public.batches
    (id, org_id, item_id, lot_number, expiry_date, manufacture_date,
     created_from_conflicting_lot)
  values
    (v_id, v_org_id, p_item_id, p_lot_number, p_expiry_date, p_manufacture_date,
     v_conflicting);

  perform steward_private.write_audit(
    case when v_conflicting then 'create_batch_conflicting_lot' else 'create_batch' end,
    'batches', v_id,
    null,
    jsonb_build_object('item_id', p_item_id, 'lot_number', p_lot_number,
                       'expiry_date', p_expiry_date,
                       'conflicting_lot', v_conflicting)
  );

  return v_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_serial(p_item_id uuid, p_serial_string text, p_batch_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id   uuid;
  v_tracking public.tracking_mode;
  v_id       uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- receive_stock held at any scope, deliberately: a serial is an
  -- organisation-level record made on the way to a receipt, and the receipt
  -- itself checks the key at its location (null-scope barrier, 20261124090000).
  if not steward_private.has_permission_anywhere('receive_stock') then
    raise exception 'not permitted: receive_stock is required'
      using errcode = '42501';
  end if;

  select i.tracking_mode into v_tracking
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_tracking is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if v_tracking not in ('serial', 'batch_and_serial') then
    raise exception 'item is not serial-tracked: its tracking mode is %', v_tracking
      using errcode = '22023';
  end if;

  -- A serial's batch must be a batch OF THAT ITEM. Checking only that the
  -- batch is ours would let a unit be filed under another item's lot, which
  -- a recall query would then miss.
  if p_batch_id is not null then
    if not exists (
      select 1 from public.batches b
      where b.id = p_batch_id
        and b.org_id = v_org_id
        and b.item_id = p_item_id
    ) then
      raise exception 'batch does not belong to this item in this organisation'
        using errcode = '42704';
    end if;
  end if;

  insert into public.serials (id, org_id, item_id, serial_string, batch_id, state)
  values (v_id, v_org_id, p_item_id, p_serial_string, p_batch_id, 'held');

  perform steward_private.write_audit(
    'create_serial', 'serials', v_id,
    null,
    jsonb_build_object('item_id', p_item_id, 'serial_string', p_serial_string,
                       'batch_id', p_batch_id)
  );

  return v_id;
end;
$function$;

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

  -- Fail fast for a caller holding manage_users nowhere at all. Held at any
  -- scope, deliberately: the scope half below decides where it may be used
  -- (null-scope barrier, 20261124090000).
  if not steward_private.has_permission_anywhere('manage_users') then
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

alter policy audit_log_read_own_org on public.audit_log
  using ((steward_private.is_member_of(org_id) AND (select steward_private.has_permission_org_wide('export_audit_log'::public.permission_key))));

comment on function steward_private.has_permission(public.permission_key, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Whether the caller holds a key at a named location: organisation-wide, at the location, or at an ancestor of it. The location is validated as the caller''s organisation''s before any grant is considered (the 2026-08-18 cross-tenant fix: resource before grant). A null location is REFUSED with 22004 since 20261124090000: it meant "held at any scope", which eleven callers mistook for "organisation-wide". Use has_permission_org_wide or has_permission_anywhere for those questions. Executable by authenticated.';

comment on function steward_private.has_permission_anywhere(public.permission_key) is
  'Steward — created by Dr Ziyaad Moolla. Whether the caller holds a key at ANY scope, organisation-wide or at any one location (20261124090000). This was has_permission(key, NULL); it is named for what it means because that meaning was taken for "organisation-wide" eleven times. Legitimate only where a later check decides the place (assign_role''s fail-fast before its scope half) or the record has no place (create_batch, create_serial on the way to a receipt). Never for an effect that reaches the whole organisation: that is has_permission_org_wide. Internal.';

comment on function steward_private.has_permission_org_wide(public.permission_key) is
  'Steward — created by Dr Ziyaad Moolla. Whether the caller holds a key ORGANISATION-WIDE. has_permission(key, NULL) meant "held at any scope", which nine functions used as if it meant organisation-wide, so a holder scoped to one department read the whole audit log, reconciled every location, created new sites and edited the shared catalogue (Task 8 A5). Those checks call this instead. Executable by authenticated since 20261124090000, because the audit_log policy calls it; it takes a key only and answers about the caller alone.';

revoke execute on function steward_private.has_permission_anywhere(public.permission_key)
  from public, anon, authenticated;
revoke execute on function steward_private.has_permission_org_wide(public.permission_key)
  from public, anon;
grant execute on function steward_private.has_permission_org_wide(public.permission_key)
  to authenticated;
revoke execute on function steward_private.has_permission(public.permission_key, uuid)
  from public, anon;
grant execute on function steward_private.has_permission(public.permission_key, uuid)
  to authenticated;

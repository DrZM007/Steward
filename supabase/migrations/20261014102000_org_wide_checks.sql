-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Organisation-level actions need the key organisation-wide; location-level
-- ones are checked at their location (Task 8 A5; plan
-- docs/superpowers/plans/2026-10-14-a4-detail-scoping.md section 4, approved
-- 2026-10-14 with the catalogue organisation-wide only).
--
-- THE GAP. has_permission(key, NULL) means "held at any scope", and these
-- functions used it as if it meant organisation-wide: a holder scoped to one
-- department read the whole organisation's audit log, created new sites,
-- changed the shared catalogue, reactivated any disposed serial and backdated
-- movements anywhere they could otherwise move stock.
--
-- THE CHANGE. The audit log, new sites and the seven catalogue functions call
-- steward_private.has_permission_org_wide (20261014100000); serial
-- reactivation checks adjust_stock at the location the serial was disposed
-- from; backdating checks backdate_movement at the movement's location.
-- create_batch and create_serial keep "any scope": a department receiving
-- stock must be able to create its batch. Bodies generated from the live
-- definitions; every edit anchored and counted.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_audit_log(p_after_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS SETOF audit_log
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id   uuid;
  v_limit    int;
  v_after_at timestamptz;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- This check IS the control. The matching RLS policy cannot fire here: a
  -- security definer function runs as postgres, which carries BYPASSRLS, and
  -- that beats FORCE ROW LEVEL SECURITY. With the direct SELECT grant revoked,
  -- removing this line removes the permission requirement altogether.
  if not steward_private.has_permission_org_wide('export_audit_log') then
    raise exception 'not permitted: export_audit_log is required to read the audit log'
      using errcode = '42501';
  end if;

  if p_after_id is not null then
    select a.occurred_at into v_after_at
    from public.audit_log a
    where a.id = p_after_id and a.org_id = v_org_id;

    if v_after_at is null then
      raise exception 'audit entry not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select a.*
    from public.audit_log a
    where a.org_id = v_org_id
      and (p_after_id is null or (a.occurred_at, a.id) < (v_after_at, p_after_id))
    order by a.occurred_at desc, a.id desc
    limit v_limit;
end;
$function$;

comment on function public.list_audit_log(uuid, integer) is
  'Keyset page over the audit log, newest first, for the caller''s organisation only. The cursor is the id alone, for the precision reason recorded in 20260907110000. The export_audit_log check in the body IS the control, since the matching RLS policy cannot fire on a BYPASSRLS path; a test asserts the function refuses without it. Since 20261014102000 it needs export_audit_log organisation-wide: the log is organisation-wide content (Task 8 A5).';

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

  return v_id;
end;
$function$;

comment on function public.create_location(uuid, location_kind, text, text) is
  'Creates a location in the caller''s organisation. The parent is validated as the caller''s before manage_locations is evaluated (resource before grant). Refuses kind in_transit (42501): in-transit locations are system-owned, and the in-transit permission rule depends on it. A caller-made in-transit location turned a cross-site transfer into two intra-site ones (Task 6 Phase 0, 2026-10-13). Since 20261014102000 a new site (no parent) needs manage_locations organisation-wide.';

CREATE OR REPLACE FUNCTION steward_private.record_movement_impl(p_item_id uuid, p_from_location_id uuid, p_to_location_id uuid, p_quantity numeric, p_movement_type movement_type, p_reason_code text, p_batch_id uuid, p_serial_id uuid, p_client_generated_id uuid, p_external_reference text DEFAULT NULL::text, p_occurred_at timestamp with time zone DEFAULT now(), p_reverses_id uuid DEFAULT NULL::uuid, p_operation_id uuid DEFAULT NULL::uuid, p_operation_fingerprint text DEFAULT NULL::text, p_transfer_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id       uuid;
  v_tracking     public.tracking_mode;
  v_is_discrete  boolean;
  v_existing     uuid;
  v_prior        public.stock_movements;
  v_id           uuid := gen_random_uuid();
  v_required     public.permission_key;
  v_window       interval;
  v_is_backdated boolean := false;
  v_state_before public.serial_state;
  v_state_after  public.serial_state;
  v_from_transit boolean := false;
  v_to_transit   boolean := false;
  v_reason_type  public.system_reason_type;
  v_expected_type public.system_reason_type;
begin
  -- 1. Organisation, then replay.
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock, before any row lock (20261014093000).
  -- Ledger writes in one organisation run one at a time, so movements commit
  -- in the order they take seq, no two writers lock holdings in opposite
  -- orders, and a FEFO selection or a replay check always sees the previous
  -- writer's committed state. Re-entrant: nested ledger writes in one
  -- transaction take it again at no cost.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

  -- A replay must be the SAME movement. A key reused for a different one is
  -- refused rather than answered with the first, which told the caller a
  -- movement had been recorded when it had not (Task 8, 20261013173000).
  -- occurred_at is not compared: a retry legitimately carries a later
  -- default time. external_reference and the operation fields are not
  -- stock-affecting, and the callers that set the operation fields resolve
  -- their own replays before reaching here.
  select m.* into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.item_id is distinct from p_item_id
       or v_prior.from_location_id is distinct from p_from_location_id
       or v_prior.to_location_id is distinct from p_to_location_id
       or v_prior.quantity is distinct from p_quantity
       or v_prior.movement_type is distinct from p_movement_type
       or v_prior.reason_code is distinct from p_reason_code
       or v_prior.batch_id is distinct from p_batch_id
       or v_prior.serial_id is distinct from p_serial_id
       or v_prior.reverses_id is distinct from p_reverses_id then
      raise exception 'idempotency key already used for a different movement'
        using errcode = '22023';
    end if;
    return v_prior.id;
  end if;

  -- 2. Shape.
  if p_from_location_id is null and p_to_location_id is null then
    raise exception
      'a movement needs a source, a destination, or both — it has neither'
      using errcode = '22023';
  end if;

  -- Transfers are recorded only by the transfer functions, which pass
  -- p_transfer_id; public.record_movement cannot set it (Task 6). Spec 6.7
  -- makes a transfer a state machine, dispatched then received, not one entry.
  if p_movement_type in ('transfer_out', 'transfer_in') and p_transfer_id is null then
    raise exception
      'transfers are recorded with dispatch_transfer and receive_transfer, not record_movement'
      using errcode = '42501';
  end if;

  -- A transfer with a null side removes stock from a source and puts it
  -- nowhere: it vanishes behind a movement row that looks legitimate. Both
  -- legs of a real transfer are two-sided, so this does not constrain Task 6.
  if p_movement_type in ('transfer_out', 'transfer_in')
     and (p_from_location_id is null or p_to_location_id is null) then
    raise exception
      'a transfer must have both a source and a destination; stock cannot be transferred out of the system'
      using errcode = '22023';
  end if;

  if p_quantity is null or p_quantity <= 0 then
    raise exception 'quantity must be positive, not %', p_quantity
      using errcode = '22023';
  end if;

  if p_occurred_at > now() + interval '5 minutes' then
    raise exception 'occurred_at is in the future: %', p_occurred_at
      using errcode = '22023';
  end if;

  -- 3. Resources, each against the caller's organisation.
  select i.tracking_mode, u.is_discrete into v_tracking, v_is_discrete
  from public.items i
  join public.units_of_measure u on u.id = i.base_unit_id
  where i.id = p_item_id and i.org_id = v_org_id and i.is_active;

  if v_tracking is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if p_from_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_from_location_id and l.org_id = v_org_id
  ) then
    raise exception 'source location not found in this organisation'
      using errcode = '42704';
  end if;

  if p_to_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_to_location_id and l.org_id = v_org_id
  ) then
    raise exception 'destination location not found in this organisation'
      using errcode = '42704';
  end if;

  -- Stock enters and leaves the in-transit location only as a leg of a
  -- transfer, written by the transfer functions with p_transfer_id. Checked
  -- after both locations are confirmed to be the caller's (resource first) and
  -- before any grant. Phase 0 (20261013100000) refused every such movement.
  select coalesce(bool_or(l.id = p_from_location_id), false),
         coalesce(bool_or(l.id = p_to_location_id), false)
    into v_from_transit, v_to_transit
  from public.locations l
  where l.org_id = v_org_id
    and l.kind = 'in_transit'
    and l.id in (p_from_location_id, p_to_location_id);

  if (v_from_transit or v_to_transit) and p_transfer_id is null then
    raise exception
      'stock enters and leaves the in-transit location only through a transfer'
      using errcode = '42501';
  end if;

  -- A batch or serial must belong to THIS item, not merely to this
  -- organisation: stock filed under another item's lot is stock a recall query
  -- will miss.
  if p_batch_id is not null and not exists (
    select 1 from public.batches b
    where b.id = p_batch_id and b.org_id = v_org_id and b.item_id = p_item_id
  ) then
    raise exception 'batch does not belong to this item in this organisation'
      using errcode = '42704';
  end if;

  if p_serial_id is not null then
    select s.state into v_state_before
    from public.serials s
    where s.id = p_serial_id and s.org_id = v_org_id and s.item_id = p_item_id;

    if v_state_before is null then
      raise exception 'serial does not belong to this item in this organisation'
        using errcode = '42704';
    end if;

    if v_state_before = 'disposed' and p_movement_type <> 'reversal' then
      raise exception
        'serial is disposed and cannot be moved; reactivate it explicitly if it has returned from repair'
        using errcode = '42501';
    end if;
  end if;

  -- 4. Policy.
  if coalesce(v_is_discrete, false) and p_quantity <> trunc(p_quantity) then
    raise exception
      'quantity % is not a whole number of a discrete unit — this is a data error, not a quantity',
      p_quantity
      using errcode = '22023';
  end if;

  perform steward_private.validate_tracking_mode(
    v_tracking, p_batch_id, p_serial_id, p_quantity);

  perform steward_private.validate_serial_placement(
    p_serial_id, p_from_location_id, p_to_location_id);

  -- A leg leaving the in-transit location resolves its reason at the side
  -- that is not in transit: the true endpoint, where a department's own
  -- transfer code applies (Task 6).
  v_reason_type := steward_private.resolve_reason_code(
       p_reason_code,
       case when v_from_transit then p_to_location_id
            else coalesce(p_from_location_id, p_to_location_id) end);
  if v_reason_type is null then
    raise exception
      'reason code % is not an active reason code for this organisation at this location',
      p_reason_code
      using errcode = '42704';
  end if;

  -- The code's system type must fit the movement (20261014090000, the
  -- author's strict mapping). Spec 8.5: departments name their own codes,
  -- but the system type underneath is what reporting relies on, so an issue
  -- booked under a "received" code, or a receipt under "issued for use",
  -- would make every report by system type wrong.
  v_expected_type := case p_movement_type
    when 'receipt'      then 'received'
    when 'issue'        then 'issued_for_use'
    when 'return'       then 'returned'
    when 'disposal'     then 'discarded'
    when 'adjustment'   then 'adjusted'
    when 'reversal'     then 'reversed'
    when 'transfer_out' then 'transferred'
    when 'transfer_in'  then 'transferred'
  end::public.system_reason_type;
  if v_reason_type is distinct from v_expected_type then
    raise exception 'reason code % is a % code; % % movement needs % % code',
      p_reason_code, v_reason_type,
      case when p_movement_type in ('issue', 'adjustment') then 'an' else 'a' end, p_movement_type,
      case when v_expected_type in ('issued_for_use', 'adjusted') then 'an' else 'a' end, v_expected_type
      using errcode = '22023';
  end if;

  select o.backdating_window into v_window
  from public.organisations o where o.id = v_org_id;

  -- Spec 6.6: beyond the window "requires a specific permission AND is
  -- flagged". Two requirements; permitting without marking drops the audit
  -- signal the control exists to produce.
  if p_occurred_at < now() - v_window then
    -- backdate_movement where the movement happens, not merely somewhere
    -- (Task 8 A5): the endpoint that is not in transit, as for reason codes.
    if not steward_private.has_permission('backdate_movement',
         case when v_from_transit then p_to_location_id
              else coalesce(p_from_location_id, p_to_location_id) end) then
      raise exception
        'not permitted: backdate_movement is required to record a movement older than %',
        v_window
        using errcode = '42501';
    end if;
    v_is_backdated := true;
  end if;

  perform steward_private.check_batch_expiry(
    p_batch_id, p_movement_type, p_from_location_id, p_to_location_id);

  if p_reverses_id is not null then
    if p_movement_type <> 'reversal' then
      raise exception 'only a reversal may reference the movement it reverses'
        using errcode = '22023';
    end if;

    if not exists (
      select 1 from public.stock_movements m
      where m.id = p_reverses_id and m.org_id = v_org_id
    ) then
      raise exception 'the movement being reversed was not found in this organisation'
        using errcode = '42704';
    end if;

    -- The structural guarantee is the partial unique index
    -- stock_movements_one_reversal_per_movement; this check only produces a
    -- comprehensible error, because it races.
    if exists (
      select 1 from public.stock_movements m
      where m.reverses_id = p_reverses_id and m.org_id = v_org_id
    ) then
      raise exception 'movement has already been reversed' using errcode = '22023';
    end if;
  end if;

  -- 5. Grant, last. A transfer leg's grant belongs to the transfer function
  -- that wrote it, which checked the key resolved from the transfer's TRUE
  -- endpoints at the acting endpoint. Recomputing it here from a leg with
  -- in-transit on one side would always yield transfer_within_site, checked at
  -- the in-transit location, outside every department's scope (Task 6, G3).
  if p_transfer_id is null then
    v_required := steward_private.resolve_required_permission(
      p_movement_type, p_from_location_id, p_to_location_id);

    if p_from_location_id is not null
       and not steward_private.has_permission(v_required, p_from_location_id) then
      raise exception 'not permitted: % is required at the source location', v_required
        using errcode = '42501';
    end if;

    if p_to_location_id is not null
       and not steward_private.has_permission(v_required, p_to_location_id) then
      raise exception 'not permitted: % is required at the destination location', v_required
        using errcode = '42501';
    end if;
  end if;

  -- 6. Write.
  if p_serial_id is not null then
    v_state_after := steward_private.next_serial_state(
      p_movement_type, p_to_location_id, p_reverses_id, v_state_before);
  end if;

  insert into public.stock_movements
    (id, org_id, item_id, batch_id, serial_id, from_location_id, to_location_id,
     quantity, movement_type, reason_code, acting_user_id, external_reference,
     reverses_id, client_generated_id, occurred_at, is_backdated,
     serial_state_before, serial_state_after, operation_id,
     operation_fingerprint)
  values
    (v_id, v_org_id, p_item_id, p_batch_id, p_serial_id, p_from_location_id,
     p_to_location_id, p_quantity, p_movement_type, p_reason_code,
     (select auth.uid()), p_external_reference, p_reverses_id,
     p_client_generated_id, p_occurred_at, v_is_backdated,
     v_state_before, v_state_after, coalesce(p_transfer_id, p_operation_id),
     -- The marker makes a FEFO key equal to a transfer id hit FEFO's existing
     -- "key reused with different arguments" refusal instead of joining the
     -- transfer's legs.
     case when p_transfer_id is not null then 'transfer' else p_operation_fingerprint end);

  if p_from_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_from_location_id, p_item_id, p_batch_id, p_serial_id, -p_quantity);
  end if;

  if p_to_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_to_location_id, p_item_id, p_batch_id, p_serial_id, p_quantity);
  end if;

  if p_serial_id is not null and v_state_after is distinct from v_state_before then
    -- A reversal may legitimately move a serial off 'disposed'. The flag is
    -- transaction-local and cleared immediately; it constrains the OWNER path,
    -- which is the only path that exists, since no client role holds UPDATE on
    -- serials (probe-verified 2026-08-20).
    if v_state_before = 'disposed' then
      perform set_config('steward.allow_serial_reactivation', 'on', true);
    end if;

    update public.serials set state = v_state_after where id = p_serial_id;

    if v_state_before = 'disposed' then
      perform set_config('steward.allow_serial_reactivation', 'off', true);
    end if;
  end if;

  perform steward_private.write_audit(
    'record_movement', 'stock_movements', v_id,
    null,
    jsonb_build_object('item_id', p_item_id, 'quantity', p_quantity,
                       'movement_type', p_movement_type,
                       'from_location_id', p_from_location_id,
                       'to_location_id', p_to_location_id,
                       'reason_code', p_reason_code,
                       'is_backdated', v_is_backdated,
                       'serial_state_after', v_state_after,
                       'operation_id', coalesce(p_transfer_id, p_operation_id),
                       'transfer_id', p_transfer_id)
  );

  return v_id;
end;
$function$;

comment on function steward_private.record_movement_impl(uuid, uuid, uuid, numeric, movement_type, text, uuid, uuid, uuid, text, timestamp with time zone, uuid, uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. The ledger write, as an orchestrator over named helpers in steward_private. Order is load-bearing: organisation, replay, shape, RESOURCE validation, policy, GRANT, write. Resource precedes grant because a permission check taking a resource identifier must validate the resource first — broken four times in this project, now enforced by a structural test. NOT granted to any client role: p_operation_id and p_transfer_id must not be client-settable, or the FEFO replay check can be poisoned and the transfer state machine bypassed. Clients use public.record_movement. TRANSFERS (Task 6): transfer types and any movement touching the in-transit location require p_transfer_id, which only the transfer functions pass; for such a leg the grant step is the transfer function''s (key from the true endpoints, at the acting endpoint), the reason code resolves at the true endpoint, and operation_id is the transfer id. Phase 0 (20261013100000) introduced the in-transit refusal that keeps the in-transit permission fallback from being a cross-site bypass. Since 20261013173000 a replay must match the stored movement in item, locations, quantity, type, reason, batch, serial and reversal target; a key reused for a different movement is refused rather than answered with the first. Since 20261014090000 the reason code''s system type must fit the movement type (receipt received, issue issued_for_use, return returned, disposal discarded, adjustment adjusted, reversal reversed, transfer legs transferred). Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014102000 backdating needs backdate_movement at the movement''s location.';

CREATE OR REPLACE FUNCTION public.reactivate_serial(p_serial_id uuid, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_state  public.serial_state;
  v_disposed_at uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant.
  select s.state into v_state
  from public.serials s
  where s.id = p_serial_id and s.org_id = v_org_id;

  if v_state is null then
    raise exception 'serial not found in this organisation' using errcode = '42704';
  end if;

  -- adjust_stock where the serial was disposed of, not merely somewhere
  -- (Task 8 A5, 20261014102000).
  select m.from_location_id into v_disposed_at
  from public.stock_movements m
  where m.org_id = v_org_id and m.serial_id = p_serial_id
    and m.serial_state_after = 'disposed'
  order by m.seq desc
  limit 1;

  if not (case when v_disposed_at is null
               then steward_private.has_permission_org_wide('adjust_stock')
               else steward_private.has_permission('adjust_stock', v_disposed_at) end) then
    raise exception 'not permitted: adjust_stock is required to reactivate a serial'
      using errcode = '42501';
  end if;

  if v_state <> 'disposed' then
    raise exception 'serial is not disposed: its state is %', v_state
      using errcode = '22023';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a reason is required to reactivate a disposed serial'
      using errcode = '22004';
  end if;

  perform set_config('steward.allow_serial_reactivation', 'on', true);
  update public.serials set state = 'returned' where id = p_serial_id;
  perform set_config('steward.allow_serial_reactivation', 'off', true);

  perform steward_private.write_audit(
    'reactivate_serial', 'serials', p_serial_id,
    jsonb_build_object('state', 'disposed'),
    jsonb_build_object('state', 'returned', 'reason', p_reason)
  );
end;
$function$;

comment on function public.reactivate_serial(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.4: disposed is a serial''s terminal state, except for an explicit, audited reactivation, which equipment returning from repair needs. The serial is validated against the caller''s organisation first; a reason is required; the serial returns as ''returned'' and must then be received like any other. Since 20261014102000 it needs adjust_stock at the location the serial was disposed from (organisation-wide if no disposal is recorded), not merely somewhere (Task 8 A5).';

CREATE OR REPLACE FUNCTION public.create_item(p_code text, p_name text, p_description text, p_category text, p_base_unit_id uuid, p_tracking_mode tracking_mode, p_attributes jsonb DEFAULT '{}'::jsonb, p_category_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_base_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'base unit not found in this organisation' using errcode = '42704';
  end if;

  if p_category_id is not null and not exists (
    select 1 from public.item_categories c
    where c.id = p_category_id and c.org_id = v_org_id
  ) then
    raise exception 'category not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  perform steward_private.validate_item_attributes(p_attributes);

  insert into public.items
    (id, org_id, code, name, description, category, base_unit_id, tracking_mode,
     attributes, category_id)
  values
    (v_id, v_org_id, p_code, p_name, p_description, p_category, p_base_unit_id,
     p_tracking_mode, p_attributes, p_category_id);

  perform steward_private.write_audit(
    'create_item', 'items', v_id,
    null, jsonb_build_object('code', p_code, 'name', p_name,
                              'tracking_mode', p_tracking_mode,
                              'attributes', p_attributes)
  );

  return v_id;
end;
$function$;

comment on function public.create_item(text, text, text, text, uuid, tracking_mode, jsonb, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.2: a catalogue entry with code, name, description, category, base unit of measure, tracking mode and validated custom attributes. The base unit and category are validated against the caller''s organisation and the attributes against its definitions. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';

CREATE OR REPLACE FUNCTION public.create_item_category(p_name text, p_excluded_from_availability boolean DEFAULT false)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  insert into public.item_categories (id, org_id, name, excluded_from_availability)
  values (v_id, v_org_id, p_name, p_excluded_from_availability);

  perform steward_private.write_audit(
    'create_item_category', 'item_categories', v_id,
    null, jsonb_build_object('name', p_name,
                              'excluded_from_availability', p_excluded_from_availability)
  );

  return v_id;
end;
$function$;

comment on function public.create_item_category(text, boolean) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.2 and 7.3: an item category, which may be excluded from cross-department availability so that controlled or restricted stock never appears in a discovery directory. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';

CREATE OR REPLACE FUNCTION public.create_unit_of_measure(p_code text, p_name text, p_is_discrete boolean DEFAULT false)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  insert into public.units_of_measure (id, org_id, code, name, is_discrete)
  values (v_id, v_org_id, p_code, p_name, p_is_discrete);

  perform steward_private.write_audit(
    'create_unit_of_measure', 'units_of_measure', v_id,
    null, jsonb_build_object('code', p_code, 'name', p_name,
                              'is_discrete', p_is_discrete)
  );

  return v_id;
end;
$function$;

comment on function public.create_unit_of_measure(text, text, boolean) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.3: a unit of measure, its code unique within the organisation. is_discrete marks a count, against which a conversion yielding a fraction is refused. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';

CREATE OR REPLACE FUNCTION public.deactivate_item(p_item_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_has_holding boolean := false;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.items i
    where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- Guarded for migration order, as with the tracking-mode trigger above.
  if to_regclass('public.stock_holdings') is not null then
    execute 'select exists (
               select 1 from public.stock_holdings h
               where h.item_id = $1 and h.quantity <> 0
             )'
      into v_has_holding
      using p_item_id;
  end if;

  if v_has_holding then
    raise exception 'item still holds stock: deactivation would hide non-zero holdings'
      using errcode = '42501';
  end if;

  update public.items set is_active = false
  where id = p_item_id and org_id = v_org_id;

  perform steward_private.write_audit(
    'deactivate_item', 'items', p_item_id, null, null
  );
end;
$function$;

comment on function public.deactivate_item(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.2: an item is deactivated, never deleted, and not while it still holds stock, because deactivation would hide non-zero holdings. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';

CREATE OR REPLACE FUNCTION public.define_item_attribute(p_key text, p_label text, p_value_type text, p_is_required boolean DEFAULT false)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  insert into public.item_attribute_definitions
    (id, org_id, key, label, value_type, is_required)
  values (v_id, v_org_id, p_key, p_label, p_value_type, p_is_required);

  perform steward_private.write_audit(
    'define_item_attribute', 'item_attribute_definitions', v_id,
    null, jsonb_build_object('key', p_key, 'value_type', p_value_type)
  );

  return v_id;
end;
$function$;

comment on function public.define_item_attribute(text, text, text, boolean) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.2 and 12: a custom attribute definition, the extension point that lets an organisation describe its items without a schema change; item attribute values are validated against these definitions. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';

CREATE OR REPLACE FUNCTION public.set_unit_conversion(p_from_unit_id uuid, p_to_unit_id uuid, p_factor numeric, p_effective_from timestamp with time zone DEFAULT now())
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  if p_from_unit_id = p_to_unit_id then
    raise exception 'a conversion cannot reference the same unit on both sides (self)'
      using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_from_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'from_unit not found in this organisation' using errcode = '42704';
  end if;

  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_to_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'to_unit not found in this organisation' using errcode = '42704';
  end if;

  insert into public.unit_conversions
    (id, org_id, from_unit_id, to_unit_id, factor, effective_from, created_by)
  values
    (v_id, v_org_id, p_from_unit_id, p_to_unit_id, p_factor, p_effective_from,
     (select auth.uid()));

  perform steward_private.write_audit(
    'set_unit_conversion', 'unit_conversions', v_id,
    null, jsonb_build_object('from_unit_id', p_from_unit_id, 'to_unit_id', p_to_unit_id,
                              'factor', p_factor, 'effective_from', p_effective_from)
  );

  return v_id;
end;
$function$;

comment on function public.set_unit_conversion(uuid, uuid, numeric, timestamp with time zone) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.3: conversion factors are versioned, never edited, so a historic movement resolves at the factor in force when it happened; a new factor takes effect from p_effective_from. Both units are validated against the caller''s organisation. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';

CREATE OR REPLACE FUNCTION public.update_item(p_item_id uuid, p_name text, p_description text, p_category text, p_tracking_mode tracking_mode, p_attributes jsonb DEFAULT NULL::jsonb, p_category_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_before jsonb;
  v_attrs  jsonb;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select to_jsonb(i) into v_before
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_before is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- RESOURCE FIRST, including the category, which was previously validated
  -- after the permission check.
  if p_category_id is not null and not exists (
    select 1 from public.item_categories c
    where c.id = p_category_id and c.org_id = v_org_id
  ) then
    raise exception 'category not found in this organisation' using errcode = '42704';
  end if;

  -- GRANT SECOND.
  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  -- Null means "leave the attributes alone", which is different from '{}'
  -- meaning "clear them". Conflating the two would wipe attributes on every
  -- ordinary rename.
  v_attrs := coalesce(p_attributes, (v_before ->> 'attributes')::jsonb);
  perform steward_private.validate_item_attributes(v_attrs);

  update public.items
  set name          = p_name,
      description   = p_description,
      category      = p_category,
      tracking_mode = p_tracking_mode,
      attributes    = v_attrs,
      category_id   = coalesce(p_category_id, category_id)
  where id = p_item_id and org_id = v_org_id;

  perform steward_private.write_audit(
    'update_item', 'items', p_item_id,
    v_before,
    (select to_jsonb(i) from public.items i where i.id = p_item_id)
  );
end;
$function$;

comment on function public.update_item(uuid, text, text, text, tracking_mode, jsonb, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.2: edits a catalogue entry. The tracking mode is immutable once any movement exists for the item, enforced by trigger so the rule holds however the row is reached. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.)';


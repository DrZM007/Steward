-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Task 6 Phase 3a: the ledger rules transfers depend on.
--
-- Plan: docs/superpowers/plans/2026-10-13-task-6-transfers.md §4.3. The
-- transfer functions follow in 20261013131000, in the same commit, because
-- closing direct transfers here leaves the existing transfer tests nothing to
-- call until those functions exist.
--
-- record_movement_impl gains p_transfer_id, appended by DROP and CREATE rather
-- than create-or-replace: a defaulted overload would make every existing
-- positional call ambiguous (the C4 lesson, 20261006090000). It stays granted
-- to no client role, and public.record_movement keeps its twelve parameters, so
-- no client can set the new argument. With it:
--   1. transfer_out / transfer_in, and any movement touching an in-transit
--      location, need p_transfer_id. Clients can no longer write direct
--      transfers, receipts into transit or issues out of it (G2).
--   2. a transfer leg skips the write's own grant step; the transfer function
--      checked the key from the transfer's true endpoints at the acting
--      endpoint (G3).
--   3. a leg leaving transit resolves its reason code at the true endpoint.
--   4. operation_id = the transfer id, with a 'transfer' fingerprint marker.
-- reverse_movement refuses a transfer leg.
--
-- Bodies generated from pg_get_functiondef with anchored replacements, each
-- asserted to match exactly once.
-- ---------------------------------------------------------------------------

drop function steward_private.record_movement_impl(uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text, timestamptz, uuid, uuid, text);

CREATE FUNCTION steward_private.record_movement_impl(p_item_id uuid, p_from_location_id uuid, p_to_location_id uuid, p_quantity numeric, p_movement_type movement_type, p_reason_code text, p_batch_id uuid, p_serial_id uuid, p_client_generated_id uuid, p_external_reference text DEFAULT NULL::text, p_occurred_at timestamp with time zone DEFAULT now(), p_reverses_id uuid DEFAULT NULL::uuid, p_operation_id uuid DEFAULT NULL::uuid, p_operation_fingerprint text DEFAULT NULL::text, p_transfer_id uuid DEFAULT NULL::uuid)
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
  v_id           uuid := gen_random_uuid();
  v_required     public.permission_key;
  v_window       interval;
  v_is_backdated boolean := false;
  v_state_before public.serial_state;
  v_state_after  public.serial_state;
  v_from_transit boolean := false;
  v_to_transit   boolean := false;
begin
  -- 1. Organisation, then replay.
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select m.id into v_existing
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_existing is not null then
    return v_existing;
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
  if steward_private.resolve_reason_code(
       p_reason_code,
       case when v_from_transit then p_to_location_id
            else coalesce(p_from_location_id, p_to_location_id) end) is null then
    raise exception
      'reason code % is not an active reason code for this organisation at this location',
      p_reason_code
      using errcode = '42704';
  end if;

  select o.backdating_window into v_window
  from public.organisations o where o.id = v_org_id;

  -- Spec 6.6: beyond the window "requires a specific permission AND is
  -- flagged". Two requirements; permitting without marking drops the audit
  -- signal the control exists to produce.
  if p_occurred_at < now() - v_window then
    if not steward_private.has_permission('backdate_movement', null) then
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

comment on function steward_private.record_movement_impl(uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text, timestamptz, uuid, uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. The ledger write, as an orchestrator over '
  'named helpers in steward_private. Order is load-bearing: organisation, replay, '
  'shape, RESOURCE validation, policy, GRANT, write. Resource precedes grant because a '
  'permission check taking a resource identifier must validate the resource first — '
  'broken four times in this project, now enforced by a structural test. NOT granted '
  'to any client role: p_operation_id and p_transfer_id must not be client-settable, '
  'or the FEFO replay check can be poisoned and the transfer state machine bypassed. '
  'Clients use public.record_movement. TRANSFERS (Task 6): transfer types and any '
  'movement touching the in-transit location require p_transfer_id, which only the '
  'transfer functions pass; for such a leg the grant step is the transfer function''s '
  '(key from the true endpoints, at the acting endpoint), the reason code resolves at '
  'the true endpoint, and operation_id is the transfer id. Phase 0 (20261013100000) '
  'introduced the in-transit refusal that keeps the in-transit permission fallback from '
  'being a cross-site bypass.';

CREATE OR REPLACE FUNCTION public.reverse_movement(p_movement_id uuid, p_reason text DEFAULT 'correction'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id   uuid;
  v_m        public.stock_movements;
  v_original public.permission_key;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select * into v_m
  from public.stock_movements m
  where m.id = p_movement_id and m.org_id = v_org_id;

  if v_m.id is null then
    raise exception 'movement not found in this organisation' using errcode = '42704';
  end if;

  if exists (
    select 1 from public.stock_movements m
    where m.reverses_id = p_movement_id and m.org_id = v_org_id
  ) then
    raise exception 'movement has already been reversed' using errcode = '22023';
  end if;

  -- A transfer leg is never reversed: a reversal would move pooled in-transit
  -- stock without the transfer knowing. Cancelling or writing off the transfer
  -- is the correction (Task 6).
  if exists (
    select 1 from public.locations l
    where l.org_id = v_org_id
      and l.kind = 'in_transit'
      and l.id in (v_m.from_location_id, v_m.to_location_id)
  ) then
    raise exception
      'a transfer leg cannot be reversed; cancel or write off the transfer instead'
      using errcode = '42501';
  end if;

  -- The permission the ORIGINAL movement required. record_movement will
  -- separately require adjust_stock for the 'reversal' it is about to write,
  -- so both are enforced.
  --
  -- Transfers are resolved by comparing the two sites, exactly as
  -- record_movement does, so reversing a cross-site transfer needs
  -- transfer_between_sites rather than the intra-site key.
  if v_m.movement_type in ('transfer_out', 'transfer_in') then
    if steward_private.site_of(v_m.from_location_id) is not null
       and steward_private.site_of(v_m.to_location_id) is not null
       and steward_private.site_of(v_m.from_location_id)
           <> steward_private.site_of(v_m.to_location_id) then
      v_original := 'transfer_between_sites';
    else
      v_original := 'transfer_within_site';
    end if;
  else
    v_original := case v_m.movement_type
      when 'receipt'    then 'receive_stock'
      when 'issue'      then 'issue_stock'
      when 'return'     then 'receive_stock'
      when 'disposal'   then 'adjust_stock'
      when 'adjustment' then 'adjust_stock'
      when 'reversal'   then 'adjust_stock'
    end::public.permission_key;
  end if;

  -- Checked at each location the original stock actually touched.
  if v_m.from_location_id is not null
     and not steward_private.has_permission(v_original, v_m.from_location_id) then
    raise exception
      'not permitted: reversing a % requires % at the source location',
      v_m.movement_type, v_original
      using errcode = '42501';
  end if;

  if v_m.to_location_id is not null
     and not steward_private.has_permission(v_original, v_m.to_location_id) then
    raise exception
      'not permitted: reversing a % requires % at the destination location',
      v_m.movement_type, v_original
      using errcode = '42501';
  end if;

  return public.record_movement(
    v_m.item_id,
    v_m.to_location_id,
    v_m.from_location_id,
    v_m.quantity,
    'reversal',
    p_reason,
    v_m.batch_id,
    v_m.serial_id,
    gen_random_uuid(),
    v_m.external_reference,
    now(),
    p_movement_id
  );
end;
$function$;

comment on function public.reverse_movement(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Corrects a movement by a reversing movement '
  'that references it (spec 6.6: corrections reverse, never erase). Requires the key '
  'the ORIGINAL movement required, at each location it touched, as well as adjust_stock '
  'for the reversal itself. Refuses a transfer leg (any movement touching the in-transit '
  'location): a reversal would move pooled in-transit stock without the transfer '
  'knowing; cancel_transfer or write_off_transfer is the correction (Task 6).';

-- A newly created function is executable by PUBLIC by default, and default
-- privileges may also grant client roles. record_movement_impl must be callable
-- by no client role, so authenticated is revoked explicitly too;
-- reverse_movement keeps its grant to authenticated through create or replace.
revoke execute on function steward_private.record_movement_impl(uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text, timestamptz, uuid, uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.reverse_movement(uuid, text) from public, anon;

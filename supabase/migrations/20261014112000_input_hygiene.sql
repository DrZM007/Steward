-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Input hygiene (Task 8 C5; plan docs/superpowers/plans/2026-10-14-low-findings.md
-- section 2, approved 2026-10-14 with bounds 64 / 200 / 2,000).
--
-- THE GAP. A quantity with seven decimals was accepted and silently rounded to
-- six when stored, and 10^14 failed with a raw 22003 "numeric field overflow"; the
-- same for a conversion factor. Every text column was unbounded (100,000-character
-- names and references were stored), and a right-to-left override was accepted
-- in an item code, so two codes that render identically could differ.
--
-- THE CHANGE. record_movement_impl (every ledger write) and set_unit_conversion
-- refuse a value not exact to six decimals, and one of 10^14 or more (22023). A
-- holding whose running total would pass 10^14 still fails with 22003: that needs
-- a hundred trillion units at one placement, and trapping it would add a
-- subtransaction to every receipt.
--
-- Every text column in both schemas gets a length bound and a character rule, as
-- check constraints named <table>_<column>_bounded and <table>_<column>_clean, so
-- the 23514 a client receives names the field. Classes: code 64 (no control,
-- invisible or direction-changing characters, no leading or trailing space);
-- name 200 (no controls, direction overrides or isolates, zero-width space, word
-- joiner or byte-order mark; joiners and direction marks allowed, real names in
-- some scripts need them); note 2,000 (as name, tab and newlines allowed); system
-- 64 (as code). The 29 columns were classified against the live catalogue, which
-- the generator asserted; no existing row violates any of them (checked
-- 2026-10-14: longest value 32 characters, no refused character). Function bodies
-- generated from the live definitions; every edit anchored and counted.
-- ---------------------------------------------------------------------------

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

  -- Exact to six decimal places and below 10^14 (Task 8 C5, 20261014112000).
  -- The parameter is plain numeric, so this function sees the exact value;
  -- the numeric(20,6) columns would silently round a seventh decimal and
  -- fail at 10^14 with a raw 22003. 1.5000000 is exact and passes.
  if p_quantity <> round(p_quantity, 6) then
    raise exception 'quantity % has more than six decimal places', p_quantity
      using errcode = '22023';
  end if;

  if p_quantity >= 1e14 then
    raise exception 'quantity % is too large: quantities must be below 10^14', p_quantity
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

  -- A deactivated location takes no stock and gives none (Task 8 B2,
  -- 20261014111000; spec 13.3). Deactivation is refused while a location
  -- holds stock or ends an open transfer, so nothing is left there to move;
  -- this refuses anything new arriving, a reversal included. Checked after both
  -- locations are confirmed to be the caller's (resource first).
  if exists (
    select 1 from public.locations l
    where l.org_id = v_org_id and not l.is_active
      and l.id in (p_from_location_id, p_to_location_id)
  ) then
    raise exception 'location is deactivated' using errcode = '55000';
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

comment on function steward_private.record_movement_impl(uuid,uuid,uuid,numeric,movement_type,text,uuid,uuid,uuid,text,timestamp with time zone,uuid,uuid,text,uuid) is
  'Steward — created by Dr Ziyaad Moolla. The ledger write, as an orchestrator over named helpers in steward_private. Order is load-bearing: organisation, replay, shape, RESOURCE validation, policy, GRANT, write. Resource precedes grant because a permission check taking a resource identifier must validate the resource first — broken four times in this project, now enforced by a structural test. NOT granted to any client role: p_operation_id and p_transfer_id must not be client-settable, or the FEFO replay check can be poisoned and the transfer state machine bypassed. Clients use public.record_movement. TRANSFERS (Task 6): transfer types and any movement touching the in-transit location require p_transfer_id, which only the transfer functions pass; for such a leg the grant step is the transfer function''s (key from the true endpoints, at the acting endpoint), the reason code resolves at the true endpoint, and operation_id is the transfer id. Phase 0 (20261013100000) introduced the in-transit refusal that keeps the in-transit permission fallback from being a cross-site bypass. Since 20261013173000 a replay must match the stored movement in item, locations, quantity, type, reason, batch, serial and reversal target; a key reused for a different movement is refused rather than answered with the first. Since 20261014090000 the reason code''s system type must fit the movement type (receipt received, issue issued_for_use, return returned, disposal discarded, adjustment adjusted, reversal reversed, transfer legs transferred). Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014102000 backdating needs backdate_movement at the movement''s location. Since 20261014111000 a movement into or out of a deactivated location is refused (55000). Since 20261014112000 a quantity must be exact to six decimal places and below 10^14 (22023), rather than rounded or overflowing when stored.';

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

  -- Exact to six decimal places and below 10^14, as quantities (Task 8 C5,
  -- 20261014112000): factor is numeric(20,6).
  if p_factor <> round(p_factor, 6) then
    raise exception 'factor % has more than six decimal places', p_factor
      using errcode = '22023';
  end if;

  if p_factor >= 1e14 then
    raise exception 'factor % is too large: factors must be below 10^14', p_factor
      using errcode = '22023';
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

comment on function set_unit_conversion(uuid,uuid,numeric,timestamp with time zone) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.3: conversion factors are versioned, never edited, so a historic movement resolves at the factor in force when it happened; a new factor takes effect from p_effective_from. Both units are validated against the caller''s organisation. Audited. (Organisation-wide manage_item_catalogue since 20261014102000: the catalogue is shared by every department, so a holder scoped to one department may not change it for all; Task 8 A5.) Since 20261014112000 the factor must be exact to six decimal places and below 10^14 (22023).';

alter table public.audit_log
  add constraint audit_log_action_bounded check (char_length(action) <= 64),
  add constraint audit_log_action_clean check (action !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and action = btrim(action));

alter table public.audit_log
  add constraint audit_log_entity_table_bounded check (char_length(entity_table) <= 64),
  add constraint audit_log_entity_table_clean check (entity_table !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and entity_table = btrim(entity_table));

alter table public.audit_log
  add constraint audit_log_module_bounded check (char_length(module) <= 64),
  add constraint audit_log_module_clean check (module !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and module = btrim(module));

alter table public.batches
  add constraint batches_lot_number_bounded check (char_length(lot_number) <= 64),
  add constraint batches_lot_number_clean check (lot_number !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and lot_number = btrim(lot_number));

alter table public.item_attribute_definitions
  add constraint item_attribute_definitions_key_bounded check (char_length(key) <= 64),
  add constraint item_attribute_definitions_key_clean check (key !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and key = btrim(key));

alter table public.item_attribute_definitions
  add constraint item_attribute_definitions_label_bounded check (char_length(label) <= 200),
  add constraint item_attribute_definitions_label_clean check (label !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.item_attribute_definitions
  add constraint item_attribute_definitions_value_type_bounded check (char_length(value_type) <= 64),
  add constraint item_attribute_definitions_value_type_clean check (value_type !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and value_type = btrim(value_type));

alter table public.item_categories
  add constraint item_categories_name_bounded check (char_length(name) <= 200),
  add constraint item_categories_name_clean check (name !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.items
  add constraint items_category_bounded check (char_length(category) <= 200),
  add constraint items_category_clean check (category !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.items
  add constraint items_code_bounded check (char_length(code) <= 64),
  add constraint items_code_clean check (code !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and code = btrim(code));

alter table public.items
  add constraint items_description_bounded check (char_length(description) <= 2000),
  add constraint items_description_clean check (description !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.items
  add constraint items_name_bounded check (char_length(name) <= 200),
  add constraint items_name_clean check (name !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.locations
  add constraint locations_name_bounded check (char_length(name) <= 200),
  add constraint locations_name_clean check (name !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.locations
  add constraint locations_timezone_bounded check (char_length(timezone) <= 64),
  add constraint locations_timezone_clean check (timezone !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and timezone = btrim(timezone));

alter table public.organisations
  add constraint organisations_name_bounded check (char_length(name) <= 200),
  add constraint organisations_name_clean check (name !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.owner_elevations
  add constraint owner_elevations_reason_bounded check (char_length(reason) <= 2000),
  add constraint owner_elevations_reason_clean check (reason !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.reason_codes
  add constraint reason_codes_code_bounded check (char_length(code) <= 64),
  add constraint reason_codes_code_clean check (code !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and code = btrim(code));

alter table public.reason_codes
  add constraint reason_codes_label_bounded check (char_length(label) <= 200),
  add constraint reason_codes_label_clean check (label !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.roles
  add constraint roles_name_bounded check (char_length(name) <= 200),
  add constraint roles_name_clean check (name !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.serials
  add constraint serials_serial_string_bounded check (char_length(serial_string) <= 64),
  add constraint serials_serial_string_clean check (serial_string !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and serial_string = btrim(serial_string));

alter table public.stock_movements
  add constraint stock_movements_external_reference_bounded check (char_length(external_reference) <= 200),
  add constraint stock_movements_external_reference_clean check (external_reference !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.stock_movements
  add constraint stock_movements_operation_fingerprint_bounded check (char_length(operation_fingerprint) <= 64),
  add constraint stock_movements_operation_fingerprint_clean check (operation_fingerprint !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and operation_fingerprint = btrim(operation_fingerprint));

alter table public.stock_movements
  add constraint stock_movements_reason_code_bounded check (char_length(reason_code) <= 64),
  add constraint stock_movements_reason_code_clean check (reason_code !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and reason_code = btrim(reason_code));

alter table public.transfer_discrepancies
  add constraint transfer_discrepancies_reason_bounded check (char_length(reason) <= 2000),
  add constraint transfer_discrepancies_reason_clean check (reason !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.transfers
  add constraint transfers_external_reference_bounded check (char_length(external_reference) <= 200),
  add constraint transfers_external_reference_clean check (external_reference !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table public.transfers
  add constraint transfers_reason_code_bounded check (char_length(reason_code) <= 64),
  add constraint transfers_reason_code_clean check (reason_code !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and reason_code = btrim(reason_code));

alter table public.units_of_measure
  add constraint units_of_measure_code_bounded check (char_length(code) <= 64),
  add constraint units_of_measure_code_clean check (code !~ '[\u0001-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]' and code = btrim(code));

alter table public.units_of_measure
  add constraint units_of_measure_name_bounded check (char_length(name) <= 200),
  add constraint units_of_measure_name_clean check (name !~ '[\u0001-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

alter table steward_private.platform_owners
  add constraint platform_owners_note_bounded check (char_length(note) <= 2000),
  add constraint platform_owners_note_clean check (note !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

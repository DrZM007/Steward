-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- A deactivated location takes no stock and gives none (Task 8 B2; plan
-- docs/superpowers/plans/2026-10-14-low-findings.md section 3, approved
-- 2026-10-14).
--
-- THE GAP. Spec 13.3: "A location or item holding non-zero stock cannot be
-- deactivated." The deactivation trigger refused only while active children
-- existed, and the ledger write accepted movements into and out of an inactive
-- location. No client function deactivates a location yet, so nothing reached
-- this; the first one built would have.
--
-- THE CHANGE. The deactivation trigger also refuses while the location holds
-- stock or is either end of an open transfer. The ledger write refuses a
-- movement into or out of a deactivated location, and dispatch_transfer a
-- deactivated end (55000, "location is deactivated"), each after the location
-- is confirmed to be the caller's. Bodies generated from the live definitions;
-- every edit anchored and counted.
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
  'Steward — created by Dr Ziyaad Moolla. The ledger write, as an orchestrator over named helpers in steward_private. Order is load-bearing: organisation, replay, shape, RESOURCE validation, policy, GRANT, write. Resource precedes grant because a permission check taking a resource identifier must validate the resource first — broken four times in this project, now enforced by a structural test. NOT granted to any client role: p_operation_id and p_transfer_id must not be client-settable, or the FEFO replay check can be poisoned and the transfer state machine bypassed. Clients use public.record_movement. TRANSFERS (Task 6): transfer types and any movement touching the in-transit location require p_transfer_id, which only the transfer functions pass; for such a leg the grant step is the transfer function''s (key from the true endpoints, at the acting endpoint), the reason code resolves at the true endpoint, and operation_id is the transfer id. Phase 0 (20261013100000) introduced the in-transit refusal that keeps the in-transit permission fallback from being a cross-site bypass. Since 20261013173000 a replay must match the stored movement in item, locations, quantity, type, reason, batch, serial and reversal target; a key reused for a different movement is refused rather than answered with the first. Since 20261014090000 the reason code''s system type must fit the movement type (receipt received, issue issued_for_use, return returned, disposal discarded, adjustment adjusted, reversal reversed, transfer legs transferred). Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014102000 backdating needs backdate_movement at the movement''s location. Since 20261014111000 a movement into or out of a deactivated location is refused (55000).';

CREATE OR REPLACE FUNCTION public.dispatch_transfer(p_item_id uuid, p_from_location_id uuid, p_to_location_id uuid, p_quantity numeric, p_reason_code text, p_batch_id uuid, p_serial_id uuid, p_client_generated_id uuid, p_external_reference text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_existing    uuid;
  v_transit     uuid;
  v_key         public.permission_key;
  v_transfer_id uuid := gen_random_uuid();
  v_movement    uuid;
begin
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

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried dispatch cannot move stock twice'
      using errcode = '22004';
  end if;

  -- Replay.
  select t.id into v_existing
  from public.transfers t
  where t.org_id = v_org_id and t.client_generated_id = p_client_generated_id;

  if v_existing is not null then
    return v_existing;
  end if;

  -- Resources. The true endpoints, each the caller's, neither in transit.
  if not exists (
    select 1 from public.locations l
    where l.id = p_from_location_id and l.org_id = v_org_id and l.kind <> 'in_transit'
  ) then
    raise exception 'source location not found in this organisation' using errcode = '42704';
  end if;

  if not exists (
    select 1 from public.locations l
    where l.id = p_to_location_id and l.org_id = v_org_id and l.kind <> 'in_transit'
  ) then
    raise exception 'destination location not found in this organisation' using errcode = '42704';
  end if;

  if p_from_location_id = p_to_location_id then
    raise exception 'a transfer needs two different locations' using errcode = '22023';
  end if;

  -- Neither end may be deactivated (Task 8 B2, 20261014111000). The ledger
  -- write checks the source leg, but the destination is not on that leg.
  if exists (
    select 1 from public.locations l
    where l.org_id = v_org_id and not l.is_active
      and l.id in (p_from_location_id, p_to_location_id)
  ) then
    raise exception 'location is deactivated' using errcode = '55000';
  end if;

  select l.id into v_transit
  from public.locations l
  where l.org_id = v_org_id and l.kind = 'in_transit';

  if v_transit is null then
    raise exception 'this organisation has no in-transit location' using errcode = '55000';
  end if;

  -- Grant, at the source, with the key from the true endpoints.
  v_key := steward_private.resolve_required_permission(
    'transfer_out', p_from_location_id, p_to_location_id);

  if not steward_private.has_permission(v_key, p_from_location_id) then
    raise exception 'not permitted: % is required at the source location', v_key
      using errcode = '42501';
  end if;

  -- The leg: source -> in transit. Item, batch, serial, quantity, tracking mode,
  -- serial placement and reason code are validated by the ledger write.
  v_movement := steward_private.record_movement_impl(
    p_item_id, p_from_location_id, v_transit, p_quantity, 'transfer_out',
    p_reason_code, p_batch_id, p_serial_id,
    md5(p_client_generated_id::text || ':dispatch')::uuid,
    p_external_reference, now(), null, null, null, v_transfer_id);

  insert into public.transfers
    (id, org_id, item_id, batch_id, serial_id, from_location_id, to_location_id,
     quantity, reason_code, external_reference, dispatch_movement_id,
     client_generated_id, dispatched_by)
  values
    (v_transfer_id, v_org_id, p_item_id, p_batch_id, p_serial_id, p_from_location_id,
     p_to_location_id, p_quantity, p_reason_code, p_external_reference, v_movement,
     p_client_generated_id, (select auth.uid()));

  perform steward_private.write_audit(
    'dispatch_transfer', 'transfers', v_transfer_id, null,
    jsonb_build_object('item_id', p_item_id, 'quantity', p_quantity,
                       'from_location_id', p_from_location_id,
                       'to_location_id', p_to_location_id,
                       'dispatch_movement_id', v_movement));

  return v_transfer_id;
end;
$function$;

comment on function dispatch_transfer(uuid,uuid,uuid,numeric,text,uuid,uuid,uuid,text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: stock leaves the source at once into the organisation''s in-transit location, and a transfer row records what is outstanding. Key: transfer_within_site or transfer_between_sites from the true endpoints, checked at the SOURCE. Replay on the same client key returns the same transfer. The leg goes through record_movement_impl with p_transfer_id, so every ledger rule applies to it. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014111000 a deactivated source or destination is refused (55000).';

CREATE OR REPLACE FUNCTION steward_private.block_deactivation_with_children()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if old.is_active and not new.is_active then
    if exists (
      select 1 from public.locations c
      where c.parent_id = new.id and c.is_active
    ) then
      raise exception 'cannot deactivate a location with active child locations'
        using errcode = '23503';
    end if;

    -- Spec 13.3: a location holding stock cannot be deactivated (Task 8 B2,
    -- 20261014111000). A holding row exists only while its quantity is
    -- positive, so any row is stock. An open transfer from or to the location
    -- would otherwise land in, or be cancelled back into, a deactivated one.
    if exists (
      select 1 from public.stock_holdings h where h.location_id = new.id
    ) then
      raise exception 'cannot deactivate a location that holds stock'
        using errcode = '55000';
    end if;

    if exists (
      select 1 from public.transfers t
      where t.org_id = new.org_id
        and t.status in ('dispatched', 'part_received')
        and new.id in (t.from_location_id, t.to_location_id)
    ) then
      raise exception 'cannot deactivate a location with an open transfer'
        using errcode = '55000';
    end if;
  end if;
  return new;
end;
$function$;

comment on function steward_private.block_deactivation_with_children() is
  'Steward — created by Dr Ziyaad Moolla. Trigger on locations, before an update of is_active: a location may be deactivated only when nothing depends on it being active. Refuses while it has active child locations (23503), and since 20261014111000 while it holds stock or is either end of an open transfer (55000), so nothing can be left at, arrive at or be cancelled back into a deactivated location (spec 13.3, Task 8 B2). A trigger rather than a function check, so it holds on every path, the owner''s included. Not callable by any client role.';

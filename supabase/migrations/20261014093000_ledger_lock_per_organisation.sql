-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Ledger writes in one organisation run one at a time: a per-organisation
-- advisory lock, taken by every function that writes the ledger before any
-- row lock and held to commit.
--
-- WHY. Task 8's concurrency review (2026-10-13) found four effects of two
-- ledger writers in one organisation interleaving:
--   D3  seq is assigned at insert, not commit, so a movement that took seq n
--       and committed after n+1 was never returned to a reader paging by
--       "after seq" (list_stock_movements_by_seq);
--   D4  a dispatch out of a location and a receipt into it locked the source
--       and in-transit holdings in opposite orders and deadlocked (40P01);
--   D5  a FEFO issue racing another failed "insufficient stock" while stock
--       remained, having selected batches before the other committed;
--   D6  the second of two simultaneous calls with one key failed 23505
--       instead of replaying.
-- One lock, taken first, closes all four: within an organisation the writers
-- commit in the order they took seq, take holdings locks one writer at a
-- time, and see each other's committed state. The author chose this on
-- 2026-10-14 (docs/superpowers/plans/2026-10-14-d3-ledger-order.md, option A).
--
-- COST. Ledger writes in one organisation are serialised: of the order of a
-- hundred movements a second, far above a clinical site. Organisations never
-- wait on each other; the lock is keyed by organisation.
--
-- WHERE. Every public entry point that writes the ledger takes it right after
-- its organisation check, before any row lock (the transfer functions lock
-- their transfer row, FEFO its holdings), and record_movement_impl takes it
-- too, so any future caller is covered. public.record_movement is a one-line
-- SQL wrapper whose first act is to call record_movement_impl. A structural
-- gate asserts the order. Bodies generated from the live definitions.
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

comment on function steward_private.record_movement_impl(uuid, uuid, uuid, numeric, movement_type, text, uuid, uuid, uuid, text, timestamp with time zone, uuid, uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. The ledger write, as an orchestrator over named helpers in steward_private. Order is load-bearing: organisation, replay, shape, RESOURCE validation, policy, GRANT, write. Resource precedes grant because a permission check taking a resource identifier must validate the resource first — broken four times in this project, now enforced by a structural test. NOT granted to any client role: p_operation_id and p_transfer_id must not be client-settable, or the FEFO replay check can be poisoned and the transfer state machine bypassed. Clients use public.record_movement. TRANSFERS (Task 6): transfer types and any movement touching the in-transit location require p_transfer_id, which only the transfer functions pass; for such a leg the grant step is the transfer function''s (key from the true endpoints, at the acting endpoint), the reason code resolves at the true endpoint, and operation_id is the transfer id. Phase 0 (20261013100000) introduced the in-transit refusal that keeps the in-transit permission fallback from being a cross-site bypass. Since 20261013173000 a replay must match the stored movement in item, locations, quantity, type, reason, batch, serial and reversal target; a key reused for a different movement is refused rather than answered with the first. Since 20261014090000 the reason code''s system type must fit the movement type (receipt received, issue issued_for_use, return returned, disposal discarded, adjustment adjusted, reversal reversed, transfer legs transferred). Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function steward_private.record_movement_impl(uuid, uuid, uuid, numeric, movement_type, text, uuid, uuid, uuid, text, timestamp with time zone, uuid, uuid, text, uuid) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.issue_stock_fefo(p_item_id uuid, p_location_id uuid, p_quantity numeric, p_reason_code text, p_client_generated_id uuid, p_external_reference text DEFAULT NULL::text)
 RETURNS SETOF uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_alloc       record;
  v_key         uuid;
  v_fingerprint text;
  v_prior       text;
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

  v_fingerprint := md5(
    coalesce(p_item_id::text, '') || '|' ||
    coalesce(p_location_id::text, '') || '|' ||
    coalesce(p_quantity::text, '') || '|' ||
    coalesce(p_reason_code, ''));

  -- One call per key at a time (20261013174000). Two calls with the same
  -- key but different items allocate different batches, so nothing else
  -- made the second wait, and both committed under one key. The second now
  -- waits here until the first ends; the lookup below then sees its legs and
  -- refuses a different request or replays the same one.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':fefo:' || p_client_generated_id::text, 0));

  -- Replay must be answered BEFORE selection, because on a replay the stock
  -- has already moved and selection would raise "insufficient stock" — an
  -- error, where spec 8.3 requires success.
  select m.operation_fingerprint into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.operation_id = p_client_generated_id
  limit 1;

  if v_prior is not null then
    if v_prior is distinct from v_fingerprint then
      raise exception
        'idempotency key reused with different arguments: this key already issued a different request'
        using errcode = '22023';
    end if;

    return query
      select m.id from public.stock_movements m
      where m.org_id = v_org_id
        and m.operation_id = p_client_generated_id
      order by m.occurred_at, m.id;
    return;
  end if;

  for v_alloc in
    select * from public.select_batches_fefo(p_item_id, p_location_id, p_quantity)
  loop
    -- Deterministic per-leg key: the same caller key plus the same batch gives
    -- the same uuid on every attempt, so each leg short-circuits individually
    -- too. md5 returns 32 hex characters, which Postgres casts to uuid.
    v_key := md5(p_client_generated_id::text || ':' || v_alloc.batch_id::text)::uuid;

    return next steward_private.record_movement_impl(
      p_item_id,
      p_location_id,
      null,
      v_alloc.quantity,
      'issue',
      p_reason_code,
      v_alloc.batch_id,
      null,
      v_key,
      p_external_reference,
      now(),
      null,
      p_client_generated_id,
      v_fingerprint
    );
  end loop;
end;
$function$;

comment on function public.issue_stock_fefo(uuid, uuid, numeric, text, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 9: the system picks the batch, not the user. Issues p_quantity of an item from a location across batches in first-expiring-first-out order (select_batches_fefo, bounded at 200 batches, refusing rather than clamping), one issue leg per batch through record_movement_impl, which validates every identifier and the permission. Idempotent across the WHOLE operation, not just each leg: the caller''s key becomes every leg''s operation_id, each leg''s own key is md5(caller key, batch) so a retry short-circuits leg by leg, and a replay is answered BEFORE selection, because on a replay the stock has already moved and selection would raise insufficient stock where spec 8.3 requires success. A key reused for a different request (item, location, quantity, reason, compared by fingerprint) is refused. Since 20261013174000 concurrent calls sharing a key are serialised by an advisory lock on (organisation, key), so the replay check sees the first call''s legs before the second allocates anything. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function public.issue_stock_fefo(uuid, uuid, numeric, text, uuid, text) from public, anon;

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

  -- The organisation's ledger lock, before any row lock (20261014093000).
  -- Ledger writes in one organisation run one at a time, so movements commit
  -- in the order they take seq, no two writers lock holdings in opposite
  -- orders, and a FEFO selection or a replay check always sees the previous
  -- writer's committed state. Re-entrant: nested ledger writes in one
  -- transaction take it again at no cost.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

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
  'Steward — created by Dr Ziyaad Moolla. Corrects a movement by a reversing movement that references it (spec 6.6: corrections reverse, never erase). Requires the key the ORIGINAL movement required, at each location it touched, as well as adjust_stock for the reversal itself. Refuses a transfer leg (any movement touching the in-transit location): a reversal would move pooled in-transit stock without the transfer knowing; cancel_transfer or write_off_transfer is the correction (Task 6). Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function public.reverse_movement(uuid, text) from public, anon;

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

comment on function public.dispatch_transfer(uuid, uuid, uuid, numeric, text, uuid, uuid, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: stock leaves the source at once into the organisation''s in-transit location, and a transfer row records what is outstanding. Key: transfer_within_site or transfer_between_sites from the true endpoints, checked at the SOURCE. Replay on the same client key returns the same transfer. The leg goes through record_movement_impl with p_transfer_id, so every ledger rule applies to it. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function public.dispatch_transfer(uuid, uuid, uuid, numeric, text, uuid, uuid, uuid, text) from public, anon;

CREATE OR REPLACE FUNCTION public.receive_transfer(p_transfer_id uuid, p_quantity numeric, p_client_generated_id uuid, p_shortfall_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_t           public.transfers;
  v_prior       record;
  v_transit     uuid;
  v_key         public.permission_key;
  v_outstanding numeric;
  v_received    numeric;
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
    raise exception 'a client-generated id is required, so a retried receipt cannot land twice'
      using errcode = '22004';
  end if;

  -- Lock the transfer BEFORE looking for a replay (20261013172000). A retry
  -- with the same key that arrives while the first call is in flight waits
  -- here until that call commits, and the lookup below then sees its leg.
  -- Looking first let the retry pass the lookup, wait on the lock further
  -- down, and book the transfer a second time.
  perform 1 from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  -- Replay: this key's leg, if it was this transfer's receipt.
  select m.id, m.operation_id, m.movement_type, m.to_location_id into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'transfer_in'
       or not exists (select 1 from public.transfers t
                      where t.id = p_transfer_id and t.org_id = v_org_id
                        and t.to_location_id = v_prior.to_location_id) then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;
    return v_prior.id;
  end if;

  -- Resource, locked: what is outstanding must not change underneath us.
  select * into v_t
  from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  if v_t.id is null then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if v_t.status not in ('dispatched', 'part_received') then
    raise exception 'transfer is % and can receive nothing more', v_t.status
      using errcode = '22023';
  end if;

  -- Grant, at the destination.
  v_key := steward_private.resolve_required_permission(
    'transfer_in', v_t.from_location_id, v_t.to_location_id);

  if not steward_private.has_permission(v_key, v_t.to_location_id) then
    raise exception 'not permitted: % is required at the destination location', v_key
      using errcode = '42501';
  end if;

  if p_quantity is null or p_quantity <= 0 then
    raise exception 'quantity received must be positive, not %', p_quantity
      using errcode = '22023';
  end if;

  v_outstanding := v_t.quantity - v_t.quantity_received
                   - v_t.quantity_returned - v_t.quantity_written_off;

  -- Spec 6.7: receiving more than was dispatched is rejected outright.
  if p_quantity > v_outstanding then
    raise exception 'cannot receive %: only % of this transfer is outstanding',
      p_quantity, v_outstanding
      using errcode = '22023';
  end if;

  -- Spec 6.7: a shortfall needs a reason, and the remainder stays in transit.
  if p_quantity < v_outstanding
     and (p_shortfall_reason is null or length(trim(p_shortfall_reason)) = 0) then
    raise exception 'a receipt that leaves % outstanding needs a shortfall reason',
      v_outstanding - p_quantity
      using errcode = '22023';
  end if;

  select l.id into v_transit
  from public.locations l
  where l.org_id = v_org_id and l.kind = 'in_transit';

  v_movement := steward_private.record_movement_impl(
    v_t.item_id, v_transit, v_t.to_location_id, p_quantity, 'transfer_in',
    v_t.reason_code, v_t.batch_id, v_t.serial_id, p_client_generated_id,
    v_t.external_reference, now(), null, null, null, v_t.id);

  v_received := v_t.quantity_received + p_quantity;

  update public.transfers t
  set quantity_received = v_received,
      status = case when v_received = v_t.quantity
                    then 'received'::public.transfer_status
                    else 'part_received'::public.transfer_status end,
      closed_at = case when v_received = v_t.quantity then now() end
  where t.id = v_t.id;

  if p_quantity < v_outstanding then
    insert into public.transfer_discrepancies
      (org_id, transfer_id, quantity_outstanding, reason, receipt_movement_id, raised_by)
    values
      (v_org_id, v_t.id, v_outstanding - p_quantity, p_shortfall_reason, v_movement,
       (select auth.uid()));
  end if;

  perform steward_private.write_audit(
    'receive_transfer', 'transfers', v_t.id, null,
    jsonb_build_object('quantity_received', p_quantity,
                       'outstanding_after', v_outstanding - p_quantity,
                       'shortfall_reason', p_shortfall_reason,
                       'receipt_movement_id', v_movement));

  return v_movement;
end;
$function$;

comment on function public.receive_transfer(uuid, numeric, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: records the quantity actually received, in transit -> destination. More than is outstanding is refused outright (22023). Less needs a shortfall reason, appends a discrepancy, and leaves the remainder in transit; a later call can receive a remainder that turns up. Key from the true endpoints, checked at the DESTINATION. Locks the transfer row first. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function public.receive_transfer(uuid, numeric, uuid, text) from public, anon;

CREATE OR REPLACE FUNCTION public.cancel_transfer(p_transfer_id uuid, p_reason text, p_client_generated_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_t           public.transfers;
  v_prior       record;
  v_transit     uuid;
  v_key         public.permission_key;
  v_outstanding numeric;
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
    raise exception 'a client-generated id is required, so a retried cancellation cannot return stock twice'
      using errcode = '22004';
  end if;

  -- Lock the transfer BEFORE looking for a replay (20261013172000). A retry
  -- with the same key that arrives while the first call is in flight waits
  -- here until that call commits, and the lookup below then sees its leg.
  -- Looking first let the retry pass the lookup, wait on the lock further
  -- down, and book the transfer a second time.
  perform 1 from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  -- Replay: this key's leg, if it was this transfer's return to its source.
  select m.id, m.operation_id, m.movement_type, m.to_location_id into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'transfer_in'
       or not exists (select 1 from public.transfers t
                      where t.id = p_transfer_id and t.org_id = v_org_id
                        and t.from_location_id = v_prior.to_location_id) then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;
    return v_prior.id;
  end if;

  select * into v_t
  from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  if v_t.id is null then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if v_t.status not in ('dispatched', 'part_received') then
    raise exception 'transfer is % and cannot be cancelled', v_t.status
      using errcode = '22023';
  end if;

  v_key := steward_private.resolve_required_permission(
    'transfer_out', v_t.from_location_id, v_t.to_location_id);

  if not steward_private.has_permission(v_key, v_t.from_location_id) then
    raise exception 'not permitted: % is required at the source location', v_key
      using errcode = '42501';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a cancellation needs a reason' using errcode = '22023';
  end if;

  v_outstanding := v_t.quantity - v_t.quantity_received
                   - v_t.quantity_returned - v_t.quantity_written_off;

  select l.id into v_transit
  from public.locations l
  where l.org_id = v_org_id and l.kind = 'in_transit';

  v_movement := steward_private.record_movement_impl(
    v_t.item_id, v_transit, v_t.from_location_id, v_outstanding, 'transfer_in',
    v_t.reason_code, v_t.batch_id, v_t.serial_id, p_client_generated_id,
    v_t.external_reference, now(), null, null, null, v_t.id);

  update public.transfers t
  set quantity_returned = v_outstanding,
      status = case when v_t.quantity_received = 0
                    then 'cancelled'::public.transfer_status
                    else 'closed'::public.transfer_status end,
      closed_at = now()
  where t.id = v_t.id;

  perform steward_private.write_audit(
    'cancel_transfer', 'transfers', v_t.id, null,
    jsonb_build_object('quantity_returned', v_outstanding, 'reason', p_reason,
                       'return_movement_id', v_movement));

  return v_movement;
end;
$function$;

comment on function public.cancel_transfer(uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: returns everything outstanding to the source as a recorded leg (in transit -> source, transfer_in), never an erasure. Allowed while dispatched or part received; status becomes cancelled if nothing was received, otherwise closed. Not a reversal of the dispatch leg: a cancellation is a business event, a reversal would demand adjust_stock, and after a part receipt it would return the wrong quantity. Key from the true endpoints, at the SOURCE. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function public.cancel_transfer(uuid, text, uuid) from public, anon;

CREATE OR REPLACE FUNCTION public.write_off_transfer(p_transfer_id uuid, p_reason_code text, p_client_generated_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_t           public.transfers;
  v_prior       record;
  v_transit     uuid;
  v_outstanding numeric;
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
    raise exception 'a client-generated id is required, so a retried write-off cannot apply twice'
      using errcode = '22004';
  end if;

  -- Lock the transfer BEFORE looking for a replay (20261013172000). A retry
  -- with the same key that arrives while the first call is in flight waits
  -- here until that call commits, and the lookup below then sees its leg.
  -- Looking first let the retry pass the lookup, wait on the lock further
  -- down, and book the transfer a second time.
  perform 1 from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  select m.id, m.operation_id, m.movement_type into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'disposal' then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;
    return v_prior.id;
  end if;

  select * into v_t
  from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  if v_t.id is null then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if v_t.status not in ('dispatched', 'part_received') then
    raise exception 'transfer is % and has nothing outstanding to write off', v_t.status
      using errcode = '22023';
  end if;

  if not steward_private.has_permission('adjust_stock', v_t.from_location_id) then
    raise exception 'not permitted: adjust_stock is required at the source location'
      using errcode = '42501';
  end if;

  if steward_private.resolve_reason_code(p_reason_code, v_t.from_location_id)
     is distinct from 'discarded' then
    raise exception
      'a write-off needs an active reason code of system type discarded; % is not one here',
      p_reason_code
      using errcode = '22023';
  end if;

  v_outstanding := v_t.quantity - v_t.quantity_received
                   - v_t.quantity_returned - v_t.quantity_written_off;

  select l.id into v_transit
  from public.locations l
  where l.org_id = v_org_id and l.kind = 'in_transit';

  v_movement := steward_private.record_movement_impl(
    v_t.item_id, v_transit, null, v_outstanding, 'disposal',
    p_reason_code, v_t.batch_id, v_t.serial_id, p_client_generated_id,
    v_t.external_reference, now(), null, null, null, v_t.id);

  update public.transfers t
  set quantity_written_off = v_outstanding,
      status = 'closed',
      closed_at = now()
  where t.id = v_t.id;

  perform steward_private.write_audit(
    'write_off_transfer', 'transfers', v_t.id, null,
    jsonb_build_object('quantity_written_off', v_outstanding,
                       'reason_code', p_reason_code,
                       'write_off_movement_id', v_movement));

  return v_movement;
end;
$function$;

comment on function public.write_off_transfer(uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: writes off everything outstanding as lost in transit, as a disposal out of the in-transit location with a reason code of system type discarded. A disposal rather than an adjustment, so a lost serial ends disposed rather than issued, and an expired batch needs no exemption. Needs adjust_stock at the SOURCE. Status becomes closed. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order.';

revoke execute on function public.write_off_transfer(uuid, text, uuid) from public, anon;

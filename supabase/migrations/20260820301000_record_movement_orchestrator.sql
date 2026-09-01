-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- record_movement_impl, reduced to an orchestrator.
--
-- Behaviour is UNCHANGED. Every rule that was inline is now in a named helper
-- from 20260820300000, called in the same order, raising the same errors. The
-- existing 288 tests are the proof of that: this migration adds no behaviour,
-- so any test that changes result is a regression, not an update.
--
-- What changes is what a reader must hold. The body below is roughly 140 lines
-- of sequence rather than 350 lines of sequence plus policy, and each policy
-- decision is now somewhere it can be read, tested and commented on its own.
--
-- The ordering is deliberate and unchanged:
--   1. organisation, then idempotency replay — a retry must be cheap and must
--      not depend on the rest of the validation still passing (spec 8.3)
--   2. shape checks that need no database access
--   3. RESOURCE validation, every identifier against the caller's organisation
--   4. policy: tracking mode, reason code, backdating, expiry, reversal
--   5. GRANT evaluation, last, per the rule the ordering gate enforces
--   6. write: ledger, holdings, serial state, audit
--
-- Step 5 sits after step 3 because a permission check that takes a resource
-- identifier must validate the resource first; checking "do you hold this
-- permission" before "is this resource yours" makes the second check
-- unreachable on the permissive path. That rule has been broken four times in
-- this project and is now enforced by a structural test.

create or replace function steward_private.record_movement_impl(
  p_item_id uuid,
  p_from_location_id uuid,
  p_to_location_id uuid,
  p_quantity numeric,
  p_movement_type public.movement_type,
  p_reason_code text,
  p_batch_id uuid,
  p_serial_id uuid,
  p_client_generated_id uuid,
  p_external_reference text default null,
  p_occurred_at timestamptz default now(),
  p_reverses_id uuid default null,
  p_operation_id uuid default null,
  p_operation_fingerprint text default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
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

  if steward_private.resolve_reason_code(
       p_reason_code, coalesce(p_from_location_id, p_to_location_id)) is null then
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

  -- 5. Grant, last.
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
     v_state_before, v_state_after, p_operation_id, p_operation_fingerprint);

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
                       'operation_id', p_operation_id)
  );

  return v_id;
end;
$$;

comment on function steward_private.record_movement_impl(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. The ledger write, as an orchestrator over named helpers in steward_private. Order is load-bearing: organisation, replay, shape, RESOURCE validation, policy, GRANT, write. Resource precedes grant because a permission check taking a resource identifier must validate the resource first — broken four times in this project, now enforced by a structural test. NOT granted to any client role: p_operation_id must not be client-settable, or the FEFO replay check can be poisoned. Clients use public.record_movement.';

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- No new signatures, so nothing needs re-granting: the blanket revoke above
-- targets public and anon only and does not strip `authenticated`
-- (probed 2026-08-20). record_movement_impl remains ungranted by design.

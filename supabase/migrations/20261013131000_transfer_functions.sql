-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Task 6 Phase 3b: the transfer functions.
--
-- Plan: docs/superpowers/plans/2026-10-13-task-6-transfers.md §4.4–4.6.
-- dispatch_transfer, receive_transfer, cancel_transfer, write_off_transfer.
-- Each writes its ledger leg through record_movement_impl with p_transfer_id
-- (20261013130000), so the ledger remains the single write path.
--
-- WHO NEEDS WHAT (§4.5, approved). The key is resolved from the transfer's TRUE
-- endpoints, never from a leg that has in-transit on one side, and checked at
-- the endpoint where the caller acts: the source to dispatch, cancel or write
-- off; the destination to receive. A department dispatches what another
-- requested, and the receiver confirms, without either needing rights in the
-- other's store (spec 6.8).
--
-- WRITE-OFF IS A DISPOSAL, not the adjustment the plan first named. A serial
-- written off as an adjustment would be left 'issued', which is false for a
-- unit lost in transit; a disposal leaves it 'disposed'. Disposal is already
-- allowed for expired batches (spec 8.1) and already requires adjust_stock, so
-- no expiry exemption is needed. The reason code must be of system type
-- 'discarded'.
--
-- REPLAY FIRST, in every function (spec 8.3). Receipt, cancellation and
-- write-off take the caller's key as their ledger leg's client_generated_id,
-- and a key already used by a DIFFERENT operation is refused rather than
-- answered with someone else's result.
--
-- CONCURRENCY. Receive, cancel and write off lock the transfer row before
-- reading what is outstanding, so two simultaneous full receipts cannot both
-- succeed. The CHECK constraints on transfers are the structural backstop.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- dispatch_transfer
-- ---------------------------------------------------------------------------

create function public.dispatch_transfer(
  p_item_id uuid,
  p_from_location_id uuid,
  p_to_location_id uuid,
  p_quantity numeric,
  p_reason_code text,
  p_batch_id uuid,
  p_serial_id uuid,
  p_client_generated_id uuid,
  p_external_reference text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

comment on function public.dispatch_transfer(uuid, uuid, uuid, numeric, text, uuid, uuid, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: stock leaves the source at once '
  'into the organisation''s in-transit location, and a transfer row records what is '
  'outstanding. Key: transfer_within_site or transfer_between_sites from the true '
  'endpoints, checked at the SOURCE. Replay on the same client key returns the same '
  'transfer. The leg goes through record_movement_impl with p_transfer_id, so every '
  'ledger rule applies to it.';

-- ---------------------------------------------------------------------------
-- receive_transfer
-- ---------------------------------------------------------------------------

create function public.receive_transfer(
  p_transfer_id uuid,
  p_quantity numeric,
  p_client_generated_id uuid,
  p_shortfall_reason text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried receipt cannot land twice'
      using errcode = '22004';
  end if;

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
$$;

comment on function public.receive_transfer(uuid, numeric, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: records the quantity actually '
  'received, in transit -> destination. More than is outstanding is refused outright '
  '(22023). Less needs a shortfall reason, appends a discrepancy, and leaves the '
  'remainder in transit; a later call can receive a remainder that turns up. Key from '
  'the true endpoints, checked at the DESTINATION. Locks the transfer row first.';

-- ---------------------------------------------------------------------------
-- cancel_transfer
-- ---------------------------------------------------------------------------

create function public.cancel_transfer(
  p_transfer_id uuid,
  p_reason text,
  p_client_generated_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried cancellation cannot return stock twice'
      using errcode = '22004';
  end if;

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
$$;

comment on function public.cancel_transfer(uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: returns everything outstanding to '
  'the source as a recorded leg (in transit -> source, transfer_in), never an erasure. '
  'Allowed while dispatched or part received; status becomes cancelled if nothing was '
  'received, otherwise closed. Not a reversal of the dispatch leg: a cancellation is a '
  'business event, a reversal would demand adjust_stock, and after a part receipt it '
  'would return the wrong quantity. Key from the true endpoints, at the SOURCE.';

-- ---------------------------------------------------------------------------
-- write_off_transfer
-- ---------------------------------------------------------------------------

create function public.write_off_transfer(
  p_transfer_id uuid,
  p_reason_code text,
  p_client_generated_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried write-off cannot apply twice'
      using errcode = '22004';
  end if;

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
$$;

comment on function public.write_off_transfer(uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: writes off everything outstanding '
  'as lost in transit, as a disposal out of the in-transit location with a reason code '
  'of system type discarded. A disposal rather than an adjustment, so a lost serial '
  'ends disposed rather than issued, and an expired batch needs no exemption. Needs '
  'adjust_stock at the SOURCE. Status becomes closed.';

-- ---------------------------------------------------------------------------
-- Grants. Standing rule: revoke from public and anon, grant authenticated.
-- ---------------------------------------------------------------------------

revoke execute on function public.dispatch_transfer(uuid, uuid, uuid, numeric, text, uuid, uuid, uuid, text) from public, anon;
revoke execute on function public.receive_transfer(uuid, numeric, uuid, text) from public, anon;
revoke execute on function public.cancel_transfer(uuid, text, uuid) from public, anon;
revoke execute on function public.write_off_transfer(uuid, text, uuid) from public, anon;
grant execute on function public.dispatch_transfer(uuid, uuid, uuid, numeric, text, uuid, uuid, uuid, text) to authenticated;
grant execute on function public.receive_transfer(uuid, numeric, uuid, text) to authenticated;
grant execute on function public.cancel_transfer(uuid, text, uuid) to authenticated;
grant execute on function public.write_off_transfer(uuid, text, uuid) to authenticated;

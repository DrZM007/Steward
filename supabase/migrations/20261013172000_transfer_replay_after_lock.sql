-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- A transfer call retried with the same key while the first is in flight is
-- applied once.
--
-- THE DEFECT, found by Task 8's concurrency review on 2026-10-13 and confirmed
-- in the code. receive_transfer, cancel_transfer and write_off_transfer looked
-- for a replay of p_client_generated_id BEFORE locking the transfer row. A
-- second call with the same key, arriving while the first was uncommitted,
-- found no replay, waited on the row lock, then re-read the transfer after the
-- first committed. record_movement_impl found the key already used and quietly
-- returned the first call's movement, and the function then updated the
-- transfer as if it had written a new leg:
--   - a 3-unit receipt retried: received 6, two discrepancy rows, one
--     transfer_in leg of 3 in the ledger;
--   - the receipt's key reused by cancel_transfer or write_off_transfer: the
--     transfer closed as returned or written off with no ledger leg, leaving
--     its stock in transit and owned by no open transfer.
-- The ledger and holdings stayed consistent, so reconcile_holdings could not
-- see it. An ordinary retry reproduces it: the session pooler keeps a call
-- running after its client disconnects, so the retry races the original.
--
-- THE FIX takes the transfer row lock first. The racing retry now waits
-- before its lookup, and the lookup (a new statement, so a new snapshot under
-- READ COMMITTED) sees the committed leg and replays or refuses it. The later
-- "select ... for update" re-takes a lock this transaction already holds.
-- Bodies generated from the live definitions with one block inserted each.
-- ---------------------------------------------------------------------------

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
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: records the quantity actually received, in transit -> destination. More than is outstanding is refused outright (22023). Less needs a shortfall reason, appends a discrepancy, and leaves the remainder in transit; a later call can receive a remainder that turns up. Key from the true endpoints, checked at the DESTINATION. Locks the transfer row first. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation.';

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
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: returns everything outstanding to the source as a recorded leg (in transit -> source, transfer_in), never an erasure. Allowed while dispatched or part received; status becomes cancelled if nothing was received, otherwise closed. Not a reversal of the dispatch leg: a cancellation is a business event, a reversal would demand adjust_stock, and after a part receipt it would return the wrong quantity. Key from the true endpoints, at the SOURCE. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation.';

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
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: writes off everything outstanding as lost in transit, as a disposal out of the in-transit location with a reason code of system type discarded. A disposal rather than an adjustment, so a lost serial ends disposed rather than issued, and an expired batch needs no exemption. Needs adjust_stock at the SOURCE. Status becomes closed. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation.';

revoke execute on function public.write_off_transfer(uuid, text, uuid) from public, anon;


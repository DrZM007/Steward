-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Collaboration stage, Part D: transfer notifications
-- (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 6,
-- approved 2026-10-16).
--
-- dispatch_transfer tells the holders of the transfer's key at the destination
-- that stock is on its way; receive_transfer tells the dispatcher it arrived.
-- For every transfer, not only a request's (Q9): a department expecting stock
-- needs to know whether or not it asked. Both are written in the transaction
-- of the event, after its audit entry, and both functions return earlier on a
-- replay, so nobody is told twice. Timed alerts (overdue in transit) are not
-- here: they need a scheduler, which is not installed.
--
-- Both functions are generated from their live definitions with one edit
-- each, required to match exactly once: the notify call before the final
-- return.
-- ---------------------------------------------------------------------------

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

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer');

  -- Replay: the SAME dispatch returns the same transfer. A key reused for a
  -- different one is refused rather than answered with the first, which told
  -- the caller a dispatch had happened when it had not (Task 8, the class of
  -- C2, 20261014113000). The external reference is not stock-affecting.
  select t.id into v_existing
  from public.transfers t
  where t.org_id = v_org_id and t.client_generated_id = p_client_generated_id
    and t.item_id = p_item_id
    and t.from_location_id = p_from_location_id
    and t.to_location_id = p_to_location_id
    and t.quantity = p_quantity
    and t.reason_code = p_reason_code
    and t.batch_id is not distinct from p_batch_id
    and t.serial_id is not distinct from p_serial_id;

  if v_existing is not null then
    return v_existing;
  end if;

  if exists (
    select 1 from public.transfers t
    where t.org_id = v_org_id and t.client_generated_id = p_client_generated_id
  ) then
    raise exception 'idempotency key already used for a different operation'
      using errcode = '22023';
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

  -- The receiving side hears the stock is on its way, whether or not it asked
  -- for it (collaboration stage Q9, 20261016150000): the holders of this
  -- transfer's key at the destination, which is what receive_transfer checks.
  -- A replay returned above, so it notifies nobody twice.
  perform steward_private.notify(
    'transfer_dispatched', 'transfers', v_transfer_id,
    jsonb_build_object('item_id', p_item_id, 'quantity', p_quantity,
                       'from_location_id', p_from_location_id,
                       'to_location_id', p_to_location_id),
    steward_private.users_with_key_at(v_key, p_to_location_id));

  return v_transfer_id;
end;
$function$;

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

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer_leg');

  -- Replay: this key's leg, if it was this transfer's receipt OF THE SAME
  -- QUANTITY (Task 8, the class of C2, 20261014113000).
  select m.id, m.operation_id, m.movement_type, m.to_location_id, m.quantity into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'transfer_in'
       or v_prior.quantity is distinct from p_quantity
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

  -- The dispatcher hears it arrived, and how much (collaboration stage Q9,
  -- 20261016150000). A replay returned above, so it notifies nobody twice.
  perform steward_private.notify(
    'transfer_received', 'transfers', v_t.id,
    jsonb_build_object('item_id', v_t.item_id, 'quantity_received', p_quantity,
                       'outstanding_after', v_outstanding - p_quantity),
    array[v_t.dispatched_by]);

  return v_movement;
end;
$function$;

comment on function public.dispatch_transfer(uuid, uuid, uuid, numeric, text, uuid, uuid, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: stock leaves the source at once into the organisation''s in-transit location, and a transfer row records what is outstanding. Key: transfer_within_site or transfer_between_sites from the true endpoints, checked at the SOURCE. Replay on the same client key returns the same transfer. The leg goes through record_movement_impl with p_transfer_id, so every ledger rule applies to it. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014111000 a deactivated source or destination is refused (55000). Since 20261014113000 a replay must match the stored transfer in item, endpoints, quantity, reason, batch and serial, or it is refused (22023), and a key another kind of operation already used is refused (Task 8 C4). Since 20261016150000 it notifies the holders of the transfer''s key at the destination (collaboration stage Q9); fulfil_request dispatches through it.';

comment on function public.receive_transfer(uuid, numeric, uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: records the quantity actually received, in transit -> destination. More than is outstanding is refused outright (22023). Less needs a shortfall reason, appends a discrepancy, and leaves the remainder in transit; a later call can receive a remainder that turns up. Key from the true endpoints, checked at the DESTINATION. Locks the transfer row first. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a replay must carry the same quantity, or it is refused (22023), and a key another kind of operation already used is refused (Task 8 C4). Since 20261016150000 it notifies the dispatcher of each receipt (collaboration stage Q9).';

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- One namespace for idempotency keys, and replays that compare the request
-- (Task 8 C4 and the class of C2; plan
-- docs/superpowers/plans/2026-10-14-low-findings.md section 1, approved
-- 2026-10-14: the helper under the ledger lock, the replays fixed with C4).
--
-- THE GAP. A key lived in one of three places, depending on which function took
-- it: stock_movements.client_generated_id (record_movement, and the legs of
-- receive, cancel and write-off), stock_movements.operation_id (FEFO) or
-- transfers.client_generated_id (dispatch). Each function looked only in its own
-- place, so a key record_movement used was accepted again by FEFO and dispatch,
-- and the reverse: one key, two operations. Found while planning this:
-- dispatch_transfer answered a reused key with the first transfer whatever the
-- request, receive_transfer with the first receipt whatever the quantity, and
-- write_off_transfer ignored a changed reason code.
--
-- THE CHANGE. steward_private.refuse_foreign_key_use(key, kind), internal, called
-- by all six key-taking functions after the organisation's ledger lock (which
-- serialises them, so the check cannot race) and before their own replay check.
-- record_movement becomes plpgsql so it can take the lock first. dispatch
-- compares item, endpoints, quantity, reason, batch and serial; receive the
-- quantity; write-off the reason code. Each lookup has an index already
-- (stock_movements_idempotent, stock_movements_operation_idx,
-- transfers_idempotent). No key in the live data was held by two kinds
-- (checked 2026-10-14). Bodies generated from the live definitions; every edit
-- anchored and counted.
-- ---------------------------------------------------------------------------

create function steward_private.refuse_foreign_key_use(p_key uuid, p_own text)
 returns void
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_org_id uuid := steward_private.current_org_id();
begin
  if p_own is null or p_own not in ('movement', 'fefo', 'transfer', 'transfer_leg') then
    raise exception 'unknown idempotency key kind: %', p_own using errcode = '22023';
  end if;

  -- A key lives in one of three places. record_movement and the transfer legs
  -- (receive, cancel, write-off) share stock_movements.client_generated_id;
  -- telling those two apart is left to their own replay checks, which compare
  -- the stored movement. FEFO keeps its key in operation_id (transfer legs
  -- carry the transfer's id there, marked 'transfer'); dispatch keeps its key
  -- on the transfer.
  if (p_own not in ('movement', 'transfer_leg') and exists (
        select 1 from public.stock_movements m
        where m.org_id = v_org_id and m.client_generated_id = p_key))
     or (p_own <> 'fefo' and exists (
        select 1 from public.stock_movements m
        where m.org_id = v_org_id and m.operation_id = p_key
          and m.operation_fingerprint is distinct from 'transfer'))
     or (p_own <> 'transfer' and exists (
        select 1 from public.transfers t
        where t.org_id = v_org_id and t.client_generated_id = p_key)) then
    raise exception 'idempotency key already used for a different operation'
      using errcode = '22023';
  end if;
end;
$function$;

comment on function steward_private.refuse_foreign_key_use(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. One namespace for idempotency keys (Task 8 C4, 20261014113000). Refuses (22023) a key already held by a different kind of operation: p_own is the caller''s kind, one of movement (record_movement), fefo (issue_stock_fefo), transfer (dispatch_transfer) or transfer_leg (receive, cancel, write-off). Each key-taking function calls it after the organisation''s ledger lock, which serialises every one of them, so the check cannot race. Derives the organisation itself. Internal: not callable by any client role.';

revoke execute on function steward_private.refuse_foreign_key_use(uuid, text) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.record_movement(p_item_id uuid, p_from_location_id uuid, p_to_location_id uuid, p_quantity numeric, p_movement_type movement_type, p_reason_code text, p_batch_id uuid, p_serial_id uuid, p_client_generated_id uuid, p_external_reference text DEFAULT NULL::text, p_occurred_at timestamp with time zone DEFAULT now(), p_reverses_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock first (re-entrant; record_movement_impl
  -- takes it again), then the key namespace (Task 8 C4, 20261014113000): a key
  -- FEFO or a dispatch already used is refused rather than recorded again.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'movement');

  return steward_private.record_movement_impl(
    p_item_id, p_from_location_id, p_to_location_id, p_quantity, p_movement_type,
    p_reason_code, p_batch_id, p_serial_id, p_client_generated_id,
    p_external_reference, p_occurred_at, p_reverses_id, null, null);
end;
$function$;

comment on function record_movement(uuid,uuid,uuid,numeric,movement_type,text,uuid,uuid,uuid,text,timestamp with time zone,uuid) is
  'Steward — created by Dr Ziyaad Moolla. Client-facing ledger write. Deliberately twelve parameters: operation_id is set only by composite operations such as issue_stock_fefo, because a client that can choose it can make a FEFO issue silently no-op. Since 20261014113000 it is plpgsql: it takes the ledger lock and refuses a key another kind of operation already used (one namespace for keys, Task 8 C4), then calls record_movement_impl.';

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

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'fefo');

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

comment on function issue_stock_fefo(uuid,uuid,numeric,text,uuid,text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 9: the system picks the batch, not the user. Issues p_quantity of an item from a location across batches in first-expiring-first-out order (select_batches_fefo, bounded at 200 batches, refusing rather than clamping), one issue leg per batch through record_movement_impl, which validates every identifier and the permission. Idempotent across the WHOLE operation, not just each leg: the caller''s key becomes every leg''s operation_id, each leg''s own key is md5(caller key, batch) so a retry short-circuits leg by leg, and a replay is answered BEFORE selection, because on a replay the stock has already moved and selection would raise insufficient stock where spec 8.3 requires success. A key reused for a different request (item, location, quantity, reason, compared by fingerprint) is refused. Since 20261013174000 concurrent calls sharing a key are serialised by an advisory lock on (organisation, key), so the replay check sees the first call''s legs before the second allocates anything. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a key another kind of operation already used is refused (one namespace for keys, Task 8 C4).';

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

  return v_transfer_id;
end;
$function$;

comment on function dispatch_transfer(uuid,uuid,uuid,numeric,text,uuid,uuid,uuid,text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: stock leaves the source at once into the organisation''s in-transit location, and a transfer row records what is outstanding. Key: transfer_within_site or transfer_between_sites from the true endpoints, checked at the SOURCE. Replay on the same client key returns the same transfer. The leg goes through record_movement_impl with p_transfer_id, so every ledger rule applies to it. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014111000 a deactivated source or destination is refused (55000). Since 20261014113000 a replay must match the stored transfer in item, endpoints, quantity, reason, batch and serial, or it is refused (22023), and a key another kind of operation already used is refused (Task 8 C4).';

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

  return v_movement;
end;
$function$;

comment on function receive_transfer(uuid,numeric,uuid,text) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: records the quantity actually received, in transit -> destination. More than is outstanding is refused outright (22023). Less needs a shortfall reason, appends a discrepancy, and leaves the remainder in transit; a later call can receive a remainder that turns up. Key from the true endpoints, checked at the DESTINATION. Locks the transfer row first. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a replay must carry the same quantity, or it is refused (22023), and a key another kind of operation already used is refused (Task 8 C4).';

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

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer_leg');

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

comment on function cancel_transfer(uuid,text,uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: returns everything outstanding to the source as a recorded leg (in transit -> source, transfer_in), never an erasure. Allowed while dispatched or part received; status becomes cancelled if nothing was received, otherwise closed. Not a reversal of the dispatch leg: a cancellation is a business event, a reversal would demand adjust_stock, and after a part receipt it would return the wrong quantity. Key from the true endpoints, at the SOURCE. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a key another kind of operation already used is refused (one namespace for keys, Task 8 C4).';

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

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer_leg');

  -- Replay: this key's leg, if it was this transfer's write-off under the
  -- SAME reason code (Task 8, the class of C2, 20261014113000).
  select m.id, m.operation_id, m.movement_type, m.reason_code into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'disposal'
       or v_prior.reason_code is distinct from p_reason_code then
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

comment on function write_off_transfer(uuid,text,uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: writes off everything outstanding as lost in transit, as a disposal out of the in-transit location with a reason code of system type discarded. A disposal rather than an adjustment, so a lost serial ends disposed rather than issued, and an expired batch needs no exemption. Needs adjust_stock at the SOURCE. Status becomes closed. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a replay must carry the same reason code, or it is refused (22023), and a key another kind of operation already used is refused (Task 8 C4).';

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- issue_stock_fefo serialises calls that share an idempotency key.
--
-- THE DEFECT, found by Task 8's concurrency review on 2026-10-13 (2 of 2
-- attempts) and reproduced by the new test before this fix. The "key reused
-- with different arguments" check reads committed legs only. Two concurrent
-- calls with one key but different items allocate different batches, so
-- their per-leg keys differ and no row lock makes the second wait: both
-- committed under one key. Afterwards one caller's replay was refused and
-- the other's returned both callers' legs.
--
-- THE FIX takes a transaction-scoped advisory lock on (organisation, key)
-- before the replay lookup. The second call waits for the first to end, and
-- its lookup (a new statement, so a new snapshot) then sees the first call's
-- legs: a different request is refused, the same one replayed. It also closes
-- the narrow same-arguments window the review could not hit over the network.
-- Generated from the live definition with one block inserted.
-- ---------------------------------------------------------------------------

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
  'Steward — created by Dr Ziyaad Moolla. Spec 9: the system picks the batch, not the user. Issues p_quantity of an item from a location across batches in first-expiring-first-out order (select_batches_fefo, bounded at 200 batches, refusing rather than clamping), one issue leg per batch through record_movement_impl, which validates every identifier and the permission. Idempotent across the WHOLE operation, not just each leg: the caller''s key becomes every leg''s operation_id, each leg''s own key is md5(caller key, batch) so a retry short-circuits leg by leg, and a replay is answered BEFORE selection, because on a replay the stock has already moved and selection would raise insufficient stock where spec 8.3 requires success. A key reused for a different request (item, location, quantity, reason, compared by fingerprint) is refused. Since 20261013174000 concurrent calls sharing a key are serialised by an advisory lock on (organisation, key), so the replay check sees the first call''s legs before the second allocates anything.';

revoke execute on function public.issue_stock_fefo(uuid, uuid, numeric, text, uuid, text) from public, anon;

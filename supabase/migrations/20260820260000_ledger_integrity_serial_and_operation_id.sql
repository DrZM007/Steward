-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Ledger integrity: two confirmed data-corruption paths from the 2026-08-20
-- four-axis review, both introduced by the remediation that preceded it.
--
--   B1  a serial could exist in two locations at once
--   B2  a client could set operation_id and make a FEFO issue silently no-op
--   B3  a replay with different arguments returned the original result
--
-- Both B1 and B2 get a STRUCTURAL guard rather than another careful check,
-- because careful checks are precisely what has been failing: five of the
-- seven confirmed findings in this review were introduced by the previous
-- round of fixes.

-- ---------------------------------------------------------------------------
-- B1 — one serial, one location.
--
-- Spec 6.4: "At any moment a serial exists in exactly one location in exactly
-- one state." Spec 13.3 lists that as a required integrity test. Neither half
-- was enforced.
--
-- Two independent failures combined:
--   1. record_movement's presence check was guarded by
--      `if p_from_location_id is not null`, so a RECEIPT — which has no
--      source — never reached it.
--   2. stock_holdings' uniqueness is on (location_id, item_id, batch_id,
--      serial_id). Two rows for one serial at two locations are DIFFERENT
--      tuples, so the constraint had nothing to say about them.
--
-- Confirmed live: receive serial at site A, receive the same serial at site B,
-- both succeed, holdings show quantity 1 at each.
--
-- Pre-flight was run before writing this: zero serials are currently in more
-- than one location, so the index builds. Had there been violators, the index
-- creation would have failed mid-deploy with a message naming the index rather
-- than the problem — which is why it was checked first rather than attempted
-- hopefully.
-- ---------------------------------------------------------------------------

create unique index stock_holdings_one_location_per_serial
  on public.stock_holdings (serial_id)
  where serial_id is not null;

comment on index public.stock_holdings_one_location_per_serial is
  'Steward — created by Dr Ziyaad Moolla. Makes spec 6.4''s "exactly one location" true structurally; the check in record_movement only makes the failure legible.';

-- ---------------------------------------------------------------------------
-- B2 — operation_id must not be reachable by a client.
--
-- The FEFO replay fix (20260820232000) added p_operation_id as a thirteenth
-- parameter of public.record_movement, which is granted directly to
-- authenticated. The replay short-circuit in issue_stock_fefo then trusts that
-- column.
--
-- Confirmed live: a client stamped an unrelated one-unit receipt with a uuid
-- of its choosing, then called issue_stock_fefo with the same uuid as the
-- client key. The replay check matched, the function returned SUCCESS, and
-- NOTHING was issued — holdings unchanged at 101 while the caller believed 50
-- units had left the shelf. In a clinical store that is a silent inventory
-- discrepancy with a movement record that looks legitimate.
--
-- The fix is not a better check. It is removing the parameter from the surface
-- a client can reach: the grouping key is now settable only by the internal
-- implementation, which is granted to no client role.
-- ---------------------------------------------------------------------------

-- The full implementation moves to steward_private, keeping p_operation_id.
-- Body is unchanged from 20260820232000 except for the B1 presence check
-- below; see the note on rationale-loss at the end of this migration.
create function steward_private.record_movement_impl(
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
  -- Written at INSERT time, never afterwards: the ledger is append-only by
  -- trigger, so an update to stamp it later is rejected. An earlier draft of
  -- this migration ended issue_stock_fefo with exactly such an update — the
  -- same mistake made with reverses_id in 20260820170000, caught the same way:
  -- by remembering that on an append-only table there is no "afterwards".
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
  v_existing     uuid;
  v_id           uuid := gen_random_uuid();
  v_required     public.permission_key;
  v_window       interval;
  v_is_backdated boolean := false;
  v_expiry       date;
  v_tz           text;
  v_from_site    uuid;
  v_to_site      uuid;
  v_state_before public.serial_state;
  v_state_after  public.serial_state;
  v_to_kind      public.location_kind;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Idempotency first: a retry must be cheap and must not depend on the rest
  -- of the validation still passing. Spec 8.3 — "Replay returns success, not
  -- an error."
  select m.id into v_existing
  from public.stock_movements m
  where m.org_id = v_org_id
    and m.client_generated_id = p_client_generated_id;

  if v_existing is not null then
    return v_existing;
  end if;

  if p_from_location_id is null and p_to_location_id is null then
    raise exception
      'a movement needs a source, a destination, or both — it has neither'
      using errcode = '22023';
  end if;

  -- B1 (transfers): without this a transfer_out with a null destination
  -- removes stock from a source and puts it nowhere — it vanishes behind a
  -- movement row that looks legitimate. Both legs of a real transfer
  -- (source -> in-transit, in-transit -> destination) are two-sided, so this
  -- does not constrain the transfer machinery in Task 6.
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

  -- Resource validation precedes every permission check, without exception.
  -- This ordering has been broken four separate times in this project; a
  -- structural gate now enforces it (see invariants.test.ts).
  select i.tracking_mode into v_tracking
  from public.items i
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

  -- Batch and serial must belong to THIS item, not merely to this
  -- organisation: stock filed under another item's lot is stock a recall
  -- query will miss.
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

    -- Spec 6.4: a disposed serial cannot re-enter through an ordinary
    -- movement. Only reactivate_serial and the reversal of the disposal bring
    -- it back, and both are audited.
    if v_state_before = 'disposed' and p_movement_type <> 'reversal' then
      raise exception
        'serial is disposed and cannot be moved; reactivate it explicitly if it has returned from repair'
        using errcode = '42501';
    end if;

    -- Spec 8.1: "only if that serial is currently where the movement claims it
    -- is." apply_holding_delta would also fail, but with "insufficient stock",
    -- which is the wrong diagnosis for a single tracked unit.
    if p_from_location_id is not null and not exists (
      select 1 from public.stock_holdings h
      where h.serial_id = p_serial_id and h.location_id = p_from_location_id
    ) then
      raise exception 'serial is not held at the stated source location'
        using errcode = '22023';
    end if;

    -- B1, THE HALF THAT WAS MISSING. The check above is guarded by "has a
    -- source", so a receipt skipped it entirely and a serial could be received
    -- into a second location while still held at the first. Spec 6.4 says a
    -- serial is in exactly ONE location; this is the arriving side of that
    -- rule, and the unique index above is what actually guarantees it.
    if p_to_location_id is not null and exists (
      select 1 from public.stock_holdings h
      where h.serial_id = p_serial_id
        and h.location_id <> p_to_location_id
    ) then
      raise exception
        'serial is already held at another location; transfer it rather than receiving it again'
        using errcode = '22023';
    end if;
  end if;

  -- Spec 8.5 makes the reason vocabulary a controlled set so the system_type
  -- underneath stays computable; free prose would leave every reconciliation
  -- in spec 8.4 joining on nothing.
  if not exists (
    select 1 from public.reason_codes rc
    where rc.org_id = v_org_id
      and rc.code = p_reason_code
      and rc.is_active
  ) then
    raise exception
      'reason code % is not an active reason code for this organisation', p_reason_code
      using errcode = '42704';
  end if;

  if v_tracking in ('batch', 'batch_and_serial') and p_batch_id is null then
    raise exception 'a batch is required for a batch-tracked item'
      using errcode = '22004';
  end if;

  if v_tracking in ('serial', 'batch_and_serial') then
    if p_serial_id is null then
      raise exception 'a serial is required for a serial-tracked item'
        using errcode = '22004';
    end if;
    if p_quantity <> 1 then
      raise exception
        'a serial-tracked movement must be exactly one unit, not %', p_quantity
        using errcode = '22023';
    end if;
  end if;

  if v_tracking = 'quantity' and (p_batch_id is not null or p_serial_id is not null) then
    raise exception 'a quantity-tracked item carries neither batch nor serial'
      using errcode = '22023';
  end if;

  -- Future-dating is rejected unconditionally: an action cannot have happened
  -- after now. Five minutes absorbs clock skew between an application server
  -- and the database without opening a usable window.
  if p_occurred_at > now() + interval '5 minutes' then
    raise exception 'occurred_at is in the future: %', p_occurred_at
      using errcode = '22023';
  end if;

  select o.backdating_window into v_window
  from public.organisations o where o.id = v_org_id;

  -- Spec 6.6: beyond the window "requires a specific permission AND is
  -- flagged". Two requirements; permitting without marking satisfies one and
  -- silently drops the audit signal the control exists to produce.
  if p_occurred_at < now() - v_window then
    if not steward_private.has_permission('backdate_movement', null) then
      raise exception
        'not permitted: backdate_movement is required to record a movement older than %',
        v_window
        using errcode = '42501';
    end if;
    v_is_backdated := true;
  end if;

  -- Spec 8.1 draws the line precisely: expired stock cannot be ISSUED FOR USE
  -- but must remain movable for quarantine or disposal, because it exists
  -- physically and its journey has to be recorded. Evaluated in the SITE's
  -- local date — a site in South Africa against a database in Ireland would
  -- otherwise flip for two hours around every midnight.
  if p_movement_type = 'issue' and p_batch_id is not null then
    v_tz := steward_private.site_timezone(
              coalesce(p_from_location_id, p_to_location_id));

    select b.expiry_date into v_expiry
    from public.batches b where b.id = p_batch_id;

    if v_expiry < (timezone(v_tz, now()))::date then
      raise exception
        'batch expired on % and cannot be issued for use; record it as a disposal, or transfer it to quarantine',
        v_expiry
        using errcode = '22023';
    end if;
  end if;

  -- Validated here because the ledger is append-only: the reversal link must
  -- be written at insert time or not at all.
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

    if exists (
      select 1 from public.stock_movements m
      where m.reverses_id = p_reverses_id and m.org_id = v_org_id
    ) then
      raise exception 'movement has already been reversed' using errcode = '22023';
    end if;
  end if;

  -- Permission follows from what the movement does AND where it goes.
  --
  -- THE IN-TRANSIT SUBTLETY, restored here after being lost in two successive
  -- copy-paste rewrites. site_of returns null for the in_transit location,
  -- which is a root with no site. A naive `is distinct from` would therefore
  -- read EVERY transfer leg as cross-site, because one end of each leg is
  -- always in-transit. So a null on either side means "cannot be determined
  -- from this leg alone" and falls back to the intra-site key; the real
  -- cross-site decision belongs to the transfer functions in Task 6, which can
  -- see both real endpoints at once. Deleting this comment again would leave a
  -- future maintainer to "fix" the fallback into a bug.
  if p_movement_type in ('transfer_out', 'transfer_in') then
    v_from_site := steward_private.site_of(p_from_location_id);
    v_to_site   := steward_private.site_of(p_to_location_id);

    if v_from_site is not null and v_to_site is not null
       and v_from_site <> v_to_site then
      v_required := 'transfer_between_sites';
    else
      v_required := 'transfer_within_site';
    end if;
  else
    v_required := case p_movement_type
      when 'receipt'    then 'receive_stock'
      when 'issue'      then 'issue_stock'
      when 'return'     then 'receive_stock'
      when 'disposal'   then 'adjust_stock'
      when 'adjustment' then 'adjust_stock'
      when 'reversal'   then 'adjust_stock'
    end::public.permission_key;
  end if;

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

  -- The serial's new state, derived from the movement rather than passed in.
  --
  -- A reversal is the exception and the reason serial_state_before exists:
  -- reversing swaps source and destination, so deriving from direction would
  -- read a reversed receipt (location -> null) as 'issued' when the truth is
  -- that the unit was never received. Restoring the prior state is the only
  -- rule correct for every movement type rather than for most of them.
  if p_serial_id is not null then
    if p_movement_type = 'reversal' and p_reverses_id is not null then
      select m.serial_state_before into v_state_after
      from public.stock_movements m where m.id = p_reverses_id;
      v_state_after := coalesce(v_state_after, 'held');
    elsif p_to_location_id is null then
      v_state_after := case p_movement_type
        when 'disposal' then 'disposed'::public.serial_state
        else 'issued'::public.serial_state
      end;
    else
      select l.kind into v_to_kind
      from public.locations l where l.id = p_to_location_id;

      if v_to_kind = 'in_transit' then
        v_state_after := 'in_transit';
      elsif p_movement_type = 'return' then
        v_state_after := 'returned';
      else
        v_state_after := 'held';
      end if;
    end if;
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
     v_state_before, v_state_after, p_operation_id,
     p_operation_fingerprint);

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
  'Steward — created by Dr Ziyaad Moolla. The full ledger write, including p_operation_id. NOT granted to any client role: a client able to set the grouping key can defeat the FEFO replay check. Clients use public.record_movement, which cannot pass it.';

-- The thirteen-parameter public function is replaced by a twelve-parameter
-- delegate. A client can no longer express an operation_id at all, which is
-- stronger than validating one.
drop function if exists public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid, uuid);

create function public.record_movement(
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
  p_reverses_id uuid default null
)
returns uuid
language sql
volatile
security definer
set search_path = ''
as $$
  select steward_private.record_movement_impl(
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, null, null);
$$;

comment on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Client-facing ledger write. Deliberately twelve parameters: operation_id is set only by composite operations such as issue_stock_fefo, because a client that can choose it can make a FEFO issue silently no-op.';

-- ---------------------------------------------------------------------------
-- B3 — a replay with DIFFERENT arguments must not silently succeed.
--
-- Spec 8.3 guarantees a replay returns the same result. It says nothing about
-- a different request reusing a key, which previously returned the original
-- result — telling the caller it had succeeded at something it never asked
-- for. That is the same failure mode spec 8.3 objects to ("which is not 'the
-- same result'"), arrived at from the other direction.
--
-- The fingerprint is stored on the operation's legs so a mismatch is
-- detectable without re-deriving anything.
-- ---------------------------------------------------------------------------

alter table public.stock_movements
  add column operation_fingerprint text;

comment on column public.stock_movements.operation_fingerprint is
  'Hash of the request that produced a composite operation. A replay carrying the same key but different arguments is rejected rather than silently returning the original result.';

create or replace function public.issue_stock_fefo(
  p_item_id uuid,
  p_location_id uuid,
  p_quantity numeric,
  p_reason_code text,
  p_client_generated_id uuid,
  p_external_reference text default null
)
returns setof uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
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
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- Only the newly created or re-signatured functions need a grant; the blanket
-- revoke above does not strip `authenticated` (probed 2026-08-20).
-- record_movement_impl is deliberately absent: granting it would restore the
-- exact hole this migration closes.
grant execute on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid) to authenticated;
grant execute on function public.issue_stock_fefo(uuid, uuid, numeric, text, uuid, text)
  to authenticated;

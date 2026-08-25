-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- issue_stock_fefo was NOT idempotent on replay, despite every leg being so.
--
-- Found by the test written specifically to look for it. Deriving a stable
-- per-leg key made each record_movement call idempotent, but the wrapper runs
-- select_batches_fefo FIRST, and on a retry the stock has already moved:
--
--   insufficient unexpired stock: 8 requested, only 7.000000 available
--
-- So the replay raised an error instead of returning the original result.
-- Spec 8.3 is explicit about why that is a defect and not a detail:
--
--   "Replay returns success, not an error. The naive implementation lets the
--    second call hit a uniqueness violation on the identifier and return a
--    database error — which is not 'the same result', and a client treating
--    errors as failure would retry indefinitely or show a false failure to the
--    user."
--
-- The same reasoning applies to a stock check that only passes the first time.
-- A client cannot distinguish a first application from a replay, and that is
-- the property that makes retry safe.
--
-- The per-leg keys are md5-derived and cannot be reversed to find the prior
-- movements, so the ledger has to record which movements formed one operation.

-- ---------------------------------------------------------------------------
-- operation_id: the multi-leg grouping the ledger was missing.
--
-- Null for an ordinary single movement. Set to the caller's key for every leg
-- of a composite operation, which makes "these rows are one action" a fact in
-- the ledger rather than an inference. Task 6's transfers will want exactly
-- this to tie a dispatch to its receipt.
-- ---------------------------------------------------------------------------

alter table public.stock_movements
  add column operation_id uuid;

comment on column public.stock_movements.operation_id is
  'Groups the legs of one composite operation, such as a FEFO issue spanning several batches. Null for a single movement. Makes replay detectable without reversing a derived key.';

create index stock_movements_operation_idx
  on public.stock_movements (org_id, operation_id)
  where operation_id is not null;

create or replace function public.record_movement(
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
  p_operation_id uuid default null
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

    if p_from_location_id is not null and not exists (
      select 1 from public.stock_holdings h
      where h.serial_id = p_serial_id and h.location_id = p_from_location_id
    ) then
      raise exception 'serial is not held at the stated source location'
        using errcode = '22023';
    end if;
  end if;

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

  if p_occurred_at > now() + interval '5 minutes' then
    raise exception 'occurred_at is in the future: %', p_occurred_at
      using errcode = '22023';
  end if;

  select o.backdating_window into v_window
  from public.organisations o where o.id = v_org_id;

  if p_occurred_at < now() - v_window then
    if not steward_private.has_permission('backdate_movement', null) then
      raise exception
        'not permitted: backdate_movement is required to record a movement older than %',
        v_window
        using errcode = '42501';
    end if;
    v_is_backdated := true;
  end if;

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
     serial_state_before, serial_state_after, operation_id)
  values
    (v_id, v_org_id, p_item_id, p_batch_id, p_serial_id, p_from_location_id,
     p_to_location_id, p_quantity, p_movement_type, p_reason_code,
     (select auth.uid()), p_external_reference, p_reverses_id,
     p_client_generated_id, p_occurred_at, v_is_backdated,
     v_state_before, v_state_after, p_operation_id);

  if p_from_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_from_location_id, p_item_id, p_batch_id, p_serial_id, -p_quantity);
  end if;

  if p_to_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_to_location_id, p_item_id, p_batch_id, p_serial_id, p_quantity);
  end if;

  if p_serial_id is not null and v_state_after is distinct from v_state_before then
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

-- ---------------------------------------------------------------------------
-- issue_stock_fefo, now genuinely idempotent.
--
-- The replay check comes FIRST, before selection, because selection is exactly
-- what fails on a replay: the stock it would allocate has already moved.
-- ---------------------------------------------------------------------------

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
  v_org_id uuid;
  v_alloc  record;
  v_key    uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Replay: return the original result unchanged. This must precede
  -- selection, because on a replay the stock has already moved and selection
  -- would raise "insufficient stock" — an error, where spec 8.3 requires
  -- success.
  if exists (
    select 1 from public.stock_movements m
    where m.org_id = v_org_id and m.operation_id = p_client_generated_id
  ) then
    return query
      select m.id from public.stock_movements m
      where m.org_id = v_org_id and m.operation_id = p_client_generated_id
      order by m.occurred_at, m.id;
    return;
  end if;

  for v_alloc in
    select * from public.select_batches_fefo(p_item_id, p_location_id, p_quantity)
  loop
    v_key := md5(p_client_generated_id::text || ':' || v_alloc.batch_id::text)::uuid;

    return next public.record_movement(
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
      p_client_generated_id
    );
  end loop;
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- The old twelve-argument record_movement is superseded by the thirteen-
-- argument form. Dropped so there is exactly one signature.
drop function if exists public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid);

grant execute on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid, uuid)
  to authenticated;
grant execute on function public.issue_stock_fefo(uuid, uuid, numeric, text, uuid, text)
  to authenticated;
grant execute on function public.select_batches_fefo(uuid, uuid, numeric) to authenticated;
grant execute on function public.reactivate_serial(uuid, text) to authenticated;
grant execute on function steward_private.site_of(uuid) to authenticated;
grant execute on function steward_private.site_timezone(uuid) to authenticated;
grant execute on function public.create_reason_code(text, text, public.system_reason_type, uuid)
  to authenticated;
grant execute on function public.create_unit_of_measure(text, text, boolean) to authenticated;
grant execute on function steward_private.is_member_of(uuid)                          to authenticated;
grant execute on function steward_private.current_org_id()                            to authenticated;
grant execute on function steward_private.my_permissions()                            to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid)  to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                         to authenticated;
grant execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text)
  to authenticated;
grant execute on function steward_private.is_platform_owner()      to authenticated;
grant execute on function steward_private.is_platform_owner_safe() to authenticated;
grant execute on function steward_private.is_elevated_for(uuid)    to authenticated;
grant execute on function steward_private.reconcile_holdings()     to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)     to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;
grant execute on function public.set_unit_conversion(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.convert_quantity(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.create_item(text, text, text, text, uuid, public.tracking_mode)
  to authenticated;
grant execute on function public.update_item(uuid, text, text, text, public.tracking_mode)
  to authenticated;
grant execute on function public.deactivate_item(uuid)                 to authenticated;
grant execute on function public.create_batch(uuid, text, date, date)  to authenticated;
grant execute on function public.create_serial(uuid, text, uuid)       to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;

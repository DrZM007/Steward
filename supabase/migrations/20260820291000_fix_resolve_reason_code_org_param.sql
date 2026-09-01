-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- steward_private.resolve_reason_code was a cross-tenant existence oracle.
--
-- Shipped in 20260820290000, minutes earlier, in the phase immediately after
-- the one that fixed the site_timezone leak of the same class. It took the
-- organisation as a parameter, filtered on it, and was granted to
-- authenticated:
--
--   resolve_reason_code(p_org_id, p_code, p_location_id)
--
-- Confirmed live before this fix. An attacker in a different organisation,
-- holding no permissions:
--
--   resolve_reason_code(<victim org>, 'secret_protocol_x', null) -> issued_for_use
--   resolve_reason_code(<victim org>, 'does_not_exist',    null) -> null
--
-- A clean oracle over another tenant's reason-code vocabulary. Reason codes
-- are department vocabulary — "bench_use", "protocol_x_dispense" — so the
-- names themselves can disclose what a competitor's site actually does.
--
-- CAUGHT BY THE GATE, which is the point worth recording. The
-- organisation-parameter gate fired on this function before the change reached
-- a passing test suite. Three phases ago that same gate was scoped to `public`
-- only and would have missed a steward_private function entirely; one phase
-- ago its waiver list would have accepted a plausible comment. It now demands
-- an argued, tested exception, and this function could not produce one.
--
-- The fix is to remove the parameter, not to argue for it. The gate offers two
-- exits and the wrong one is always available: writing a paragraph explaining
-- why this case is different. It is not different. current_org_id() is stable
-- and already resolved by the caller in the same statement, so deriving it
-- again costs nothing measurable and leaves the exception list one shorter.
--
-- This is the same call made for validate_item_attributes in 20260820241000.
-- Making it twice, the same way, is the consistency the rule is supposed to
-- produce.

drop function if exists steward_private.resolve_reason_code(uuid, text, uuid);

create function steward_private.resolve_reason_code(
  p_code text,
  p_location_id uuid
)
returns public.system_reason_type
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_type   public.system_reason_type;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select rc.system_type into v_type
  from public.reason_codes rc
  where rc.org_id = v_org_id
    and rc.code = p_code
    and rc.is_active
    and (
      rc.location_id is null
      or p_location_id is null
      or exists (
        select 1
        from public.locations scope_loc, public.locations target_loc
        where scope_loc.id = rc.location_id
          and target_loc.id = p_location_id
          and scope_loc.org_id = v_org_id
          and target_loc.org_id = v_org_id
          and target_loc.path operator(public.<@) scope_loc.path
      )
    )
  -- Most specific first: a department code shadows an organisation-wide one.
  order by (rc.location_id is null)
  limit 1;

  return v_type;
end;
$$;

comment on function steward_private.resolve_reason_code(text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Resolves a reason code at a location within the CALLER''s organisation, preferring a department-scoped code over an organisation-wide one. Previously took the organisation as a parameter and leaked another tenant''s vocabulary — see 20260820291000.';

-- record_movement_impl updated for the new signature. Nothing else about the
-- function changes; the organisation it passed was always current_org_id()
-- anyway, which is exactly why the parameter bought nothing and cost a leak.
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

  select i.tracking_mode, u.is_discrete into v_tracking, v_is_discrete
  from public.items i
  join public.units_of_measure u on u.id = i.base_unit_id
  where i.id = p_item_id and i.org_id = v_org_id and i.is_active;

  if v_tracking is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- Spec 6.3: a discrete base unit cannot hold a fractional quantity. Enforced
  -- on the MOVEMENT because every stored quantity is in base units.
  if coalesce(v_is_discrete, false) and p_quantity <> trunc(p_quantity) then
    raise exception
      'quantity % is not a whole number of a discrete unit — this is a data error, not a quantity',
      p_quantity
      using errcode = '22023';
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

    -- The arriving half of spec 6.4's "exactly one location". A holding at the
    -- SOURCE is excluded: that is the location being vacated in this call.
    if p_to_location_id is not null and exists (
      select 1 from public.stock_holdings h
      where h.serial_id = p_serial_id
        and h.location_id <> p_to_location_id
        and (p_from_location_id is null or h.location_id <> p_from_location_id)
    ) then
      raise exception
        'serial is already held at another location; transfer it rather than receiving it again'
        using errcode = '22023';
    end if;
  end if;

  -- Spec 8.5: the reason code must be usable at the location the stock
  -- touches, so a department's vocabulary stays that department's.
  if steward_private.resolve_reason_code(
       p_reason_code,
       coalesce(p_from_location_id, p_to_location_id)) is null then
    raise exception
      'reason code % is not an active reason code for this organisation at this location',
      p_reason_code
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

  -- Spec 8.1: expired stock cannot be issued, and cannot be adjusted OUT of
  -- the system either — that would bypass the disposal reason codes reporting
  -- depends on. Quarantine transfers and disposals stay open.
  if p_batch_id is not null
     and (p_movement_type = 'issue'
          or (p_movement_type = 'adjustment' and p_to_location_id is null)) then
    v_tz := steward_private.site_timezone(
              coalesce(p_from_location_id, p_to_location_id));

    select b.expiry_date into v_expiry
    from public.batches b where b.id = p_batch_id;

    if v_expiry < (timezone(v_tz, now()))::date then
      raise exception
        'batch expired on % and cannot be issued or adjusted out; record it as a disposal, or transfer it to quarantine',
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

  -- THE IN-TRANSIT SUBTLETY. site_of returns null for the in_transit location,
  -- a root with no site. A naive `is distinct from` would read EVERY transfer
  -- leg as cross-site, because one end of each leg is always in-transit. So a
  -- null on either side means "cannot be determined from this leg alone" and
  -- falls back to the intra-site key; the real cross-site decision belongs to
  -- the transfer functions in Task 6, which see both real endpoints at once.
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

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function steward_private.resolve_reason_code(text, uuid) to authenticated;

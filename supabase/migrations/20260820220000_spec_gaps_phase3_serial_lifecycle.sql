-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 3: the serial lifecycle (findings A1, A8).
--
-- Spec 6.4: "A serial carries an explicit state: held, in transit, issued,
-- returned, or disposed, with transitions enforced by the movement functions
-- … At any moment a serial exists in exactly one location in exactly one
-- state."
-- Spec 8.1: "A serial-tracked item moves one unit at a time, and only if that
-- serial is currently where the movement claims it is."
--
-- record_movement never touched public.serials. `state` was set to 'held' at
-- creation and stayed there for the life of the row. The consequence was worse
-- than a missing feature: the serial_state enum, the serials_state_idx index,
-- and the block_disposed_serial_revival trigger were all dead weight, and the
-- trigger COULD NOT FIRE, because nothing anywhere wrote the column it guards.
-- A control that cannot execute is indistinguishable, in a migration file,
-- from one that works.

-- ---------------------------------------------------------------------------
-- Where the serial is.
--
-- Spec requires "exactly one location". A serial inside the system already has
-- exactly one stock_holdings row at quantity 1, so location is derivable. A
-- serials.current_location_id column would be a second source of truth able to
-- disagree with holdings — the precise drift this design avoids everywhere
-- else. So it is NOT added: location comes from holdings, and state covers the
-- cases where there is no holding (issued, disposed).
-- ---------------------------------------------------------------------------

alter table public.stock_movements
  add column serial_state_before public.serial_state,
  add column serial_state_after  public.serial_state;

comment on column public.stock_movements.serial_state_before is
  'The serial state this movement moved away from. Null for non-serial movements. Lets a reversal restore the prior state exactly, and makes the ledger self-describing.';

-- ---------------------------------------------------------------------------
-- Disposal is terminal, with exactly two legitimate ways back.
--
-- The existing trigger blocked every transition away from 'disposed', which
-- also blocked the two the spec requires: an explicit audited reactivation
-- (equipment returning from repair), and the reversal of a disposal recorded
-- in error.
--
-- Guarded by a transaction-local setting rather than by a grant. This is not a
-- hole: no client role holds UPDATE on public.serials — only SELECT, verified
-- against the live catalogue — so a client can set the flag freely and buy
-- nothing, having no way to issue the UPDATE it would permit. The flag
-- constrains the OWNER path, which is the only path that exists.
-- ---------------------------------------------------------------------------

create or replace function steward_private.block_disposed_serial_revival()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.state = 'disposed'
     and new.state is distinct from old.state
     and coalesce(
           current_setting('steward.allow_serial_reactivation', true), 'off') <> 'on' then
    raise exception
      'serial % is disposed: bring it back with reactivate_serial, or reverse the disposal',
      old.serial_string
      using errcode = '42501';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- record_movement, with the serial lifecycle wired in.
-- ---------------------------------------------------------------------------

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
  p_reverses_id uuid default null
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

    -- Spec 6.4: a disposed serial cannot re-enter through an ordinary
    -- movement. Only reactivate_serial and the reversal of the disposal can
    -- bring it back, and both are audited.
    if v_state_before = 'disposed' and p_movement_type <> 'reversal' then
      raise exception
        'serial is disposed and cannot be moved; reactivate it explicitly if it has returned from repair'
        using errcode = '42501';
    end if;

    -- Spec 8.1: "only if that serial is currently where the movement claims it
    -- is." apply_holding_delta would also fail here, but with "insufficient
    -- stock", which is the wrong diagnosis for a single tracked unit.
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

  -- -------------------------------------------------------------------------
  -- The serial's new state, derived from the movement rather than passed in.
  --
  -- A reversal is the exception and the reason serial_state_before exists.
  -- Reversing swaps source and destination, so deriving from direction would
  -- read a reversed receipt (location -> null) as 'issued' when the truth is
  -- that the unit was never received. The prior state is restored from the
  -- movement being reversed instead — the only answer that is correct for
  -- every movement type rather than for most of them.
  -- -------------------------------------------------------------------------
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
     serial_state_before, serial_state_after)
  values
    (v_id, v_org_id, p_item_id, p_batch_id, p_serial_id, p_from_location_id,
     p_to_location_id, p_quantity, p_movement_type, p_reason_code,
     (select auth.uid()), p_external_reference, p_reverses_id,
     p_client_generated_id, p_occurred_at, v_is_backdated,
     v_state_before, v_state_after);

  if p_from_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_from_location_id, p_item_id, p_batch_id, p_serial_id, -p_quantity);
  end if;

  if p_to_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_to_location_id, p_item_id, p_batch_id, p_serial_id, p_quantity);
  end if;

  if p_serial_id is not null and v_state_after is distinct from v_state_before then
    -- A reversal may legitimately move a serial off 'disposed'; the flag is
    -- scoped to this transaction and cleared immediately.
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
                       'serial_state_after', v_state_after)
  );

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- A8 — explicit reactivation.
--
-- Spec 6.4: a disposed serial "cannot be received again without an explicit
-- audited reactivation, which is required for equipment returning from
-- repair."
--
-- Lands in 'returned' rather than 'held': the unit has been out of the system
-- and come back, which is exactly what 'returned' names. Calling it 'held'
-- would erase the distinction the state enum exists to draw.
-- ---------------------------------------------------------------------------

create function public.reactivate_serial(
  p_serial_id uuid,
  p_reason text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_state  public.serial_state;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant.
  select s.state into v_state
  from public.serials s
  where s.id = p_serial_id and s.org_id = v_org_id;

  if v_state is null then
    raise exception 'serial not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission('adjust_stock', null) then
    raise exception 'not permitted: adjust_stock is required to reactivate a serial'
      using errcode = '42501';
  end if;

  if v_state <> 'disposed' then
    raise exception 'serial is not disposed: its state is %', v_state
      using errcode = '22023';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a reason is required to reactivate a disposed serial'
      using errcode = '22004';
  end if;

  perform set_config('steward.allow_serial_reactivation', 'on', true);
  update public.serials set state = 'returned' where id = p_serial_id;
  perform set_config('steward.allow_serial_reactivation', 'off', true);

  perform steward_private.write_audit(
    'reactivate_serial', 'serials', p_serial_id,
    jsonb_build_object('state', 'disposed'),
    jsonb_build_object('state', 'returned', 'reason', p_reason)
  );
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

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
grant execute on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid)
  to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;

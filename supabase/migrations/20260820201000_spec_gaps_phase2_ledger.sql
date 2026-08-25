-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 2b: the ledger.
--
-- Findings A2 (uses the types added in 20260820200000), A3 part 2 (backdating
-- enforcement), A5 part 2 (expiry on issue), B1 (two-sided transfers), C1
-- (transfer_between_sites reachable), A6 part 2 (reason code validation).
--
-- All of these live inside record_movement, so they land in one rewrite rather
-- than three.

-- ---------------------------------------------------------------------------
-- A3 — the backdating flag.
--
-- Spec 6.6: recording beyond the window "requires a specific permission AND is
-- flagged". Two requirements. Permitting the movement without marking it
-- satisfies the first and quietly drops the second, leaving an auditor no way
-- to find the entries the control was written to surface.
-- ---------------------------------------------------------------------------

alter table public.stock_movements
  add column is_backdated boolean not null default false;

comment on column public.stock_movements.is_backdated is
  'Set when occurred_at fell outside the organisation backdating window. The flag half of spec 6.6''s "requires a permission and is flagged".';

create index stock_movements_backdated_idx
  on public.stock_movements (org_id, occurred_at desc) where is_backdated;

-- ---------------------------------------------------------------------------
-- C1 — which site a location belongs to.
--
-- Returns null for the in_transit location, which is a root with no site
-- ancestor. That null is meaningful and is handled explicitly at the call
-- site rather than coalesced away: see the note in record_movement.
-- ---------------------------------------------------------------------------

create function steward_private.site_of(p_location_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.id
  from public.locations s
  join public.locations l on l.id = p_location_id
  where s.path operator(public.@>) l.path
    and s.kind = 'site'
    and s.org_id = l.org_id
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- record_movement, rewritten.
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

  -- B1: a transfer must be two-sided. Without this a transfer_out with a null
  -- destination removes stock from a source and puts it nowhere: it vanishes
  -- from the system with a movement row that looks legitimate. Both legs of a
  -- real transfer (source -> in-transit, in-transit -> destination) are
  -- two-sided, so this does not constrain the transfer machinery in Task 6.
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

  -- Resource validation, before any grant is consulted.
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

  if p_serial_id is not null and not exists (
    select 1 from public.serials s
    where s.id = p_serial_id and s.org_id = v_org_id and s.item_id = p_item_id
  ) then
    raise exception 'serial does not belong to this item in this organisation'
      using errcode = '42704';
  end if;

  -- A6: the reason code must be in this organisation's vocabulary. Spec 8.5
  -- makes it a controlled set precisely so the system_type underneath stays
  -- computable; free prose would leave every reconciliation in spec 8.4
  -- joining on nothing.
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

  -- What the tracking mode obliges the caller to supply.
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

  -- A3: backdating.
  --
  -- Future-dating is rejected unconditionally. The spec does not discuss it
  -- because it is not a policy question — an action cannot have happened after
  -- now. Five minutes of tolerance absorbs clock skew between an application
  -- server and the database without opening a usable window.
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

  -- A5: expiry.
  --
  -- Spec 8.1 draws the line precisely: expired stock cannot be ISSUED FOR USE,
  -- but must still be movable for quarantine or disposal, because it exists
  -- physically and its journey has to be recorded. So only 'issue' is blocked;
  -- disposal, transfers and adjustments are deliberately untouched.
  --
  -- Evaluated in the SITE's local date. A site in South Africa (UTC+2) running
  -- against a database in Ireland would otherwise find stock issuable or
  -- blocked inconsistently for two hours around every midnight.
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

  -- The reversal link, validated here because the ledger is append-only and it
  -- therefore cannot be attached afterwards.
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

  -- C1: permission follows from what the movement does AND where it goes.
  --
  -- The transfer case compares the two locations' sites. transfer_between_sites
  -- existed in the permission enum from the first migration and was referenced
  -- by no SQL: both transfer types mapped unconditionally to
  -- transfer_within_site, so a user holding only intra-site rights could move
  -- stock between sites.
  --
  -- The in-transit subtlety: site_of returns null for the in_transit location,
  -- which is a root with no site. A naive `is distinct from` would then read
  -- every transfer LEG as cross-site, because one end of each leg is always
  -- in-transit. So a null on either side means "cannot be determined from this
  -- leg alone" and falls back to the intra-site key; the real cross-site
  -- decision belongs to the transfer functions in Task 6, which can see both
  -- real endpoints at once. For a direct location-to-location transfer, which
  -- is what this function can be called with today, the comparison is exact.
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

  insert into public.stock_movements
    (id, org_id, item_id, batch_id, serial_id, from_location_id, to_location_id,
     quantity, movement_type, reason_code, acting_user_id, external_reference,
     reverses_id, client_generated_id, occurred_at, is_backdated)
  values
    (v_id, v_org_id, p_item_id, p_batch_id, p_serial_id, p_from_location_id,
     p_to_location_id, p_quantity, p_movement_type, p_reason_code,
     (select auth.uid()), p_external_reference, p_reverses_id,
     p_client_generated_id, p_occurred_at, v_is_backdated);

  if p_from_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_from_location_id, p_item_id, p_batch_id, p_serial_id, -p_quantity);
  end if;

  if p_to_location_id is not null then
    perform steward_private.apply_holding_delta(
      v_org_id, p_to_location_id, p_item_id, p_batch_id, p_serial_id, p_quantity);
  end if;

  perform steward_private.write_audit(
    'record_movement', 'stock_movements', v_id,
    null,
    jsonb_build_object('item_id', p_item_id, 'quantity', p_quantity,
                       'movement_type', p_movement_type,
                       'from_location_id', p_from_location_id,
                       'to_location_id', p_to_location_id,
                       'reason_code', p_reason_code,
                       'is_backdated', v_is_backdated)
  );

  return v_id;
end;
$$;

-- reverse_movement now passes a reason CODE rather than free prose. The old
-- signature accepted p_reason and wrote it straight into reason_code, which
-- would fail the new vocabulary check on every call.
create or replace function public.reverse_movement(
  p_movement_id uuid,
  p_reason text default 'correction'
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_m      public.stock_movements;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select * into v_m
  from public.stock_movements m
  where m.id = p_movement_id and m.org_id = v_org_id;

  if v_m.id is null then
    raise exception 'movement not found in this organisation' using errcode = '42704';
  end if;

  if exists (
    select 1 from public.stock_movements m
    where m.reverses_id = p_movement_id and m.org_id = v_org_id
  ) then
    raise exception 'movement has already been reversed' using errcode = '22023';
  end if;

  return public.record_movement(
    v_m.item_id,
    v_m.to_location_id,
    v_m.from_location_id,
    v_m.quantity,
    'reversal',
    p_reason,
    v_m.batch_id,
    v_m.serial_id,
    gen_random_uuid(),
    v_m.external_reference,
    now(),
    p_movement_id
  );
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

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

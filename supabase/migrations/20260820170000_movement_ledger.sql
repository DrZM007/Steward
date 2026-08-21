-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Inventory core, Task 5: the movement ledger.
--
-- Design spec 6.6 and 8.1-8.3. This is the source of truth for stock. Nothing
-- updates a quantity directly: a movement is recorded, and holdings follow.
-- Corrections reverse, never erase, so the trail shows both what happened and
-- what corrected it.

create type public.movement_type as enum (
  'receipt',
  'issue',
  'transfer_out',
  'transfer_in',
  'adjustment',
  'reversal'
);

create table public.stock_movements (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references public.organisations(id) on delete restrict,
  item_id              uuid not null references public.items(id) on delete restrict,
  batch_id             uuid references public.batches(id) on delete restrict,
  serial_id            uuid references public.serials(id) on delete restrict,
  -- Null source means stock entering the system; null destination means stock
  -- leaving it. Both null is meaningless and is rejected.
  from_location_id     uuid references public.locations(id) on delete restrict,
  to_location_id       uuid references public.locations(id) on delete restrict,
  quantity             numeric not null check (quantity > 0),
  movement_type        public.movement_type not null,
  reason_code          text not null check (length(trim(reason_code)) > 0),
  acting_user_id       uuid,
  external_reference   text,
  reverses_id          uuid references public.stock_movements(id) on delete restrict,
  -- Client-supplied idempotency key. A movement retried after a dropped
  -- connection must not move the stock twice, and the client is precisely
  -- what proved unreliable, so this is enforced here rather than trusted.
  client_generated_id  uuid not null,
  occurred_at          timestamptz not null default now(),
  recorded_at          timestamptz not null default now(),

  constraint stock_movements_has_a_side
    check (from_location_id is not null or to_location_id is not null),
  constraint stock_movements_idempotent
    unique (org_id, client_generated_id)
);

comment on table public.stock_movements is
  'Steward — created by Dr Ziyaad Moolla. Append-only ledger; the source of truth for stock.';

create index stock_movements_item_time_idx on public.stock_movements (org_id, item_id, occurred_at desc);
create index stock_movements_from_idx      on public.stock_movements (from_location_id, item_id);
create index stock_movements_to_idx        on public.stock_movements (to_location_id, item_id);
create index stock_movements_batch_idx     on public.stock_movements (batch_id) where batch_id is not null;
create index stock_movements_reverses_idx  on public.stock_movements (reverses_id) where reverses_id is not null;

alter table public.stock_movements enable row level security;
alter table public.stock_movements force row level security;

create policy stock_movements_select on public.stock_movements
  for select
  using (org_id = steward_private.current_org_id());

-- ---------------------------------------------------------------------------
-- Append-only, by trigger.
--
-- Identical reasoning to the audit log: revoking UPDATE and DELETE is not
-- enough, because a table owner keeps full rights regardless of grants and
-- security definer functions run as the owner. Only a trigger constrains
-- every role.
--
-- The TRUNCATE trigger is separate and statement-level because a row-level
-- trigger does not fire on TRUNCATE. Without it the whole ledger could be
-- erased in a single statement while every row-level protection still looked
-- correct — which is exactly the shape of the vulnerability found in the
-- audit log on 2026-08-16.
-- ---------------------------------------------------------------------------

create trigger stock_movements_no_update
  before update on public.stock_movements
  for each row execute function steward_private.reject_mutation();

create trigger stock_movements_no_delete
  before delete on public.stock_movements
  for each row execute function steward_private.reject_mutation();

create trigger stock_movements_no_truncate
  before truncate on public.stock_movements
  for each statement execute function steward_private.reject_mutation();

-- ---------------------------------------------------------------------------
-- Signed effects.
--
-- A movement affects at most two places: it leaves from_location and arrives
-- at to_location. Expressing that as one row per side makes reconciliation a
-- plain aggregate rather than a pair of correlated subqueries, and keeps the
-- sign convention in exactly one place.
-- ---------------------------------------------------------------------------

create view steward_private.movement_effects as
  select m.org_id, m.from_location_id as location_id, m.item_id, m.batch_id,
         m.serial_id, -m.quantity as signed_quantity
  from public.stock_movements m
  where m.from_location_id is not null
  union all
  select m.org_id, m.to_location_id, m.item_id, m.batch_id,
         m.serial_id, m.quantity
  from public.stock_movements m
  where m.to_location_id is not null;

-- ---------------------------------------------------------------------------
-- Recording.
--
-- The acting user and the organisation derive from auth.uid() and are never
-- parameters, so a movement cannot be attributed to someone else. Every
-- entity identifier is validated against the caller's organisation BEFORE the
-- permission grant is consulted — the rule established by the 2026-08-18
-- cross-tenant fix, and load-bearing here specifically: this is the function
-- that fix was written in anticipation of.
-- ---------------------------------------------------------------------------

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
  -- Set only by a reversal, and validated below. It cannot be set on an
  -- ordinary movement, and it cannot point at a movement that is already
  -- reversed, so passing it here is no weaker than hiding it: the ledger is
  -- append-only, so the link must be written at insert time or not at all.
  p_reverses_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id     uuid;
  v_tracking   public.tracking_mode;
  v_existing   uuid;
  v_id         uuid := gen_random_uuid();
  v_required   public.permission_key;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Idempotency is checked first: a retry must be cheap and must not depend
  -- on the rest of the validation still passing.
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

  -- Batch and serial must belong to THIS item, not merely to this
  -- organisation. Filing stock under another item's lot would make a recall
  -- query miss it.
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

  -- The reversal link, validated here because the ledger is append-only and
  -- it therefore cannot be attached afterwards.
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
      select 1 from public.stock_movements m where m.reverses_id = p_reverses_id
    ) then
      raise exception 'movement has already been reversed' using errcode = '22023';
    end if;
  end if;

  -- Permission follows from what the movement does, and is checked at each
  -- location the stock actually touches rather than organisation-wide.
  v_required := case p_movement_type
    when 'receipt'       then 'receive_stock'
    when 'issue'         then 'issue_stock'
    when 'transfer_out'  then 'transfer_within_site'
    when 'transfer_in'   then 'transfer_within_site'
    when 'adjustment'    then 'adjust_stock'
    when 'reversal'      then 'adjust_stock'
  end::public.permission_key;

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
     reverses_id, client_generated_id, occurred_at)
  values
    (v_id, v_org_id, p_item_id, p_batch_id, p_serial_id, p_from_location_id,
     p_to_location_id, p_quantity, p_movement_type, p_reason_code,
     (select auth.uid()), p_external_reference, p_reverses_id,
     p_client_generated_id, p_occurred_at);

  -- Holdings follow the ledger, in the same transaction. A movement and its
  -- effect on stock are inseparable.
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
                       'reason_code', p_reason_code)
  );

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reversal.
--
-- A mistake is corrected by a movement that undoes it, never by editing or
-- deleting the original. Both rows survive, so the trail shows what happened
-- AND what corrected it — which is what an auditor asks for.
--
-- Validity is re-derived from current holdings rather than trusted from the
-- original record: reversing a receipt whose stock has since been issued
-- would drive the holding negative, so the reversal must fail.
-- ---------------------------------------------------------------------------

create function public.reverse_movement(
  p_movement_id uuid,
  p_reason text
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
  v_id     uuid;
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
    select 1 from public.stock_movements m where m.reverses_id = p_movement_id
  ) then
    raise exception 'movement has already been reversed' using errcode = '22023';
  end if;

  -- Swapping the sides is the whole of the correction. record_movement
  -- re-validates everything, including that the resulting holdings stay
  -- non-negative, which is what enforces "only while the effect is intact".
  -- The reversal link is passed in rather than attached afterwards: the
  -- ledger is append-only, so there is no afterwards.
  v_id := public.record_movement(
    v_m.item_id,
    v_m.to_location_id,      -- source of the reversal is the original's destination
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

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reconciliation.
--
-- Holdings are a derived cache, so they can and must be checkable against the
-- ledger that produced them. Returns only rows that disagree; an empty result
-- is the healthy answer.
-- ---------------------------------------------------------------------------

create function steward_private.reconcile_holdings(p_org_id uuid)
returns table (
  location_id uuid,
  item_id uuid,
  batch_id uuid,
  serial_id uuid,
  held numeric,
  ledger numeric
)
language sql
stable
security definer
set search_path = ''
as $$
  with ledger as (
    select e.location_id, e.item_id, e.batch_id, e.serial_id,
           sum(e.signed_quantity) as ledger_qty
    from steward_private.movement_effects e
    where e.org_id = p_org_id
    group by 1, 2, 3, 4
  ),
  held as (
    select h.location_id, h.item_id, h.batch_id, h.serial_id, h.quantity
    from public.stock_holdings h
    where h.org_id = p_org_id
  )
  select coalesce(held.location_id, ledger.location_id),
         coalesce(held.item_id,     ledger.item_id),
         coalesce(held.batch_id,    ledger.batch_id),
         coalesce(held.serial_id,   ledger.serial_id),
         coalesce(held.quantity,    0),
         coalesce(ledger.ledger_qty, 0)
  from held
  full outer join ledger
    on  ledger.location_id = held.location_id
    and ledger.item_id     = held.item_id
    and ledger.batch_id    is not distinct from held.batch_id
    and ledger.serial_id   is not distinct from held.serial_id
  where coalesce(held.quantity, 0) <> coalesce(ledger.ledger_qty, 0);
$$;

grant select on public.stock_movements to authenticated;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid)
  to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;
grant execute on function steward_private.reconcile_holdings(uuid) to authenticated;

-- Reasserted after the blanket revoke above, as every migration in this repo
-- must do.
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
grant execute on function public.assign_role(uuid, uuid, uuid)     to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;
grant execute on function public.create_unit_of_measure(text, text) to authenticated;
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

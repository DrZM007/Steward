-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Inventory core, Task 3: batches and serials.
--
-- Design spec 6.4. Expiry lives on the batch, which is what makes expiry
-- sweeps, first-expiring-first picking, and recall queries a single query
-- each: "every location currently holding any stock from batch X".

create type public.serial_state as enum (
  'held',
  'in_transit',
  'issued',
  'returned',
  'disposed'
);

-- Batch identity is organisation + item + lot number + EXPIRY. The expiry is
-- part of the key rather than an attribute of it: the same lot number
-- arriving with a different expiry is a different physical batch, and
-- treating them as one would put stock with two different expiry dates behind
-- a single first-expiring-first decision.
create table public.batches (
  id                            uuid primary key default gen_random_uuid(),
  org_id                        uuid not null references public.organisations(id) on delete restrict,
  item_id                       uuid not null references public.items(id) on delete restrict,
  lot_number                    text not null check (length(trim(lot_number)) > 0),
  expiry_date                   date not null,
  manufacture_date              date,
  -- Set when this batch was created because an existing lot number for the
  -- same item carried a different expiry. Records that the pair needs a human
  -- look; it does not block the receipt.
  created_from_conflicting_lot  boolean not null default false,
  created_at                    timestamptz not null default now(),
  unique (org_id, item_id, lot_number, expiry_date),
  check (manufacture_date is null or manufacture_date <= expiry_date)
);

comment on table public.batches is
  'Steward — created by Dr Ziyaad Moolla. Batch identity includes expiry, deliberately.';

create index batches_expiry_idx on public.batches (org_id, expiry_date);
create index batches_item_idx   on public.batches (item_id, lot_number);

alter table public.batches enable row level security;
alter table public.batches force row level security;

create policy batches_select on public.batches
  for select
  using (org_id = steward_private.current_org_id());

-- A serial is unique per organisation AND item, not globally: two different
-- items may legitimately carry the same manufacturer serial string.
create table public.serials (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organisations(id) on delete restrict,
  item_id        uuid not null references public.items(id) on delete restrict,
  serial_string  text not null check (length(trim(serial_string)) > 0),
  batch_id       uuid references public.batches(id) on delete restrict,
  state          public.serial_state not null default 'held',
  created_at     timestamptz not null default now(),
  unique (org_id, item_id, serial_string)
);

comment on table public.serials is
  'Steward — created by Dr Ziyaad Moolla. One physical unit; disposed is terminal.';

create index serials_state_idx on public.serials (org_id, item_id, state);
create index serials_batch_idx on public.serials (batch_id) where batch_id is not null;

alter table public.serials enable row level security;
alter table public.serials force row level security;

create policy serials_select on public.serials
  for select
  using (org_id = steward_private.current_org_id());

-- ---------------------------------------------------------------------------
-- Disposed is terminal.
--
-- By trigger rather than by grant, for the same reason the audit log is:
-- the table owner keeps full rights regardless of what is revoked, and
-- security definer functions run as the owner. A grant-based control would
-- constrain every role except the ones that actually write here.
--
-- A repair returning a disposed unit to service is a deliberate, audited
-- transition and will arrive as its own function; it is not a bare UPDATE,
-- which is exactly what this blocks.
-- ---------------------------------------------------------------------------

create function steward_private.block_disposed_serial_revival()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.state = 'disposed' and new.state is distinct from old.state then
    raise exception
      'serial % is disposed: disposed is a terminal state and cannot be reversed by update',
      old.serial_string
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger serials_disposed_is_terminal
  before update on public.serials
  for each row execute function steward_private.block_disposed_serial_revival();

-- ---------------------------------------------------------------------------
-- Functions.
-- ---------------------------------------------------------------------------

-- Idempotent on the identity (item, lot, expiry): receiving more of a batch
-- already known returns the same batch rather than failing. A receipt must
-- not need to know whether it is the first of its lot.
create function public.create_batch(
  p_item_id uuid,
  p_lot_number text,
  p_expiry_date date,
  p_manufacture_date date default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id        uuid;
  v_tracking      public.tracking_mode;
  v_existing      uuid;
  v_conflicting   boolean := false;
  v_id            uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('receive_stock', null) then
    raise exception 'not permitted: receive_stock is required'
      using errcode = '42501';
  end if;

  -- Validate the resource before trusting the grant.
  select i.tracking_mode into v_tracking
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_tracking is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if v_tracking not in ('batch', 'batch_and_serial') then
    raise exception 'item is not batch-tracked: its tracking mode is %', v_tracking
      using errcode = '22023';
  end if;

  if p_expiry_date is null then
    raise exception 'expiry date is required for a batch' using errcode = '22004';
  end if;

  select b.id into v_existing
  from public.batches b
  where b.org_id = v_org_id
    and b.item_id = p_item_id
    and b.lot_number = p_lot_number
    and b.expiry_date = p_expiry_date;

  if v_existing is not null then
    return v_existing;
  end if;

  -- Same lot number, different expiry: a distinct batch, flagged rather than
  -- refused. The stock is physically present either way; refusing would only
  -- push staff into recording it as something it is not.
  select exists (
    select 1 from public.batches b
    where b.org_id = v_org_id
      and b.item_id = p_item_id
      and b.lot_number = p_lot_number
  ) into v_conflicting;

  insert into public.batches
    (id, org_id, item_id, lot_number, expiry_date, manufacture_date,
     created_from_conflicting_lot)
  values
    (v_id, v_org_id, p_item_id, p_lot_number, p_expiry_date, p_manufacture_date,
     v_conflicting);

  perform steward_private.write_audit(
    case when v_conflicting then 'create_batch_conflicting_lot' else 'create_batch' end,
    'batches', v_id,
    null,
    jsonb_build_object('item_id', p_item_id, 'lot_number', p_lot_number,
                       'expiry_date', p_expiry_date,
                       'conflicting_lot', v_conflicting)
  );

  return v_id;
end;
$$;

create function public.create_serial(
  p_item_id uuid,
  p_serial_string text,
  p_batch_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id   uuid;
  v_tracking public.tracking_mode;
  v_id       uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('receive_stock', null) then
    raise exception 'not permitted: receive_stock is required'
      using errcode = '42501';
  end if;

  select i.tracking_mode into v_tracking
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_tracking is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if v_tracking not in ('serial', 'batch_and_serial') then
    raise exception 'item is not serial-tracked: its tracking mode is %', v_tracking
      using errcode = '22023';
  end if;

  -- A serial's batch must be a batch OF THAT ITEM. Checking only that the
  -- batch is ours would let a unit be filed under another item's lot, which
  -- a recall query would then miss.
  if p_batch_id is not null then
    if not exists (
      select 1 from public.batches b
      where b.id = p_batch_id
        and b.org_id = v_org_id
        and b.item_id = p_item_id
    ) then
      raise exception 'batch does not belong to this item in this organisation'
        using errcode = '42704';
    end if;
  end if;

  insert into public.serials (id, org_id, item_id, serial_string, batch_id, state)
  values (v_id, v_org_id, p_item_id, p_serial_string, p_batch_id, 'held');

  perform steward_private.write_audit(
    'create_serial', 'serials', v_id,
    null,
    jsonb_build_object('item_id', p_item_id, 'serial_string', p_serial_string,
                       'batch_id', p_batch_id)
  );

  return v_id;
end;
$$;

grant select on public.batches to authenticated;
grant select on public.serials to authenticated;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.create_batch(uuid, text, date, date)  to authenticated;
grant execute on function public.create_serial(uuid, text, uuid)       to authenticated;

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
grant execute on function public.deactivate_item(uuid) to authenticated;

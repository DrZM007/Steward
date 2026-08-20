-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Inventory core, Task 2: the item catalogue.
--
-- Design spec 6.2. The tracking mode decides what a movement must carry, so
-- it is fixed once stock has moved: switching a quantity-tracked item to
-- batch-tracked would leave existing holdings with no batch, a state the
-- model says cannot exist, and every batch-aware query would then be wrong
-- about stock it could not see.

create type public.tracking_mode as enum (
  'quantity',
  'batch',
  'serial',
  'batch_and_serial'
);

create table public.items (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organisations(id) on delete restrict,
  code           text not null check (length(trim(code)) > 0),
  name           text not null check (length(trim(name)) > 0),
  description    text,
  category       text,
  base_unit_id   uuid not null references public.units_of_measure(id) on delete restrict,
  tracking_mode  public.tracking_mode not null,
  is_active      boolean not null default true,
  created_at     timestamptz not null default now(),
  unique (org_id, code)
);

comment on table public.items is
  'Steward — created by Dr Ziyaad Moolla. Item catalogue; tracking_mode is immutable once stock has moved.';

create index items_org_active_idx on public.items (org_id) where is_active;

alter table public.items enable row level security;
alter table public.items force row level security;

create policy items_select on public.items
  for select
  using (org_id = steward_private.current_org_id());

-- ---------------------------------------------------------------------------
-- Tracking-mode immutability.
--
-- Enforced by trigger rather than inside update_item, because the rule must
-- hold regardless of how the row is reached. A rule the caller is merely
-- asked to respect is not a rule: security definer functions run as the
-- table owner, so the function boundary is the only trust boundary, and
-- anything reaching the table another way would otherwise bypass this.
--
-- to_regclass guards the reference to stock_movements, which arrives in a
-- later migration. Same pattern as is_platform_owner_safe(): a control that
-- would otherwise depend on migration order resolves safely instead of
-- failing. Until the ledger exists there are no movements, so the rule is
-- vacuously satisfied and the guard is exact rather than merely convenient.
-- ---------------------------------------------------------------------------

create function steward_private.block_tracking_mode_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_has_movement boolean := false;
begin
  if new.tracking_mode is not distinct from old.tracking_mode then
    return new;
  end if;

  if to_regclass('public.stock_movements') is not null then
    execute 'select exists (select 1 from public.stock_movements m where m.item_id = $1)'
      into v_has_movement
      using old.id;
  end if;

  if v_has_movement then
    raise exception
      'tracking mode is immutable once a movement exists for this item'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

create trigger items_tracking_mode_immutable
  before update on public.items
  for each row execute function steward_private.block_tracking_mode_change();

-- ---------------------------------------------------------------------------
-- Functions.
-- ---------------------------------------------------------------------------

create function public.create_item(
  p_code text,
  p_name text,
  p_description text,
  p_category text,
  p_base_unit_id uuid,
  p_tracking_mode public.tracking_mode
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('manage_item_catalogue', null) then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  -- Validate the resource before trusting the grant, per the standing rule
  -- from the 2026-08-18 cross-tenant fix.
  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_base_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'base unit not found in this organisation' using errcode = '42704';
  end if;

  insert into public.items
    (id, org_id, code, name, description, category, base_unit_id, tracking_mode)
  values
    (v_id, v_org_id, p_code, p_name, p_description, p_category, p_base_unit_id,
     p_tracking_mode);

  perform steward_private.write_audit(
    'create_item', 'items', v_id,
    null, jsonb_build_object('code', p_code, 'name', p_name,
                              'tracking_mode', p_tracking_mode)
  );

  return v_id;
end;
$$;

create function public.update_item(
  p_item_id uuid,
  p_name text,
  p_description text,
  p_category text,
  p_tracking_mode public.tracking_mode
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_before jsonb;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('manage_item_catalogue', null) then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  select to_jsonb(i) into v_before
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_before is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  update public.items
  set name          = p_name,
      description   = p_description,
      category      = p_category,
      tracking_mode = p_tracking_mode
  where id = p_item_id and org_id = v_org_id;

  perform steward_private.write_audit(
    'update_item', 'items', p_item_id,
    v_before,
    (select to_jsonb(i) from public.items i where i.id = p_item_id)
  );
end;
$$;

-- Deactivation is blocked while stock remains, mirroring the location rule.
-- An inactive item holding stock would hide that stock from every catalogue
-- view while it still physically exists on a shelf.
create function public.deactivate_item(p_item_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id      uuid;
  v_has_holding boolean := false;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('manage_item_catalogue', null) then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.items i
    where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- Guarded for migration order, as with the tracking-mode trigger above.
  if to_regclass('public.stock_holdings') is not null then
    execute 'select exists (
               select 1 from public.stock_holdings h
               where h.item_id = $1 and h.quantity <> 0
             )'
      into v_has_holding
      using p_item_id;
  end if;

  if v_has_holding then
    raise exception 'item still holds stock: deactivation would hide non-zero holdings'
      using errcode = '42501';
  end if;

  update public.items set is_active = false
  where id = p_item_id and org_id = v_org_id;

  perform steward_private.write_audit(
    'deactivate_item', 'items', p_item_id, null, null
  );
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.create_item(text, text, text, text, uuid, public.tracking_mode)
  to authenticated;
grant execute on function public.update_item(uuid, text, text, text, public.tracking_mode)
  to authenticated;
grant execute on function public.deactivate_item(uuid) to authenticated;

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

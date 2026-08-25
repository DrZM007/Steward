-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 6: the item catalogue (findings A9a, A9b).
--
-- Spec 6.2: an item is "code, name, description, category, base unit of
-- measure, tracking mode, active flag, and a validated custom-attributes
-- field." Two of those were missing.

-- ---------------------------------------------------------------------------
-- A9a — validated custom attributes.
--
-- "Validated" is the load-bearing word. A bare jsonb column is an
-- UNvalidated field, which is what the spec sentence distinguishes itself
-- from: every key must be declared, every value must match its declared type,
-- and required keys must be present. Otherwise the field becomes a place where
-- typos accumulate silently and no report can rely on it.
-- ---------------------------------------------------------------------------

create table public.item_attribute_definitions (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete restrict,
  key          text not null check (length(trim(key)) > 0),
  label        text not null check (length(trim(label)) > 0),
  value_type   text not null check (value_type in ('text','number','boolean','date')),
  is_required  boolean not null default false,
  created_at   timestamptz not null default now(),
  unique (org_id, key)
);

comment on table public.item_attribute_definitions is
  'Steward — created by Dr Ziyaad Moolla. Declares what an item''s custom attributes may contain; what makes the attributes field "validated" rather than free-form.';

alter table public.item_attribute_definitions enable row level security;
alter table public.item_attribute_definitions force row level security;

create policy item_attribute_definitions_select on public.item_attribute_definitions
  for select using (org_id = steward_private.current_org_id());

grant select on public.item_attribute_definitions to authenticated;

alter table public.items
  add column attributes jsonb not null default '{}'::jsonb
  check (jsonb_typeof(attributes) = 'object');

comment on column public.items.attributes is
  'Custom attributes, validated against item_attribute_definitions on every write.';

create function public.define_item_attribute(
  p_key text,
  p_label text,
  p_value_type text,
  p_is_required boolean default false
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

  insert into public.item_attribute_definitions
    (id, org_id, key, label, value_type, is_required)
  values (v_id, v_org_id, p_key, p_label, p_value_type, p_is_required);

  perform steward_private.write_audit(
    'define_item_attribute', 'item_attribute_definitions', v_id,
    null, jsonb_build_object('key', p_key, 'value_type', p_value_type)
  );

  return v_id;
end;
$$;

create function steward_private.validate_item_attributes(
  p_org_id uuid,
  p_attributes jsonb
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_key      text;
  v_type     text;
  v_actual   text;
  v_missing  text;
begin
  -- Every supplied key must be declared, and its value must match the type.
  for v_key in select jsonb_object_keys(p_attributes) loop
    select d.value_type into v_type
    from public.item_attribute_definitions d
    where d.org_id = p_org_id and d.key = v_key;

    if v_type is null then
      raise exception
        'attribute % is not defined for this organisation', v_key
        using errcode = '42704';
    end if;

    v_actual := jsonb_typeof(p_attributes -> v_key);

    if v_type = 'number' and v_actual <> 'number' then
      raise exception 'attribute % must be a number, not %', v_key, v_actual
        using errcode = '22023';
    elsif v_type = 'boolean' and v_actual <> 'boolean' then
      raise exception 'attribute % must be a boolean, not %', v_key, v_actual
        using errcode = '22023';
    elsif v_type in ('text','date') and v_actual <> 'string' then
      raise exception 'attribute % must be a string, not %', v_key, v_actual
        using errcode = '22023';
    end if;

    -- A date must actually parse. Storing '2026-13-45' as a date attribute
    -- would defeat the point of declaring the type.
    if v_type = 'date' then
      begin
        perform (p_attributes ->> v_key)::date;
      exception when others then
        raise exception 'attribute % is not a valid date: %',
          v_key, p_attributes ->> v_key
          using errcode = '22023';
      end;
    end if;
  end loop;

  -- Every required key must be present.
  select string_agg(d.key, ', ') into v_missing
  from public.item_attribute_definitions d
  where d.org_id = p_org_id
    and d.is_required
    and not (p_attributes ? d.key);

  if v_missing is not null then
    raise exception 'required attributes are missing: %', v_missing
      using errcode = '22004';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- A9b — category exclusion from availability.
--
-- Spec 6.2: "Item categories may be excluded from cross-department
-- availability visibility, so controlled or restricted stock never appears in
-- a discovery directory. This is a deliberate exclusion, not something an
-- administrator must remember to apply."
--
-- items.category was plain text with no flag, so the exclusion could only ever
-- be something an administrator remembered — the exact thing that sentence
-- rules out. Making it a property of the CATEGORY is what makes it structural.
--
-- STATED LIMITATION: cross-department availability discovery is the
-- collaboration stage and does not exist yet, so nothing reads this flag
-- today. It is built now because the alternative is revisiting every item row
-- later, and because the spec frames the exclusion as structural rather than
-- procedural. This is the one place in this remediation that builds ahead of a
-- consumer, and the justification is the spec sentence, not preference.
-- ---------------------------------------------------------------------------

create table public.item_categories (
  id                          uuid primary key default gen_random_uuid(),
  org_id                      uuid not null references public.organisations(id) on delete restrict,
  name                        text not null check (length(trim(name)) > 0),
  excluded_from_availability  boolean not null default false,
  created_at                  timestamptz not null default now(),
  unique (org_id, name)
);

comment on table public.item_categories is
  'Steward — created by Dr Ziyaad Moolla. Availability exclusion is a property of the category, so restricted stock cannot be exposed by forgetting to flag an item.';

alter table public.item_categories enable row level security;
alter table public.item_categories force row level security;

create policy item_categories_select on public.item_categories
  for select using (org_id = steward_private.current_org_id());

grant select on public.item_categories to authenticated;

alter table public.items
  add column category_id uuid references public.item_categories(id) on delete restrict;

comment on column public.items.category is
  'Superseded by category_id. Retained for one release so existing rows keep working; drop once nothing reads it.';

create function public.create_item_category(
  p_name text,
  p_excluded_from_availability boolean default false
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

  insert into public.item_categories (id, org_id, name, excluded_from_availability)
  values (v_id, v_org_id, p_name, p_excluded_from_availability);

  perform steward_private.write_audit(
    'create_item_category', 'item_categories', v_id,
    null, jsonb_build_object('name', p_name,
                              'excluded_from_availability', p_excluded_from_availability)
  );

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- create_item and update_item, now attribute-aware.
--
-- The new parameters are appended with defaults so every existing caller keeps
-- working unchanged: an item with no attributes and no category behaves
-- exactly as before.
-- ---------------------------------------------------------------------------

create or replace function public.create_item(
  p_code text,
  p_name text,
  p_description text,
  p_category text,
  p_base_unit_id uuid,
  p_tracking_mode public.tracking_mode,
  p_attributes jsonb default '{}'::jsonb,
  p_category_id uuid default null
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

  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_base_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'base unit not found in this organisation' using errcode = '42704';
  end if;

  if p_category_id is not null and not exists (
    select 1 from public.item_categories c
    where c.id = p_category_id and c.org_id = v_org_id
  ) then
    raise exception 'category not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission('manage_item_catalogue', null) then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  perform steward_private.validate_item_attributes(v_org_id, p_attributes);

  insert into public.items
    (id, org_id, code, name, description, category, base_unit_id, tracking_mode,
     attributes, category_id)
  values
    (v_id, v_org_id, p_code, p_name, p_description, p_category, p_base_unit_id,
     p_tracking_mode, p_attributes, p_category_id);

  perform steward_private.write_audit(
    'create_item', 'items', v_id,
    null, jsonb_build_object('code', p_code, 'name', p_name,
                              'tracking_mode', p_tracking_mode,
                              'attributes', p_attributes)
  );

  return v_id;
end;
$$;

create or replace function public.update_item(
  p_item_id uuid,
  p_name text,
  p_description text,
  p_category text,
  p_tracking_mode public.tracking_mode,
  p_attributes jsonb default null,
  p_category_id uuid default null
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
  v_attrs  jsonb;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select to_jsonb(i) into v_before
  from public.items i
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_before is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission('manage_item_catalogue', null) then
    raise exception 'not permitted: manage_item_catalogue is required'
      using errcode = '42501';
  end if;

  -- Null means "leave the attributes alone", which is different from '{}'
  -- meaning "clear them". Conflating the two would silently wipe attributes on
  -- every ordinary rename.
  v_attrs := coalesce(p_attributes, (v_before ->> 'attributes')::jsonb);
  perform steward_private.validate_item_attributes(v_org_id, v_attrs);

  if p_category_id is not null and not exists (
    select 1 from public.item_categories c
    where c.id = p_category_id and c.org_id = v_org_id
  ) then
    raise exception 'category not found in this organisation' using errcode = '42704';
  end if;

  update public.items
  set name          = p_name,
      description   = p_description,
      category      = p_category,
      tracking_mode = p_tracking_mode,
      attributes    = v_attrs,
      category_id   = coalesce(p_category_id, category_id)
  where id = p_item_id and org_id = v_org_id;

  perform steward_private.write_audit(
    'update_item', 'items', p_item_id,
    v_before,
    (select to_jsonb(i) from public.items i where i.id = p_item_id)
  );
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- Old signatures superseded, dropped so there is exactly one of each.
drop function if exists public.create_item(
  text, text, text, text, uuid, public.tracking_mode);
drop function if exists public.update_item(
  uuid, text, text, text, public.tracking_mode);

grant execute on function public.create_item(
  text, text, text, text, uuid, public.tracking_mode, jsonb, uuid) to authenticated;
grant execute on function public.update_item(
  uuid, text, text, text, public.tracking_mode, jsonb, uuid) to authenticated;
grant execute on function public.define_item_attribute(text, text, text, boolean)
  to authenticated;
grant execute on function public.create_item_category(text, boolean) to authenticated;
grant execute on function steward_private.validate_item_attributes(uuid, jsonb)
  to authenticated;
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
grant execute on function public.deactivate_item(uuid)                 to authenticated;
grant execute on function public.create_batch(uuid, text, date, date)  to authenticated;
grant execute on function public.create_serial(uuid, text, uuid)       to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;

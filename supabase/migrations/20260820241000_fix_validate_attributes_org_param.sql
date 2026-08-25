-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- steward_private.validate_item_attributes took the organisation as a
-- parameter, which the structural gate correctly refused.
--
-- The gate offers two ways out: argue a documented exception, or remove the
-- parameter. The exception was arguable — the function only ever reads
-- attribute DEFINITIONS, and its callers derive the organisation before
-- calling it — but the argument would have been weaker than the alternative,
-- and the rule exists because weak arguments accumulate.
--
-- So the parameter goes. current_org_id() is stable and already consulted by
-- the caller in the same statement, so deriving it again costs nothing
-- measurable and removes an exception from a list that should stay as short as
-- it can be. An exemption granted because removing it was slightly
-- inconvenient is how a control decays.

drop function if exists steward_private.validate_item_attributes(uuid, jsonb);

create function steward_private.validate_item_attributes(p_attributes jsonb)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id  uuid;
  v_key     text;
  v_type    text;
  v_actual  text;
  v_missing text;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  for v_key in select jsonb_object_keys(p_attributes) loop
    select d.value_type into v_type
    from public.item_attribute_definitions d
    where d.org_id = v_org_id and d.key = v_key;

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

  select string_agg(d.key, ', ') into v_missing
  from public.item_attribute_definitions d
  where d.org_id = v_org_id
    and d.is_required
    and not (p_attributes ? d.key);

  if v_missing is not null then
    raise exception 'required attributes are missing: %', v_missing
      using errcode = '22004';
  end if;
end;
$$;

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

  perform steward_private.validate_item_attributes(p_attributes);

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

  v_attrs := coalesce(p_attributes, (v_before ->> 'attributes')::jsonb);
  perform steward_private.validate_item_attributes(v_attrs);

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

-- validate_item_attributes is internal: the item functions call it, and no
-- client has a reason to. Deliberately NOT granted to authenticated.

grant execute on function public.create_item(
  text, text, text, text, uuid, public.tracking_mode, jsonb, uuid) to authenticated;
grant execute on function public.update_item(
  uuid, text, text, text, public.tracking_mode, jsonb, uuid) to authenticated;
grant execute on function public.define_item_attribute(text, text, text, boolean)
  to authenticated;
grant execute on function public.create_item_category(text, boolean) to authenticated;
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

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Inventory core, Task 1: units of measure.
--
-- Design spec 6.3. Conversion factors are versioned rather than edited in
-- place, so a movement recorded before a factor changes still resolves
-- against the factor that was in effect when it happened (design spec 6.3:
-- "historic movements always resolve correctly"). set_unit_conversion never
-- updates an existing row; it inserts a new one dated from effective_from.

create table public.units_of_measure (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete restrict,
  code        text not null check (length(trim(code)) > 0),
  name        text not null check (length(trim(name)) > 0),
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (org_id, code)
);

comment on table public.units_of_measure is
  'Steward — created by Dr Ziyaad Moolla. Organisation-scoped unit catalogue.';

alter table public.units_of_measure enable row level security;
alter table public.units_of_measure force row level security;

create table public.unit_conversions (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organisations(id) on delete restrict,
  from_unit_id    uuid not null references public.units_of_measure(id) on delete restrict,
  to_unit_id      uuid not null references public.units_of_measure(id) on delete restrict,
  factor          numeric not null check (factor > 0),
  effective_from  timestamptz not null default now(),
  created_by      uuid,
  created_at      timestamptz not null default now(),
  check (from_unit_id <> to_unit_id)
);

comment on table public.unit_conversions is
  'Steward — created by Dr Ziyaad Moolla. Versioned; never updated in place.';

create index unit_conversions_lookup_idx
  on public.unit_conversions (org_id, from_unit_id, to_unit_id, effective_from desc);

alter table public.unit_conversions enable row level security;
alter table public.unit_conversions force row level security;

-- ---------------------------------------------------------------------------
-- RLS policies. Client-visible SELECT only; every write goes through the
-- security definer functions below, exactly as for every other core table.
-- ---------------------------------------------------------------------------

create policy units_of_measure_select on public.units_of_measure
  for select
  using (org_id = steward_private.current_org_id());

create policy unit_conversions_select on public.unit_conversions
  for select
  using (org_id = steward_private.current_org_id());

-- ---------------------------------------------------------------------------
-- Functions.
-- ---------------------------------------------------------------------------

create function public.create_unit_of_measure(
  p_code text,
  p_name text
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

  insert into public.units_of_measure (id, org_id, code, name)
  values (v_id, v_org_id, p_code, p_name);

  perform steward_private.write_audit(
    'create_unit_of_measure', 'units_of_measure', v_id,
    null, jsonb_build_object('code', p_code, 'name', p_name)
  );

  return v_id;
end;
$$;

-- Resolves both endpoints before evaluating anything else, per the standing
-- rule from the cross-tenant fix (see 2026-08-18): a permission check that
-- takes a resource identifier must validate the resource before it trusts
-- the grant. Here that means confirming both units are ours before a
-- conversion between them is recorded.
create function public.set_unit_conversion(
  p_from_unit_id uuid,
  p_to_unit_id uuid,
  p_factor numeric,
  p_effective_from timestamptz default now()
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

  if p_from_unit_id = p_to_unit_id then
    raise exception 'a conversion cannot reference the same unit on both sides (self)'
      using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_from_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'from_unit not found in this organisation' using errcode = '42704';
  end if;

  if not exists (
    select 1 from public.units_of_measure u
    where u.id = p_to_unit_id and u.org_id = v_org_id
  ) then
    raise exception 'to_unit not found in this organisation' using errcode = '42704';
  end if;

  insert into public.unit_conversions
    (id, org_id, from_unit_id, to_unit_id, factor, effective_from, created_by)
  values
    (v_id, v_org_id, p_from_unit_id, p_to_unit_id, p_factor, p_effective_from,
     (select auth.uid()));

  perform steward_private.write_audit(
    'set_unit_conversion', 'unit_conversions', v_id,
    null, jsonb_build_object('from_unit_id', p_from_unit_id, 'to_unit_id', p_to_unit_id,
                              'factor', p_factor, 'effective_from', p_effective_from)
  );

  return v_id;
end;
$$;

-- Identity short-circuits before any organisation check, so converting a
-- unit to itself works even for a unit belonging to another organisation —
-- the query never touches units_of_measure in that case, and RLS on
-- unit_conversions would hide a foreign row from the lookup anyway.
create function public.convert_quantity(
  p_from_unit_id uuid,
  p_to_unit_id uuid,
  p_quantity numeric,
  p_as_of timestamptz default now()
)
returns numeric
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_factor numeric;
begin
  if p_from_unit_id = p_to_unit_id then
    return p_quantity;
  end if;

  select uc.factor into v_factor
  from public.unit_conversions uc
  where uc.from_unit_id = p_from_unit_id
    and uc.to_unit_id = p_to_unit_id
    and uc.org_id = steward_private.current_org_id()
    and uc.effective_from <= p_as_of
  order by uc.effective_from desc
  limit 1;

  if v_factor is null then
    raise exception 'no conversion defined from % to % as of %',
      p_from_unit_id, p_to_unit_id, p_as_of
      using errcode = '42704';
  end if;

  return p_quantity * v_factor;
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.create_unit_of_measure(text, text)             to authenticated;
grant execute on function public.set_unit_conversion(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.convert_quantity(uuid, uuid, numeric, timestamptz)
  to authenticated;

-- Every existing security definer function's grant must be reasserted after
-- the blanket revoke above, exactly as every prior migration in this repo
-- does — the revoke is unconditional across the whole schema.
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
grant execute on function public.assign_role(uuid, uuid, uuid)                        to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer)           to authenticated;

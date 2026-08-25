-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 1: foundations.
--
-- Plan: docs/superpowers/plans/2026-08-20-inventory-core-spec-gap-remediation.md
-- Findings addressed here: A6 (reason codes), A3 part 1 (backdating window
-- configuration), A9c (discrete units and declared scale), A5 part 1 (site
-- timezone helper).
--
-- Nothing in this migration changes movement behaviour. It builds what phase 2
-- reads.

-- ---------------------------------------------------------------------------
-- A6 — Reason codes.
--
-- Spec 8.5: "Configurable per department, with a small set of system reason
-- types underneath that reporting relies on. A department may use its own
-- vocabulary while 'issued for use' versus 'discarded' versus 'returned'
-- stays consistent for reconciliation across the organisation."
--
-- reason_code was free text. Every reconciliation query in spec 8.4 depends on
-- a system-type mapping that did not exist.
-- ---------------------------------------------------------------------------

create type public.system_reason_type as enum (
  'received',
  'issued_for_use',
  'discarded',
  'returned',
  'transferred',
  'adjusted',
  'reversed'
);

create table public.reason_codes (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete restrict,
  code         text not null check (length(trim(code)) > 0),
  label        text not null check (length(trim(label)) > 0),
  system_type  public.system_reason_type not null,
  -- Null means organisation-wide. A non-null location scopes the code to a
  -- department, which is what "configurable per department" means.
  location_id  uuid references public.locations(id) on delete restrict,
  is_system    boolean not null default false,
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  unique (org_id, code)
);

comment on table public.reason_codes is
  'Steward — created by Dr Ziyaad Moolla. Department vocabulary over a fixed system-type mapping that reporting joins on.';

create index reason_codes_org_active_idx on public.reason_codes (org_id) where is_active;

alter table public.reason_codes enable row level security;
alter table public.reason_codes force row level security;

create policy reason_codes_select on public.reason_codes
  for select
  using (org_id = steward_private.current_org_id());

grant select on public.reason_codes to authenticated;

-- System codes are structural, not editorial. Reporting joins on system_type,
-- so an administrator repointing 'used' from issued_for_use to discarded would
-- silently invalidate every reconciliation in spec 8.4 — with no error, and no
-- visible symptom until an audit disagrees with the shelf.
--
-- By trigger rather than by grant, for the reason everything else in this repo
-- is: the table owner keeps full rights regardless of what is revoked.
create function steward_private.protect_system_reason_codes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if old.is_system then
      raise exception
        'reason code % is a system reason code and cannot be deleted; deactivate it instead',
        old.code
        using errcode = '42501';
    end if;
    return old;
  end if;

  if old.is_system and new.system_type is distinct from old.system_type then
    raise exception
      'reason code % is a system reason code: its system_type is fixed because reporting joins on it',
      old.code
      using errcode = '42501';
  end if;

  if old.is_system and new.is_system = false then
    raise exception 'a system reason code cannot be demoted to a custom one'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

create trigger reason_codes_protect_system_update
  before update on public.reason_codes
  for each row execute function steward_private.protect_system_reason_codes();

create trigger reason_codes_protect_system_delete
  before delete on public.reason_codes
  for each row execute function steward_private.protect_system_reason_codes();

-- Seeded on organisation creation, because an organisation whose first
-- movement fails validation is not usable, and there is no onboarding step
-- between the two.
--
-- The chosen codes deliberately include every code the existing test suite
-- already uses (purchase, used, initial). Introducing validation that broke
-- tests written before it would say nothing about the validation and
-- everything about the sequencing.
create function steward_private.seed_reason_codes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.reason_codes (org_id, code, label, system_type, is_system)
  values
    (new.id, 'purchase',   'Purchased',              'received',       true),
    (new.id, 'initial',    'Opening stock',          'received',       true),
    (new.id, 'donation',   'Donated',                'received',       true),
    (new.id, 'used',       'Used',                   'issued_for_use', true),
    (new.id, 'discarded',  'Discarded',              'discarded',      true),
    (new.id, 'expired',    'Expired',                'discarded',      true),
    (new.id, 'damaged',    'Damaged',                'discarded',      true),
    (new.id, 'returned',   'Returned',               'returned',       true),
    (new.id, 'transfer',   'Transferred',            'transferred',    true),
    (new.id, 'adjustment', 'Stock adjustment',       'adjusted',       true),
    (new.id, 'correction', 'Correction of an error', 'reversed',       true);
  return new;
end;
$$;

create trigger organisations_seed_reason_codes
  after insert on public.organisations
  for each row execute function steward_private.seed_reason_codes();

-- Backfill for organisations that already exist, so validation in phase 2 does
-- not break them.
insert into public.reason_codes (org_id, code, label, system_type, is_system)
select o.id, v.code, v.label, v.system_type, true
from public.organisations o
cross join (values
  ('purchase',   'Purchased',              'received'::public.system_reason_type),
  ('initial',    'Opening stock',          'received'),
  ('donation',   'Donated',                'received'),
  ('used',       'Used',                   'issued_for_use'),
  ('discarded',  'Discarded',              'discarded'),
  ('expired',    'Expired',                'discarded'),
  ('damaged',    'Damaged',                'discarded'),
  ('returned',   'Returned',               'returned'),
  ('transfer',   'Transferred',            'transferred'),
  ('adjustment', 'Stock adjustment',       'adjusted'),
  ('correction', 'Correction of an error', 'reversed')
) as v(code, label, system_type)
on conflict (org_id, code) do nothing;

create function public.create_reason_code(
  p_code text,
  p_label text,
  p_system_type public.system_reason_type,
  p_location_id uuid default null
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

  if not steward_private.has_permission('configure_departments', p_location_id) then
    raise exception 'not permitted: configure_departments is required'
      using errcode = '42501';
  end if;

  -- Validate the resource before trusting the grant.
  if p_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  insert into public.reason_codes (id, org_id, code, label, system_type, location_id, is_system)
  values (v_id, v_org_id, p_code, p_label, p_system_type, p_location_id, false);

  perform steward_private.write_audit(
    'create_reason_code', 'reason_codes', v_id,
    null, jsonb_build_object('code', p_code, 'system_type', p_system_type)
  );

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- A3 part 1 — the backdating window.
--
-- Spec 6.6: "A configurable maximum backdating window applies, defaulting to
-- something short; recording anything beyond it requires a specific permission
-- and is flagged."
--
-- 72 hours, and the number is a judgement the spec leaves open. 24 hours fails
-- an ordinary case: stock received on a Friday afternoon and entered on Monday
-- morning is routine, not suspicious, and a default that flags it teaches
-- staff to read the flag as noise — which destroys the control it exists to
-- provide. 72 hours covers a weekend and stays short.
-- ---------------------------------------------------------------------------

alter table public.organisations
  add column backdating_window interval not null default '72 hours';

comment on column public.organisations.backdating_window is
  'Maximum age of occurred_at before backdate_movement is required and the movement is flagged. Default 72 hours covers a weekend; see 20260820190000.';

-- ---------------------------------------------------------------------------
-- A9c — discrete units and declared scale.
--
-- Spec 6.3: "An item whose base unit is a discrete count rejects any
-- conversion producing a non-integer result — a factor that yields half a vial
-- is a data error, not a quantity. Rounding behaviour is defined explicitly
-- rather than inherited from the database."
-- ---------------------------------------------------------------------------

alter table public.units_of_measure
  add column is_discrete boolean not null default false;

comment on column public.units_of_measure.is_discrete is
  'A unit that cannot be subdivided — vials, boxes, instruments. Conversions landing on a fraction of one are rejected as data errors.';

-- The declared scale. numeric with no precision accepts anything, which is
-- what "declared scale" is written in contrast to. Scale 6 carries micrograms
-- and millilitres; precision 20 leaves fourteen integer digits, far beyond the
-- ten-million-record design target.
--
-- The view must be dropped first: a view pins the type of every column it
-- reads, and movement_effects selects quantity. Found by probing rather than
-- by reading — the error names views, not the append-only triggers a reader of
-- this repo would suspect.
drop view steward_private.movement_effects;

alter table public.stock_movements alter column quantity type numeric(20,6);
alter table public.stock_holdings  alter column quantity type numeric(20,6);
alter table public.unit_conversions alter column factor   type numeric(20,6);

-- Recreated verbatim.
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

-- Dropped, not replaced. `create or replace` with an extra parameter defines a
-- SECOND function rather than replacing the first, leaving two overloads where
-- a two-argument call silently resolves to the old one and never sets
-- is_discrete. Dropping first makes the new signature the only signature.
drop function if exists public.create_unit_of_measure(text, text);

create function public.create_unit_of_measure(
  p_code text,
  p_name text,
  p_is_discrete boolean default false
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

  insert into public.units_of_measure (id, org_id, code, name, is_discrete)
  values (v_id, v_org_id, p_code, p_name, p_is_discrete);

  perform steward_private.write_audit(
    'create_unit_of_measure', 'units_of_measure', v_id,
    null, jsonb_build_object('code', p_code, 'name', p_name,
                              'is_discrete', p_is_discrete)
  );

  return v_id;
end;
$$;

create or replace function public.convert_quantity(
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
  v_factor      numeric;
  v_result      numeric;
  v_to_discrete boolean;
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

  -- Rounded explicitly to the declared scale rather than inheriting whatever
  -- numeric multiplication happens to produce.
  v_result := round(p_quantity * v_factor, 6);

  select u.is_discrete into v_to_discrete
  from public.units_of_measure u
  where u.id = p_to_unit_id and u.org_id = steward_private.current_org_id();

  if coalesce(v_to_discrete, false) and v_result <> trunc(v_result) then
    raise exception
      'conversion yields %, which is not a whole number of a discrete unit — this is a data error, not a quantity',
      v_result
      using errcode = '22023';
  end if;

  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- A5 part 1 — the site timezone.
--
-- Spec 8.1: expiry "is evaluated against the current date in the site's
-- timezone … Without that, a site in South Africa running against a database
-- in Ireland would find stock issuable or blocked inconsistently around
-- midnight."
--
-- Total rather than partial: the in_transit location is a root with no site
-- ancestor, and a function that raised there would make every transfer
-- dependent on a path that has nothing to do with expiry. Expiry is never
-- evaluated against in_transit (only 'issue' is checked, and an issue leaves
-- from a real location), so the fallback is unreachable in that path and
-- exists to keep the function honest for every other caller.
-- ---------------------------------------------------------------------------

create function steward_private.site_timezone(p_location_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select s.timezone
     from public.locations s
     join public.locations l on l.id = p_location_id
     where s.path operator(public.@>) l.path
       and s.kind = 'site'
       and s.org_id = l.org_id
     limit 1),
    'UTC');
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.create_reason_code(text, text, public.system_reason_type, uuid)
  to authenticated;
grant execute on function steward_private.site_timezone(uuid) to authenticated;
grant execute on function public.create_unit_of_measure(text, text, boolean) to authenticated;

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

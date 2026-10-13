-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Task 6 Phase 1: one system in-transit location per organisation.
--
-- Spec 6.7: in-transit stock needs somewhere to be, so there is one
-- in_transit location per organisation, system-owned and not
-- user-manageable. Phase 0 (20261013100000) made it impossible for a client to
-- create one and refused every client movement touching one; this migration
-- supplies the one the system owns.
--
-- EXACTLY ONE, STRUCTURALLY. A partial unique index rather than a check in a
-- function body: a constraint makes a second one impossible, however the row
-- is reached.
--
-- CREATED WITH THE ORGANISATION, BY TRIGGER. There is no create_organisation
-- function; organisations are inserted directly (by the platform owner, and by
-- every test). A trigger is the only place that covers every path, the same
-- reasoning as organisations_seed_reason_codes. Existing organisations are
-- backfilled below.
--
-- EXCLUDED FROM ROLLUPS BY CONSTRUCTION. It is a root (root_kinds_have_no_parent)
-- under no site, so no site or department subtree can contain it.
-- ---------------------------------------------------------------------------

create unique index locations_one_in_transit_per_org
  on public.locations (org_id)
  where kind = 'in_transit';

comment on index public.locations_one_in_transit_per_org is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: exactly one system in-transit '
  'location per organisation. A constraint rather than a function check, so a second '
  'one is impossible however the row is reached (Task 6 Phase 1).';

create function steward_private.create_in_transit_location()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid := gen_random_uuid();
begin
  insert into public.locations (id, org_id, parent_id, kind, name, path)
  values (v_id, new.id, null, 'in_transit', 'In transit',
          steward_private.uuid_to_label(v_id)::public.ltree);
  return new;
end;
$$;

comment on function steward_private.create_in_transit_location() is
  'Steward — created by Dr Ziyaad Moolla. Trigger on organisations: gives every new '
  'organisation its one system in-transit location (spec 6.7). A trigger because '
  'organisations are inserted directly, with no create_organisation function to hook. '
  'Clients cannot create in-transit locations at all (create_location refuses them since '
  '20261013100000), which the in-transit permission rule depends on.';

create trigger organisations_create_in_transit_location
  after insert on public.organisations
  for each row execute function steward_private.create_in_transit_location();

-- Backfill for organisations that already exist. One fresh id per row: the
-- lateral subquery is re-evaluated for each organisation.
insert into public.locations (id, org_id, parent_id, kind, name, path)
select g.id, o.id, null, 'in_transit', 'In transit',
       steward_private.uuid_to_label(g.id)::public.ltree
from public.organisations o
cross join lateral (select gen_random_uuid() as id, o.id as for_org) g
where not exists (
  select 1 from public.locations l
  where l.org_id = o.id and l.kind = 'in_transit'
);

-- Standing rule since 20260907130000.
revoke execute on function steward_private.create_in_transit_location() from public, anon;

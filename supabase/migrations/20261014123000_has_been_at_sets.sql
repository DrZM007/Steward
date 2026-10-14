-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- What has been at a location, kept as it happens (axis E remedy R4; plan
-- docs/superpowers/plans/2026-10-14-axis-e-remedies.md, approved 2026-10-14
-- with option (b), the maintained set).
--
-- THE COST. A member without organisation-wide reach sees the batches and
-- serials some movement has brought to a location they can see (Task 8 A4, the
-- author's rule). visible_batch_ids() and visible_serial_ids() worked that out by
-- walking every movement ever made into those locations: 187 ms for a busy
-- department at 278,520 movements, paid by every client read of batches or
-- serials, growing with the department's history (an estimated 3.5 s at 10M;
-- docs/superpowers/plans/2026-10-14-axis-e-volume.md section 8).
--
-- THE CHANGE. steward_private.batch_locations and serial_locations hold
-- (organisation, location, batch or serial), primary key in that order, with
-- composite tenant keys, forced RLS and no client grants. A trigger after
-- insert on the ledger, for any movement bringing a batch or serial to a
-- location, records it (on conflict do nothing): a trigger rather than a step in
-- record_movement_impl, so the set holds on every path that writes the ledger.
-- Backfilled from the ledger. The two helpers read the set, a lookup the size of
-- the answer; the rule is unchanged. Helper bodies generated around the live
-- definitions; comments extended from the live ones.
-- ---------------------------------------------------------------------------

create table steward_private.batch_locations (
  org_id uuid not null,
  location_id uuid not null,
  batch_id uuid not null,
  first_arrived_at timestamptz not null default now(),
  constraint batch_locations_pkey primary key (org_id, location_id, batch_id),
  constraint batch_locations_org_fkey foreign key (org_id)
    references public.organisations (id) on delete restrict,
  constraint batch_locations_location_fkey foreign key (org_id, location_id)
    references public.locations (org_id, id) on delete restrict,
  constraint batch_locations_batch_fkey foreign key (org_id, batch_id)
    references public.batches (org_id, id) on delete restrict
);

alter table steward_private.batch_locations enable row level security;
alter table steward_private.batch_locations force row level security;
revoke all on steward_private.batch_locations from public, anon, authenticated;

comment on table steward_private.batch_locations is
  'Steward — created by Dr Ziyaad Moolla. Every location a batch has ever been brought to, kept as it happens by the trigger steward_private.record_has_been_at on the ledger (axis E remedy R4, 20261014123000). It answers Task 8 A4''s rule (a member without organisation-wide reach sees the batchs some movement has brought to a location they can see) without walking the ledger. Internal: no client role may read or write it, and no policy is needed because no client can reach it.';

create table steward_private.serial_locations (
  org_id uuid not null,
  location_id uuid not null,
  serial_id uuid not null,
  first_arrived_at timestamptz not null default now(),
  constraint serial_locations_pkey primary key (org_id, location_id, serial_id),
  constraint serial_locations_org_fkey foreign key (org_id)
    references public.organisations (id) on delete restrict,
  constraint serial_locations_location_fkey foreign key (org_id, location_id)
    references public.locations (org_id, id) on delete restrict,
  constraint serial_locations_serial_fkey foreign key (org_id, serial_id)
    references public.serials (org_id, id) on delete restrict
);

alter table steward_private.serial_locations enable row level security;
alter table steward_private.serial_locations force row level security;
revoke all on steward_private.serial_locations from public, anon, authenticated;

comment on table steward_private.serial_locations is
  'Steward — created by Dr Ziyaad Moolla. Every location a serial has ever been brought to, kept as it happens by the trigger steward_private.record_has_been_at on the ledger (axis E remedy R4, 20261014123000). It answers Task 8 A4''s rule (a member without organisation-wide reach sees the serials some movement has brought to a location they can see) without walking the ledger. Internal: no client role may read or write it, and no policy is needed because no client can reach it.';

create function steward_private.record_has_been_at()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if new.batch_id is not null then
    insert into steward_private.batch_locations (org_id, location_id, batch_id, first_arrived_at)
    values (new.org_id, new.to_location_id, new.batch_id, new.recorded_at)
    on conflict do nothing;
  end if;
  if new.serial_id is not null then
    insert into steward_private.serial_locations (org_id, location_id, serial_id, first_arrived_at)
    values (new.org_id, new.to_location_id, new.serial_id, new.recorded_at)
    on conflict do nothing;
  end if;
  return null;
end;
$function$;

comment on function steward_private.record_has_been_at() is
  'Steward — created by Dr Ziyaad Moolla. Trigger after insert on public.stock_movements, for a movement bringing a batch or serial to a location: records that it has been there, in steward_private.batch_locations or serial_locations (axis E remedy R4, 20261014123000). A trigger rather than a step in record_movement_impl, so the kept set holds on every path that writes the ledger, the owner''s included. Not callable by any client role.';

revoke execute on function steward_private.record_has_been_at() from public, anon, authenticated;

create trigger stock_movements_record_has_been_at
  after insert on public.stock_movements
  for each row
  when (new.to_location_id is not null and (new.batch_id is not null or new.serial_id is not null))
  execute function steward_private.record_has_been_at();

-- Backfill from the ledger, which is append-only, so this is the whole history.
insert into steward_private.batch_locations (org_id, location_id, batch_id, first_arrived_at)
select org_id, to_location_id, batch_id, min(recorded_at)
from public.stock_movements
where to_location_id is not null and batch_id is not null
group by 1, 2, 3;

insert into steward_private.serial_locations (org_id, location_id, serial_id, first_arrived_at)
select org_id, to_location_id, serial_id, min(recorded_at)
from public.stock_movements
where to_location_id is not null and serial_id is not null
group by 1, 2, 3;

CREATE OR REPLACE FUNCTION steward_private.visible_batch_ids()
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Kept as it happens, not derived (axis E remedy R4, 20261014123000): a
  -- member without organisation-wide reach sees the batchs some movement has
  -- brought to a location they can see, read from
  -- steward_private.batch_locations rather than by walking every movement
  -- into those locations (187 ms for a busy department at 278,520 movements).
  select case
    when (select steward_private.detail_org_wide()) then (
      select coalesce(array_agg(b.id), '{}')
      from public.batches b
      where b.org_id = (select steward_private.current_org_id()))
    else (
      select coalesce(array_agg(distinct k.batch_id), '{}')
      from steward_private.batch_locations k
      where k.org_id = (select steward_private.current_org_id())
        and k.location_id = any ((select steward_private.visible_location_ids())::uuid[]))
  end;
$function$;

comment on function steward_private.visible_batch_ids() is
  'Steward — created by Dr Ziyaad Moolla. The batches the caller may see (Task 8 A4, the author chose to restrict them): all of the organisation''s for an organisation-wide detail holder, otherwise those some movement has brought to a location the caller can see. Read once per query by the RLS policy on batches; executable by authenticated, no parameter. Since 20261014120000 (axis E remedy R1) its helper calls are scalar subqueries, evaluated once per query rather than once per row. Since 20261014123000 (axis E remedy R4) a scoped member''s batchs are read from steward_private.batch_locations, kept by a trigger on the ledger, instead of walking every movement into the member''s locations.';

CREATE OR REPLACE FUNCTION steward_private.visible_serial_ids()
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Kept as it happens, not derived (axis E remedy R4, 20261014123000): a
  -- member without organisation-wide reach sees the serials some movement has
  -- brought to a location they can see, read from
  -- steward_private.serial_locations rather than by walking every movement
  -- into those locations (187 ms for a busy department at 278,520 movements).
  select case
    when (select steward_private.detail_org_wide()) then (
      select coalesce(array_agg(s.id), '{}')
      from public.serials s
      where s.org_id = (select steward_private.current_org_id()))
    else (
      select coalesce(array_agg(distinct k.serial_id), '{}')
      from steward_private.serial_locations k
      where k.org_id = (select steward_private.current_org_id())
        and k.location_id = any ((select steward_private.visible_location_ids())::uuid[]))
  end;
$function$;

comment on function steward_private.visible_serial_ids() is
  'Steward — created by Dr Ziyaad Moolla. The serials the caller may see (Task 8 A4): all of the organisation''s for an organisation-wide detail holder, otherwise those some movement has brought to a location the caller can see. Read once per query by the RLS policy on serials; executable by authenticated, no parameter. Since 20261014120000 (axis E remedy R1) its helper calls are scalar subqueries, evaluated once per query rather than once per row. Since 20261014123000 (axis E remedy R4) a scoped member''s serials are read from steward_private.serial_locations, kept by a trigger on the ledger, instead of walking every movement into the member''s locations.';

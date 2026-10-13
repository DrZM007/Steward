-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- SECURITY. The in-transit location has no children, and a transfer endpoint
-- with no site needs transfer_between_sites unless it is the in-transit
-- location itself.
--
-- THE DEFECT, found by Task 8's permission review on 2026-10-13 and
-- reproduced in a rolled-back transaction. resolve_required_permission read a
-- missing site as "this leg touches the in-transit location" and asked only
-- for transfer_within_site. Task 6 Phase 0 (20261013100000) stopped clients
-- creating in-transit locations, the kind it was written for, but
-- create_location still accepted the system in-transit location as a PARENT,
-- and a child of it has no site either (root_kinds_have_no_parent already
-- rules out every other siteless location). A member holding
-- manage_locations and transfer_within_site, without transfer_between_sites,
-- created a department under the in-transit location and moved stock from
-- Site 1 to it and on to Site 2 as two within-site transfers; Site 2 went
-- from 50 to 55. A direct Site 1 to Site 2 dispatch, the control, was
-- refused. The same rule trusted a category a client could manufacture, the
-- shape of the Task 6 finding.
--
-- THE FIX closes both halves:
--   1. a trigger refuses any location whose parent is an in-transit location,
--      on every path, the owner's included, so the shape cannot exist;
--   2. resolve_required_permission gives the within-site fallback only to an
--      endpoint that IS the organisation's in-transit location, and fails
--      closed to transfer_between_sites for any other endpoint without a
--      site, so the rule no longer trusts the category at all.
-- No child of an in-transit location existed when this was written.
-- resolve_required_permission is generated from the live definition with one
-- block replaced. Shipped alone (standing rule 10).
-- ---------------------------------------------------------------------------

create function steward_private.refuse_child_of_in_transit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.parent_id is not null and exists (
    select 1 from public.locations p
    where p.id = new.parent_id and p.kind = 'in_transit'
  ) then
    raise exception 'the in-transit location cannot have child locations'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

comment on function steward_private.refuse_child_of_in_transit() is
  'Steward — created by Dr Ziyaad Moolla. The in-transit location is system-owned and holds stock in motion between sites; nothing may sit beneath it. A child of it would have no site above it, and a location with no site was once read by the transfer rule as the in-transit location itself, which turned a cross-site transfer into two within-site ones (fixed in 20261013170000). A trigger rather than a check in create_location, so the shape is refused on every path, including the owner''s and any future reparenting.';

revoke execute on function steward_private.refuse_child_of_in_transit() from public, anon, authenticated;

create trigger locations_no_child_of_in_transit
  before insert or update of parent_id on public.locations
  for each row execute function steward_private.refuse_child_of_in_transit();

CREATE OR REPLACE FUNCTION steward_private.resolve_required_permission(p_movement_type movement_type, p_from_location_id uuid, p_to_location_id uuid)
 RETURNS permission_key
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_from_site uuid;
  v_to_site   uuid;
begin
  if p_movement_type in ('transfer_out', 'transfer_in') then
    v_from_site := steward_private.site_of(p_from_location_id);
    v_to_site   := steward_private.site_of(p_to_location_id);

    -- A missing site earns the within-site fallback only when that endpoint
    -- IS the organisation's in-transit location. Any other endpoint without
    -- a site fails closed (20261013170000): a missing site used to mean "in
    -- transit" whatever the location was, and a client-made child of the
    -- in-transit location turned one cross-site transfer into two within-site
    -- ones.
    if (v_from_site is null and not exists (
          select 1 from public.locations l
          where l.id = p_from_location_id
            and l.org_id = steward_private.current_org_id()
            and l.kind = 'in_transit'))
       or (v_to_site is null and not exists (
          select 1 from public.locations l
          where l.id = p_to_location_id
            and l.org_id = steward_private.current_org_id()
            and l.kind = 'in_transit')) then
      return 'transfer_between_sites';
    end if;

    if v_from_site is not null and v_to_site is not null
       and v_from_site <> v_to_site then
      return 'transfer_between_sites';
    end if;
    return 'transfer_within_site';
  end if;

  return case p_movement_type
    when 'receipt'    then 'receive_stock'
    when 'issue'      then 'issue_stock'
    when 'return'     then 'receive_stock'
    when 'disposal'   then 'adjust_stock'
    when 'adjustment' then 'adjust_stock'
    when 'reversal'   then 'adjust_stock'
  end::public.permission_key;
end;
$function$;

comment on function steward_private.resolve_required_permission(public.movement_type, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Decides which permission key gates a movement. IN-TRANSIT RULE: site_of returns null for the in_transit root, so a null on either side of a transfer means "undeterminable from this leg" and falls back to transfer_within_site — otherwise every transfer leg would read as cross-site, because one end is always in-transit. Do not "fix" that fallback; it is load-bearing. Pinned by "falls back to the intra-site key when one side is in-transit" in tests/inventory/movement-helpers.test.ts. Since 20261013170000 only an endpoint that IS the organisation''s in-transit location gets the within-site fallback; any other endpoint without a site needs transfer_between_sites, because a missing site no longer implies in transit.';

revoke execute on function steward_private.resolve_required_permission(public.movement_type, uuid, uuid) from public, anon;

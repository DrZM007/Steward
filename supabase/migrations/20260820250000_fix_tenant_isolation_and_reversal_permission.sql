-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- SECURITY. Shipped alone, deliberately.
--
-- The previous review's confirmed breach fix went out as one file among
-- fourteen in a 6,534-line diff, which is how a security fix gets waved
-- through. This migration contains nothing but security fixes.
--
-- Two findings from the 2026-08-20 four-axis review, both confirmed by
-- reproduction against steward-dev:
--
--   HIGH   site_of / site_timezone leaked across tenants
--   MEDIUM reverse_movement made adjust_stock a universal undo

-- ---------------------------------------------------------------------------
-- HIGH — cross-tenant leak in site_of and site_timezone.
--
-- Both are security definer, granted to authenticated, and their only
-- organisation predicate was:
--
--     and s.org_id = l.org_id
--
-- which compares the LOCATION's organisation against ITSELF. That is a
-- tautology, not a scope. Neither function consulted current_org_id() at all.
--
-- Confirmed live, before this fix: a caller belonging to NO organisation
-- (current_org_id() returns null) called site_timezone on a victim tenant's
-- department and received 'Asia/Tokyo', and called site_of on the same id and
-- received the victim's parent SITE id — converting a location reference they
-- held into one they did not. RLS correctly returned zero rows for the same
-- location on a direct select; the definer function handed it over anyway,
-- because a definer function bypasses RLS and its own checks are the only
-- gate. That is the standing lesson of HANDOFF section 6c, and these two
-- functions had no checks.
--
-- WHY THIS WAS NOT CAUGHT, which matters more than the leak itself:
--
-- It was not missed. It was examined and WAIVED. The structural gate requires
-- a written argument for every exception, and the argument recorded for
-- site_timezone was:
--
--     "a foreign or absent location yields the 'UTC' fallback"
--
-- Absent, yes. Foreign, no — a foreign location yields the foreign site's
-- real timezone, because nothing in the function ever compared the location to
-- the caller. The waiver was believed rather than probed, and the gate then
-- reported success over ground it had been told not to look at.
--
-- A gate whose exemptions rest on unverified prose is weaker than one with no
-- exemptions, because the prose manufactures the appearance of scrutiny. Every
-- remaining waiver is being re-verified by probe rather than re-read; see the
-- companion change to tests/structural/invariants.test.ts.
-- ---------------------------------------------------------------------------

create or replace function steward_private.site_timezone(p_location_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_tz     text;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select s.timezone into v_tz
  from public.locations s
  join public.locations l on l.id = p_location_id
  where s.path operator(public.@>) l.path
    and s.kind = 'site'
    -- Both sides bound to the CALLER's organisation, not to each other.
    and l.org_id = v_org_id
    and s.org_id = v_org_id
  limit 1;

  -- The fallback's meaning narrows, and that narrowing is the point. It now
  -- means "a location in YOUR organisation with no site ancestor", which is
  -- only the in_transit root. A foreign location no longer falls back — it
  -- finds nothing and returns UTC without revealing anything, and a caller
  -- with no organisation is refused outright above.
  return coalesce(v_tz, 'UTC');
end;
$$;

create or replace function steward_private.site_of(p_location_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_site   uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select s.id into v_site
  from public.locations s
  join public.locations l on l.id = p_location_id
  where s.path operator(public.@>) l.path
    and s.kind = 'site'
    and l.org_id = v_org_id
    and s.org_id = v_org_id
  limit 1;

  -- Null still means "cannot be determined from this location", which
  -- record_movement already handles for the in_transit case. It now also
  -- covers "not yours", which is the correct answer to a question about
  -- someone else's tree.
  return v_site;
end;
$$;

comment on function steward_private.site_timezone(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Derives the caller organisation from auth.uid(); a foreign location resolves to nothing. Previously leaked foreign timezones — see 20260820250000.';

comment on function steward_private.site_of(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Derives the caller organisation from auth.uid(); a foreign location resolves to null. Previously pivoted a child location id to a foreign parent site id — see 20260820250000.';

-- Blast radius, checked rather than assumed: the only in-tree callers are
-- record_movement and select_batches_fefo, both of which validate their
-- locations against the caller's organisation BEFORE calling either function.
-- No legitimate caller needs the timezone of a location outside its own
-- organisation, so nothing is narrowed that was being used.

-- ---------------------------------------------------------------------------
-- MEDIUM — reverse_movement made adjust_stock a universal undo.
--
-- reverse_movement always emits movement_type 'reversal', which
-- resolve-permission maps to adjust_stock regardless of what is being undone.
--
-- Confirmed live: a user holding ONLY adjust_stock was refused when creating
-- a receipt ("receive_stock is required at the destination location") and then
-- successfully REVERSED a receipt created by someone else. Stock is therefore
-- removable by a user explicitly denied receive_stock, and the same argument
-- extends to issue_stock and the transfer keys.
--
-- The fix requires BOTH: adjust_stock, because reversing is an adjustment, AND
-- whatever the original movement required, because undoing an action should
-- not be easier than performing it.
--
-- Considered and rejected: dropping the adjust_stock requirement so that
-- "whoever may do X may undo X". Reversal after the fact is the stronger
-- action — it changes what the record says happened, which is precisely what
-- an auditor reads — so requiring both is the honest reading of spec 6.6's
-- "corrections reverse, never erase".
-- ---------------------------------------------------------------------------

create or replace function public.reverse_movement(
  p_movement_id uuid,
  p_reason text default 'correction'
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id   uuid;
  v_m        public.stock_movements;
  v_original public.permission_key;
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
    select 1 from public.stock_movements m
    where m.reverses_id = p_movement_id and m.org_id = v_org_id
  ) then
    raise exception 'movement has already been reversed' using errcode = '22023';
  end if;

  -- The permission the ORIGINAL movement required. record_movement will
  -- separately require adjust_stock for the 'reversal' it is about to write,
  -- so both are enforced.
  --
  -- Transfers are resolved by comparing the two sites, exactly as
  -- record_movement does, so reversing a cross-site transfer needs
  -- transfer_between_sites rather than the intra-site key.
  if v_m.movement_type in ('transfer_out', 'transfer_in') then
    if steward_private.site_of(v_m.from_location_id) is not null
       and steward_private.site_of(v_m.to_location_id) is not null
       and steward_private.site_of(v_m.from_location_id)
           <> steward_private.site_of(v_m.to_location_id) then
      v_original := 'transfer_between_sites';
    else
      v_original := 'transfer_within_site';
    end if;
  else
    v_original := case v_m.movement_type
      when 'receipt'    then 'receive_stock'
      when 'issue'      then 'issue_stock'
      when 'return'     then 'receive_stock'
      when 'disposal'   then 'adjust_stock'
      when 'adjustment' then 'adjust_stock'
      when 'reversal'   then 'adjust_stock'
    end::public.permission_key;
  end if;

  -- Checked at each location the original stock actually touched.
  if v_m.from_location_id is not null
     and not steward_private.has_permission(v_original, v_m.from_location_id) then
    raise exception
      'not permitted: reversing a % requires % at the source location',
      v_m.movement_type, v_original
      using errcode = '42501';
  end if;

  if v_m.to_location_id is not null
     and not steward_private.has_permission(v_original, v_m.to_location_id) then
    raise exception
      'not permitted: reversing a % requires % at the destination location',
      v_m.movement_type, v_original
      using errcode = '42501';
  end if;

  return public.record_movement(
    v_m.item_id,
    v_m.to_location_id,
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
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- NOTE ON THE GRANT BLOCK BELOW, corrected 2026-08-20.
--
-- Previous migrations re-granted every function in the schema here, on the
-- belief that the blanket revoke above destroyed all prior grants. Probed and
-- disproved: `revoke execute ... from public, anon` removes execute from
-- PUBLIC and anon only. It does NOT touch grants already held by
-- `authenticated`, so re-granting an unchanged function is a no-op.
--
-- What the revoke DOES remove is a newly created function's default execute,
-- which arrives via PUBLIC. So only functions created or re-signatured in this
-- migration need a grant. Both functions below are `create or replace` on
-- existing signatures and would not strictly need re-granting, but they are
-- listed explicitly because being wrong in the safe direction costs one line
-- each, and the earlier ceremony is being removed in a later phase rather than
-- here — this migration ships security only.
grant execute on function steward_private.site_timezone(uuid) to authenticated;
grant execute on function steward_private.site_of(uuid)       to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;

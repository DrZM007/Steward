-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- C4 (round-two review, W1) — anchor the discreteness rule to the item's base
-- unit. Plan: docs/superpowers/plans/2026-10-06-d8-c4-grant-gate-and-conversion-anchor.md
--
-- SPEC 6.3: "An item whose base unit is a discrete count rejects any
-- conversion producing a non-integer result." Every stored quantity is in the
-- base unit, so the rule is about the BASE, not about whichever unit a
-- conversion happens to target.
--
-- BEFORE: convert_quantity checked whether the TARGET unit was discrete. Units
-- and conversions are organisation-level, not item-level, so the function
-- could not know which side was any item's base. It therefore refused a
-- correct DISPLAY value: 3 vials (base, discrete) shown in packs of 2 is 1.5
-- packs, and if "pack" is marked discrete, 1.5 was refused although nothing
-- stored is fractional. Entry conversions were right only by coincidence,
-- because they target the base.
--
-- NOW: an optional p_item_id, appended LAST so every existing positional call
-- keeps its meaning.
--   - Supplied: the item must belong to the caller's organisation (42704
--     otherwise), checked before anything else, including the identity
--     shortcut. The rule then applies only when the target is that item's base
--     unit and the base is discrete.
--   - Absent: unchanged. The target-unit check stays, and its limitation is
--     stated in the function comment rather than pretended away.
--
-- WHY DROP, NOT CREATE OR REPLACE: a second overload with a defaulted
-- parameter would make every existing 3- and 4-argument call ambiguous
-- ("function is not unique"). No SQL function calls convert_quantity (checked
-- against the live catalogue, 2026-10-06), so the drop breaks nothing in the
-- database. The drop also drops the grants, so they are restated below.
--
-- UNCHANGED: every existing message and SQLSTATE, the explicit rounding to
-- scale 6, versioned factors resolved by p_as_of, organisation scoping through
-- current_org_id(), and search_path = ''.

drop function public.convert_quantity(uuid, uuid, numeric, timestamptz);

create function public.convert_quantity(
  p_from_unit_id uuid,
  p_to_unit_id uuid,
  p_quantity numeric,
  p_as_of timestamptz default now(),
  p_item_id uuid default null
)
returns numeric
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id        uuid;
  v_factor        numeric;
  v_result        numeric;
  v_base_unit_id  uuid;
  v_base_discrete boolean;
  v_check         boolean;
begin
  v_org_id := steward_private.current_org_id();

  -- Resource first: a named item must be the caller's. A caller in no
  -- organisation has v_org_id null, so no item matches and the call refuses.
  if p_item_id is not null then
    select i.base_unit_id, u.is_discrete
      into v_base_unit_id, v_base_discrete
    from public.items i
    join public.units_of_measure u on u.id = i.base_unit_id
    where i.id = p_item_id and i.org_id = v_org_id;

    if v_base_unit_id is null then
      raise exception 'item not found in this organisation' using errcode = '42704';
    end if;
  end if;

  if p_from_unit_id = p_to_unit_id then
    return p_quantity;
  end if;

  select uc.factor into v_factor
  from public.unit_conversions uc
  where uc.from_unit_id = p_from_unit_id
    and uc.to_unit_id = p_to_unit_id
    and uc.org_id = v_org_id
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

  if p_item_id is not null then
    -- Spec 6.3: the rule belongs to the item's base unit. A conversion OUT of
    -- the base is a display value and may be fractional.
    v_check := p_to_unit_id = v_base_unit_id and coalesce(v_base_discrete, false);
  else
    -- No item: the base is unknowable here, so the target is checked. This
    -- over-refuses fractional display values in a discrete alternate unit;
    -- pass p_item_id to avoid it.
    select coalesce(u.is_discrete, false) into v_check
    from public.units_of_measure u
    where u.id = p_to_unit_id and u.org_id = v_org_id;
  end if;

  if coalesce(v_check, false) and v_result <> trunc(v_result) then
    raise exception
      'conversion yields %, which is not a whole number of a discrete unit — this is a data error, not a quantity',
      v_result
      using errcode = '22023';
  end if;

  return v_result;
end;
$$;

comment on function public.convert_quantity(uuid, uuid, numeric, timestamptz, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Converts a quantity between units using the factor in force at p_as_of (factors are versioned, never edited), rounded to scale 6. Spec 6.3: an item whose base unit is discrete rejects a conversion INTO that base that would store a fraction. C4 (20261006090000): pass p_item_id and the rule is anchored to that item''s base unit, so display conversions out of the base may be fractional; the item must belong to the caller (42704). Without p_item_id the base is unknowable and the TARGET unit is checked instead, which over-refuses fractional display values in a discrete alternate unit.';

-- The drop removed the grants. PUBLIC gets EXECUTE on every new function by
-- default, so the revoke is not optional (20260907130000).
revoke execute on function public.convert_quantity(uuid, uuid, numeric, timestamptz, uuid) from public, anon;
grant execute on function public.convert_quantity(uuid, uuid, numeric, timestamptz, uuid) to authenticated;

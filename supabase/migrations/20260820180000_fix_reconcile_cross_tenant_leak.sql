-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- CROSS-TENANT DATA BREACH in steward_private.reconcile_holdings.
--
-- Found by review on 2026-08-20 and confirmed live against steward-dev the
-- same day. Shipped in 20260820170000_movement_ledger.sql hours earlier.
--
-- The function took the organisation as a parameter, filtered on it, and did
-- nothing else — no comparison against the caller's organisation, no
-- permission check — while being `security definer` (so it bypasses RLS) and
-- granted to `authenticated`.
--
-- Proof of the live exploit: a user in organisation A, holding an EMPTY
-- permission set, called reconcile_holdings(B) and received B's location id,
-- item id, held quantity and ledger quantity for every row where the two
-- disagreed. No membership of B, no permission, no relationship to B at all.
--
-- This is the SAME defect class as the 2026-08-17 has_permission flaw, in a
-- function written after that fix and by someone who had just read it. The
-- earlier lesson was stated as "validate the resource before evaluating the
-- grant". That phrasing was too narrow: here there was no grant evaluation to
-- put in any order, because the function checked nothing whatsoever. The
-- durable rule is the one already written in HANDOFF section 9 and in both
-- plans' constraints, and it is absolute:
--
--   A security definer function NEVER accepts the acting user or the
--   organisation as a parameter. Both derive from auth.uid() inside the
--   function. A parameter the caller controls is not a scope, it is a
--   request, and a definer function has no second net behind it.
--
-- Why the structural gates did not catch it: both the scope-violation gate
-- and the "no organisation parameter" gate filter on `nspname = 'public'`,
-- and this function lives in steward_private. A gate with a schema blind spot
-- is itself the defect. Widened in this migration's companion test change.

-- Dropped rather than replaced: the signature itself was the vulnerability,
-- so leaving the old one callable would leave the hole open.
drop function if exists steward_private.reconcile_holdings(uuid);

create function steward_private.reconcile_holdings()
returns table (
  location_id uuid,
  item_id uuid,
  batch_id uuid,
  serial_id uuid,
  held numeric,
  ledger numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Reconciliation exposes exact holdings and ledger totals across the whole
  -- organisation, which is detail-level access to every department at once.
  -- view_reports is the narrowest existing key that means "may see figures
  -- beyond your own department".
  if not steward_private.has_permission('view_reports', null) then
    raise exception 'not permitted: view_reports is required to reconcile holdings'
      using errcode = '42501';
  end if;

  return query
    with ledger as (
      select e.location_id, e.item_id, e.batch_id, e.serial_id,
             sum(e.signed_quantity) as ledger_qty
      from steward_private.movement_effects e
      where e.org_id = v_org_id
      group by 1, 2, 3, 4
    ),
    held as (
      select h.location_id, h.item_id, h.batch_id, h.serial_id, h.quantity
      from public.stock_holdings h
      where h.org_id = v_org_id
    )
    select coalesce(held.location_id, ledger.location_id),
           coalesce(held.item_id,     ledger.item_id),
           coalesce(held.batch_id,    ledger.batch_id),
           coalesce(held.serial_id,   ledger.serial_id),
           coalesce(held.quantity,    0),
           coalesce(ledger.ledger_qty, 0)
    from held
    full outer join ledger
      on  ledger.location_id = held.location_id
      and ledger.item_id     = held.item_id
      and ledger.batch_id    is not distinct from held.batch_id
      and ledger.serial_id   is not distinct from held.serial_id
    where coalesce(held.quantity, 0) <> coalesce(ledger.ledger_qty, 0);
end;
$$;

-- ---------------------------------------------------------------------------
-- apply_holding_delta keeps its p_org_id parameter, and here is the written
-- argument for that exception, which was missing before.
--
-- It is NOT granted to authenticated and never has been: only the movement
-- functions call it, and they run as the owner having already derived the
-- organisation from auth.uid(). The parameter is a value being stamped onto
-- an INSERT by a trusted caller, not a scope being trusted from an untrusted
-- one.
--
-- The distinction that matters, and the one reconcile_holdings got wrong:
-- a parameter is safe when no untrusted caller can reach the function at all.
-- The moment such a function is granted to authenticated, the parameter
-- becomes an instruction from the attacker.
--
-- Made explicit rather than left as an absence, because the structural gate
-- widened alongside this migration will now see this function and an
-- unexplained exception is indistinguishable from an oversight.
-- ---------------------------------------------------------------------------

comment on function steward_private.apply_holding_delta(uuid, uuid, uuid, uuid, uuid, numeric) is
  'Steward — created by Dr Ziyaad Moolla. Takes p_org_id deliberately: NOT granted to authenticated, called only by the movement functions which have already derived the organisation from auth.uid(). Never grant this to a client role.';

comment on function steward_private.reconcile_holdings() is
  'Steward — created by Dr Ziyaad Moolla. Derives the organisation from auth.uid(); requires view_reports. Previously took the organisation as a parameter, which leaked across tenants.';

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function steward_private.reconcile_holdings() to authenticated;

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

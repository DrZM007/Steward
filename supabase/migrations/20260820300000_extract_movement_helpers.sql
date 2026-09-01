-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D7 — extract the movement validation helpers.
--
-- WHY THIS IS WORTH TOUCHING THE HOTTEST FUNCTION IN THE SYSTEM.
--
-- record_movement_impl carried fifteen concepts in one ~350-line body:
-- multi-tenancy derivation, idempotency replay, transfer two-sidedness,
-- discrete-unit quantities, tracking-mode obligations, batch and serial
-- ownership, the serial state machine, disposed-serial reactivation via a
-- set_config flag, backdating windows, site-local timezone arithmetic,
-- expiry-versus-movement-type policy, reason-code scope resolution, reversal
-- uniqueness, site-derived permission resolution, holdings delta application,
-- and audit shape.
--
-- It was rewritten by FULL COPY-PASTE five times in a single session:
-- 20260820201000, 220000, 232000, 261000, 290000, 291000. No logic was ever
-- lost in a copy — that was checked by diffing all versions — but roughly
-- sixty lines of RATIONALE were, repeatedly. The in-transit permission
-- explanation was deleted twice and re-added by hand twice. Re-adding a
-- comment by hand on every rewrite is not a system; it is a habit that will
-- lapse the first time someone is in a hurry, and the comment it keeps losing
-- explains a security decision a maintainer would otherwise "fix" into a bug.
--
-- The extraction is justified only if it REDUCES complexity rather than
-- relocating it. Each helper below is a pure function of its arguments with no
-- shared mutable state, so:
--   * it is independently testable, and is now independently tested — the
--     in-transit fallback has a direct test for the first time, rather than
--     living in a comment;
--   * it is `stable` or `immutable`, so it inlines into the caller's
--     transaction and the single-transaction guarantee is untouched;
--   * a `raise` inside it aborts the caller's transaction identically.
--
-- The residue is an orchestrator that reads top to bottom.
--
-- Rationale that must survive future edits now lives in `comment on function`,
-- which is stored separately from the body and is NOT destroyed by a later
-- `create or replace`. That is the actual fix for the comment-loss problem:
-- not discipline, but putting the text somewhere a rewrite cannot reach.

-- ---------------------------------------------------------------------------
-- validate_tracking_mode — what the tracking mode obliges the caller to supply.
-- ---------------------------------------------------------------------------

create function steward_private.validate_tracking_mode(
  p_tracking public.tracking_mode,
  p_batch_id uuid,
  p_serial_id uuid,
  p_quantity numeric
)
returns void
language plpgsql
immutable
as $$
begin
  if p_tracking in ('batch', 'batch_and_serial') and p_batch_id is null then
    raise exception 'a batch is required for a batch-tracked item'
      using errcode = '22004';
  end if;

  if p_tracking in ('serial', 'batch_and_serial') then
    if p_serial_id is null then
      raise exception 'a serial is required for a serial-tracked item'
        using errcode = '22004';
    end if;
    if p_quantity <> 1 then
      raise exception
        'a serial-tracked movement must be exactly one unit, not %', p_quantity
        using errcode = '22023';
    end if;
  end if;

  if p_tracking = 'quantity' and (p_batch_id is not null or p_serial_id is not null) then
    raise exception 'a quantity-tracked item carries neither batch nor serial'
      using errcode = '22023';
  end if;
end;
$$;

comment on function steward_private.validate_tracking_mode(
  public.tracking_mode, uuid, uuid, numeric) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.2: a batch-tracked item cannot move without a batch; a serial-tracked item moves one unit at a time. Immutable and pure, so it inlines into the caller''s transaction.';

-- ---------------------------------------------------------------------------
-- resolve_required_permission — which key gates this movement.
--
-- THE IN-TRANSIT SUBTLETY LIVES HERE, and this comment is attached to the
-- function rather than buried in a 350-line body, so a future `create or
-- replace` of the orchestrator cannot delete it.
--
-- site_of returns null for the in_transit location, which is a root with no
-- site ancestor. A naive `is distinct from` would therefore read EVERY
-- transfer leg as cross-site, because one end of each leg is always
-- in-transit — and would demand transfer_between_sites for an ordinary
-- intra-site transfer, which is wrong and would look like a permissions bug.
--
-- So a null on either side means "cannot be determined from this leg alone"
-- and falls back to the intra-site key. The real cross-site decision belongs
-- to the transfer functions in Task 6, which can see both real endpoints at
-- once. For a direct location-to-location transfer, which is what
-- record_movement can be called with today, the comparison is exact.
--
-- transfer_between_sites existed in the permission enum from the first
-- migration and was referenced by NO SQL until 20260820201000, so a user with
-- only intra-site rights could move stock between sites. That is what this
-- function exists to prevent, and why its logic is now pinned by a test.
-- ---------------------------------------------------------------------------

create function steward_private.resolve_required_permission(
  p_movement_type public.movement_type,
  p_from_location_id uuid,
  p_to_location_id uuid
)
returns public.permission_key
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_from_site uuid;
  v_to_site   uuid;
begin
  if p_movement_type in ('transfer_out', 'transfer_in') then
    v_from_site := steward_private.site_of(p_from_location_id);
    v_to_site   := steward_private.site_of(p_to_location_id);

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
$$;

comment on function steward_private.resolve_required_permission(
  public.movement_type, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Decides which permission key gates a movement. IN-TRANSIT RULE: site_of returns null for the in_transit root, so a null on either side of a transfer means "undeterminable from this leg" and falls back to transfer_within_site — otherwise every transfer leg would read as cross-site, because one end is always in-transit. Do not "fix" that fallback; it is load-bearing. Pinned by "falls back to the intra-site key when one side is in-transit" in tests/inventory/movement-helpers.test.ts.';

-- ---------------------------------------------------------------------------
-- check_batch_expiry — spec 8.1's exact line.
-- ---------------------------------------------------------------------------

create function steward_private.check_batch_expiry(
  p_batch_id uuid,
  p_movement_type public.movement_type,
  p_from_location_id uuid,
  p_to_location_id uuid
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_expiry date;
  v_tz     text;
begin
  if p_batch_id is null then
    return;
  end if;

  -- Spec 8.1 permits moving expired stock "for quarantine or disposal", so a
  -- disposal and a transfer stay open. An ISSUE is blocked because the stock
  -- cannot be used, and an outbound ADJUSTMENT is blocked because it would be
  -- an untracked exit that bypasses the disposal reason codes reporting
  -- depends on.
  if not (p_movement_type = 'issue'
          or (p_movement_type = 'adjustment' and p_to_location_id is null)) then
    return;
  end if;

  -- Evaluated in the SITE's local date: a site in South Africa running against
  -- a database in Ireland would otherwise find stock issuable or blocked
  -- inconsistently for two hours around every midnight.
  v_tz := steward_private.site_timezone(
            coalesce(p_from_location_id, p_to_location_id));

  select b.expiry_date into v_expiry
  from public.batches b where b.id = p_batch_id;

  if v_expiry < (timezone(v_tz, now()))::date then
    raise exception
      'batch expired on % and cannot be issued or adjusted out; record it as a disposal, or transfer it to quarantine',
      v_expiry
      using errcode = '22023';
  end if;
end;
$$;

comment on function steward_private.check_batch_expiry(
  uuid, public.movement_type, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 8.1: expired batches cannot be issued for use, but CAN be moved for quarantine or disposal — expired stock still has to go somewhere and that journey must be recorded. Evaluated in the site''s local date, not the database''s. The error names the alternative, because spec 9 requires the system to carry the complexity rather than stranding a technician holding a box.';

-- ---------------------------------------------------------------------------
-- next_serial_state — the state machine, derived rather than passed.
-- ---------------------------------------------------------------------------

create function steward_private.next_serial_state(
  p_movement_type public.movement_type,
  p_to_location_id uuid,
  p_reverses_id uuid,
  p_state_before public.serial_state
)
returns public.serial_state
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_prior   public.serial_state;
  v_to_kind public.location_kind;
begin
  -- A reversal restores the state the reversed movement moved AWAY from.
  -- Deriving from direction would be wrong: a reversal swaps source and
  -- destination, so a reversed receipt (location -> null) would read as
  -- 'issued' when the truth is that the unit was never received.
  if p_movement_type = 'reversal' and p_reverses_id is not null then
    select m.serial_state_before into v_prior
    from public.stock_movements m where m.id = p_reverses_id;
    return coalesce(v_prior, 'held');
  end if;

  if p_to_location_id is null then
    return case p_movement_type
      when 'disposal' then 'disposed'::public.serial_state
      else 'issued'::public.serial_state
    end;
  end if;

  select l.kind into v_to_kind
  from public.locations l where l.id = p_to_location_id;

  if v_to_kind = 'in_transit' then
    return 'in_transit';
  elsif p_movement_type = 'return' then
    return 'returned';
  end if;

  return 'held';
end;
$$;

comment on function steward_private.next_serial_state(
  public.movement_type, uuid, uuid, public.serial_state) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.4: a serial exists in exactly one state, and transitions are enforced by the movement functions. A REVERSAL restores serial_state_before from the movement it reverses rather than deriving from direction — the only rule correct for every movement type rather than for most of them.';

-- ---------------------------------------------------------------------------
-- validate_serial_placement — spec 8.1's "where the movement claims it is".
-- ---------------------------------------------------------------------------

create function steward_private.validate_serial_placement(
  p_serial_id uuid,
  p_from_location_id uuid,
  p_to_location_id uuid
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_serial_id is null then
    return;
  end if;

  -- Spec 8.1: "only if that serial is currently where the movement claims it
  -- is." apply_holding_delta would also fail, but with "insufficient stock",
  -- which is the wrong diagnosis for a single tracked unit.
  if p_from_location_id is not null and not exists (
    select 1 from public.stock_holdings h
    where h.serial_id = p_serial_id and h.location_id = p_from_location_id
  ) then
    raise exception 'serial is not held at the stated source location'
      using errcode = '22023';
  end if;

  -- The ARRIVING half of spec 6.4's "exactly one location". A holding at the
  -- SOURCE is excluded: that is the location being vacated in this same call,
  -- not a second home. Omitting that exclusion blocks every legitimate
  -- transfer, which is how the first version of this check failed.
  if p_to_location_id is not null and exists (
    select 1 from public.stock_holdings h
    where h.serial_id = p_serial_id
      and h.location_id <> p_to_location_id
      and (p_from_location_id is null or h.location_id <> p_from_location_id)
  ) then
    raise exception
      'serial is already held at another location; transfer it rather than receiving it again'
      using errcode = '22023';
  end if;
end;
$$;

comment on function steward_private.validate_serial_placement(uuid, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Both halves of spec 6.4''s "exactly one location": a serial must be where the movement claims, and must not arrive somewhere while held elsewhere. The source is excluded from the arriving check because it is being vacated in the same call — omitting that exclusion blocks every legitimate transfer. The structural guarantee is the unique index stock_holdings_one_location_per_serial; this only makes the failure legible.';

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- Helpers are internal. record_movement_impl calls them; no client does.
-- Granted to authenticated only where a test needs to call them directly, and
-- they reveal nothing a caller does not already supply: validate_tracking_mode
-- and resolve_required_permission are pure decisions over values the caller
-- passed in, and the two that read tables (check_batch_expiry,
-- validate_serial_placement, next_serial_state) go through site_timezone and
-- ordinary org-scoped lookups.
grant execute on function steward_private.validate_tracking_mode(
  public.tracking_mode, uuid, uuid, numeric) to authenticated;
grant execute on function steward_private.resolve_required_permission(
  public.movement_type, uuid, uuid) to authenticated;
grant execute on function steward_private.check_batch_expiry(
  uuid, public.movement_type, uuid, uuid) to authenticated;
grant execute on function steward_private.next_serial_state(
  public.movement_type, uuid, uuid, public.serial_state) to authenticated;
grant execute on function steward_private.validate_serial_placement(uuid, uuid, uuid)
  to authenticated;

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Stock detail is scoped to the departments and permissions a member holds
-- (Task 8 A4; plan docs/superpowers/plans/2026-10-14-a4-detail-scoping.md,
-- approved 2026-10-14).
--
-- THE GAP. A member holding no permissions at all listed every holding and
-- movement in the organisation, every transfer, and every batch's lot and
-- expiry; spec 7.3 makes that detail a permission scoped to the member's own
-- departments, and view_stock_detail was checked nowhere.
--
-- THE CHANGE. Each read surface filters by steward_private.visible_location_ids()
-- (20261014100000): holdings at, movements and transfers touching, a visible
-- location; select_batches_fefo only at one; a location the caller cannot see
-- is refused exactly as an absent one. The RLS policies on batches, serials and
-- stock_ledger_snapshots read the visible sets once per query. A
-- reconciliation with no location needs view_reports organisation-wide (A5).
-- Bodies generated from the live definitions; every edit anchored.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_stock_holdings(p_item_id uuid DEFAULT NULL::uuid, p_location_id uuid DEFAULT NULL::uuid, p_after_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS SETOF stock_holdings
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_limit  int;
  v_visible     uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The locations whose stock detail the caller may see (Task 8 A4).
  v_visible := steward_private.visible_location_ids();

  if p_item_id is not null and not exists (
    select 1 from public.items i where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- A location the caller cannot see answers exactly as one that does not
  -- exist (Task 8 A4): the visible set is drawn from the caller's own
  -- organisation, so a foreign location is never in it either.
  if p_location_id is not null and not (p_location_id = any (v_visible)) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select h.*
    from public.stock_holdings h
    where h.org_id = v_org_id
      and (p_item_id is null or h.item_id = p_item_id)
      and (p_location_id is null or h.location_id = p_location_id)
      and h.location_id = any (v_visible)
      and (p_after_id is null or h.id > p_after_id)
    order by h.id
    limit v_limit;
end;
$function$;

comment on function public.list_stock_holdings(uuid, uuid, uuid, integer) is
  'Keyset page over the holdings cache. Ordered by id, which carries no meaning but is total and stable, and that is all a cursor requires. Reproduces the RLS policy it replaces exactly: organisation membership, no more. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one.';

CREATE OR REPLACE FUNCTION public.list_stock_movements(p_item_id uuid DEFAULT NULL::uuid, p_location_id uuid DEFAULT NULL::uuid, p_after_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS SETOF stock_movements
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_limit       int;
  v_after_at    timestamptz;
  v_visible     uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The locations whose stock detail the caller may see (Task 8 A4).
  v_visible := steward_private.visible_location_ids();

  -- Resource before grant. Every branch raises the SAME message for a foreign
  -- identifier as for one that exists nowhere: distinguishing them would make
  -- this an existence oracle over another tenant's catalogue, the defect found
  -- in resolve_reason_code in 20260820291000.
  if p_item_id is not null and not exists (
    select 1 from public.items i where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- A location the caller cannot see answers exactly as one that does not
  -- exist (Task 8 A4): the visible set is drawn from the caller's own
  -- organisation, so a foreign location is never in it either.
  if p_location_id is not null and not (p_location_id = any (v_visible)) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if p_after_id is not null then
    select m.occurred_at into v_after_at
    from public.stock_movements m
    where m.id = p_after_id and m.org_id = v_org_id
      and (m.from_location_id = any (v_visible) or m.to_location_id = any (v_visible));

    if v_after_at is null then
      raise exception 'movement not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select m.*
    from public.stock_movements m
    where m.org_id = v_org_id
      and (p_item_id is null or m.item_id = p_item_id)
      and (
        p_location_id is null
        or m.from_location_id = p_location_id
        or m.to_location_id = p_location_id
      )
      and (m.from_location_id = any (v_visible) or m.to_location_id = any (v_visible))
      and (p_after_id is null or (m.occurred_at, m.id) < (v_after_at, p_after_id))
    order by m.occurred_at desc, m.id desc
    limit v_limit;
end;
$function$;

comment on function public.list_stock_movements(uuid, uuid, uuid, integer) is
  'Keyset page over the ledger in business time, newest first, ordered (occurred_at desc, id desc). THE CURSOR IS THE ID ALONE and the timestamp is looked up here: exchanging the timestamp lost microseconds through a client that stores it as a millisecond Date, which silently ended pages early wherever rows shared a timestamp. Safe because the ledger is append-only, so the cursor row cannot vanish. Reproduces the RLS policy it replaces exactly: organisation membership, no more. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one.';

CREATE OR REPLACE FUNCTION public.list_stock_movements_by_seq(p_after_seq bigint DEFAULT NULL::bigint, p_limit integer DEFAULT 50)
 RETURNS SETOF stock_movements
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_limit  int;
  v_visible     uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The locations whose stock detail the caller may see (Task 8 A4).
  v_visible := steward_private.visible_location_ids();

  v_limit := steward_private.validate_page_limit(p_limit);

  -- seq is globally unique, not per organisation, so p_after_seq may well be a
  -- value harvested from another tenant's movement. That is harmless only
  -- because the org predicate below is unconditional: the cursor positions the
  -- scan, it never widens it. Do not "optimise" by driving the scan from seq
  -- alone.
  return query
    select m.*
    from public.stock_movements m
    where m.org_id = v_org_id
      and (p_after_seq is null or m.seq > p_after_seq)
      and (m.from_location_id = any (v_visible) or m.to_location_id = any (v_visible))
    order by m.seq
    limit v_limit;
end;
$function$;

comment on function public.list_stock_movements_by_seq(bigint, integer) is
  'Keyset page over the ledger in insertion order, for replay, export and reconciliation. Distinct from list_stock_movements because a backdated movement takes a high seq and an old occurred_at, so business time and ledger order genuinely differ. seq is globally unique rather than per organisation, so the cursor may carry another tenant''s value; the org predicate is unconditional and the cursor only positions the scan. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one.';

CREATE OR REPLACE FUNCTION public.list_transfers(p_status transfer_status DEFAULT NULL::transfer_status, p_overdue_only boolean DEFAULT false, p_after_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS SETOF transfers
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id    uuid;
  v_limit     int;
  v_after_at  timestamptz;
  v_threshold interval;
  v_visible     uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The locations whose stock detail the caller may see (Task 8 A4).
  v_visible := steward_private.visible_location_ids();

  if p_after_id is not null then
    select t.dispatched_at into v_after_at
    from public.transfers t
    where t.id = p_after_id and t.org_id = v_org_id
      and (t.from_location_id = any (v_visible) or t.to_location_id = any (v_visible));

    if v_after_at is null then
      raise exception 'transfer not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  select o.transfer_ageing_threshold into v_threshold
  from public.organisations o where o.id = v_org_id;

  return query
    select t.*
    from public.transfers t
    where t.org_id = v_org_id
      and (p_status is null or t.status = p_status)
      and (t.from_location_id = any (v_visible) or t.to_location_id = any (v_visible))
      and (not coalesce(p_overdue_only, false)
           or (t.status in ('dispatched', 'part_received')
               and t.dispatched_at < now() - v_threshold))
      and (p_after_id is null or (t.dispatched_at, t.id) < (v_after_at, p_after_id))
    order by t.dispatched_at desc, t.id desc
    limit v_limit;
end;
$function$;

comment on function public.list_transfers(transfer_status, boolean, uuid, integer) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the caller''s transfers, newest first, ordered (dispatched_at desc, id desc); the cursor is the id alone, for the precision reason recorded in 20260907110000. p_overdue_only is the spec 6.7 ageing report: open transfers dispatched longer ago than the organisation''s transfer_ageing_threshold. Reads by organisation membership, as the ledger list functions do. A foreign cursor is refused with the same message as an absent one. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one.';

CREATE OR REPLACE FUNCTION public.list_transfer_discrepancies(p_transfer_id uuid, p_after_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS SETOF transfer_discrepancies
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id   uuid;
  v_limit    int;
  v_after_at timestamptz;
  v_visible     uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The locations whose stock detail the caller may see (Task 8 A4).
  v_visible := steward_private.visible_location_ids();

  if not exists (
    select 1 from public.transfers t where t.id = p_transfer_id and t.org_id = v_org_id
      and (t.from_location_id = any (v_visible) or t.to_location_id = any (v_visible))
  ) then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if p_after_id is not null then
    select d.raised_at into v_after_at
    from public.transfer_discrepancies d
    where d.id = p_after_id and d.org_id = v_org_id and d.transfer_id = p_transfer_id;

    if v_after_at is null then
      raise exception 'discrepancy not found for this transfer' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select d.*
    from public.transfer_discrepancies d
    where d.org_id = v_org_id
      and d.transfer_id = p_transfer_id
      and (p_after_id is null or (d.raised_at, d.id) > (v_after_at, p_after_id))
    order by d.raised_at, d.id
    limit v_limit;
end;
$function$;

comment on function public.list_transfer_discrepancies(uuid, uuid, integer) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the discrepancy records of one of the caller''s transfers, oldest first. A foreign transfer is refused with the same message as an absent one, so this cannot probe another tenant''s transfers. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one.';

CREATE OR REPLACE FUNCTION public.select_batches_fefo(p_item_id uuid, p_location_id uuid, p_quantity numeric)
 RETURNS TABLE(batch_id uuid, quantity numeric, expiry_date date)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id    uuid;
  v_today     date;
  v_allocated numeric := 0;
  v_available numeric;
  r           record;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant, as everywhere else.
  if not exists (
    select 1 from public.items i
    where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- A location whose stock the caller cannot see answers exactly as one that
  -- does not exist (Task 8 A4): the allocation reveals per-batch quantities.
  if not (p_location_id = any (steward_private.visible_location_ids())) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if p_quantity is null or p_quantity <= 0 then
    raise exception 'quantity must be positive, not %', p_quantity
      using errcode = '22023';
  end if;

  -- Expiry in the site's local date, the same rule record_movement applies on
  -- issue. Proposing a batch that the next call will refuse would make the
  -- two disagree about the same stock.
  v_today := (timezone(steward_private.site_timezone(p_location_id), now()))::date;

  for r in
    with candidates as (
      -- Batches side scoped and ordered so batches_fefo_order_idx can be
      -- walked in FEFO order and stopped at the bound.
      select b.id          as bid,
             h.quantity    as held,
             b.expiry_date as exp,
             b.created_at  as cat
      from public.batches b
      join public.stock_holdings h on h.batch_id = b.id
      where b.org_id = v_org_id
        and b.item_id = p_item_id
        and b.expiry_date >= v_today
        and h.org_id = v_org_id
        and h.location_id = p_location_id
        and h.item_id = p_item_id
      order by b.expiry_date, b.created_at, b.id
      limit 200
    ),
    ordered as (
      select c.bid, c.held, c.exp,
             sum(c.held) over (
               order by c.exp, c.cat, c.bid
               rows between unbounded preceding and current row
             ) as running
      from candidates c
    )
    select o.bid,
           -- The final batch contributes only the remainder.
           least(o.held, p_quantity - (o.running - o.held)) as alloc,
           o.exp
    from ordered o
    where o.running - o.held < p_quantity
    order by o.exp, o.bid
  loop
    batch_id    := r.bid;
    quantity    := r.alloc;
    expiry_date := r.exp;
    v_allocated := v_allocated + r.alloc;
    return next;
  end loop;

  if v_allocated < p_quantity then
    -- Failure path only. This is the linear scan a successful call no longer
    -- pays for; here it decides which refusal is the true one.
    select coalesce(sum(h.quantity), 0) into v_available
    from public.stock_holdings h
    join public.batches b on b.id = h.batch_id
    where h.location_id = p_location_id
      and h.item_id = p_item_id
      and h.org_id = v_org_id
      and b.org_id = v_org_id
      and b.item_id = p_item_id
      and b.expiry_date >= v_today;

    if v_available < p_quantity then
      raise exception
        'insufficient unexpired stock: % requested, only % available at this location',
        p_quantity, v_available
        using errcode = '22023';
    end if;

    raise exception
      'this issue would draw on more than 200 batches; issue it in smaller parts, or name the batches explicitly with record_movement'
      using errcode = '22023';
  end if;

  return;
end;
$function$;

comment on function public.select_batches_fefo(uuid, uuid, numeric) is
  'Steward — created by Dr Ziyaad Moolla. Proposes the batches to issue, first-expiring first (spec 9: the system picks the batch). Expiry in the site''s local date. D6 (20261001090000): reads at most 200 candidates in FEFO order and REFUSES rather than clamps when they fall short — issue_stock_fefo issues whatever legs it receives without checking their total, so a clamped allocation would issue less than asked and report success. Insufficient stock is reported first; otherwise the bound refusal names both alternatives. The availability sum runs on the failure path only. 200 is a literal on purpose: a parameterised LIMIT can push a generic plan back to the full sort. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one.';

CREATE OR REPLACE FUNCTION steward_private.reconcile_holdings(p_location_id uuid DEFAULT NULL::uuid, p_item_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(location_id uuid, item_id uuid, batch_id uuid, serial_id uuid, held numeric, ledger numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant, per the rule the ordering gate now enforces.
  if p_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if p_item_id is not null and not exists (
    select 1 from public.items i
    where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  -- With no location the reconciliation spans the organisation, so it needs
  -- view_reports organisation-wide, not merely somewhere (Task 8 A5).
  if not (case when p_location_id is null
               then steward_private.has_permission_org_wide('view_reports')
               else steward_private.has_permission('view_reports', p_location_id) end) then
    raise exception 'not permitted: view_reports is required to reconcile holdings'
      using errcode = '42501';
  end if;

  if p_location_id is null and p_item_id is null then
    raise exception
      'reconciliation must name a location or an item: an unbounded reconciliation scans the whole ledger and is reserved for scheduled and owner-tier use'
      using errcode = '22023';
  end if;

  return query
    with ledger as (
      select e.location_id, e.item_id, e.batch_id, e.serial_id,
             sum(e.signed_quantity) as ledger_qty
      from steward_private.movement_effects e
      where e.org_id = v_org_id
        and (p_location_id is null or e.location_id = p_location_id)
        and (p_item_id is null or e.item_id = p_item_id)
      group by 1, 2, 3, 4
    ),
    held as (
      select h.location_id, h.item_id, h.batch_id, h.serial_id, h.quantity
      from public.stock_holdings h
      where h.org_id = v_org_id
        and (p_location_id is null or h.location_id = p_location_id)
        and (p_item_id is null or h.item_id = p_item_id)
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
$function$;

comment on function steward_private.reconcile_holdings(uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.5: holdings are a cache of the ledger, and this reports every place they disagree, for one location or one item (an unbounded reconciliation scans the whole ledger and is reserved for reconcile_holdings_full, which no client may call). The location and item are validated against the caller''s organisation before the permission is evaluated. It needs view_reports at the location, or, since 20261014101000, organisation-wide when no location is named, because it then spans every location (Task 8 A5).';


-- Direct reads: batches and serials only once they have been at a visible
-- location (the author chose to restrict them), snapshots only at one. Each
-- visible set is read once per query, as an InitPlan.
drop policy batches_select on public.batches;
create policy batches_select on public.batches
  for select
  using (org_id = steward_private.current_org_id()
         and id = any ((select steward_private.visible_batch_ids())::uuid[]));

drop policy serials_select on public.serials;
create policy serials_select on public.serials
  for select
  using (org_id = steward_private.current_org_id()
         and id = any ((select steward_private.visible_serial_ids())::uuid[]));

drop policy stock_ledger_snapshots_select on public.stock_ledger_snapshots;
create policy stock_ledger_snapshots_select on public.stock_ledger_snapshots
  for select
  using (org_id = steward_private.current_org_id()
         and location_id = any ((select steward_private.visible_location_ids())::uuid[]));

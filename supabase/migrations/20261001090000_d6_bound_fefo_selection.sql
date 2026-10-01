-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D6 (round-two review, R3) — bound select_batches_fefo.
-- Plan: docs/superpowers/plans/2026-10-01-d6-bound-fefo.md
--
-- MEASURED BEFORE THIS CHANGE (scripts/measure-fefo.cjs, 300k batches seeded
-- in a rolled-back transaction, 2026-10-01): 1.0-2.1 s per call. Two costs,
-- not the one the review named:
--   - the allocation window over every candidate holding, external merge
--     sort spilling to disk (~0.9-1.3 s);
--   - the availability sum over every candidate holding, on EVERY call,
--     including successful ones (~0.45-0.65 s).
-- And a third the review missed entirely: neither query constrained the
-- BATCHES side, so the planner read and sorted every batch in the database
-- before joining.
--
-- THE REVIEW'S FIX WAS UNSAFE AS WRITTEN. `fetch first 200 rows` alone makes
-- the allocation silently short whenever an issue needs more than 200 batches:
-- the availability check sums ALL candidates and passes, the bounded window
-- returns legs adding up to less than p_quantity, and issue_stock_fefo issues
-- every leg it is handed without checking the total. Less stock leaves the
-- ledger than was asked for, and the call reports success. This version
-- REFUSES instead: an allocation that falls short raises, and never returns.
--
-- WHAT CHANGED:
--   1. Allocation reads at most 200 candidates, in FEFO order, with the
--      batches side scoped to the caller's organisation and the item.
--   2. The availability sum runs only on the failure path, to decide which
--      refusal to give. A successful call never pays for it.
--   3. A shortfall is one of two refusals, both 22023:
--        available < requested -> the existing insufficiency message,
--                                 unchanged, and checked first;
--        otherwise             -> the new bound refusal, naming both ways on.
--
-- WHAT DID NOT CHANGE: signature, return shape and row order; resource checks
-- and their order; expiry evaluated in the site's local date; the 'UTC'
-- fallback inside site_timezone. Adding b.org_id / b.item_id to the
-- predicates is equivalent for every row the function path can write —
-- record_movement refuses a batch belonging to another item — and stricter
-- only for rows that should not exist.
--
-- WHY 200 IS A LITERAL, not a variable: a plpgsql variable in LIMIT becomes a
-- parameter, and a generic plan cannot see its value, so the planner may stop
-- assuming a small limit and fall back to the full sort this change removes.
-- 200 matches the D2 page ceiling. Changing it later is one create-or-replace;
-- making it per-organisation later is an additive column, since no caller
-- passes or stores the bound.
--
-- WHY RETURN NEXT BEFORE THE CHECK IS SAFE: rows from RETURN NEXT accumulate
-- in the function's result store and reach the caller only when the function
-- returns. An exception raised after the loop discards them all, so a partial
-- allocation can never escape. The refusal tests in tests/inventory/fefo.test.ts
-- pin this.

create or replace function public.select_batches_fefo(
  p_item_id uuid,
  p_location_id uuid,
  p_quantity numeric
)
returns table (batch_id uuid, quantity numeric, expiry_date date)
language plpgsql
stable
security definer
set search_path = ''
as $$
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

  if not exists (
    select 1 from public.locations l
    where l.id = p_location_id and l.org_id = v_org_id
  ) then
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
$$;

comment on function public.select_batches_fefo(uuid, uuid, numeric) is
  'Steward — created by Dr Ziyaad Moolla. Proposes the batches to issue, first-expiring first (spec 9: the system picks the batch). Expiry in the site''s local date. D6 (20261001090000): reads at most 200 candidates in FEFO order and REFUSES rather than clamps when they fall short — issue_stock_fefo issues whatever legs it receives without checking their total, so a clamped allocation would issue less than asked and report success. Insufficient stock is reported first; otherwise the bound refusal names both alternatives. The availability sum runs on the failure path only. 200 is a literal on purpose: a parameterised LIMIT can push a generic plan back to the full sort.';

-- Postgres grants EXECUTE on functions to PUBLIC by default, and D2 showed
-- create-or-replace is no excuse to skip the restatement (20260907130000).
revoke execute on function public.select_batches_fefo(uuid, uuid, numeric) from public, anon;
grant execute on function public.select_batches_fefo(uuid, uuid, numeric) to authenticated;

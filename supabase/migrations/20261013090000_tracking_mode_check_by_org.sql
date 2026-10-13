-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D2 follow-up H6: the tracking-mode check probes by organisation and item.
--
-- block_tracking_mode_change() asked "does any movement exist for this item?"
-- with `where m.item_id = $1`. No index on stock_movements leads with item_id,
-- so the planner answered by scanning stock_movements_to_idx end to end, across
-- every tenant's ledger. Measured at 400k movements
-- (docs/superpowers/plans/2026-10-12-d2-index-selection-measurement.md §8.3):
-- 1.4 s per tracking-mode change, worst on the PERMITTED path, where the item
-- has no movements and the scan has to read everything to say so. Roughly
-- 35-40 s at the 10M scale target, by extrapolation.
--
-- Adding `m.org_id = $1` turns it into an index probe on
-- stock_movements_item_time_idx (org_id, item_id, ...): 0.04 ms at the same
-- volume. It also gives that index a second consumer besides the item filter
-- of list_stock_movements.
--
-- WHY THE PREDICATE CHANGES NOTHING ABOUT THE ANSWER. A movement's org_id is
-- always its item's org_id: record_movement_impl refuses an item that is not
-- in the caller's organisation before it writes, and it is the only writer of
-- the ledger. So scoping the probe to old.org_id finds exactly the rows the
-- unscoped probe found. The list functions rely on the same invariant.
--
-- Everything else is unchanged, including the to_regclass guard and the
-- EXECUTE form, which keep the function valid when the migrations replay in
-- order (items arrive before the ledger).
-- ---------------------------------------------------------------------------

create or replace function steward_private.block_tracking_mode_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_has_movement boolean := false;
begin
  if new.tracking_mode is not distinct from old.tracking_mode then
    return new;
  end if;

  if to_regclass('public.stock_movements') is not null then
    execute 'select exists (select 1 from public.stock_movements m
                            where m.org_id = $1 and m.item_id = $2)'
      into v_has_movement
      using old.org_id, old.id;
  end if;

  if v_has_movement then
    raise exception
      'tracking mode is immutable once a movement exists for this item'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

comment on function steward_private.block_tracking_mode_change() is
  'Trigger on items: refuses a tracking-mode change once any movement exists for '
  'the item (SQLSTATE 42501). Probes stock_movements by (org_id, item_id) so the '
  'check is an index probe on stock_movements_item_time_idx rather than a scan of '
  'every tenant''s ledger; the org predicate is exact because a movement''s org_id '
  'is always its item''s. Measured 1.4 s unscoped against 0.04 ms scoped at 400k '
  'movements (D2 follow-up H6, 2026-10-12).';

-- Standing rule since 20260907130000: restate the revoke in every migration
-- that creates or replaces a function. A trigger function is never called
-- directly, but the catalogue gates check every function alike.
revoke execute on function steward_private.block_tracking_mode_change() from public, anon;

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Every quantity, balance and conversion factor is a number: NaN is refused
-- by a check constraint on each numeric column.
--
-- THE DEFECT, found by Task 8's ledger review on 2026-10-13 and reproduced in
-- a rolled-back transaction. numeric accepts 'NaN', and Postgres sorts NaN
-- above every number, so record_movement_impl's "quantity must be positive"
-- test and the CHECK (quantity > 0) constraints both let it through. One
-- receipt of NaN made a holding NaN. Issuing 10^12 from that holding, and
-- dispatching 10^9 from it, then succeeded; the NaN spread through the
-- in-transit location to the destination; and reconcile_holdings_full
-- reported nothing, because NaN = NaN. The ledger is append-only, so a NaN
-- movement could never be removed. A NaN conversion factor was accepted too.
-- Any member holding receive_stock could do it.
--
-- THE FIX is structural, not a check in each function: a constraint on every
-- numeric column, so no path can store NaN. numeric(20,6) cannot hold
-- Infinity (it overflows), so NaN is the only non-number to exclude. A new
-- structural gate asserts that every numeric column carries such a check.
-- No NaN existed in any of these columns when this was written.
-- ---------------------------------------------------------------------------

alter table public.stock_movements
  add constraint stock_movements_quantity_is_a_number check (quantity <> 'NaN'::numeric);
alter table public.stock_holdings
  add constraint stock_holdings_quantity_is_a_number check (quantity <> 'NaN'::numeric);
alter table public.stock_ledger_snapshots
  add constraint stock_ledger_snapshots_balance_is_a_number check (balance <> 'NaN'::numeric);
alter table public.transfers
  add constraint transfers_quantity_is_a_number check (quantity <> 'NaN'::numeric),
  add constraint transfers_quantity_received_is_a_number check (quantity_received <> 'NaN'::numeric),
  add constraint transfers_quantity_returned_is_a_number check (quantity_returned <> 'NaN'::numeric),
  add constraint transfers_quantity_written_off_is_a_number check (quantity_written_off <> 'NaN'::numeric);
alter table public.transfer_discrepancies
  add constraint transfer_discrepancies_quantity_outstanding_is_a_number
    check (quantity_outstanding <> 'NaN'::numeric);
alter table public.unit_conversions
  add constraint unit_conversions_factor_is_a_number check (factor <> 'NaN'::numeric);

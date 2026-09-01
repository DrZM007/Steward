-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Index hygiene on stock_movements, the hottest-write table in the system.
--
-- The 2026-08-20 performance review found three indexes with idx_scan = 0 and
-- no query anywhere in the codebase that could use them. Every one of them is
-- maintained on every single insert, so an unused index on this table is not
-- neutral — it is a tax on the operation the whole system exists to perform.
--
-- Decision taken by the author: drop the two that have no foreseeable
-- consumer, keep the third and name what it is waiting for.

-- stock_movements_from_idx (from_location_id, item_id) and
-- stock_movements_batch_idx (batch_id):
--
-- Neither is used. movement_effects, which is the only thing that reads
-- movements in bulk, never filters on location or batch — it aggregates over
-- the whole set and lets the outer query filter. Recall queries ("every
-- location holding batch X") read stock_holdings, which carries its own
-- batch index. These were written in anticipation of access patterns that
-- turned out to live on a different table.
drop index if exists public.stock_movements_from_idx;
drop index if exists public.stock_movements_batch_idx;

-- stock_movements_backdated_idx is RETAINED deliberately, though it is also
-- unused today.
--
-- Spec 6.6 requires that a movement recorded beyond the backdating window "is
-- flagged", and a flag nobody can find is not a flag. The report that reads it
-- — "show me every backdated movement in this period, and who recorded it" —
-- is exactly what an auditor asks for and is part of the reports and exports
-- stage. The index is partial (`where is_backdated`), so it stays close to
-- empty in normal operation and its write cost is near zero: backdating is
-- meant to be rare, and if this index ever grows large that is itself a
-- finding.
--
-- Naming the consumer here matters. An unused index with no explanation gets
-- dropped by the next person doing exactly this cleanup, and then the report
-- arrives and nobody remembers why the query is slow.
comment on index public.stock_movements_backdated_idx is
  'Steward — created by Dr Ziyaad Moolla. Intentionally unused today. Consumer: the backdated-movement audit report (reports and exports stage). Partial on is_backdated, so it stays near-empty and costs almost nothing to maintain; if it ever grows large, that is a finding in itself. Do not drop as "unused" without checking that report.';

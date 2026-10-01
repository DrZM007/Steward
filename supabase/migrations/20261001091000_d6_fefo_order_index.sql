-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D6, part two — the FEFO-order index on batches. Its own migration so it is
-- separately revertable from the function change in 20261001090000.
--
-- MEASURED, not assumed (scripts/measure-fefo.cjs, 300k batches, rolled back,
-- 2026-10-01). The bounded allocation with the batches side scoped:
--   without this index  2.2-237 ms  — walks batches_expiry_idx (org_id,
--                                     expiry_date) across every item in the
--                                     organisation, then re-sorts ties;
--   with this index     2.4-6.9 ms  — Index Only Scan in exact FEFO order,
--                                     no sort, no temp spill, stops at 200.
-- The unbounded function it replaces took 1.0-2.1 s at the same volume.
--
-- Column order IS the FEFO sort key: equality on (org_id, item_id), then
-- (expiry_date, created_at, id) exactly as select_batches_fefo orders.
-- Reordering the columns, or the function's ORDER BY, silently loses the
-- ordered walk and brings the sort back.
--
-- Write cost is small by construction: batches are created on receipt, not on
-- every movement.

create index batches_fefo_order_idx
  on public.batches (org_id, item_id, expiry_date, created_at, id);

comment on index public.batches_fefo_order_idx is
  'Steward — created by Dr Ziyaad Moolla. Serves select_batches_fefo''s bounded FEFO walk (D6, 20261001091000). Column order is the FEFO sort key; keep it in step with the function''s ORDER BY.';

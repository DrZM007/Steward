-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The ledger indexed by location on both sides (axis E remedy R2; plan
-- docs/superpowers/plans/2026-10-14-axis-e-remedies.md, approved 2026-10-14).
--
-- THE COST. At 278,520 movements in one organisation
-- (docs/superpowers/plans/2026-10-14-axis-e-volume.md section 8) a quiet
-- department's movement page walked 46,400 rows of the organisation's ledger,
-- its own location's history fell back to a sequential scan of 185,530 rows,
-- and one location's reconciliation read 182,671 rows: no index led with the
-- organisation and a location, and the ledger's from side had no location
-- index at all.
--
-- THE CHANGE. One index per side, newest first, which is the order every
-- ledger list reads in. The measurement's probe showed the quiet page falling
-- from 12 ms to 0.28 ms through the two (a BitmapOr) with no query change, and
-- a from-side index cutting a location's reconciliation to that location's own
-- history. They are also what the D2 measurement proposed for a location
-- history screen (its section 8.7.2). Cost: two more index writes per
-- movement, about 100 bytes a row each.
-- ---------------------------------------------------------------------------

create index stock_movements_from_time_idx
  on public.stock_movements (org_id, from_location_id, occurred_at desc, id desc);

create index stock_movements_to_time_idx
  on public.stock_movements (org_id, to_location_id, occurred_at desc, id desc);

comment on index public.stock_movements_from_time_idx is
  'Steward — created by Dr Ziyaad Moolla. Axis E remedy R2 (20261014121000): a location''s outgoing history, newest first, for department movement lists, location history and the from side of a location''s reconciliation.';

comment on index public.stock_movements_to_time_idx is
  'Steward — created by Dr Ziyaad Moolla. Axis E remedy R2 (20261014121000): a location''s incoming history, newest first, for department movement lists and location history.';

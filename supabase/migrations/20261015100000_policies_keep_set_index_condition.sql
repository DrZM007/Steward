-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The visibility policies keep their set test an index condition (plan
-- docs/superpowers/plans/2026-10-15-org-wide-short-circuit.md §8, remedy A,
-- approved 2026-10-15).
--
-- THE REGRESSION. 20261015090000 wrote the batches, serials and
-- stock_ledger_snapshots policies as org_id = (select current_org_id()) and
-- ((select detail_org_wide()) or <set test>), so that an organisation-wide
-- viewer would not build an array of every batch. Measured at volume (§7 of the
-- plan), it did that, but inside the OR the set test id = ANY (visible_batch_ids())
-- can no longer be an index condition: a department member's 50-row read of
-- batches became a scan of the organisation's batches, filtering each against
-- the array. A quiet department walked 29,981 rows to return 19 (2.2 ms to
-- 18.9 ms), and the cost follows the organisation's batch count, on every
-- department member's read.
--
-- THE CHANGE. The organisation-wide arm comes out of the three policies, which
-- return to their R1 form (20261014120000): org_id = (select current_org_id())
-- and <set test>, the set test an index condition on (org_id, id). The rule is
-- unchanged: for an organisation-wide viewer the set holds every batch, serial
-- or location of the organisation, so the rows seen are the same. Such a viewer
-- builds that set again (27 ms for a batch read at 30,000 batches): the residual
-- of the axis E remedies, on the few organisation-wide readers rather than the
-- many department ones. The list functions keep their short circuit; there v_all
-- is a variable that their custom plans fold to a constant. Generated from the
-- live policies with an edit that had to match exactly once in each.
-- ---------------------------------------------------------------------------

alter policy batches_select on public.batches
  using (((org_id = ( SELECT steward_private.current_org_id() AS current_org_id)) AND ((id = ANY (( SELECT steward_private.visible_batch_ids() AS visible_batch_ids)::uuid[])))));

alter policy serials_select on public.serials
  using (((org_id = ( SELECT steward_private.current_org_id() AS current_org_id)) AND ((id = ANY (( SELECT steward_private.visible_serial_ids() AS visible_serial_ids)::uuid[])))));

alter policy stock_ledger_snapshots_select on public.stock_ledger_snapshots
  using (((org_id = ( SELECT steward_private.current_org_id() AS current_org_id)) AND ((location_id = ANY (( SELECT steward_private.visible_location_ids() AS visible_location_ids)::uuid[])))));

# Axis E remedies — the scoped read paths at volume

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** written 2026-10-14, awaiting the author's decisions in §6.
**Date:** 2026-10-14
**Source:** the axis E measurement, `docs/superpowers/plans/2026-10-14-axis-e-volume.md` §8 (one
run at 371,360 ledger rows, 278,520 in the measured organisation, 2,002 locations).

Four remedies, smallest and largest gain first. Each is test-first, its own migration and commit,
and is verified afterwards by re-running `scripts/measure-scoped-reads.cjs` with the database to
itself.

---

## R1. Evaluate the caller's organisation and reach once per query, not once per row (E6, part of E5)

**Measured.** `visible_location_ids()` runs `detail_org_wide()` and `current_org_id()` once for
every location in the organisation: 2,002 of each, 83–102 ms, for every reader, on every list
call. That is 85–99% of every list call's server time; the list statements themselves cost
0.02–12 ms. The same pattern runs `current_org_id()` once per row in the `batches`, `serials`
and `stock_ledger_snapshots` policies and in `visible_batch_ids()` / `visible_serial_ids()` (6,544
calls for one Lab read of `batches`).

**Change.**

- `visible_location_ids()`: read the organisation and the organisation-wide flag once, as
  scalar subqueries (`(select steward_private.current_org_id())`), which Postgres evaluates once
  per query; and for a member without organisation-wide reach, start from the member's own scoped
  assignments and find the locations under each scope through the path index (`locations_path_gist_idx`),
  instead of testing every location of the organisation. Same rule, same result.
- `visible_batch_ids()`, `visible_serial_ids()` and the three policies: the same scalar-subquery
  form for `current_org_id()`.
- A structural gate: no policy and no visibility helper calls a `steward_private` function except
  inside a scalar subquery (read from `pg_policies` and the function bodies, with a negative
  control).
- A test that counts helper calls (`track_functions`, as the harness does): one list call
  executes `detail_org_wide()` and `current_org_id()` a bounded number of times, whatever the
  number of locations.

**Expected.** About 85 ms off every list call at 2,000 locations (0.45 s at 10,000). No schema
change, no extra write.

## R2. Two location indexes on the ledger (E1 movements, E4, and D2's location history)

**Measured.** A quiet department's movement page walks 46,400 rows of the organisation's ledger
(12 ms); its own location's history falls back to a sequential scan of 185,530 rows (80 ms);
reconciling one location reads 182,671 rows because the ledger's from side has no location index.

**Change.** `(org_id, from_location_id, occurred_at desc, id desc)` and `(org_id,
to_location_id, occurred_at desc, id desc)` on `stock_movements`. The probe showed the quiet page
falling to 0.28 ms through the two (a BitmapOr) with no query change, and a from-side index cutting
reconciliation to the location's own history (1.3 ms quiet, 12.8 ms Lab). The same pair is what
D2 §8.7.2 proposed for a location-history screen.

**Cost.** Two more index writes per movement, about 100 bytes a row each (D2 §8.4 measured the
comparable `item_time_idx` at up to 0.3 ms of server time per movement). Optionally drop
`stock_movements_to_idx (to_location_id, item_id)` later if nothing still needs it; not proposed
now (it serves the foreign-key checks on item and destination, D2 §8.3, and `visible_batch_ids()`
until R4).

## R3. Transfers: location indexes, an open-transfers index, and custom plans (E1 transfers, E3)

**Measured.** Every department transfer list walks all 37,110 transfers (10–15 ms); overdue-only
walks them too. **The plan cache switched `list_transfers` to generic plans**, under which its
catch-all filters (`$1 is null or status = $1`) cannot use a partial or location index, which is
why the open-transfers probe index went unused.

**Change.**

- `set plan_cache_mode = force_custom_plan` on the six list functions (`list_transfers`,
  `list_transfer_discrepancies`, `list_stock_holdings`, `list_stock_movements`,
  `list_stock_movements_by_seq`, `list_audit_log`). D2 §8.7.3 proposed this as a guard; this run is
  the evidence that one of them does switch.
- `(org_id, from_location_id, dispatched_at desc, id desc)` and the same on `to_location_id` on
  `transfers`, and `(org_id, dispatched_at desc, id desc) where status in ('dispatched',
  'part_received')`.
- Verified by the harness: the E3 and E1 transfer shapes must use the new indexes.

**Cost.** Three index writes per transfer (transfers are far fewer than movements).

## R4. Batch and serial visibility without walking the ledger (E5)

**Measured.** For a member without organisation-wide reach, `visible_batch_ids()` collects every
batch from every movement ever made into the member's locations: 187 ms for the Lab (13,560
movements, about half of it R1's per-row helper calls), and every client read of `batches` or
`serials` pays it. At 10M movements that is roughly 3.5 s per read. A covering index did not help.

**Options.**

- (a) **R1 only.** Removes the per-row helper calls; the walk stays, growing with the department's
  history (an estimated 1 s per read at 10M).
- (b) **A maintained "has been at" set** (recommended): `steward_private.batch_locations` and
  `serial_locations`, `(org_id, batch_id, location_id)` with a primary key, written by
  `record_movement_impl` when stock arrives at a location (`insert ... on conflict do nothing`), and
  backfilled from the ledger once. Visibility becomes "batches at a visible location", a lookup the
  size of the answer. The author's rule (A4 Q2: batches and serials that have touched a visible
  location) is unchanged. Costs one upsert per batch- or serial-tracked arrival, and two new
  tenant tables carrying `org_id`, forced RLS, composite tenant keys and no client grants (every
  gate applies to them).

## 5. Order and verification

R1, then R2 and R3 (indexes only, independent), then R4 if chosen. Each test-first; the full suite
and the cross-tenant probe once over all of them, never together; then the axis E harness again,
the database to itself, with §8's table as the comparison.

## 6. Decisions for the author

- **Q1. R1** (recommended: the largest gain, no schema change).
- **Q2. R2**, the two ledger location indexes (recommended).
- **Q3. R3**, custom plans and the transfer indexes (recommended).
- **Q4. R4**: (b) the maintained set (recommended for the 10M target) or (a) R1 only for now.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

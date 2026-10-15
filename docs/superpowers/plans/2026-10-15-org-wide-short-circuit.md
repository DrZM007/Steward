# Organisation-wide viewers skip the visible set

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-15** as written (the author's "keep going" on the plan).
**Date:** 2026-10-15
**Source:** the residual in `docs/superpowers/plans/2026-10-14-axis-e-remedies.md` §7. Every
function and policy named here was read from the live catalogue on 2026-10-15.

## 1. The cost

After R1–R4, a member with organisation-wide reach still pays for a visible set that, for them,
is simply "everything in the organisation":

- **Batch and serial reads.** The `batches` and `serials` policies test every row against
  `visible_batch_ids()` / `visible_serial_ids()`, which for an organisation-wide viewer build an
  array of every batch or serial in the organisation: 17 ms to build, 27 ms for a 50-row client
  read of `batches`, at 30,000 batches. Both grow with the number of batches; at the 10M target,
  with hundreds of thousands, an estimated few hundred milliseconds per read.
- **List calls.** The five list functions and `select_batches_fefo` build
  `visible_location_ids()` (every location, 2,002 here) and carry it into the list statement as an
  array: 5–17 ms per call for an organisation-wide viewer, against 1.0–1.6 ms for a department
  member. It grows with the number of locations.
- **`stock_ledger_snapshots`** has the same policy shape over locations (no rows today).

## 2. The change

Ask "does the caller have organisation-wide reach?" first, once, and build the set only when the
answer is no. The rule is unchanged: an organisation-wide viewer sees everything in the
organisation, and everyone else what the visible sets say.

1. **Three policies** (`batches_select`, `serials_select`, `stock_ledger_snapshots_select`):
   `org_id = (select current_org_id()) and ((select detail_org_wide()) or <the existing set
   test>)`. Postgres evaluates the arguments of an OR in order and stops at the first true one,
   and a scalar subquery runs only when first referenced, so for an organisation-wide viewer the
   set is never built. The test in §3 counts it rather than assuming it.
2. **Six functions** (`list_stock_holdings`, `list_stock_movements`,
   `list_stock_movements_by_seq`, `list_transfers`, `list_transfer_discrepancies`,
   `select_batches_fefo`): read `detail_org_wide()` once into a variable; build `v_visible` only
   when it is false; each filter becomes `(v_all or <the existing test>)`. The list functions are
   planned per call since R3, so for an organisation-wide viewer the planner sees `true or ...` and
   drops the filter. **A named location must still exist in the organisation**: for an
   organisation-wide viewer the check becomes "this location is in my organisation", which is
   exactly what membership of the old set meant (it held every location of the organisation), so a
   foreign or absent location is still refused alike.
3. **The helpers are unchanged**: `visible_batch_ids()` and the rest still answer correctly for
   any caller; the policies and functions simply stop asking when the answer is known.

Generated from the live definitions with anchored edits, as before; the policies' expressions are
their own deparsed text with the short circuit added.

## 3. Tests, failing first

In `tests/inventory/visibility-cost.test.ts`, counting executions with `track_functions`:

- An organisation-wide viewer's client read of `batches` runs `visible_batch_ids()` **zero** times
  (red today: once); a department member's runs it once (positive control).
- An organisation-wide viewer's `list_stock_holdings` call runs `visible_location_ids()` zero times
  (red today: once); a department member's once.
- Both see what they saw before: every batch, every holding for the organisation-wide viewer; only
  their department's for the member.

Unchanged and rerun: `detail-scoping.test.ts` (the visibility rule, the organisation-wide viewer
included), the pagination and transfer tests that refuse a foreign location exactly as an absent
one, the FEFO tests, the structural gates (R1's gate covers the new `(select detail_org_wide())`
calls), the full suite, and the cross-tenant probe.

## 4. Verification at volume

The axis E harness again (`--no-probes`, the database to itself). Expected: the organisation-wide
viewer's list calls near the department member's (about 1–2 ms) and its 50-row read of `batches`
down from 27 ms to a few. The harness's V2 shape calls `visible_batch_ids()` directly and will not
change; V3, the client read, is the one that measures this.

## 5. Cost and risk

No schema change and no new object. Each list call gains one `detail_org_wide()` read, which R1
made a single small query. The risk is a mistaken equivalence in the named-location check, which
the existing foreign-versus-absent tests cover.

## 6. Decision for the author

- **Q1. Approve as written.**

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

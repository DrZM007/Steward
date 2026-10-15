# Organisation-wide viewers skip the visible set

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-15** as written (the author's "keep going" on the plan); built
(`5520814`, `20261015090000`). **Measured at volume 2026-10-15 (§7): the list-function half works;
the policy half regressed department members' reads of `batches`. Remedy A approved 2026-10-15 (the
author: "ill go with your recommendation"; §8), built and measured (§9): department batch reads back
to 2.1–2.4 ms; the list functions keep the short circuit.**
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

## 7. Results at volume, 2026-10-15

The axis E harness again, the database to itself, `--no-probes`. The disk guard scaled 400,000 to
281,320 movements (210,990 in the measured organisation), against 277,120 (207,840) in the remedies
plan's §7 run, which is the comparison. Every control passed (C1–C9); the database was 24.2 MB
before, 342.8 MB seeded and 24.2 MB after. Server time is the median of three runs.

| Call | After R1–R4 (2026-10-14) | After the short circuit |
|---|---|---|
| Organisation-wide list calls (H1–H4, M1–M4, T1–T3) | 5.3–17.0 ms; `visible_location_ids` once each | **0.85–1.62 ms**; `visible_location_ids` not run |
| Organisation-wide client read of `batches`, 50 rows (V3) | 27.5 ms; `visible_batch_ids` once | **0.65 ms**; `visible_batch_ids` not run |
| Department list calls, Lab and quiet | 1.0–1.6 ms; `detail_org_wide` once | 1.3–3.0 ms; `detail_org_wide` twice; main statements unchanged |
| **Department client read of `batches`, 50 rows (V3), Lab** | 2.5 ms, 0 rows walked | **14.3 ms, 5,690 walked** |
| **The same, quiet department** | 2.2 ms, 0 walked | **18.9 ms, 29,981 walked** |
| Not touched by this change: organisation-wide `visible_batch_ids()` (V2); reconcile one location (R1) | 17.4 ms; 19.9 ms | 7.0 ms; 9.6 ms |

**The organisation-wide half works as planned.** Every list call and the batch read stopped building
the visible set; the helper counts show it, and the times fell to a department member's.

**The policy half regressed department members' batch reads.** V3 is `select id from public.batches
limit 50`. Before, the policy's `id = ANY (visible_batch_ids())` was an index condition: an index-only
scan of `batches_org_id_id_key` on `(org_id, id)`, nothing walked. Inside `(detail_org_wide() OR id =
ANY (...))` it cannot be one, so the planner scans the organisation's batches (`batches_expiry_idx`)
and tests every row against the array. The Lab member stopped after 5,690 rows, once 50 had matched;
the quiet member, with 19 visible batches, walked all 29,981 others. The cost follows the
organisation's batch count, not the member's: at about 0.6 µs a row, an organisation with a few
hundred thousand batches (the 10M target) would cost roughly 200 ms on every department member's
batch read, and a read without a limit walks the whole organisation every time (extrapolations).
The 27 ms the change removed from organisation-wide viewers, a handful of administrators, now falls,
growing, on department members, who are most readers. `serials_select` has the same shape (serials
were not seeded); `stock_ledger_snapshots_select` the same over locations (no rows yet).

**Department list calls** now run `detail_org_wide()` twice (the function's own read for `v_all`,
then again inside `visible_location_ids()`), the cost §5 named, and rose 0.2–1.7 ms. Calls this
change did not touch moved further between the two runs (V2 and R1 above), so one run cannot
separate that rise from variance.

**Why the tests did not catch it.** `visibility-cost.test.ts` counts helper executions, and those
were right. No test asserted a department reader's plan, and on the near-empty shared table it would
not have shown (Observation 128). The verification at volume in §4 found it, after the push.

## 8. The regression: options for the author

- **A. Put the three policies back to their R1 form and keep the list-function half**
  (recommended). Department batch reads return to about 2–3 ms with `id = ANY` an index condition
  again. The organisation-wide viewer's batch read returns to building the whole array (27 ms at
  30,000 batches, growing with batches): the residual as it stood on 2026-10-14, on the few readers
  rather than the many. The list functions keep their gain, since there `v_all` is a variable that
  R3's custom plans fold to a constant. Test first: a department member's `select id from
  public.batches limit 50`, planned against a seeded `batches` copy swapped in inside the rolled-back
  transaction (the tracking-mode test's method), must remove no rows by filter; red today. The
  short-circuit test's batches assertion (zero `visible_batch_ids()` runs for the organisation-wide
  viewer) goes back to one. Then the structural suite, the full suite, the probe and the harness.
- **B. Rewrite the policies so both arms can be index conditions**, for example `org_id = (select
  case when detail_org_wide() then current_org_id() end) or id = any ((select case when
  detail_org_wide() then '{}' else visible_batch_ids() end))`, hoping for a BitmapOr of two index
  scans. Unproven: whether the planner chooses it, with initplan values it cannot see at plan time,
  is what only a seeded copy shows. Its own plan with a harness probe first, worth it only if the
  organisation-wide residual matters before the 10M target.
- **C. Two permissive policies**, one for organisation-wide viewers and one for everyone else.
  Postgres combines permissive policies with OR into one expression, so this is expected to plan as
  today. Not recommended without a probe.

## 9. Remedy A, built and measured, 2026-10-15

Built as written (`5c6e60a`, migration `20261015100000_policies_keep_set_index_condition.sql`): the
three policies back to their R1 form, generated from the live definitions with an edit that had to
match exactly once in each; the list functions unchanged.

**Tests, red first.** In `visibility-cost.test.ts`, a department member's `select id from
public.batches limit 50`, planned against a copy of `batches` seeded with 5,000 batches the member
never had and swapped in under the real name (policies, RLS flags and grant recreated on the copy),
must use the set test as an index condition and remove no rows by filter. Red before the migration:
`Seq Scan`, 5,000 removed. The organisation-wide viewer's batch read builds the set once again (its
assertion back from zero to one). In `invariants.test.ts`, a 25th gate: no policy places an `= ANY`
set test inside an OR, with a coverage floor of three such policies and a negative control (red
before the migration, naming all three). Then the structural suite 64/64, the full suite 440/440
across 37 files (1,561 s), and the cross-tenant probe exit 0.

**The harness again** (`--no-probes`, the database to itself). The first attempt lost its connection
to the pooler while seeding; it rolled back cleanly (tables restored, no orphan, the database back to
25 MB once the abort finished) and the second ran in full: 274,880 movements, every control passed
(C1–C9), 24.5 MB before, 341.9 MB seeded, 24.7 MB after.

| Call | Short circuit (§7) | Remedy A |
|---|---|---|
| Department client read of `batches`, 50 rows (V3), Lab | 14.3 ms, 5,690 walked | **2.4 ms, 0 walked**, index-only scan of `batches_org_id_id_key` |
| The same, quiet department | 18.9 ms, 29,981 walked | **2.1 ms, 0 walked**, the same scan |
| Organisation-wide list calls (H1–H4, M1–M4, T1–T3) | 0.85–1.62 ms | 0.85–2.38 ms, `visible_location_ids` still not run |
| Department list calls, Lab and quiet | 1.3–3.0 ms | 1.3–2.5 ms |
| Organisation-wide client read of `batches` (V3) | 0.65 ms | 26.9 ms, `visible_batch_ids` once: the residual as on 2026-10-14 (27.5 ms) |

Department batch reads are back to their 2026-10-14 figures (2.5 and 2.2 ms), and the list functions
keep the short circuit's gain for organisation-wide viewers. **What remains** is the residual as it
stood before this plan: an organisation-wide viewer's read of `batches` (and `serials`) builds an
array of every batch in the organisation, 27 ms at 30,000 batches and growing with them. It falls on
the few organisation-wide readers. Option B (§8) is the route if it ever matters.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

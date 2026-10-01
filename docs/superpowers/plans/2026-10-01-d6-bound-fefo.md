# D6 — bound `select_batches_fefo`

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **done** 2026-10-01. Approved as written; bound kept a literal 200 (author:
changeable later, see §8). Migrations `20261001090000` and `20261001091000`. Results in §8.
**Date:** 2026-10-01
**Finding:** D6 (R3) from the round-two review.
**Prerequisite reading:** `SESSION-HANDOFF-2026-08-20.md` §6; this plan's §2 before any SQL.

---

## 1. What the review found, and how much it matters

`select_batches_fefo` orders every unexpired holding of the item at the location and runs
a cumulative-sum window over all of them. The review measured 2,110 ms over 300k candidate
holdings, with an external merge sort. Its own verdict: irrelevant at realistic batch
counts, but one bad data distribution makes it the slowest thing in the system.

So this is a **defensive bound against a pathological distribution**, not a hot-path
fix. It is still worth doing: it is small, and the unbounded form is the only movement-path
function whose cost grows with data the caller does not control.

The availability check before the window has the same shape: `sum(h.quantity)` over every
candidate holding, on every call. The review did not mention it. It is cheaper than the
sort but still linear, and it runs on the happy path.

## 2. The review's fix is unsafe as written

The review proposes `fetch first 200 rows` inside the ordered CTE, before the window. On
its own that introduces a **silent short issue**:

- The availability check sums *all* candidates, so it passes.
- The bounded CTE sees only the first 200 batches by expiry. If the request needs more,
  the allocation returned adds up to less than `p_quantity`.
- `issue_stock_fefo` loops over the allocation and issues each leg. It never checks that
  the legs add up to what was requested, so it returns success having issued less than asked.

That is the failure D2 refused to build: clamping instead of refusing, so the caller
believes it got everything. The difference here is worse. D2's lost data was a page the
client never saw. This would be stock the ledger says left the shelf, which never did, or
did and is now unaccounted for.

**The fix must refuse, not clamp.** If the bounded allocation falls short, the function
raises. It never returns a partial allocation.

## 3. The rewrite

1. **Allocate from the first 200 candidates** by `(expiry_date, created_at, batch_id)` —
   the existing sort key, unchanged — with the window over that bounded set only.
2. **If the allocation covers `p_quantity`, return it.** The full availability sum is not
   computed at all on this path. That removes the second linear scan from every
   successful call.
3. **If it falls short, work out why**, then compute the full availability sum (failure path
   only):
   - available < requested → the **existing** error, unchanged: `insufficient unexpired
     stock: % requested, only % available at this location`, SQLSTATE `22023`. Insufficiency
     is reported first because it is the more useful answer, and because that is what
     the function says today.
   - available ≥ requested → a **new** refusal, SQLSTATE `22023`: the issue would span more
     than 200 batches; issue it in parts, or name batches explicitly with `record_movement`.
     The message names both alternatives, per spec 9.
4. **Everything else is unchanged.** Resource checks run before the grant and in the same
   order. The expiry date is still the site's local date. `issue_stock_fefo` is not touched:
   its replay check runs before selection, so a replay never reaches the bound.
5. **The function gets a `comment on function`.** It has none today. The comment records the
   bound, the refuse-not-clamp reasoning, and that the availability sum is now failure-path
   only.
6. **Grants are restated at the end of the migration**: `revoke execute ... from public,
   anon`, then grant to `authenticated`. That is the standing rule after D2's
   `20260907130000`, even though `create or replace` keeps the existing grants.

**Conditional index.** A bounded query still *reads* every candidate row unless an index can
hand them over in expiry order. The cheap form above removes the external sort and the
window over 300k rows; it does not remove the scan. If the seeded measurement (§5) shows the
scan still dominates, add `batches (org_id, item_id, expiry_date, created_at, id)` so the
planner can walk batches in FEFO order and probe holdings per batch, stopping early. Batches
are written only on receipt, so that index costs little on writes. **Only if the
measurement asks for it.**

## 4. Tests — failing first

New, in `tests/inventory/fefo.test.ts`. Large fixtures are seeded as the owner with
`generate_series` rather than 200 `record_movement` calls (about 30 s of round trips to
Ireland, over the test timeout). `select_batches_fefo` reads only holdings and batches, so
the ledger is not needed for those cases. A comment will say so.

| Test | Against today's code | Against the naive review fix | Against this plan |
|---|---|---|---|
| 201 batches needed, stock sufficient → refused, SQLSTATE `22023`, not `42883` | fails (succeeds with 201 legs) | fails (succeeds short) | passes |
| exactly 200 batches needed → succeeds, legs sum to the request | passes | passes | passes |
| any successful allocation sums exactly to `p_quantity` (checked at 199, 200) | passes | passes | passes |
| 201 batches, stock insufficient → the existing insufficiency message | passes | passes | passes |
| `issue_stock_fefo` over the bound → refused, no legs written | fails | fails (writes 200 short legs) | passes |

The second row exists because **a guard that only ever blocks is an outage**. The case that
must be permitted gets the same care as the case that must be refused.

All existing FEFO tests must pass untouched, including "refuses a short allocation rather
than returning a partial one".

## 5. Measurement — with seeded volume, this time possible

Unlike D3, D6 is about volume, and volume can be seeded inside a transaction that always
rolls back. `scripts/measure-fefo.cjs`, same conventions as the D3 script:

- Seeds N batches and holdings for one item at one location with `generate_series`,
  runs `ANALYZE` on both tables inside the transaction so the planner sees the volume
  (the stats roll back with everything else), then times the function server-side and
  runs `EXPLAIN (ANALYZE, BUFFERS)` on its inner queries for the plan shape.
- **N = 300k**, to reproduce the review's 2,110 ms before claiming any improvement on it,
  and **N = 5**, a realistic case, to show no regression.
- **Before and after**, on the same seeding. If the baseline does not reproduce roughly
  2 s, that is reported rather than smoothed over.

## 6. Sequence

1. Measurement script; baseline at N = 300k and N = 5.
2. Failing tests (§4). Run `fefo.test.ts` and confirm the two expected failures.
3. Migration. `npx supabase db push --db-url "$STEWARD_DB_URL"`.
4. `fefo.test.ts`, then the full suite (background, redirected to a file, never through
   `tail`).
5. Re-measure. Add the conditional index only if §3 says so, as its own migration and
   commit.
6. Commit with the before/after numbers. Update `HANDOFF.md`.

## 8. Results, 2026-10-01

**Tests.** The four new tests behaved as §4 predicted: two failed against the old code
(refusal past the bound, FEFO issue past the bound), two passed, and all 14 in `fefo.test.ts`
passed after the migration. Full suite: **325 tests across 26 files**, all green (the 321
before plus the 4 new).

**Measurement** (`scripts/measure-fefo.cjs`, 300k batches at one location, rolled back):

| | Before | After |
|---|---|---|
| Function, warm runs | 1,040–2,140 ms | **1.9–2.8 ms** |
| Function, first run | 2,667 ms | 318 ms (cold cache) |
| Allocation plan | external merge sort, spills to disk | Index Only Scan on `batches_fefo_order_idx`, no sort, no spill |
| Availability sum on a successful call | 445–650 ms | not run |

**What the measurement found that the review did not:**
1. The availability sum cost 40% of the time, on every call including successful ones.
2. Neither query constrained the batches side, so the planner read and sorted **every batch
   in the database** before joining. The bound alone (282–476 ms) barely helped until the
   batches side was scoped; scoped, the existing `(org_id, expiry_date)` index got it to
   2–237 ms, and the dedicated FEFO-order index to a steady 2–7 ms. So the conditional index
   in §3 was required, and was added as its own migration.

**The bound.** Kept as a literal 200. Changing it later is one `create or replace`; making it
per-organisation is an additive column, since no caller passes or stores it. It is a literal
on purpose: a plpgsql variable in `LIMIT` becomes a parameter that a generic plan cannot see.

**A cost of the method, now fixed.** Each 300k run rolls back, but rollback leaves every
seeded row as a dead tuple. Four runs left `batches` at 206 MB and `stock_holdings` at 166 MB
with stale statistics, and the fifth run stalled. A plain `VACUUM (ANALYZE)` cleared it, and
the script now vacuums after its own rollback. **The disk space was not returned:** the
database sits at 320 MB of the free tier's 500 MB. `VACUUM FULL` on the two (empty) tables
would return it; it was not run, because the session's safety layer reserved that for the
author.

## 7. Out of scope

D8 (grant ceremony), C4 (`convert_quantity` anchor), the D2 index-selection measurement,
and Task 6. The D2 measurement needs the same seeding technique and could reuse the D6
script, so it is the natural next item, but it is a separate decision.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

# D2 follow-up — index selection on the ledger, measured at volume

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **done** 2026-10-12. Approved as written (author: approve; push only when asked).
The prerequisite `VACUUM FULL public.batches, public.stock_holdings` was run on the author's
approval the same day: 373 MB to 15 MB. Results and follow-ups in §8.
**Date:** 2026-10-12
**Finding:** "What D2 left open", `docs/superpowers/SESSION-HANDOFF-2026-09-08.md` §3, and the
D5 concern that `stock_movements_item_time_idx` may be dead weight on the hottest write table.
**Prerequisite reading:** this plan's §2 before any SQL.

This is a measurement. It changes no schema, no function and no index. Anything it
recommends becomes its own plan.

---

## 1. The question

At realistic volume, which index does `list_stock_movements` actually use for each of its
filter shapes, and does `stock_movements_item_time_idx` earn its write cost?

Every D2 probe ran against an empty table, where cost estimates are degenerate and plan
choice proves nothing. The 09-08 handoff says not to assume either answer.

## 2. What the catalogue already says (read-only, 2026-10-12)

### 2.1 The indexes

Eleven indexes on `stock_movements`. `idx_scan` counts come from test traffic on a 70-row
table, so they show which indexes the planner can reach at all, not which it would prefer at
volume.

| Index | Definition | `idx_scan` | Consumer found in SQL |
|---|---|---|---|
| `stock_movements_pkey` | `(id)` | 184 | cursor lookup, reversal, serial state |
| `stock_movements_idempotent` | unique `(org_id, client_generated_id)` | 1,653 | replay check in `record_movement_impl` |
| `stock_movements_org_time_idx` | `(org_id, occurred_at desc, id desc)` | 222 | `list_stock_movements`, unfiltered |
| `stock_movements_item_time_idx` | `(org_id, item_id, occurred_at desc, id desc)` | **0** | `list_stock_movements`, item filter (intended) |
| `stock_movements_org_seq_idx` | `(org_id, seq)` | 79 | `list_stock_movements_by_seq` |
| `stock_movements_seq_idx` | unique `(seq)` | 18 | identity uniqueness |
| `stock_movements_to_idx` | `(to_location_id, item_id)` | 87 | FK check on location delete (to side) |
| `stock_movements_operation_idx` | `(org_id, operation_id)` where not null | 91 | FEFO replay in `issue_stock_fefo` |
| `stock_movements_one_reversal_per_movement` | unique `(reverses_id)` where not null | 76 | reversal uniqueness and the "already reversed" checks |
| `stock_movements_reverses_idx` | `(reverses_id)` where not null | **0** | **none: same column and predicate as the unique index above** |
| `stock_movements_backdated_idx` | `(org_id, occurred_at desc)` where `is_backdated` | 0 | none yet; kept by the D5 decision for the backdating report |

`_from_idx` and `_batch_idx` no longer exist; D5 dropped them in `efe2fd7`.

### 2.2 Every reader of the table

Seven functions read `stock_movements`. Five are served by an index that matches their
predicate exactly (pkey, idempotent, operation, the reversal unique index). Two are not:

- **`list_stock_movements` and `list_stock_movements_by_seq`.** Their filters are written as
  catch-alls: `(p_item_id is null or m.item_id = p_item_id)`, the same for the location pair,
  and `(p_after_id is null or (m.occurred_at, m.id) < (v_after_at, p_after_id))` for the
  cursor. Both functions are **plpgsql**, so the statement is planned through the plan cache:
  the first five calls in a session get custom plans, in which the parameter values are known
  and each catch-all folds away. From the sixth call the plan cache may switch to a **generic
  plan**, in which `$2 is null or item_id = $2` cannot be an index condition at all. A generic
  plan would walk `org_time_idx` and filter, and for an item with few movements, or none, that
  walk covers the organisation's whole history to fill one page. The D2 probes used literal
  values, so they could only ever have seen custom plans. **Whether the switch happens, and
  what it costs, is the real form of the D2 question.**
- **`steward_private.block_tracking_mode_change`**, the trigger behind "tracking mode is
  immutable once a movement exists". It runs `exists (select 1 from public.stock_movements m
  where m.item_id = $1)` with no `org_id`. No index leads with `item_id`, so at volume this is a
  scan across every tenant's movements. It runs only when an update actually changes the
  tracking mode, and its worst case is the permitted one (an item with no movements, where the
  scan finds nothing and has to read everything).

Foreign-key checks are readers too. A delete on `items`, `batches`, `serials` or `locations`
(the from side) checks `stock_movements` with no supporting index. They matter only if those
parents are ever deleted in normal operation.

### 2.3 Two platform facts that shape the method

1. **The database is at 373 MB of the free tier's 500 MB, and all 358 MB of the bloat is in
   indexes.** The heaps of `batches` and `stock_holdings` are 8 kB each; their indexes are 210
   MB and 148 MB. A plain VACUUM truncated the heaps after the D6 runs but cannot return index
   pages. So D6's method (seed the real table, roll back, vacuum) would leave permanent index
   bloat on `stock_movements`, roughly 0.4 kB per seeded row across its eleven indexes. At
   400k rows that is about 160 MB the author would have to reclaim again.
2. **`auto_explain` is preloaded, and its settings can be set per transaction**, including
   `auto_explain.log_level = notice` and `log_nested_statements = on`. `LOAD` is refused but is
   not needed. The plan of each statement inside a function therefore comes back to the client
   as a NOTICE. The function's own plan can be read directly, call by call, with no copy of
   its SQL that could drift from the real one.

## 3. Hypotheses, and what each result decides

| | Hypothesis | If confirmed | If refuted |
|---|---|---|---|
| H1 | In a realistic call sequence, `list_stock_movements` switches to a generic plan, and that plan is slow for rare items, new items, quiet locations and deep pages | Follow-up plan: make the list functions custom-planned (function-level `set plan_cache_mode = force_custom_plan`, or one statement per filter combination). `list_stock_holdings` and `list_audit_log` share the pattern and would share the remedy | Record why the plan cache stays custom. Note that this depends on statistics, so the follow-up may still pin it as a structural guard |
| H2 | Custom plans for item-filtered calls use `item_time_idx` and are fast across the item distribution | Keep the index. It is not dead weight | If it is never chosen, propose dropping it, as its own migration and only on approval |
| H3 | Location-filtered calls have no matching index and walk the organisation's history | Design question for later: a location index pair plus a query rewrite. Not decided here | Record which plan serves them |
| H4 | `list_stock_movements_by_seq` deep pages degrade the same way under a generic plan | Same remedy as H1 | Record |
| H5 | `reverses_idx` duplicates `one_reversal_per_movement` | Propose dropping it (own migration, on approval). Catalogue evidence already supports this; the run adds its write cost | n/a |
| H6 | The tracking-mode trigger scans every tenant's movements; adding `org_id` lets `item_time_idx` serve it | Small test-first fix, own plan. It also gives `item_time_idx` a second consumer | Record |

The write-cost half of "dead weight" is measured directly: bulk-insert time with and without
`item_time_idx`, and every index's size per row at volume.

## 4. Method: seed a copy, swap it in, roll back

Everything runs in **one transaction that always rolls back**, on one connection, in
`scripts/measure-movement-index-selection.cjs`.

1. **Fixture**, as `measure-fefo.cjs` builds it: an organisation, an active member with a
   role, a unit, and real rows for the items and locations the function is called with (it
   checks they exist in the caller's organisation, resource before grant). Items: common,
   mid, rare, new. Locations: a site, a busy location, a quiet one.
2. **Copy.** `create table public.stock_movements_d2 (like public.stock_movements including
   all)`. That copies columns, defaults, the `seq` identity, check constraints and every index.
   It does not copy triggers, foreign keys, policies or grants, none of which affect a plan on
   this path. Control C1 proves the index set matches.
3. **Seed the copy** with `generate_series`, server-side (design in §4.1). The real table is
   not touched and not locked during seeding.
4. **Swap.** Rename `public.stock_movements` to `stock_movements_real`, then the copy to
   `stock_movements`. The functions resolve the name when they plan, so from here they read the
   copy. This takes an ACCESS EXCLUSIVE lock on the real table until the rollback, a few
   minutes, which blocks any other session that touches the ledger. Nothing else may run
   against `steward-dev` during a run.
5. **`ANALYZE`** the swapped table. The statistics roll back with everything else.
6. **Call the real functions** as the member, with `auto_explain` capturing every nested plan
   (§4.2).
7. **Direct probes** as `postgres`: the trigger query, with and without an `org_id`
   predicate; the foreign-key check shapes (`EXPLAIN` only, no row locks); and the write cost,
   as two timed inserts of 25,000 rows, the first with every index and the second after
   dropping the copy's `item_time_idx`. Every index's size per row is read at full volume.
8. **Roll back.** The renames revert, and the copy's files are deleted outright, so a rolled-back
   `CREATE TABLE` leaves no bloat behind. The fixture leaves a few dead rows in small tables,
   as every test run does. The standing rule "never seed volume without vacuuming after"
   exists to prevent residue. Here C8 proves there is none, and the script still runs a plain
   `VACUUM (ANALYZE)` on the fixture tables after the rollback.
9. **Post-run checks** (C8 to C10).

**Why the swap.** Seeding the real table measures the real function but leaves about 160 MB
of index bloat (§2.3). Explaining a copied query text against a scratch table leaves nothing,
but the copy can drift from the function and cannot show what the plan cache does across
calls. The swap keeps the real function, the real plan cache and the real table definition,
and leaves nothing behind. Its cost is the lock in step 4, acceptable on a development
database with nothing else running.

### 4.1 Seed design

Defaults below. The disk guard (§5) may scale the totals down, never the proportions.

| | Value | Reason |
|---|---|---|
| Measured organisation | 250,000 movements | the organisation every call is made as |
| Other tenants | 150,000 movements over 4 synthetic organisations | `org_id` selectivity is realistic only if other tenants exist |
| Time span | three years, inserted in time order | the heap's physical order matches a real append-only ledger, so the index correlation statistics are honest |
| Shared timestamps | about one event in ten is a group of three legs at one instant | what FEFO writes; exercises the `id` tiebreaker |
| Backdated | 1%, up to 30 days earlier, `is_backdated` true | gives the partial index realistic content |
| Items | common 5%; mid 0.4%; **rare exactly 20 rows**; **new 0 rows**; the rest over 2,000 synthetic ids with a skewed spread | rare and new are the worst cases for a filter walk |
| Locations | busy in 30% of rows; **quiet in exactly 20**; the rest over 40 synthetic ids | same reasoning, for the location filter |
| Movement mix | 50% to-only (receipt), 40% from-only (issue), 10% both (transfer) | satisfies the "has a side" check and makes the location OR non-trivial |
| `operation_id` | set on FEFO-style groups | realistic content for the partial index |
| `reverses_id` | null throughout | H5 is answered from the catalogue |

The volume is far below the 10M scale target. Plan choice does not need 10M rows, but walk
costs grow linearly with the rows read, so the report records rows and buffers read for every
call. Any 10M figure is then derived from those numbers and labelled as an extrapolation.

Bulk rows reference synthetic item and location ids that do not exist in `items` or
`locations`. The copy carries no foreign keys, and no list query joins those tables, so this
does not affect a plan. The measured items and locations are real rows.

### 4.2 Shapes and call protocol

Shapes, all at the default page of 50 unless marked:

| | Call |
|---|---|
| A | unfiltered, first page |
| B | unfiltered, deep page (cursor at about row 125,000 of the organisation's history) |
| C | common item, first page |
| D | common item, deep page (cursor about halfway through its history) |
| E | mid item, first page |
| F | rare item (20 rows, under one page) |
| G | new item (no rows) |
| H | busy location, first page |
| I | quiet location (20 rows) |
| J | common item at the busy location |
| K | `list_stock_movements_by_seq`, first page |
| L | `list_stock_movements_by_seq`, deep page |

Runs, in this order, because the plan cache remembers earlier calls in the session:

1. **Auto mode, realistic sequence.** A six times (the likeliest call, a ledger screen
   opening), then C, F, G, I, B, D. Separately, K six times then L. This is what a pooled
   production connection would see.
2. **Forced generic** (`set local plan_cache_mode = force_generic_plan`). Every shape, three
   times.
3. **Forced custom.** Every shape, three times.
4. **Candidate remedy check.** `alter function ... set plan_cache_mode = force_custom_plan`
   inside the transaction, then the run-1 sequence again. This shows whether the function-level
   setting removes any switch found in run 1. It is rolled back like everything else.

Captured for every call, from the `auto_explain` JSON: the ledger statement's plan shape (node
types and index names), custom or generic, rows, buffers and time, plus the call's total time.
Copy index names are mapped back to the originals by definition, so the report names the real
indexes.

## 5. Safety and controls

**Prerequisite: the author's `VACUUM FULL public.batches, public.stock_holdings`** (or `REINDEX
TABLE` on each; with 8 kB heaps the two reclaim the same space). At 373 MB, the disk guard
allows only about 120k seeded rows. After it, about 700k, which covers the 400k design plus the
50k write-cost rows. The pilot run can go first either
way, since 10k rows is about 6 MB.

**Disk guard.** Seeding runs in two steps. A pilot of 10,000 rows measures the copy's bytes per
row, then the script projects the peak database size for the full total. If the projection
passes 450 MB, it scales the totals down to fit, prints that it has done so, and records the
reduced volume in the results. It never seeds blind. The free tier goes read-only at 500 MB,
and a transaction's uncommitted table still counts while it exists.

**Timeouts and naming.** `application_name = 'steward-d2-measure'`; `statement_timeout` 10
min; `lock_timeout` 10 s for the renames, so the run fails rather than queueing behind another
session; `idle_in_transaction_session_timeout` 2 min, so a crashed client releases the lock
quickly. The script never issues `COMMIT`.

**Controls.** Each fails the run loudly rather than producing numbers.

| | Check | Why |
|---|---|---|
| C1 | The copy has exactly the original's index definitions (11 for 11, table name normalised) | a missing index would silently change every plan |
| C2 | After the swap, `count(*)` on `public.stock_movements` equals the seeded total, and `stock_movements_real` holds the original rows | proves the functions read the copy |
| C3 | Seeded counts match the design exactly for rare, quiet and new, and within 1% elsewhere | the worst cases must be what they claim |
| C4 | `reltuples` after `ANALYZE` within 5% of the seeded total | stale statistics would make plan choice meaningless again |
| C5 | Call 1 of run 1 classifies as custom; every run-2 call as generic; every run-3 call as custom | the custom/generic classifier is tested in both directions before its verdicts count |
| C6 | Row counts are 50 for full pages, 20 for rare and quiet, 0 for new; deep pages return only rows after the cursor, in order | the function still behaves correctly against the copy |
| C7 | Every call produced a nested plan for the ledger statement | zero captured plans must fail, not read as "nothing to report" |
| C8 | Database size after the run is within 2 MB of before | proves the method left nothing behind |
| C9 | After rollback, `stock_movements_real` and `stock_movements_d2` do not exist, and `public.stock_movements` holds its original rows | the swap fully reverted |
| C10 | After any client-side timeout, `pg_stat_activity` shows no orphaned `steward-d2-measure` query; terminate it if it does | the D6 run left one running |

## 6. Sequence

1. **Author:** the `VACUUM FULL` above, ideally before step 4.
2. Write `scripts/measure-movement-index-selection.cjs`, with the standard authorship header
   (`authorship.test.ts` covers `scripts/*.cjs`). Run the structural suite: 55/55 expected.
3. **Pilot**, 10,000 movements. All controls must pass. Read nothing into its plans; it exists
   to prove the harness and to measure bytes per row.
4. **Full run** at the guard's volume, 400k by default. Results to a JSON file in the scratch
   directory, and a summary to the console.
5. Fill §8: the plan and timing for each shape in each mode, the write cost, the index sizes,
   and a verdict on H1 to H6 with the follow-up each one implies. Any change is a separate
   plan.
6. Commit this plan and the script together. Update `HANDOFF.md` and memory. Push only if the
   author says so.

## 7. Out of scope

- Any index, function or migration change, including the remedies named in §3.
- `list_stock_holdings` and `list_audit_log`. They use the same catch-all pattern on other
  tables. If H1 is confirmed they would share the remedy, and the follow-up plan decides whether
  to measure them or reason from this result.
- Task 6 (transfers), D8's deferred ceremony deletion, the product name.
- Running `VACUUM FULL` itself. It is the author's.

## 8. Results, 2026-10-12

### 8.1 Runs and controls

| Run | Volume | Outcome |
|---|---|---|
| Pilot, first attempt | 10,000 | Stopped at seeding on an SQL error (`ORDER BY base_ts` was ambiguous, because the `occurred_at` CASE takes its output name from its ELSE branch). C8 and C9 passed: nothing was left behind |
| Pilot | 10,000 | Every control passed. Plans not read; 644 bytes per row |
| Full A | 400,000 | Every control passed. No plan costs captured |
| Full B | 400,000 | The pooler dropped the connection during run 1b. Node had no `error` listener, so the process died before its post-run checks. They were run by hand: transaction rolled back, names restored, ledger 70 rows, `ALTER FUNCTION` reverted, no lock, no orphan, server not restarted. Cause not established (no server log access). It matches the pooler drops already recorded for whole-suite runs (`SESSION-HANDOFF-2026-08-20.md` §7: a different file each time, project healthy throughout). The script now listens for `error` and reconnects for its checks |
| Full C | 400,000 | **Every control passed (C1 to C9; C10 not needed). The numbers below are from this run.** Run A agrees on every plan choice |

Database 14.8 MB before and after every run; peak 326 MB during the full runs. The real ledger
was never written.

**Deviations from §4, each to answer a question the plan asked:** plan costs captured from
run C onwards, because H1's "if refuted, record why" needs them; **run 1b** added (a fresh
plan cache whose first six calls are the most expensive shape, I); and the write cost measured
as three batches of 20,000 (with, without, with the index) rather than two of 25,000, so the
"with" figure brackets the "without".

### 8.2 What the functions actually run

Measured organisation 250,000 movements, 400,000 in the table. Warm times (the second or third
of three calls); "walked" is rows read and discarded by a filter.

| Shape | Custom plan: index, warm time | Generic plan: index, walked, warm time |
|---|---|---|
| A unfiltered, first page | org_time, 0.04 ms | org_time, 0, 0.06 ms |
| B unfiltered, deep page | org_time, 0.04 ms | org_time, 125,001, 37 ms |
| C common item | **item_time**, 0.07 ms | org_time, 938, 0.4 ms |
| D common item, deep page | **item_time**, 0.06 ms | org_time, 125,972, 36 ms |
| E mid item | **item_time**, 0.08 ms | org_time, 12,898, 3.8 ms |
| F rare item (20 rows) | **item_time**, 0.05 ms | org_time, 249,980, 70 ms |
| G new item (no rows) | **item_time**, 0.01 ms | org_time, 250,000, 70 ms |
| H busy location | org_time (110 walked), 0.07 ms | the same |
| **I quiet location (20 rows)** | **org_time, 249,980 walked, 62–98 ms** (5.6 s on a cold first call in run A) | the same, 73 ms |
| J common item at busy location | item_time (92 walked), 0.16 ms | org_time, 2,783, 0.9 ms |
| K by seq, first page | org_seq, 0.04 ms | org_seq, 0, 0.05 ms |
| L by seq, deep page | seq (30 walked), 0.05 ms | org_seq, 125,001, 38 ms |

**The plan cache never chose a generic plan**, in run 1 (cheap calls first) or run 1b (expensive
calls first). The costs say why. Postgres keeps a generic plan only once its estimated cost
falls below the average cost of the custom plans built so far:

| Function | Generic plan cost | Custom plan costs seen |
|---|---|---|
| `list_stock_movements` | **6,546.69** | 3.99 (A) to 208.76 (J); 3,505.02 for the quiet location (I) |
| `list_stock_movements_by_seq` | **1,193.46** | 3.76 (K), 4.16 (L) |

Every custom plan is costed below the generic one, so no mix of calls can make the average
exceed it. The likely reason the generic plan costs so much is that `v_limit` is a variable: in
a generic plan the planner cannot see the page size and assumes a tenth of the matching rows.
That is an inference from the plan, not separately measured. The margin at the worst shape is
about 1.9×.

Run 4 confirmed the candidate guard works: with `plan_cache_mode = force_custom_plan` set on
both functions, every call stayed custom with unchanged times.

### 8.3 Verdicts

| | Verdict | Evidence |
|---|---|---|
| H1 | **Refuted for this data.** The switch to a generic plan does not happen | Costs above; runs 1 and 1b |
| H2 | **Confirmed. Keep `item_time_idx`.** | Every item-filtered call uses it, at 0.01 to 0.2 ms. The only other path, the org_time walk, costs 70 ms for a rare or new item at 250k organisation rows |
| H3 | **Confirmed.** A location's history walks the organisation's ledger until it fills a page | Quiet location: 249,980 rows walked, 62–98 ms warm, 5.6 s cold. Busy locations are fast only because they fill a page early |
| H4 | **Refuted in practice, same reason as H1** | The generic deep page would walk 125,001 rows (38 ms), but is never chosen (1,193 against at most 4.16) |
| H5 | **Confirmed duplicate, negligible cost** | Same column and predicate as `one_reversal_per_movement`; both are partial on reversal rows only, so the duplicate costs a write only when a reversal is recorded |
| H6 | **Confirmed** | Trigger query as written: 1,360–1,540 ms at 400k rows, a full scan of `stock_movements_to_idx` across every tenant. With `and m.org_id = …`: 0.04 ms through `item_time_idx` |

Foreign-key checks on parent deletes: `item_id` and `to_location_id` use `to_idx`; `batch_id`,
`serial_id` and `from_location_id` are sequential scans. No client role holds DELETE on
`items`, `batches`, `serials`, `locations` or `organisations`, and no function deletes from
them, so these run only on owner-level deletes. Recorded, no action.

### 8.4 Cost side

Index sizes at 400k rows (bytes per row): `item_time_idx` 108, `org_time_idx` 104,
`org_seq_idx` 70, `idempotent` 64, `pkey` 43, `to_idx` 26, `seq_idx` 23, `operation_idx` 5,
`backdated_idx` 1, the two reversal indexes 0 (no reversal rows seeded). Heap 195. In total
about 0.64 kB per movement, 0.44 kB of it in indexes.

Write cost of `item_time_idx`, bulk inserts of 20,000 rows: 241–367 ms per 1,000 rows with it,
49–209 ms without, across runs A and C. **The spread between runs is too wide to give a precise
figure.** It is consistently the most expensive index to maintain, because its keys land at
random leaf pages (item order within an organisation), where `org_time` and `org_seq` append at
the right-hand edge. Per movement, that is at most about 0.3 ms of server time. A movement
already runs 30 to 44 statements (the D3 baseline) behind a ~150 ms round trip, so it does not
change the verdict.

### 8.5 At the 10M scale target (extrapolation)

Filter walks cost time in proportion to rows walked: 250,000 rows in 62–73 ms warm. At 10M rows
for one organisation, a quiet location's history would be roughly 2.5–3 s warm, and much worse
cold, since the 19,020 pages read at 250k would grow fortyfold and stop fitting in memory. The
tracking-mode trigger as written scans every tenant's rows: roughly 35–40 s at 10M in total.
**These are extrapolations, not measurements.**

### 8.6 Limits of this measurement

- The measured organisation is 62.5% of the table. That is why the custom deep page by `seq`
  uses the global `seq_idx` and discards 30 rows from other tenants. In a table where one tenant
  is a small share, the planner should prefer `org_seq_idx` instead. Not measured.
- Distributions are synthetic, and the free tier's timings are noisy (see the write cost).
- Cold-cache figures come from first calls and are indicative only.

### 8.7 Follow-ups, each its own plan and the author's call

1. **The tracking-mode trigger (H6). Done 2026-10-13**, on the author's "do trigger fix":
   migration `20261013090000_tracking_mode_check_by_org.sql`, test-first. The new test in
   `tests/inventory/movements.test.ts` captures the trigger's own query through `auto_explain`.
   It failed against the old code exactly as measured (`stock_movements_to_idx`, no `org_id`
   condition) and passes with an `(org_id, item_id)` index condition on `item_time_idx`. The
   existing refusal test now also asserts SQLSTATE 42501.
2. **Location history (H3).** A design question rather than a fix: an index per side,
   `(org_id, from_location_id, occurred_at desc, id desc)` and the same for `to_location_id`,
   with the OR rewritten as a merge of two ordered scans. Worth deciding before the interface
   stage designs a location-history screen.
3. **Pin the list functions to custom plans (H1/H4 guard).** `set plan_cache_mode =
   force_custom_plan` changes nothing today, since they already plan per call, and removes the
   dependence on a 1.9× cost margin. Same pattern in `list_stock_holdings` and `list_audit_log`.
   Optional.
4. **Drop `stock_movements_reverses_idx` (H5)** when another ledger migration is due. Not worth
   a migration of its own.
5. **No action** on `item_time_idx` (keep) or on the foreign-key scans.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

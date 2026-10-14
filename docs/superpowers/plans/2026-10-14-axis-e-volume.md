# Task 8 axis E — the scoped read paths, measured at volume

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **done 2026-10-14.** Approved as written ("Approve all") and run first, alone on the
database. Results in §8; remedies in `2026-10-14-axis-e-remedies.md`, built and measured the same
day (its §7).
**Date:** 2026-10-14
**Source:** axis E of `docs/superpowers/plans/2026-10-13-task-8-adversarial-pass.md` (§3), and §7
of `docs/superpowers/plans/2026-10-14-a4-detail-scoping.md`, which asked for the volume
measurements to be re-run on the scoped list functions.
**Prerequisite reading:** `docs/superpowers/plans/2026-10-12-d2-index-selection-measurement.md`
§4–§5 (the copy-and-swap method this generalises) and §8 (the numbers this is compared with).

This is a measurement. It changes no schema, function or index. Anything it recommends becomes
its own plan, for the author's decision.

---

## 1. The question

A4 put a visibility filter into every detail read: a member sees holdings, movements and
transfers only at locations where they hold a stock-handling key or `view_stock_detail`, and
batches and serials only once a movement has brought them to such a location. At the 10M scale
target, what does each read path cost for the three kinds of reader that now exist (an
organisation-wide viewer, a member of a busy department, a member of a quiet one), and does any
of them walk the organisation's whole history to answer a small question?

## 2. What the catalogue already says (read-only, 2026-10-14)

| Path | What it runs | Index that can serve it |
|---|---|---|
| `list_stock_holdings` | `org_id = $` and `location_id = any(visible)`, optional item and location, keyset on `id` | `stock_holdings_keyset_idx (org_id, id)`; `location_idx (location_id, item_id)`; `item_idx (org_id, item_id)` |
| `list_transfers` | `org_id = $`, either end `= any(visible)`, optional status, optional overdue, keyset on `(dispatched_at, id)` desc | `transfers_org_time_idx (org_id, dispatched_at desc, id desc)` only; nothing on status or either end |
| `list_stock_movements` | as D2 measured it, plus `from = any(visible) or to = any(visible)` | as D2 §8.2; still no index on `from_location_id` |
| `reconcile_holdings` | `movement_effects` (a view: the ledger's from side UNION ALL its to side) against holdings, for one location or one item | to side: `to_idx (to_location_id, item_id)`; **from side: no index on `from_location_id`**, so a location reconciliation can only reach its from side through an `org_id`-led index |
| `visible_location_ids()` | every location of the organisation, tested against each of the caller's scoped assignments by `<@` | `locations_org_idx`, the path GiST |
| `visible_batch_ids()`, `visible_serial_ids()` | for a department member: `distinct batch_id` over every movement **into** a visible location; for an organisation-wide viewer, every batch | `to_idx (to_location_id, item_id)`, which does not carry `batch_id`, so each entry costs a heap fetch |
| RLS on `batches`, `serials` | `id = any((select visible_*_ids())::uuid[])`, the helper evaluated once per query | as above |

Two facts that shape the method:

1. **`steward_private.movement_effects` is a view, and a view binds to its table by OID, not by
   name.** D2's swap renamed the real ledger away and the copy into its name; a view over the
   ledger would have gone on reading the real table. `reconcile_holdings` reads the ledger only
   through this view, so the swap must also replace the view inside the transaction, or the
   reconciliation numbers would silently come from the 715-row real ledger.
2. **Policies, RLS flags and grants belong to the table, not its name**, and `LIKE ... INCLUDING
   ALL` copies none of them. A client `SELECT` on a swapped-in copy of `batches` would see no RLS
   and have no grant. Measuring the batch policy needs the policy, the flags and the grant
   recreated on the copy, all inside the transaction.

The database is 20 MB; the free tier's cap is 500 MB.

## 3. Hypotheses, and what each result decides

| | Hypothesis | If confirmed | If refuted |
|---|---|---|---|
| E1 | For a department member, unfiltered `list_stock_holdings`, `list_stock_movements` and `list_transfers` walk the organisation's history in key order and discard everything outside the department, so a quiet department's first page costs a walk of the whole organisation (D2's H3, now on every screen of a department member) | Follow-up plan: drive the department case from the visible locations (location-led indexes per side, or one query per visible location merged), decided per function | Record which plan serves it and why |
| E2 | For an organisation-wide viewer the visibility test adds a per-row array membership check to fast paths; with thousands of locations it costs more than the page | Follow-up: skip the filter when `detail_org_wide()` is true | Record the cost |
| E3 | `list_transfers(p_overdue_only => true)` walks every transfer the organisation ever made to find the few still open | Follow-up: a partial index on open transfers | Record |
| E4 | `reconcile_holdings` for a location reads the organisation's whole ledger, because the from side has no location index | Follow-up: a from-side index (the same one D2 §8.7.2 proposed for location history), so one index serves both needs | Record |
| E5 | `visible_batch_ids()` for a busy department costs time in proportion to every movement ever made into its locations, and every client read of `batches` or `serials` pays it once | Follow-up: options are a covering index `(to_location_id) include (batch_id)`, or a maintained "batch has been at location" set written by the ledger write | Record |
| E6 | `visible_location_ids()` is cheap at thousands of locations | none | Follow-up for the helper |

## 4. Method: seed copies, swap them in, roll back

`scripts/measure-scoped-reads.cjs`, built from `measure-movement-index-selection.cjs`'s harness
(connection `error` listener, controls that fail the run, auto_explain NOTICE capture, the disk
guard). Everything runs in **one transaction that always rolls back**.

1. **Fixture**, real rows: an organisation (its in-transit location is created by trigger), one
   site, **2,000 departments** under it (so the visible set can be large), items, a unit, and
   four members: an organisation-wide viewer (`view_stock_detail` organisation-wide), a member
   of a busy department (`issue_stock` at the "Lab"), a member of a quiet department
   (`issue_stock` at a department with 0.1% of the traffic), and a member with no keys.
2. **Copies**: `stock_movements`, `stock_holdings`, `transfers`, `batches`, each `LIKE ...
   INCLUDING ALL`, seeded with `generate_series`, server-side.
3. **Swap** all four under their real names; **replace `movement_effects`** with its own
   definition (which now resolves to the copy); recreate on the `batches` copy its RLS flags, its
   `batches_select` policy (text read from `pg_policies`, not retyped) and the `authenticated`
   SELECT grant. `ANALYZE` the copies.
4. **Call the real functions** as each member, with auto_explain capturing every nested plan,
   three calls per shape (the first is cold, the second and third warm). Direct client `SELECT`s
   on `batches` as each member exercise the policy.
5. **Probes as `postgres`**: `reconcile_holdings_full` for the measured organisation (the
   scheduled, owner-tier reconciliation), and `EXPLAIN` of the candidate remedies' index shapes
   on the copies (a `from_location_id` index; a partial open-transfers index; a covering
   `to_location_id include (batch_id)` index), each created and dropped inside the transaction.
   These show what a remedy would buy without deciding one.
6. **Roll back.** Every copy's files are deleted; the view, policy and grants revert.

### 4.1 Seed design

Defaults; the disk guard may scale the totals down, never the proportions.

| | Value | Reason |
|---|---|---|
| Ledger | 300,000 movements in the measured organisation, 100,000 over four synthetic tenants, three years in time order | as D2, so §8.2's numbers compare directly |
| Placement | the Lab 5% of movements, the quiet department 0.1% (300), the rest over the other departments with a skew | E1 needs a busy and a quiet department |
| Batches | 30,000 in the measured organisation; 60% of movements batch-tracked | E5 needs realistic batch counts per department |
| Coherence | each placement opens with a large receipt and every later movement out of it is small, so no placement ever goes negative; holdings are then **computed from the seeded ledger** | `reconcile_holdings` must return nothing on a coherent ledger, so its time is the time to prove "clean", not to list differences. Control C5 below |
| Transfers | 40,000 in the measured organisation: 97% closed, 3% open, a third of those overdue | E3 is about finding the few open ones in a long history |

Bulk rows of other tenants reference synthetic ids. The copies carry no foreign keys, and the
measured organisation's rows reference real locations and items.

### 4.2 Shapes

For each reader (organisation-wide, busy department, quiet department) where it applies:

| | Call |
|---|---|
| H1–H4 | `list_stock_holdings`: unfiltered; item filter; own location; deep page |
| M1–M4 | `list_stock_movements`: unfiltered; item filter; own location; deep page (compared with D2 §8.2 for the organisation-wide viewer) |
| T1–T3 | `list_transfers`: unfiltered; `status => 'dispatched'`; overdue only |
| R1–R2 | `reconcile_holdings`: one location; one item (needs `view_reports`, granted for this) |
| V1–V3 | `visible_location_ids()`, `visible_batch_ids()`, a client `SELECT ... from batches limit 50` |

## 5. Safety and controls

**The database to itself.** The swap holds ACCESS EXCLUSIVE locks on the ledger, holdings,
transfers and batches for the run (minutes). No suite, no probe, no other session; checked
through `pg_stat_activity` before starting, and `lock_timeout` 10 s so the run fails rather
than queueing. `application_name = 'steward-axis-e'`, `statement_timeout` 10 min,
`idle_in_transaction_session_timeout` 2 min. The script never issues `COMMIT`.

**Disk guard** as D2: a 10,000-row pilot of each copy measures bytes per row, the script
projects the peak, and scales down if the projection passes 450 MB.

| | Check | Why |
|---|---|---|
| C1 | Each copy has exactly its original's index definitions | a missing index changes every plan |
| C2 | After the swap each name holds the seeded count, and each `_real` table its original count | proves the functions read the copies |
| C3 | `movement_effects` depends on the copy's OID, and its row count equals the copy's two sides | the view trap in §2 |
| C4 | The `batches` copy has RLS enabled and forced, `batches_select` with the original's text, and the grant; the no-keys member sees zero batches, the organisation-wide viewer sees all | the policy really is in force, in both directions |
| C5 | `reconcile_holdings_full` for the measured organisation returns zero rows | the seed is coherent, so reconciliation times are honest |
| C6 | Every call produced a nested plan for its main statement | zero captured plans must fail |
| C7 | Row counts: full pages 50; the quiet department's holdings and movements equal the seeded counts; the no-keys member gets zero rows from every list | the functions still behave correctly on the copies |
| C8 | Database size after the run within 2 MB of before | nothing left behind |
| C9 | After rollback no `_real` or copy table exists, and every real table holds its original rows | the swap fully reverted |
| C10 | No orphaned `steward-axis-e` backend after a client-side timeout; terminate it if there is one | the D6 run left one running |

## 6. Sequence

1. Write the script, with the authorship header. Structural suite (59 expected).
2. **Pilot** at 10,000 movements: every control must pass; plans not read.
3. **Full run** at the guard's volume. Results to a JSON file in the scratch directory.
4. §8 of this plan: plan and time per shape and reader, rows walked, a verdict on E1–E6, and
   10M figures labelled as extrapolations from rows read.
5. A follow-up plan for whatever E1–E6 confirm, for the author's decision. Nothing is changed
   by this plan.
6. Commit this plan and the script. Update `HANDOFF.md` and memory. Push only when asked.

## 7. Out of scope

- Any schema, index or function change, including every remedy named in §3.
- `list_audit_log` (organisation-wide only since A5; no visibility filter) and
  `list_transfer_discrepancies` (keyed by one transfer).
- Serials at volume: `visible_serial_ids()` has the same shape as `visible_batch_ids()`; E5's
  verdict carries over, stated as reasoning, not measurement.
- Load and concurrency (axis D), and anything above the free tier's limits.

## 8. Results, 2026-10-14

### 8.1 Runs and controls

| Run | Volume | Outcome |
|---|---|---|
| Pilots 1–3 | 10,000 | Each stopped at a control or an SQL error before measuring: a parameter used both as `uuid` and `text`; two synthetic tenants sharing location ids (a holdings key collision); the Lab-share control too tight for 750 blocks (now four standard deviations). C8 and C9 passed every time |
| Pilot 4 | 10,000 | Ran 40 minutes in the measuring phase, then the machine lost DNS and the connection dropped. **The harness was measuring its own logging**: at a 0 ms threshold auto_explain sent a plan notice for every execution of the helper functions that the batches policy and `visible_location_ids()` call once per row. Server state checked by hand afterwards: no orphan, no locks, every table restored |
| Pilot 5 | 10,000 | Method changed (below). Baseline complete, every control passed; two probe bugs found and fixed (the probe re-enabled 0 ms logging; the rewritten-query EXPLAIN ran as a client role, which may not read the ledger) |
| **Full** | **371,360** (the disk guard scaled 400,000 down; 278,520 in the measured organisation) | **Every control passed (C1–C9; C10 not needed). The numbers below are from this run.** Database 22.5 MB before, 335.7 MB after seeding, 387.4 MB at the largest probe, 22.6 MB after |

**Method change after pilot 4**, recorded as Observation 132: per call, (1) a correctness call with
logging off, checked against an oracle query, with the helper functions it executed counted from
`pg_stat_xact_user_functions` (`track_functions = all` for the transaction); (2) three
`EXPLAIN (ANALYZE, TIMING OFF)` runs of the top-level call for server time; (3) one capture call
with auto_explain at 0.5 ms, above a helper body's tens of microseconds. C6 became "the slowest
call's main plan was captured" (all 46 were). Main-statement times from pass 3 are inflated by
instrumentation where a statement calls helpers per row (`visible_location_ids()` shows 934 ms
captured against 83 ms server); server time from pass 2 is the figure used.

Seeded: ledger 371,360 rows (694 bytes each with its twelve indexes), holdings 68,090 (computed from
the ledger; C5's `reconcile_holdings_full` returned no rows in 2,152 ms), transfers 46,387, batches
40,000. Readers: the organisation-wide viewer sees 2,002 locations, 50,428 holdings, 278,520
movements; the Lab member 1 location, 381 holdings, 13,560 movements, 302 batches; the quiet
member 1 location, 30 holdings, 300 movements, 18 batches.

### 8.2 What each read costs

Server time is the median of three runs; "walked" is rows read and discarded by the main
statement's filter; helper calls are executions per call.

| Call | Organisation-wide | Lab (5% of traffic) | Quiet (0.1%) |
|---|---|---|---|
| Any list call: `visible_location_ids()` alone (V1) | 83 ms; `detail_org_wide` 2,002 calls, `current_org_id` 2,005 | 90 ms, same counts | 102 ms, same counts |
| Holdings, unfiltered (H1) | 90 ms, main 0.19 ms, keyset index, 0 walked | 91 ms, main 1.1 ms, location index | 90 ms, main 0.09 ms, location index |
| Movements, unfiltered (M1) | 90 ms, main 0.17 ms, 0 walked | 90 ms, main 0.21 ms, 680 walked | **102 ms, main 12 ms, 46,400 walked** |
| Movements, own location (M3) | 133 ms, main 0.68 ms, 680 walked | 90 ms, main 0.23 ms, 680 walked | **171 ms, main 80 ms, sequential scan, 185,530 walked** |
| Movements, deep page (M4) | 92 ms | 91 ms, 2,570 walked | 102 ms, main 21 ms, 46,350 walked |
| Transfers, unfiltered (T1) | 91 ms, 0 walked | 90 ms, 875 walked | 105 ms, main 15 ms, **37,080 walked** |
| Transfers, dispatched (T2) / overdue (T3) | 90 / 92 ms; T3 8,518 walked | 100 / 102 ms, **37,094 walked** | 100 / 102 ms, **37,110 walked** |
| Reconcile one location (R1) | **65 ms, 182,671 walked** | **64 ms, 182,671 walked** | **54 ms, 185,635 walked** |
| Reconcile one item (R2) | 2.9 ms | — | — |
| `visible_batch_ids()` (V2) | 18 ms (every batch, no walk) | **187 ms; `current_org_id` 6,544 calls** | 94 ms |
| Client `SELECT` on `batches`, 50 rows (V3) | 27 ms | **181 ms; `current_org_id` 6,546 calls** | 93 ms |

**The plan cache switched `list_transfers` to generic plans** (T1–T3 for the Lab and quiet
members, T3 for the organisation-wide viewer), where D2 found `list_stock_movements` never
switches. Every holdings and movements call stayed custom.

Candidate remedies, each created inside a savepoint and rolled back:

| Probe | Result |
|---|---|
| E4: index `(org_id, from_location_id, item_id)` | R1: 65 → 12.3 ms (Lab), 54 → 1.3 ms (quiet); walked 182,671 → 381 and 30 |
| E1: per-side indexes `(org_id, to_location_id, occurred_at desc, id desc)` and the same on `from_location_id` | Quiet M1: main 12 ms → 0.28 ms through a BitmapOr of the two; the Lab kept its 680-row walk (cheap). A rewritten query (two ordered scans merged) as the owner: quiet 1.0 ms, Lab 18 ms |
| E3: partial index on open transfers | **Not used**: the plans were generic, and a generic plan's `$2 is null or status = $2` cannot match a partial index predicate |
| E5: covering index `(to_location_id) include (batch_id)` | No gain (Lab V2 187 → 211 ms): the per-row `current_org_id()` calls remain, and inside the transaction the visibility map is unset, so the index-only scan still fetched heap pages |

### 8.3 Verdicts

| | Verdict | Evidence |
|---|---|---|
| E1 | **Holdings refuted; movements and transfers confirmed** | Holdings use `stock_holdings_location_idx` for a department. Movements walk the organisation's ledger for a quiet department (46,400 rows; 185,530 by sequential scan for its own location); transfers walk every transfer for any department (37,110) |
| E2 | **Refuted** | The organisation-wide viewer's main statements cost 0.1–2.8 ms with 2,002 locations in the array |
| E3 | **Confirmed**, and the remedy needs custom plans | Overdue-only walks 8,518–37,110 transfers; the partial index is unusable under the generic plans `list_transfers` switched to |
| E4 | **Confirmed** | One location's reconciliation reads the organisation's whole ledger from side: 182,671 rows. A from-side index cuts it to the location's own history |
| E5 | **Confirmed, and worse than stated** | Cost grows with every movement into the member's locations, and the helper `current_org_id()` runs once per such movement (and once per batch row in the policy), so a busy department pays about 100 ms on top of E6 |
| E6 | **Refuted, and the largest cost found** | `visible_location_ids()` costs 83–102 ms for every reader, because `detail_org_wide()` and `current_org_id()` run once per location (2,002 each). It is 85–99% of every list call's server time |

### 8.4 At the 10M scale target (extrapolation)

Ledger rows here are 278,520 for the measured organisation, so 10M is about 36 times. **These are
extrapolations from rows read, not measurements.**

- E6 does not grow with the ledger; it grows with locations: about 45 µs per location, so 0.45 s per
  list call at 10,000 locations, for every reader, on every call.
- The quiet department's movement page: about 1.7M rows walked, roughly 0.4 s warm and much worse
  cold; its own-location history by sequential scan, about 3 s.
- Department transfer lists at 1.3M transfers (the ratio seen here): about 0.4–0.5 s.
- One location's reconciliation: about 6.6M rows, roughly 2.3 s.
- A busy department's batch visibility, on every client read of `batches` or `serials`: about 3.5 s.
- `reconcile_holdings_full` (scheduled, owner tier): about 77 s for one organisation.

### 8.5 Limits

- One run on the free tier; times vary between runs (D2 §8.4), so differences under about 10% mean
  nothing.
- Probes ran inside the measuring transaction: a new index had fresh statistics but no visibility
  map, which understates index-only scans (E5's covering index especially).
- 2,002 departments under one site is a large, flat tree; a deep tree would change
  `visible_location_ids()`'s per-scope work, not its per-location helper calls.
- Serials were not seeded; `visible_serial_ids()` has the same shape as `visible_batch_ids()`.

### 8.6 Follow-ups

None is built by this plan. The remedies, with the evidence above, are in
`docs/superpowers/plans/2026-10-14-axis-e-remedies.md`: approved and built the same day (R1–R4,
`20261014120000`–`123000`), and measured again with this harness; the comparison is that plan's §7.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

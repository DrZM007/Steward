# Steward — Task 8 Adversarial Review

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-10-13
**Status:** axes A (cross-tenant), B (permissions), C (ledger), D (concurrency) and F
(contradictions) done; **axis E (volume) measured 2026-10-14**
(`docs/superpowers/plans/2026-10-14-axis-e-volume.md` §8); its remedies R1–R4 built the same day
(`2026-10-14-axis-e-remedies.md` §7). Fresh eyes came from one subagent (D); the
subagents for A, B and C stopped on the account's API spend limit before producing anything, and
the author chose to have B and C done in this session. So B and C are **not** fresh eyes: they
were run by the author of the plan, with that limitation stated.
**Scope:** the inventory core after Tasks 1–7: 21 tables, 46 security definer functions taking
arguments (38 client-callable), 57 migrations at the start, 61 at the end.
**Method:** `docs/superpowers/plans/2026-10-13-task-8-adversarial-pass.md`. Live probes against
`steward-dev`, each in a transaction that always rolls back, each with a control; axis D alone
committed, in a fixed harness organisation.

**Every finding with a fix has been fixed** (updated 2026-10-14), each test-first (the new test
red for the stated reason, then green), generated from the live function definitions where it
replaced a body, and shipped in its own migration and commit. The design findings were decided by
the author on 2026-10-14 and built the same day:

| # | Severity | Defect | Migration |
|---|---|---|---|
| A1 | HIGH, security | `assign_role` let a department user admin grant keys held only elsewhere, to themselves included | `20261013150000` |
| A2 | MEDIUM, security | `assign_role` accepted another organisation's location as the scope (existence oracle, cross-tenant pinning) | `20261013150000` |
| B1 | HIGH, security | a child of the in-transit location had no site, and the transfer rule read "no site" as "in transit": cross-site moves without `transfer_between_sites` | `20261013170000` |
| C1 | HIGH, integrity | a quantity of `NaN` was accepted: one receipt made a holding inexhaustible and invisible to reconciliation | `20261013171000` |
| D1 | HIGH, integrity | a transfer receipt, cancel or write-off retried with the same key while in flight was booked twice on the transfer | `20261013172000` |
| C2 | MEDIUM | a reused key with a different movement silently returned the first | `20261013173000` |
| D2 | MEDIUM | concurrent FEFO issues sharing a key with different arguments both committed | `20261013174000` |
| C3 | MEDIUM | any reason code accepted on any movement type | `20261014090000` |
| W1 | security | any member could write audit entries mimicking system events | `20261014091000` |
| A3 | design | no foreign key between tenant tables carried `org_id` | `20261014092000` |
| D3–D6 | MEDIUM/LOW | ledger writers in one organisation interleaved: a `seq` reader skipped rows, deadlocks, false "insufficient stock", 23505 instead of a replay | `20261014093000` |
| A4, A5 | design | stock detail unscoped; `has_permission(key, NULL)` used as organisation-wide | `20261014100000`–`102000` |
| A6 | usability | a site user admin could not grant at the departments under the site | `20261014110000` |
| B2 | LOW | a deactivated location still took stock, and deactivation ignored holdings and open transfers | `20261014111000` |
| C5 | LOW | seventh decimal silently rounded, raw 22003 at 10¹⁴, unbounded text, invisible and direction-changing characters | `20261014112000` |
| C4 | LOW | idempotency keys not one namespace; and, the class of C2, dispatch, receive and write-off replays ignored the request | `20261014113000` |

**Open: nothing from axes A–D and F** (C4, C5, B2 and A6 fixed 2026-10-14, plan
`docs/superpowers/plans/2026-10-14-low-findings.md`). Axis E's remedies R1–R4 are built
(`20261014120000`–`123000`); the residual's short circuit (2026-10-15) holds in the list functions
and was taken back out of the policies, below.

---

## Part 1 — Fixed

### HIGH, security — A1. `assign_role`: escalation by scope

The escalation check compared the role's keys with `my_permissions()`, every key the caller
holds **at any scope**, and the scope check covered `manage_users` alone. Reproduced: a member
holding `manage_users` at the Lab and `issue_stock` only at the Pharmacy granted `issue_stock` at
the Lab to a colleague **and to themselves** (`has_permission` at the Lab false → true); control,
the same grant at the Pharmacy, refused. An organisation-wide user admin holding a key at one
location could make it organisation-wide. Found by reading the whole function while fixing A2;
the third time on this project that the scope half of the escalation rule was implemented for one
key only. **Fix:** every key in the role must be held at the scope being granted. Commit `12fe0d2`.

### MEDIUM, security — A2. `assign_role`: a scope location in another organisation

Found by the cross-tenant probe's first run. Never checked against the caller's organisation, and
the foreign key carries no `org_id`: an organisation-wide user admin could store an assignment
scoped to another tenant's location (pinning it: deleting it then failed even for the owner),
while an absent id failed on the foreign key, an existence oracle over every tenant's location
ids. No permission was conferred at the other tenant. **Fix:** checked first, foreign refused as
absent (42704). Commit `12fe0d2`.

### HIGH, security — B1. Cross-site transfers through a child of the in-transit location

`resolve_required_permission` read a missing site as "this leg touches the in-transit location"
and asked only for `transfer_within_site`. Task 6 Phase 0 stopped clients creating in-transit
locations; `root_kinds_have_no_parent` stops every other siteless shape; but `create_location`
still accepted the system in-transit location as a **parent**. Reproduced: a member holding
`manage_locations` and `transfer_within_site`, without `transfer_between_sites`, created a
department under in-transit and moved stock Site 1 → it → Site 2; Site 2 went from 50 to 55.
Control: the direct Site 1 → Site 2 dispatch refused. The Task 6 class again: a rule trusting a
category a client could manufacture.

**Fix, both halves:** a trigger refuses any child of an in-transit location on every path (the
owner's included); and the transfer rule grants the within-site fallback only to an endpoint that
**is** the in-transit location, failing closed to `transfer_between_sites` otherwise, so it no
longer trusts the category. Tests in `locations.test.ts` and `movement-helpers.test.ts`.

My first code-read put the hole in root-level departments; the check constraint
`root_kinds_have_no_parent` already forbids those, which I had not seen. The live probe found the
real door.

### HIGH, integrity — C1. `NaN` quantities

`numeric` accepts `'NaN'`, and Postgres sorts it above every number, so the function's "quantity
must be positive" test and every `CHECK (quantity > 0)` let it through. Reproduced: one receipt
of `NaN` made a holding `NaN`; issuing 10¹² from it and dispatching 10⁹ then succeeded; the `NaN`
spread through in-transit to the destination; `reconcile_holdings_full` reported nothing (`NaN =
NaN`); a `NaN` conversion factor was accepted too. The ledger is append-only, so it could never
have been undone. Any `receive_stock` holder could do it. `Infinity` cannot be stored in
`numeric(20,6)`.

**Fix, structural:** a `<> 'NaN'` check on every numeric column (nine), and a new structural gate
"refuses NaN in every numeric column", with a coverage floor and a negative control, so a new
numeric column without the check fails the suite. Test in `movements.test.ts` across receipt,
issue, dispatch and conversion factor.

### HIGH, integrity — D1. A transfer call retried while in flight was applied twice

Found by the concurrency subagent (8 of 8 attempts), then confirmed in the code and reproduced
independently by the new test before the fix. `receive_transfer`, `cancel_transfer` and
`write_off_transfer` looked for a replay **before** locking the transfer row. A retry with the
same key passed the lookup, waited on the lock, then — the first call's leg now committed —
`record_movement_impl` quietly returned that leg and the function booked the transfer again: a
3-unit receipt counted as 6 with two discrepancy rows, or a cancel or write-off that closed the
transfer with no ledger leg, stranding its stock in transit. Reconciliation could not see it (the
ledger stayed right). An ordinary retry after a dropped connection reproduced it: the session
pooler keeps an orphaned call running.

**Fix:** lock the transfer row first; the racing retry waits before its lookup and then sees the
committed leg. The test commits in its own fixed organisation and commits A only once
`pg_stat_activity` shows B waiting on the lock, so it cannot pass by running the two in sequence.

---

## Part 2 — Open

### MEDIUM — C2. `record_movement` ignored the payload on replay (fixed)

A reused key with a different quantity or location silently returned the earlier movement: the
second movement was lost while the caller was told it succeeded. FEFO and the transfer functions
compared; this one did not. **Fixed** in migration `20261013173000`: a replay must match the
stored movement's item, locations, quantity, type, reason, batch, serial and reversal target, or
it is refused (22023). `occurred_at` is not compared, because a retry legitimately carries a
later default time. Test "refuses a key reused for a different movement instead of answering with
the first", red before, green after, with a same-movement-retried-later positive control. The old
`v_existing` variable is left declared and unused; removing it would mean replacing the function
again for no change in behaviour.

### MEDIUM — C3. Reason codes were not matched to the movement type (fixed)

An issue booked with a "received" code, a receipt with "issued for use", a disposal with
"received", an issue with "reversed": all accepted. Spec §8.5 keeps reporting consistent through
the system types, and a department may shadow a seeded code with another type (a Lab "used" of
type discarded resolved as discarded at the Lab only). **Fixed** in `20261014090000` with the
author's strict mapping: receipt → received; issue → issued_for_use; return → returned; disposal
→ discarded; adjustment → adjusted; reversal → reversed; transfer legs → transferred. Every
existing caller already conformed.

### MEDIUM — D2. Concurrent FEFO issues sharing a key with different arguments both committed (fixed)

The "same key, different arguments" check worked only in sequence (2 of 2). **Fixed** in
migration `20261013174000`: a transaction-scoped advisory lock on (organisation, key) before the
replay check, which also closes the narrow same-arguments window the subagent could not hit over
the network. Test "refuses a second FEFO issue racing the first with the same key but a different
request" (its own fixed organisation, `…71fa`), red before (the second issue committed), green
after. `issue_stock_fefo` gained its rationale comment and left the frozen uncommented list.

### MEDIUM — D3. `list_stock_movements_by_seq` skipped rows committed out of `seq` order (fixed, with D4–D6)

A movement that took `seq` n but committed after n+1 was never returned to a reader paging by
"after seq" (2 of 2). `stock_ledger_snapshots.through_seq` makes the same assumption, though no
refresh job exists yet. A reader-side horizon does not work here (transaction ids are not in
`seq` order either). **Fixed** in `20261014093000` with the author's option A
(`docs/superpowers/plans/2026-10-14-d3-ledger-order.md`): every ledger-writing function takes a
per-organisation advisory lock before any row lock, held to commit, so within an organisation
movements commit in `seq` order. The same lock closes three relatives found by the concurrency
review: **D4**, a dispatch out of a location deadlocking with a receipt into it (40P01, up to 18
of 25 pairs); **D5**, a racing FEFO issue failing "insufficient stock" with stock left; and
**D6**, a simultaneous same-key call failing 23505 instead of replaying. Tests in
`ledger-order.test.ts` and a structural gate on the lock's position. Cost: ledger writes in one
organisation are serialised, of the order of a hundred a second.

### LOW

- **C4.** Idempotency keys are not one namespace: a key used by `record_movement` is accepted
  again by `issue_stock_fefo` and `dispatch_transfer`, and the reverse, though the transfer
  functions refuse it. **Fixed** in `20261014113000`: one internal helper, called by all six
  key-taking functions under the ledger lock, refuses a key another kind of operation holds. The
  same plan found and fixed three replays of C2's class: `dispatch_transfer` and
  `receive_transfer` answered a reused key with the first result whatever the request, and
  `write_off_transfer` ignored a changed reason code.
- **B2.** A deactivated location still takes receipts and issues, and the deactivation trigger
  checks only for active children, not holdings (spec §6.1). There is no client function that
  deactivates a location, so nothing reaches this yet. **Fixed** in `20261014111000`: the trigger
  also refuses while the location holds stock or ends an open transfer, and the ledger write and
  dispatch refuse a deactivated location (55000).
- **C5.** Input hygiene: a quantity with seven decimals is silently rounded to six; 100,000-
  character names and references are stored; a right-to-left override character is accepted in
  an item code; overflowing `numeric(20,6)` surfaces as a raw 22003. **Fixed** in
  `20261014112000`: quantities and factors must be exact to six decimals and below 10¹⁴ (22023);
  every text column carries a length bound (code 64, name 200, note 2,000) and a character rule,
  with a structural gate.
- **W1.** `write_audit` was client-callable: any member could write audit entries in their own
  name with any action, table, before and after values and module ("record_movement",
  "cold_chain"), mimicking system events. **Fixed** in `20261014091000` on the author's decision:
  client execute revoked; every real caller is a definer function.

### Design decisions, decided by the author on 2026-10-14

- **A3. No foreign key between tenant tables carried `org_id`** (all 33). **Built** in
  `20261014092000`: a `UNIQUE (org_id, id)` on each of the nine targets and every key rebuilt on
  `(org_id, column)`, so A2's whole class is impossible on every path; a structural gate keeps
  every future key to the rule.
- **A4. Detail access was not scoped (spec §7.3).** A member with no permissions listed every
  holding and movement and read batch expiry. **Built** in `20261014100000` and `101000` to the
  author's rule (`docs/superpowers/plans/2026-10-14-a4-detail-scoping.md`): detail at a location
  is visible with a stock-handling key or `view_stock_detail` covering it; holdings, movements,
  transfers, discrepancies, FEFO selection and ledger snapshots are filtered to such locations;
  batches and serials only once some movement has brought them to one (the author chose the
  stricter option); a hidden location is refused exactly as an absent one.
- **A5. `has_permission(key, NULL)` meant "held at any scope"** in nine organisation-level checks.
  **Built** in `20261014102000`: the audit log, an unbounded reconciliation, new sites and the
  seven catalogue functions need the key organisation-wide; serial reactivation is checked where
  the serial was disposed of, backdating where the movement happens; batch and serial creation
  keep "any scope" so a department can receive.
- **A6. A site user admin cannot grant at the departments under the site** (`assign_role`'s
  `manage_users` scope check is an exact match). A usability gap, not a hole. **Fixed** in
  `20261014110000`: the scope half is `has_permission('manage_users', scope)`, which covers the
  subtree; the permission half (A1) is unchanged.

---

## Part 3 — What held

**Axis A, the cross-tenant probe** (`scripts/probe-cross-tenant.cjs`, committed `a646822`): 99
identifier slots across 38 functions answer B's identifiers exactly as absent ones, B unchanged;
15 client-readable tables show none of B's rows, B owning rows in every one; 8 internal functions
refuse clients; every planted leak caught. Exit 0 after the fixes. Recommended as a standing,
opt-in pre-push check rather than part of the suite (five minutes, one long transaction): the
author's decision (plan Q3).

**Axis B, permissions: 121 of 123 checks as expected after the fixes** (the two others are B2).
Every gated operation succeeds for a holder of exactly its key and is refused without it; the six
unreferenced keys unlock nothing; department and site scope behave over the location, its
subtree, parent, sibling and other site; foreign and absent locations answer alike; escalation is
refused for deactivated, foreign and non-members, other scopes, and keys not held at the scope;
owner tables are closed to clients; members of two organisations, deactivated members, a missing
`sub`, a non-member `sub` and `anon` are all refused.

**Axis C, ledger: every invariant held in every scenario** (reconciliation clean, no negative
holding, in-transit equal to outstanding). Transfer transitions (cancel, part receipt, write-off,
receipt after close, same-location and over-quantity dispatch, zero and negative receipt) behave;
expired batches may be moved and disposed of but not issued; serials move one at a time, only
from where they are, follow held → issued → returned → disposed → reactivated, and cannot be
received twice; FEFO fits exactly and refuses one short; replays of the same call return the same
result; the future margin is five minutes; backdating past 72 hours needs `backdate_movement` and
is flagged; expiry follows the site's local date (refused at +14 h, allowed at −11 h, for a batch
expiring today in UTC).

**Axis D, concurrency** (fresh eyes): two issues for the last units; dispatch against issue;
cancel against receive; receive against write-off; part receipts; serial races; backends killed
mid-FEFO, mid-dispatch and mid-receive; sockets dropped mid-call: in every case exactly one
effect, clean invariants, and stable replays.

---

## Part 4 — Contradictions

- **F1.** HANDOFF says seven permission keys are referenced by no SQL; it is six (`manage_users`
  is checked by `assign_role`).
- **F2.** HANDOFF says `site_timezone` is a deliberate existence oracle; it is not: foreign and
  absent locations both return `'UTC'`.
- **F3.** Spec §6.1: the reparent trigger exists; the deactivation trigger enforces "no active
  children", not "no stock" (see B2); no client function reparents or deactivates yet. (A first
  draft of this review called both unbuilt; the triggers were there.)
- **F4.** Spec §6.5: reconciliation exists, but nothing schedules it and there is no alert
  record.
- **F5.** Spec §6.3: a conversion factor that can never convert one whole discrete unit is
  accepted when set and refused at each conversion.
- **F6.** Spec §7.3 (A4) and §8.5 (C3), above.

---

## Part 5 — Not done, and residue

- **Axis E (volume)**: measured 2026-10-14 at 371,360 ledger rows
  (`docs/superpowers/plans/2026-10-14-axis-e-volume.md` §8). The largest cost found is not a
  walk: `visible_location_ids()` runs two helper functions once per location, 83–102 ms on every
  list call for every reader at 2,002 locations. Also confirmed: department movement and transfer
  lists walk the organisation's history, a location's reconciliation reads the whole ledger,
  batch visibility grows with a department's history, and `list_transfers` switches to generic
  plans. Remedies R1–R4 built the same day (`2026-10-14-axis-e-remedies.md` §7): every
  department list call fell from 90–171 ms to 1.0–1.6 ms, the walks to the rows asked for, and
  batch visibility from 187 ms to 3 ms. The residual, an organisation-wide viewer still building
  the whole visible set (27 ms for a batch read at 30,000 batches), was built away on 2026-10-15
  (`20261015090000`, `2026-10-15-org-wide-short-circuit.md`). Measured the same day (that plan's
  §7): organisation-wide list calls fell from 5–17 ms to about 1 ms and the batch read to 0.65 ms,
  but the policy's new OR turned a department member's batch read from an index condition into a
  walk of the organisation's batches (quiet department 2.2 ms to 18.9 ms, 29,981 rows walked).
  Remedy A (that plan's §8–9, `20261015100000`) put the three policies back and kept the list
  functions' short circuit: department batch reads back to 2.1–2.4 ms with nothing walked, guarded by
  a plan-shape test and a gate. The organisation-wide viewer's batch read is the residual again
  (27 ms at 30,000 batches).
- **The plan-shape test for the tracking-mode trigger** (`movements.test.ts`) failed after axis D
  committed 241 movements into one organisation: it had been reading the shared ledger's
  statistics, and a new organisation then tied between two indexes. It now plans against its own
  seeded copy of the ledger swapped in inside the rolled-back transaction, with no residue.
- **Committed harness data**, by design: the concurrency organisation
  `00000000-0000-4000-8000-0000000008a0` (241 movements, 36 transfers; the eight transfers from
  D1's reproductions disagree with their ledger legs, 7 units each left in transit) and the D1
  test's organisation `…71f8` (one transfer from the red run, before the fix, shows 6 received
  against 3 in the ledger). The ledger is append-only, so these stay; any future transfer
  reconciliation should expect them. **It does** (2026-10-16, Follow-up F1, `20261016100000`):
  `steward_private.reconcile_in_transit` reports the concurrency organisation's eight placements,
  7 units in transit each, four with 4 outstanding (a receipt counted twice) and four with none
  (closed with no leg), and its test holds that as a positive control on real data.

## Assessment

The cross-tenant boundary held everywhere the probe could reach once A2 was fixed, and the probe
now proves that on every run. The serious defects were inside one tenant or inside one call: an
escalation rule half-implemented for the third time, a fallback that trusted a category a client
could manufacture (Task 6's lesson, through a door its fix did not cover), a numeric value that
satisfies "> 0" without being a number, and an idempotency check made before the lock it depends
on. None was visible to reading the code alone with the tests passing, and two of the four were
invisible to reconciliation. Every finding named here as open before go-live (A4, C2, C3, A3) was
fixed or built on 2026-10-14, and so were the low ones and the axis E remedies; the last residual,
the organisation-wide viewer's visible set, on 2026-10-15, in the list functions; in the policies
it regressed department members' batch reads and was put back the same day. Open: the
organisation-wide viewer's batch read (27 ms at 30,000 batches), on the few readers it affects.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

# Steward — Task 8 Adversarial Review

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-10-13
**Status:** axes A (cross-tenant), B (permissions), C (ledger), D (concurrency) and F
(contradictions) done; **axis E (volume) not run.** Fresh eyes came from one subagent (D); the
subagents for A, B and C stopped on the account's API spend limit before producing anything, and
the author chose to have B and C done in this session. So B and C are **not** fresh eyes: they
were run by the author of the plan, with that limitation stated.
**Scope:** the inventory core after Tasks 1–7: 21 tables, 46 security definer functions taking
arguments (38 client-callable), 57 migrations at the start, 61 at the end.
**Method:** `docs/superpowers/plans/2026-10-13-task-8-adversarial-pass.md`. Live probes against
`steward-dev`, each in a transaction that always rolls back, each with a control; axis D alone
committed, in a fixed harness organisation.

**Five defects found and fixed, two of them security.** Every fix was test-first (the new test
red for the stated reason, then green), generated from the live function definitions where it
replaced a body, and shipped in its own migration and commit:

| # | Severity | Defect | Migration |
|---|---|---|---|
| A1 | HIGH, security | `assign_role` let a department user admin grant keys held only elsewhere, to themselves included | `20261013150000` |
| A2 | MEDIUM, security | `assign_role` accepted another organisation's location as the scope (existence oracle, cross-tenant pinning) | `20261013150000` |
| B1 | HIGH, security | a child of the in-transit location had no site, and the transfer rule read "no site" as "in transit": cross-site moves without `transfer_between_sites` | `20261013170000` |
| C1 | HIGH, integrity | a quantity of `NaN` was accepted: one receipt made a holding inexhaustible and invisible to reconciliation | `20261013171000` |
| D1 | HIGH, integrity | a transfer receipt, cancel or write-off retried with the same key while in flight was booked twice on the transfer | `20261013172000` |

**Two medium findings fixed after those (C2, `20261013173000`; D2, `20261013174000`). Open: two
medium findings, both needing a decision, seven low ones, and four design decisions** (Part 2). The largest design
question is that detail access is not scoped as spec §7.3 requires.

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

### MEDIUM — C3. Reason codes are not matched to the movement type

An issue booked with a "received" code, a receipt with "issued for use", a disposal with
"received", an issue with "reversed": all accepted. Spec §8.5 keeps reporting consistent through
the system types, and a department may shadow a seeded code with another type (a Lab "used" of
type discarded resolved as discarded at the Lab only). **Decision needed:** the mapping. Proposed:
receipt → received; issue → issued_for_use; return → returned; disposal → discarded; adjustment →
adjusted; reversal → reversed; transfer legs → transferred.

### MEDIUM — D2. Concurrent FEFO issues sharing a key with different arguments both committed (fixed)

The "same key, different arguments" check worked only in sequence (2 of 2). **Fixed** in
migration `20261013174000`: a transaction-scoped advisory lock on (organisation, key) before the
replay check, which also closes the narrow same-arguments window the subagent could not hit over
the network. Test "refuses a second FEFO issue racing the first with the same key but a different
request" (its own fixed organisation, `…71fa`), red before (the second issue committed), green
after. `issue_stock_fefo` gained its rationale comment and left the frozen uncommented list.

### MEDIUM — D3. `list_stock_movements_by_seq` skips rows committed out of `seq` order

A movement that takes `seq` n but commits after n+1 is never returned to a reader paging by
"after seq" (2 of 2). `stock_ledger_snapshots.through_seq` makes the same assumption, though no
refresh job exists yet. **Decision needed:** return only rows older than the reader's snapshot
horizon, or assign `seq` under a lock held to commit.

### LOW

- **C4.** Idempotency keys are not one namespace: a key used by `record_movement` is accepted
  again by `issue_stock_fefo` and `dispatch_transfer`, and the reverse, though the transfer
  functions refuse it.
- **D4.** A dispatch out of a location deadlocks with a receipt or cancellation into it (40P01
  after about 1.2 s; up to 18 of 25 pairs). Postgres resolves it correctly. Fix: lock both
  holdings in a fixed order.
- **D5.** Under contention a FEFO issue fails with "insufficient stock" while stock remains.
- **D6.** The second of two simultaneous same-key calls gets 23505 or a state error instead of
  the replay; exactly one effect in every case. FEFO now replays (D2's lock makes the second
  call wait); `record_movement` and `dispatch_transfer` still answer 23505.
- **B2.** A deactivated location still takes receipts and issues, and the deactivation trigger
  checks only for active children, not holdings (spec §6.1). There is no client function that
  deactivates a location, so nothing reaches this yet.
- **C5.** Input hygiene: a quantity with seven decimals is silently rounded to six; 100,000-
  character names and references are stored; a right-to-left override character is accepted in
  an item code; overflowing `numeric(20,6)` surfaces as a raw 22003.
- **W1.** `write_audit` is client-callable: any member can write audit entries in their own name
  with any action, table, before and after values and module ("record_movement", "cold_chain").
  They are attributed to the writer and cannot be flagged as owner actions, but they can mimic
  system events. Recommendation: revoke client execute; module functions call it as the owner.

### Design decisions for the author

- **A3. No foreign key between tenant tables carries `org_id`** (all 33). Composite keys would
  make A2's whole class impossible; cheap now, expensive after go-live.
- **A4. Detail access is not scoped (spec §7.3).** A member with no permissions lists every
  holding and movement and reads batch expiry; `view_stock_detail` is checked nowhere. Matters
  for the pharmacy's controlled-drug stock.
- **A5. `has_permission(key, NULL)` means "held at any scope"**, used by nine functions as an
  organisation-level check (the audit log, whole-organisation reconciliation, serial
  reactivation, backdating, root sites, the catalogue).
- **A6. A site user admin cannot grant at the departments under the site** (`assign_role`'s
  `manage_users` scope check is an exact match).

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

- **Axis E (volume)**: plans for `list_stock_holdings`, `list_transfers` and
  `reconcile_holdings` at scale. Needs the database to itself.
- **The plan-shape test for the tracking-mode trigger** (`movements.test.ts`) failed after axis D
  committed 241 movements into one organisation: it had been reading the shared ledger's
  statistics, and a new organisation then tied between two indexes. It now plans against its own
  seeded copy of the ledger swapped in inside the rolled-back transaction, with no residue.
- **Committed harness data**, by design: the concurrency organisation
  `00000000-0000-4000-8000-0000000008a0` (241 movements, 36 transfers; the eight transfers from
  D1's reproductions disagree with their ledger legs, 7 units each left in transit) and the D1
  test's organisation `…71f8` (one transfer from the red run, before the fix, shows 6 received
  against 3 in the ledger). The ledger is append-only, so these stay; any future transfer
  reconciliation should expect them.

## Assessment

The cross-tenant boundary held everywhere the probe could reach once A2 was fixed, and the probe
now proves that on every run. The serious defects were inside one tenant or inside one call: an
escalation rule half-implemented for the third time, a fallback that trusted a category a client
could manufacture (Task 6's lesson, through a door its fix did not cover), a numeric value that
satisfies "> 0" without being a number, and an idempotency check made before the lock it depends
on. None was visible to reading the code alone with the tests passing, and two of the four were
invisible to reconciliation. Open before go-live: A4 (detail visibility), C2 and C3 (ledger
truthfulness), and the decision on A3.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

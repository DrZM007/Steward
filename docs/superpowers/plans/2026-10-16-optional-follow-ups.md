# Three optional follow-ups: in-transit reconciliation, the cancellation reason, a duplicate index

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-16** as recommended (the author: "F1 internal in-transit
reconciliation, F2 option (a) a cancellation_reason column, F3 drop the duplicate index inside F1's
migration. Build them."); **built** (§7).
**Date:** 2026-10-16
**Source:** the optional items carried in `HANDOFF.md` since the 2026-10-15 09:15 entry (§7.3), on the
author's "keep going" after the push. Every claim below was read from the migrations, the review and
the earlier plans on 2026-10-16; nothing was run against the database.

## 1. F1 — a standing in-transit reconciliation

**The gap.** `reconcile_holdings` compares holdings with the ledger. It cannot see a transfer record
that disagrees with the ledger, because the ledger can be right while the transfer is wrong. That
is exactly how D1 hid (Task 8 review, D1): a retried receipt counted 3 units as 6 on the transfer
with one ledger leg, and reconciliation stayed clean. D1 is fixed, but the database still holds
eight such transfers from its reproductions, in the committed concurrency organisation
`00000000-0000-4000-8000-0000000008a0`, each with 7 units left in transit that the transfer records
do not account for. Nothing today would notice a new one.

**The invariant.** Axis C of Task 8 checked it by hand in every scenario: what sits at an
organisation's in-transit location equals what its open transfers say is outstanding. Per placement
(item, batch, serial): the holding at the system in-transit location, against the sum over transfers
in `dispatched` or `part_received` of `quantity − quantity_received − quantity_returned −
quantity_written_off`.

**Per placement, not per transfer.** As far as the schema shows, only the dispatch leg is linked to
its transfer (`transfers.dispatch_movement_id`; a part receipt's leg also through
`transfer_discrepancies.receipt_movement_id`). Receipt, cancel and write-off legs carry no transfer
id, so the check that can be made is the aggregate one. It is enough to catch D1's class: a transfer
that over-counts what arrived leaves the holding above the outstanding total.

**The change.** `steward_private.reconcile_in_transit(p_org_id uuid)`, beside
`reconcile_holdings_full(p_org_id)` and built the same way: internal (owner tier; no client
execute), one row per placement that disagrees, with both figures and the difference; a rationale
comment; covered by the gates that already govern internal functions.

**Tests, failing first.** A new file `tests/inventory/in-transit-reconciliation.test.ts`:
dispatch, part-receive, cancel and write off through the real functions, and the function returns
nothing; then, as the owner, a transfer's `quantity_received` raised by 2 (D1's effect, written
directly), and the function must report that placement with a difference of 2. Red today because the
function does not exist. A positive control on real data: run against the concurrency organisation,
it must report a difference on the placements of the eight D1 transfers (7 units per transfer by the
review's account; whether they share placements is read when the test is written). If transfers are guarded
against direct owner updates, the forged case is made on a seeded copy instead (the
`volume-fixture.ts` method).

**Open for the author: a client-callable version.** An organisation-wide `view_reports` holder may
want to run it. Not proposed now: it would be a new client surface with its own scope test, and the
owner-tier function answers the integrity question first.

## 2. F2 — the cancellation reason is unbounded

**The gap.** `cancel_transfer(p_transfer_id, p_reason, p_client_generated_id)` checks only that the
reason is not blank, then stores it in the audit entry's JSON (`'reason', p_reason`). C5 bounded and
character-checked every text column (a reason in a column, such as `transfer_discrepancies.reason`,
is the Note class: 2,000 characters, no control characters except tab and newline, no direction
overrides or isolates). This one never reaches a column, so C5 did not cover it: a 10 MB reason, or
one carrying a right-to-left override, is accepted and written into the append-only audit log.

**Two ways to close it.**

- **(a) A column** (recommended): `transfers.cancellation_reason text`, null until cancelled, with
  C5's Note-class constraints generated the way C5 generated them; `cancel_transfer` writes it and
  keeps it in the audit JSON. The constraint then holds on every path, and C5's gate (every text
  column bounded and character-checked) already enforces it for the column. The project's rule is to
  prefer a structural guard to a careful function body.
- **(b) A check in the function**: the same rules as a validation inside `cancel_transfer`. No schema
  change, but a function body that a later edit can drop.

**Tests, failing first.** In `tests/inventory/input-hygiene.test.ts`: a 2,001-character reason and
one containing U+202E are refused with 23514 (red today: accepted); 2,000 characters and a reason
with a newline are accepted. For (a), the cancelled transfer carries its reason.

## 3. F3 — a duplicate index on the ledger

**The fact.** `stock_movements_reverses_idx` on `(reverses_id) where reverses_id is not null`
(2026-08-20) has the same column and predicate as the unique index
`stock_movements_one_reversal_per_movement` added later the same day. D2's measurement (2026-10-12,
§8.7.4) found it never scanned and proposed dropping it "when another ledger migration is due. Not
worth a migration of its own." No test or script names it; the axis E harness's index control is a
one-to-one mapping from the live table, so it follows a drop.

**Cost of keeping it**, measured or estimated: it is partial, so only reversal rows enter it; the
write cost is one extra index entry per reversal and the space is negligible.

**Recommendation:** drop it in F1's migration if F1 is approved (one statement, a catalogue assertion
in `integrity.test.ts` that the unique index still exists and the duplicate does not); otherwise
leave it, as D2 advised.

## 4. Not proposed

- **Porting the axis E harness onto `tests/helpers/volume-fixture.ts`.** It works, its controls are
  its own, and the read-path tests now carry the in-suite check. Worth doing only when the harness
  next needs a change.
- **The pharmacy fit-gap** is not optional, only waiting: it starts when the stock list arrives.

## 5. Order and verification

F2 first if chosen (it is input hygiene and stands alone), then F1 with F3 in its migration. Each
test-first, each in its own migration and commit; then the structural suite, the full suite and the
cross-tenant probe, one at a time. No performance change is involved, so the axis E harness is not
needed (the standing rule applies to changes made for performance).

## 6. Decisions for the author

- **Q1. F1, the in-transit reconciliation**, internal (recommended).
- **Q2. F2, the cancellation reason**: (a) a column (recommended) or (b) a check in the function.
- **Q3. F3, the duplicate index**: drop it with F1 (recommended) or leave it.

## 7. Built, 2026-10-16

All three as recommended, each test-first.

- **F2** `4c1cd93`, migration `20261016090000_cancellation_reason.sql`: `transfers.cancellation_reason`
  with `transfers_cancellation_reason_bounded` and `_clean` (the rule copied from
  `transfer_discrepancies_reason_clean`, checked against it by the generator); `cancel_transfer`
  generated from the live definition with two anchored edits. The test in `input-hygiene.test.ts`
  was red because the column did not exist; green: 2,000 characters and a multi-line reason with a
  tab kept on the transfer, 2,001 characters, a right-to-left override and a control character
  refused with 23514 naming the field.
- **F1 and F3** `fc1e561`, migration `20261016100000_in_transit_reconciliation.sql`:
  `steward_private.reconcile_in_transit(p_org_id)` (a `union all` of holdings and outstanding
  quantities grouped by placement, so nulls group together without a full join on
  `is not distinct from`), granted to no client role; the duplicate index dropped. New file
  `in-transit-reconciliation.test.ts` (4 tests), a catalogue test in `integrity.test.ts`, and both
  gates (the scope map and the organisation-parameter exceptions) naming the new function; all red
  first.

**Verified**: the full suite 452/452 across 39 files (1,703 s); structural 64/64; the cross-tenant
probe exit 0 (12 internal functions now, 0 findings).

**One correction to this plan's text.** §1 expected the concurrency organisation's eight D1
transfers to show "7 units each". They do, but as 7 units **in transit** each, not 7 units of
difference: four counted a 3-unit receipt as 6 (7 in transit, 4 outstanding, a difference of 3) and
four were closed with no leg (7 in transit, nothing outstanding). The first version of the
real-data test asserted a total difference of at least 56 and failed; the data was read, found to
match the review's account, and the test now pins the eight placements' shape.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

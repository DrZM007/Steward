# Task 6 — transfers: dispatch, receive, the in-transit location

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **done** 2026-10-13. Approved as written (Phase 0 first and alone; direct transfers
closed; the key at the acting endpoint; 7-day ageing default). Built in five commits with five
migrations, `20261013100000` to `20261013131000`. The deviations from this text, each with its
reason, are in §9.
**Date:** 2026-10-13
**Authority:** design spec §6.7 (transfers) and §8 (traceability); inventory core plan
`docs/superpowers/plans/2026-08-20-steward-inventory-core.md`, Task 6.
**Prerequisite reading:** §2 before any SQL. `SESSION-HANDOFF-2026-08-20.md` §6.0 (D7: the
movement helpers and the in-transit permission rule) and §8 (the standing rules).

---

## 1. What Task 6 has to deliver

From spec §6.7 and the core plan:

- Movements between locations are a **state machine**: dispatched, then received. Stock leaves
  the source at once into a system-owned in-transit holding, and lands at the destination only
  on confirmation.
- **One `in_transit` location per organisation**, system-owned and not user-manageable,
  excluded from availability discovery and from department and site rollups, and reported
  separately.
- **Receipt records the actual quantity.** A shortfall creates a discrepancy record requiring
  a reason, and the missing quantity stays in transit pending investigation. **Receiving more
  than was dispatched is rejected outright.**
- **Ageing:** anything outstanding beyond a configurable threshold is surfaced.
- **Cancellation** returns stock to its source as a recorded movement, never an erasure.

## 2. What exists today, and the four gaps

Already built, verified against the live catalogue on 2026-10-13:

- `location_kind` includes `in_transit`. The `root_kinds_have_no_parent` check makes it a
  root, like a site, and `site_has_timezone` gives it no timezone.
- `movement_type` includes `transfer_out` and `transfer_in`; `serial_state` includes
  `in_transit`; `next_serial_state` already returns `in_transit` when the destination is an
  in-transit location; the seeded reason code `transfer` has system type `transferred`.
- `resolve_required_permission` carries the **in-transit rule**: `site_of` is null for an
  in-transit root, so a null on either side falls back to `transfer_within_site`.
  `reverse_movement` mirrors it.
- `record_movement_impl` refuses a transfer with a missing side. Otherwise it checks the
  resolved key **at both ends**, and resolves the reason code at `coalesce(source,
  destination)`.
- `stock_movements.operation_id` is server-set and was built to tie a dispatch to its receipt.
- **No in-transit location exists on `steward-dev`, and the ledger holds no transfer rows** (35
  receipts, 35 reversals). Nothing has to be migrated; `steward-prod` does not exist yet.

The gaps:

| | Gap | Consequence |
|---|---|---|
| **G1** | **`create_location` accepts `kind = 'in_transit'`**, any number per organisation | **A privilege escalation, confirmed live (§3)** |
| G2 | `public.record_movement` accepts `transfer_out`/`transfer_in` between any two locations, and any movement into or out of an in-transit location | The state machine can be bypassed. Reversing a leg that touches in-transit would put the stock and the transfer record out of step |
| G3 | The ledger write checks permission at the in-transit location, which sits outside every department's scope | A department-scoped user could never dispatch or receive, the commonest real case |
| G4 | In-transit stock is **pooled**: one holding per item, batch and serial at the organisation's in-transit location, shared by every open transfer | What belongs to which transfer has to be tracked on the transfer, and the two must reconcile |

## 3. The security finding (G1), and Phase 0

**Reproduced 2026-10-13 in a rolled-back transaction.** A caller holding organisation-wide
`manage_locations`, `manage_item_catalogue`, `receive_stock` and `transfer_within_site`, but
**not** `transfer_between_sites`:

1. received 10 units into a department at site A;
2. **control:** a direct `transfer_out` from site A to a department at site B was refused,
   `42501 not permitted: transfer_between_sites is required at the source location`;
3. created an `in_transit` location with `create_location(null, 'in_transit', ...)`, which
   succeeded (a second one did too);
4. moved the stock site A → the home-made transit → site B in two `transfer_out` movements.
   **Both succeeded. The 10 units were then held at site B.**

The in-transit rule assumes in-transit locations are system-owned. Nothing enforced that, so
anyone able to create a root location could manufacture a null-site waypoint and turn a
cross-site transfer into two intra-site ones. It needs organisation-wide `manage_locations`,
which is an administrator's grant, and it exists only on `steward-dev`. It is still a real
bypass of a permission the model defines. **This is the null-site fallback written to "fix"
cross-site reads in 2026-08-20, proved safe only for the locations its author pictured.**

**Phase 0, shipped alone** (standing rule 10, security fixes ship alone): `create_location`
refuses `in_transit` with `42501` ("in-transit locations are system-owned"). It is the only
client path that creates locations; clients hold no INSERT or UPDATE on `locations`, which
the existing grant gate asserts. Tests first: the refusal (SQLSTATE asserted, never `42883`),
and the escalation above as a regression test that must now fail at its third step.

## 4. Design

### 4.1 The system in-transit location (Phase 1)

- **Exactly one per organisation, structurally:** a partial unique index on `locations
  (org_id) where kind = 'in_transit'`.
- **Created by a trigger after insert on `organisations`**, the mechanism
  `organisations_seed_reason_codes` already uses, so every organisation gets one, test
  organisations included. Existing organisations are backfilled in the same migration.
- `steward_private.in_transit_location()` returns the caller's, deriving the organisation from
  `auth.uid()` (standing rule 1).
- **Rollups exclude it by construction.** It is a root, under no site, so a site or department
  subtree never contains it. A test pins this.
- **Availability:** it can never be a FEFO source or an issue source (§4.3). `list_stock_holdings`
  still lists its rows when no location filter is given. That function is a listing of the
  holdings cache, not availability discovery, and the in-transit location is identifiable by
  its kind.

### 4.2 Tables (Phase 2)

**`transfers`**, the state machine. It is mutable, but changed only by the transfer functions,
and every transition is audited.

| Column | Notes |
|---|---|
| `id`, `org_id`, `item_id`, `batch_id`, `serial_id` | as on movements |
| `from_location_id`, `to_location_id` | the **true** endpoints, never the in-transit location; must differ |
| `quantity` | dispatched, in base units, positive |
| `quantity_received`, `quantity_returned`, `quantity_written_off` | running totals, default 0 |
| `status` | enum `transfer_status`: `dispatched`, `part_received`, `received`, `cancelled`, `closed` |
| `reason_code`, `external_reference` | from the dispatch |
| `dispatch_movement_id` | FK to the dispatch leg |
| `client_generated_id` | unique per organisation; makes dispatch replay harmless |
| `dispatched_by`, `dispatched_at`, `closed_at` | `timestamptz` |

**Structural guards, not careful bodies** (standing rule 6): a CHECK that received + returned +
written off never exceeds the quantity; a CHECK tying each status to the quantities
(`dispatched`: nothing yet accounted for; `received`: all of it received; `cancelled`: all of it
returned; `closed`: fully accounted for by some mix; `part_received`: partly received, the rest
outstanding).

**`transfer_discrepancies`**, append-only by trigger like the ledger (row-level UPDATE and
DELETE triggers plus a statement-level TRUNCATE trigger). One row per receipt that
left a remainder outstanding: the transfer, the quantity outstanding at that moment, the reason
(required, non-empty), who and when, and the receipt leg. It is evidence, so it is never edited.
What happened to the remainder later is a ledger leg and a transfer status, not an edit here.

**`organisations.transfer_ageing_threshold`** `interval not null`, with a default (§7, Q4).
There is no setter yet, the same as `backdating_window`; `configure_organisation` stays deferred.

Both tables: `org_id`, RLS enabled and forced, `timestamptz` only. Direct SELECT is revoked
from `authenticated`, as for the other unbounded-growth tables after D2, so they are read only
through list functions. Both join the module-scoped read-only table list that the D2 gates use.

**Linking legs.** Every ledger leg of a transfer carries `operation_id = transfer id`, the use
that column was built for. Its `operation_fingerprint` is set to a transfer marker. That costs
nothing and closes a pollution path: a client passing a known transfer id as an
`issue_stock_fefo` idempotency key now hits FEFO's existing "key reused with different
arguments" error, instead of FEFO tagging its own legs onto the transfer.

### 4.3 Changes to the ledger write (Phase 3, closes G2 and G3)

`record_movement_impl` gains one trailing internal parameter, `p_transfer_id uuid default
null`. It is appended by **drop and recreate**, not `create or replace`, because a defaulted
overload makes existing calls ambiguous (the C4 lesson). The function is granted to no client
role, and `public.record_movement` keeps its twelve parameters and passes null. Rules:

1. **A movement of type `transfer_out` or `transfer_in`, or one touching an in-transit
   location on either side, requires `p_transfer_id`** naming an open transfer in the caller's
   organisation. So clients can no longer write direct transfers, receipts into transit or
   issues out of it, and FEFO can never take stock from transit. The error names the transfer
   functions (spec 9: the system carries the complexity).
2. **With a transfer id, the grant step is the transfer function's.** It has already checked
   the key resolved from the transfer's true endpoints, at the acting endpoint (§4.5). The
   write does not recompute a key from a leg that has in-transit on one side. Doing so would
   always yield `transfer_within_site`, and would wrongly refuse a caller who holds only
   `transfer_between_sites`.
3. **With a transfer id, the reason code resolves at the true endpoint**: the source for a
   dispatch, the destination for a receipt. A department-scoped `transfer` code then works on
   both legs.
4. `operation_id` is set from `p_transfer_id`; it stays unsettable by clients.

Elsewhere:

- `reverse_movement` refuses a transfer leg: "cancel the transfer instead". Otherwise a
  reversal could move pooled in-transit stock without the transfer knowing. Its existing branch
  for direct transfer rows stays, harmlessly: no such rows exist.
- `check_batch_expiry` exempts an adjustment out of the in-transit location, the write-off in
  §4.4. Its reason for blocking adjustments, "an untracked exit", does not hold for a write-off
  recorded against a transfer and its discrepancy. Expired stock lost in transit must still be
  recordable.

### 4.4 The transfer functions (Phase 4)

All are `security definer`, `search_path = ''`, take no organisation or acting user, validate
resources before the grant, restate `revoke ... from public, anon`, and carry their rationale in
`comment on function`.

| Function | What it does |
|---|---|
| `dispatch_transfer(item, from, to, quantity, reason_code, batch, serial, client_generated_id, external_reference)` returns transfer id | Resources first: item, both locations in the organisation, neither in-transit, from ≠ to, batch and serial belong to the item. Then the key at the source. Writes the leg source → in-transit (`transfer_out`), then the transfer row. Replay on the same key returns the same transfer |
| `receive_transfer(transfer_id, quantity, client_generated_id, shortfall_reason default null)` returns movement id | Replay checked first. Locks the transfer row (`for update`). Open transfer in the caller's organisation, then the key at the destination. Quantity positive and **at most what is outstanding, else refused with 22023 and nothing changes**. If any remains outstanding afterwards, a shortfall reason is **required** and a discrepancy row is appended. Writes the leg in-transit → destination (`transfer_in`). A later call can receive a remainder that turns up |
| `cancel_transfer(transfer_id, reason, client_generated_id)` | Returns everything outstanding to the source as a leg in-transit → source (`transfer_in`), from `dispatched` or `part_received`. Key at the source. Status becomes `cancelled` if nothing was received, otherwise `closed`. **Not a reversal of the dispatch leg**, as the core plan first sketched: a cancellation is a business event, not the correction of an error. A reversal would also demand `adjust_stock`, and after a part receipt it would try to return the full dispatched quantity |
| `write_off_transfer(transfer_id, reason_code, client_generated_id)` | Writes off everything outstanding as lost: in-transit → nothing, type `adjustment`, with a reason code of system type `adjusted`. Needs `adjust_stock` at the source. Status becomes `closed` |
| `list_transfers(status, overdue_only, after_id, limit)` | Keyset page, newest first, `p_limit` refused above 200 (the D2 gate applies). "Overdue" means open (`dispatched` or `part_received`) and dispatched longer ago than the organisation's threshold. That is the ageing report. Reproduces membership-only reading, as the ledger list functions do |
| `list_transfer_discrepancies(transfer_id, after_id, limit)` | The discrepancy evidence for one transfer |

### 4.5 Who needs what

| Operation | Key | Checked at |
|---|---|---|
| Dispatch | `transfer_within_site`, or `transfer_between_sites` when the true endpoints are at different sites | the source |
| Receive | the same key | the destination |
| Cancel (return what is outstanding) | the same key | the source |
| Write off | `adjust_stock` | the source |
| List | organisation membership | — |

**Splitting dispatch and receipt by endpoint is a change** from a direct transfer today, which
needs the key at both ends (§7, Q3). It is what lets the request flow in spec §6.8 work: a
department dispatches what another requested, and the receiving department confirms. Neither
needs rights in the other's store.

### 4.6 Serials, concurrency, idempotency, and the pooled holding

- **Serials** need no new logic. Dispatch moves a serial held → `in_transit`, and receipt moves
  it `in_transit` → held, through the existing helpers. A serial cannot be short-received
  (quantity is one); a lost serial is written off.
- **Concurrency.** Receive, cancel and write-off lock the transfer row before reading what is
  outstanding, so two simultaneous receipts of the full quantity cannot both succeed.
  `apply_holding_delta` keeps its own row lock on the holding.
- **Idempotency** on every write (spec 8.3): each function takes a client key and returns the
  original result on replay without re-applying anything.
- **The pooled holding's invariant** (G4): for each item, batch and serial, the in-transit
  holding equals the sum of what is outstanding across open transfers. Every transfer test
  asserts it after its last step. A standing reconciliation function can follow if Task 8 wants
  one.

## 5. Tests, failing first

New file `tests/inventory/transfers.test.ts`, plus additions to the locations and movement
tests. "Today" means the code as of 2026-10-13.

| Test | Today |
|---|---|
| **P0** `create_location` refuses `in_transit` (42501, not 42883) | fails (succeeds) |
| **P0** the §3 escalation, as a regression test, is refused at the creation step | fails (all steps succeed) |
| Every new organisation has exactly one in-transit location | fails |
| A second in-transit location for an organisation is refused by the index | fails |
| A site's subtree never contains the in-transit location | passes (pins it) |
| `record_movement` refuses `transfer_out` / `transfer_in` | fails |
| `record_movement` refuses a receipt into, or an issue out of, in-transit | fails |
| Dispatch moves stock out of the source into transit at once; transfer `dispatched`; leg carries the transfer id | fails (no function) |
| **A department-scoped dispatcher can dispatch** (G3) | fails |
| A cross-site dispatch needs `transfer_between_sites` at the source; `transfer_within_site` alone is refused | fails |
| A caller holding only `transfer_between_sites` can dispatch cross-site | fails |
| Full receipt: `received`, stock at the destination, transit back to zero | fails |
| Short receipt without a reason is refused; with one, a discrepancy row, the remainder stays in transit, `part_received` | fails |
| A later receipt of the remainder closes it as `received` | fails |
| **Over-receipt is refused (22023) and nothing changes** | fails |
| Cancel before receipt: a recorded leg back to the source, both legs present, `cancelled` | fails |
| Cancel after a part receipt: the remainder returns, `closed` | fails |
| Write-off: needs `adjust_stock` at the source; an adjustment leg out of transit; `closed`; works for an expired batch | fails |
| The receiver needs the key at the destination; dispatch rights alone are refused | fails |
| Replay of dispatch, receive, cancel and write-off: same result, one row each | fails |
| Serial: held → `in_transit` → held | fails |
| Cross-tenant: a foreign transfer id is refused with the same message as an absent one (42704); foreign locations at dispatch likewise | fails |
| `reverse_movement` refuses a transfer leg | fails |
| A FEFO idempotency key equal to a transfer id is refused | fails |
| Two transfers of one item: the pooled transit holding equals their outstanding total throughout | fails |
| Two concurrent full receipts: exactly one succeeds (committed, sentinel-organisation pattern) | fails |
| `list_transfers` overdue surfaces a transfer past the threshold, not one within it; limit refused above 200 | fails |

**Existing tests that change**, because they relied on G1 or G2:

| Test | Becomes |
|---|---|
| `ledger-rules.test.ts:320, 433, 453, 479`: direct `transfer_out` for the permission keys and transfer reversal | the same assertions through `dispatch_transfer` / `receive_transfer`; the reversal one asserts the new refusal |
| `ledger-rules.test.ts:406`: one-sided transfer refused | still refused, now by rule 1 in §4.3; assertion updated to the new SQLSTATE and message |
| `ledger-integrity.test.ts:136`: serial transfer | through dispatch and receipt |
| `movement-helpers.test.ts:140, 189` and `tenant-isolation.test.ts:228`: insert an in-transit location directly | use the organisation's system in-transit location (a direct insert would now hit the unique index) |

The guard that only blocks is an outage (standing rule 7): every refusal above has a permitted
twin in the same table.

## 6. Sequence: one migration and one commit per phase

0. **Security fix (G1)**, alone: test, migration, `db push`, tests, commit.
1. The in-transit location: index, trigger, backfill, helper.
2. Tables: `transfer_status`, `transfers`, `transfer_discrepancies`, the threshold column, RLS,
   revokes, read-only list membership.
3. The ledger rules (§4.3), with the existing tests migrated in the same commit, so the suite
   never goes red for the wrong reason.
4. The transfer functions and list functions, grants, comments.
5. Full suite (background, redirected to a file), structural suite, then docs and
   `HANDOFF.md`. Ask before pushing.

Each phase starts with its failing tests. The structural gates run throughout (Task 7 is
continuous, not last).

## 7. Decisions for the author

- **Q1. Approve, with Phase 0 first and alone?**
- **Q2. Close direct transfers** (G2). The spec requires the state machine, and closing it
  moves six existing tests to the new functions. If the interface later wants a one-step move
  between two shelves, that can be dispatch and receipt in one call. Recommended: close.
- **Q3. Key at the acting endpoint only** (§4.5), rather than at both ends for both steps.
  Recommended, for the request flow.
- **Q4. Default ageing threshold.** No figure in the spec. Recommended 7 days; it is a column
  default and can change.

Decided here unless overruled: write-off needs `adjust_stock` at the source; cancel is allowed
after a part receipt; `list_stock_holdings` keeps listing in-transit rows.

## 8. Out of scope

Requests and approvals (spec §6.8, the collaboration stage), notifications, cross-department
availability, a standing in-transit reconciliation function, a setter for the threshold, the
interface, and D8's deferred ceremony deletion. Task 7 (extended gates) runs alongside and
Task 8 (adversarial pass) follows, with the §3 finding as one of its starting probes.

## 9. Results, 2026-10-13

### 9.1 What was built

| Commit | Migration | What |
|---|---|---|
| `2b0111d` | `20261013100000_in_transit_is_system_owned` | **Phase 0, security, alone.** `create_location` refuses `in_transit`; `record_movement_impl` refuses any movement touching an in-transit location |
| `f8c5731` | `20261013110000_system_in_transit_location` | Phase 1. One system in-transit location per organisation: partial unique index, a trigger on `organisations`, the seven existing organisations backfilled |
| `d6787bd` | `20261013120000_transfer_tables` | Phase 2. `transfers`, `transfer_discrepancies`, `transfer_status`, `organisations.transfer_ageing_threshold`, and `list_transfers` / `list_transfer_discrepancies` |
| `d83b5d1` | — | A test fix for a Phase 2 side effect (§9.3) |
| `3b3d130` | `20261013130000_transfer_ledger_rules`, `20261013131000_transfer_functions` | Phase 3. The ledger rules, then dispatch, receive, cancel and write-off |

Every phase was test-first. Each new test was run red against the old schema and checked to
fail for the stated reason, then green after `db push`. The final full suite was **382 passed,
1 failed** across 28 files (383 tests, up from 345). The failure is §9.3: fixed in `d83b5d1`
and green when rerun on its own. 56 migrations, live and folder agree. Database 16 MB.

### 9.2 Deviations from §4–§6, each with its reason

1. **Phase 0 also refuses client movements into or out of in-transit**, not only creating such
   locations. Without it, Phase 1 would have handed every organisation a system in-transit
   location, and a direct `transfer_out` through it would have reopened the §3 route until
   Phase 3 landed.
2. **Phase 2 shipped the list functions with the tables.** The structural gate lets a table be
   unreadable only if it names an existing replacement list function.
3. **Phases 3 and 4 shipped as one commit** (two migrations). Closing direct transfers leaves
   the six existing transfer tests nothing to call until the transfer functions exist.
4. **Write-off is a disposal**, with a reason code of system type `discarded`, not an
   adjustment with an `adjusted` code. As an adjustment, a written-off serial would end in state
   `issued`, which is false for a unit lost in transit; a disposal leaves it `disposed`.
   Disposal is already allowed for expired batches and already requires `adjust_stock`, so the
   planned `check_batch_expiry` exemption was not needed and was not built.
5. **No `steward_private.in_transit_location()` helper.** Each transfer function selects the
   organisation's in-transit location directly; a helper would have had to take or re-derive
   the organisation for one line of SQL.
6. **The concurrency test uses its own fixed organisation**, with idempotent setup and clearing
   only holdings and transfer rows, the pattern of `integrity.test.ts`. The ledger is
   append-only, so its rows pin everything they reference, and a sweep of items or locations
   would fail.
7. **The holdings concurrency sweep spares the system in-transit location.** That test reuses
   one sentinel organisation without re-inserting it, so the trigger would never recreate the
   location, and the "one per organisation" test would then fail depending on run order.
8. **The Phase 0 regression test changed in Phase 3.** A direct `transfer_out` through
   in-transit is now refused earlier, by the transfer-type rule that names `dispatch_transfer`.
   The test asserts 42501 rather than the in-transit message, and its control now uses
   `dispatch_transfer`.
9. **The append-only TRUNCATE gate gained `stock_movements`**, which had its trigger all along
   but was never listed, as well as `transfer_discrepancies`.

### 9.3 The one failure, and why targeted runs missed it

`movements.test.ts`, "rejects UPDATE, DELETE and TRUNCATE, even as the table owner". Phase 2's
foreign keys from `transfers` and `transfer_discrepancies` to `stock_movements` mean a plain
`TRUNCATE` of the ledger is now refused by Postgres's foreign-key rule (0A000) before the
append-only trigger runs. The ledger stayed protected, but the test was no longer proving the
trigger. It now asserts both: plain TRUNCATE refused with 0A000, and `TRUNCATE ... CASCADE`,
which gets past the foreign-key rule, refused by the trigger. **The targeted Phase 2 run had not
included `movements.test.ts`**, because nothing in it named transfers; only the full suite saw
the new foreign keys' effect on an old assertion.

### 9.4 Not done

- No standing in-transit reconciliation function. The pooled-holding invariant is asserted by
  the transfer tests; Task 8 can decide whether to add a check like `reconcile_holdings`.
- The ageing threshold has no setter (`configure_organisation` stays deferred).
- No plan-cache pinning on `list_transfers`. It uses the same catch-all pattern as the ledger
  list functions, which the D2 measurement found stay custom-planned. Folded into that
  measurement's optional follow-up 3.
- Task 7 continues alongside; the Task 8 adversarial pass should start from §3's class of
  attack: any rule that trusts a kind of object a client can create.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

# Task 8's low findings — C4, C5, B2, A6

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-14** on the author's "do all the low finding fixes too": Q1 (a) the
helper under the ledger lock; Q2 fix the C2-class replays with C4; Q3 bounds 64 / 200 / 2,000;
Q4 B2 and A6 as written.
**Date:** 2026-10-14
**Source:** `docs/superpowers/specs/2026-10-13-task-8-adversarial-review.md`, Part 2 (LOW) and the
design decisions (A6). Every function quoted below was read from the live catalogue on
2026-10-14, not from the migration files.

Each fix is test-first (the new test red for its stated reason, then green), in its own migration
and its own commit, generated from the live function definition where it replaces a body.

---

## 1. C4 — one namespace for idempotency keys, and two replays that ignore the request

### 1.1 Today

A client key lives in one of three places, depending on which function took it:

| Function | Where its key is stored | Its replay check looks at |
|---|---|---|
| `record_movement` | `stock_movements.client_generated_id` | that column (and, since C2, compares the movement) |
| `issue_stock_fefo` | `stock_movements.operation_id` (legs carry `md5(key:batch)`) | `operation_id` |
| `dispatch_transfer` | `transfers.client_generated_id` (leg carries `md5(key:dispatch)`) | `transfers.client_generated_id` |
| `receive_`, `cancel_`, `write_off_transfer` | `stock_movements.client_generated_id` of their leg | that column, and refuse a row that is not their own leg |

So a key used by `record_movement` is accepted again by `issue_stock_fefo` and
`dispatch_transfer`, and the reverse: one key, two different operations, both recorded. The
transfer leg functions refuse a key `record_movement` used, but accept one FEFO or a dispatch
used.

**Found while reading for this plan, same class as C2:** two replays return the earlier result
without comparing the request.

- `dispatch_transfer`: a key reused with a different item, endpoints or quantity returns the
  first transfer's id. The caller is told a second dispatch happened; it did not.
- `receive_transfer`: a key reused with a different quantity returns the first receipt. A retry
  of "receive 3" sent as "receive 5" reports success for 5 having received 3.

`write_off_transfer`'s replay does not compare its reason code either; the stock effect is the
same, but the movement would carry a different code from the one the caller sent. `cancel_transfer`
takes no stock-affecting argument besides the transfer.

### 1.2 Change

- A new internal helper, `steward_private.refuse_foreign_key_use(p_key uuid, p_own text)`,
  revoked from every client role, raising 22023 "idempotency key already used for a different
  operation" if the key is held by a kind other than `p_own` (`movement`, `fefo`, `transfer`,
  `transfer_leg`). It derives the organisation itself. The three lookups each have an index
  already: `stock_movements_idempotent`, `stock_movements_operation_idx`,
  `transfers_idempotent`.
- Each of the six key-taking functions calls it **after taking the ledger lock** and before its
  own replay check. The ledger lock already serialises every one of them within an
  organisation, so the check cannot race. `record_movement` is a one-line SQL wrapper today; it
  becomes plpgsql to take the lock (re-entrant, as everywhere) and call the helper before
  `record_movement_impl`.
- `dispatch_transfer`'s replay compares item, endpoints, quantity, reason, batch and serial;
  `receive_transfer`'s compares the quantity; `write_off_transfer`'s compares the reason code.
  A mismatch is refused (22023), as C2 did for `record_movement`.
- A structural gate: every client-callable function taking `p_client_generated_id` calls the
  helper after the ledger lock, with a negative control.

### 1.3 Tests, failing first

A key reused across functions, each refused: `record_movement` then `issue_stock_fefo`; FEFO
then `record_movement`; `record_movement` then `dispatch_transfer`; `dispatch_transfer` then
`record_movement`; FEFO then `receive_transfer`; `dispatch_transfer` then `receive_transfer`.
Replays with a different request, each refused: dispatch (quantity, then item), receive
(quantity), write-off (reason code). Positive controls: the same call replayed returns the same
result for every function (the existing replay tests, rerun).

Facts checked 2026-10-14: no key in the live data is held by two kinds today, so nothing
existing is refused by the change.

## 2. C5 — input hygiene

### 2.1 Today

- A quantity with seven decimals is accepted and silently rounded to six when stored
  (`numeric(20,6)`; function parameters are plain `numeric`, so the function sees the exact
  value and the column rounds it). The same for a conversion factor.
- A quantity of 10¹⁴ or more fails with a raw 22003 "numeric field overflow".
- Every text column is unbounded. 100,000-character names and references are stored.
- A right-to-left override character is accepted in an item code, so two codes that render
  identically can differ, and a code can render as something it is not.

### 2.2 Change

**Quantities.** `record_movement_impl` (every ledger write passes through it) and
`set_unit_conversion` refuse, with 22023 and a plain message, a value that is not exact to six
decimal places (`p <> round(p, 6)`) and a value of 10¹⁴ or more. A holding whose running total
would pass 10¹⁴ still fails with 22003; that needs a hundred trillion units at one placement,
and trapping it would add a subtransaction to every receipt.

**Text.** A length bound and a character rule on every text column, as CHECK constraints
generated from the catalogue by class (the A3 approach), with descriptive names so the 23514 a
client gets names the field:

| Class | Columns | Bound | Refused characters |
|---|---|---|---|
| Code | `items.code`, `reason_codes.code`, `units_of_measure.code`, `batches.lot_number`, `serials.serial_string`, `item_attribute_definitions.key`, and the copies `stock_movements.reason_code`, `transfers.reason_code` | 64 | control characters (C0, C1, tab, newline), every invisible or direction-changing format character (U+200B–U+200F, U+202A–U+202E, U+2060–U+2069, U+FEFF), leading or trailing space |
| Name | `items.name`, `items.category`, `item_categories.name`, `item_attribute_definitions.label`, `locations.name`, `organisations.name`, `reason_codes.label`, `roles.name`, `units_of_measure.name`, `stock_movements.external_reference`, `transfers.external_reference` | 200 | control characters; the direction overrides and isolates (U+202A–U+202E, U+2066–U+2069) and U+200B, U+2060, U+FEFF. Joiners and direction marks stay allowed, because real names in some scripts need them |
| Note | `items.description`, `transfer_discrepancies.reason`, `owner_elevations.reason`, `platform_owners.note` | 2,000 | as Name, but tab and newline allowed |
| System | `audit_log.action`, `audit_log.entity_table`, `audit_log.module`, `stock_movements.operation_fingerprint`, `item_attribute_definitions.value_type`, `locations.timezone` | 64 | as Code |

Facts checked 2026-10-14: the longest value in any of these columns is 32 characters, and no row
contains any refused character, untrimmed code, tab or newline, so every constraint validates
without touching data.

A structural gate: every text column in our two schemas carries a length bound and a character
rule, with a coverage floor (29 columns today) and a negative control (a probe table with an
unbounded text column).

### 2.3 Tests, failing first

Seven decimals refused in a receipt, a dispatch, a FEFO issue and a conversion factor (positive
control: six decimals accepted, and `1.5000000` accepted, being exact). 10¹⁴ refused with 22023,
not 22003. A 65-character item code, a 201-character location name and a 2,001-character
discrepancy reason each refused; 64, 200, 2,000 accepted. A right-to-left override in an item
code and in a location name refused; an Arabic location name, a name with a zero-width joiner,
and a multi-line description accepted.

## 3. B2 — deactivated locations

### 3.1 Today

Spec §13.3: "A location or item holding non-zero stock cannot be deactivated." The deactivation
trigger (`block_deactivation_with_children`) refuses only while active children exist, and the
ledger write accepts movements into and out of an inactive location. No client function
deactivates a location yet, so nothing reaches this today; the first one built would.
(`deactivate_item` already refuses an item with holdings.)

### 3.2 Change

- The deactivation trigger also refuses while the location holds any stock, or is either end of
  an open transfer (`dispatched` or `part_received`). One trigger, on every path, the owner's
  included.
- `record_movement_impl` refuses a movement into or out of an inactive location, and
  `dispatch_transfer` refuses an inactive endpoint: 55000, "location is deactivated", checked
  after the location is confirmed to be the caller's (resource before grant). A reversal that
  would put stock back into a deactivated location is refused the same way; reactivate first.

### 3.3 Tests, failing first

Deactivating a location with stock refused; with an open transfer from it, and to it, refused;
with neither (and no active children), allowed (positive control). A receipt into, an issue
from, a dispatch to and a dispatch from an inactive location each refused. Deactivation in the
tests is done as the owner, since no client function exists.

## 4. A6 — a site user admin cannot grant at the site's departments

### 4.1 Today

`assign_role`'s scope half requires a `manage_users` assignment scoped **exactly** at the
target location, so an admin of a site cannot grant at a department under it, though every
other check in Steward treats a site scope as covering its subtree.

### 4.2 Change

The scope half becomes `has_permission('manage_users', scope)` (organisation-wide, at the
location, or at an ancestor), and its organisation-wide branch `has_permission_org_wide`, the
same rule written once. The permission half is unchanged (A1's fix: every key in the role held
at the scope).

### 4.3 Tests, failing first

A site user admin grants at a department under the site: allowed (red today). Controls, refused
before and after: at a sibling site; at the site's parent scope (organisation-wide); a
department admin at the site above them; a role carrying a key the admin does not hold at the
department.

## 5. Order, verification, cost

1. The axis E run goes first, alone on the database (its own plan). These migrations and tests
   are written meanwhile but not applied.
2. A6, B2, C5, C4, in that order (smallest first). For each: the new tests red, the migration
   applied, the touched test files green, the structural suite green.
3. One full suite over all four, then the cross-tenant probe, never at the same time. Commits one
   per fix, each with only its migration and tests.
4. The review document, `HANDOFF.md` (including the stale status lines found at this session's
   readiness check) and memory updated. Push only when asked.

Cost: C4 adds up to three indexed lookups per key-taking call, inside a lock that already
serialises them. C5's constraints cost a comparison per write. Neither touches a read path.

## 6. Decisions for the author

- **Q1. C4's mechanism.** (a) The helper check under the ledger lock, plus a gate (recommended:
  no new table, no backfill, and the lock already makes it race-free); or (b) a key table with
  `UNIQUE (org_id, key)` that every writer inserts into (a true constraint, but a new tenant
  table and a second write per call).
- **Q2. The two C2-class replays** (`dispatch_transfer`, `receive_transfer`, and
  `write_off_transfer`'s reason code): fix with C4 (recommended), or record them as new findings.
- **Q3. C5's bounds**: code 64, name 200, note 2,000 (recommended), or other numbers.
- **Q4. B2 and A6 as written** in §3 and §4.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

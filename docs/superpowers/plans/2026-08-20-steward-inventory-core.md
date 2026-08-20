# Steward Inventory Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps
> use checkbox (`- [ ]`) syntax for tracking. Write the failing test first, confirm it
> fails, then the migration, then `npx supabase db push --db-url "$STEWARD_DB_URL"`, then
> the tests, then commit — per HANDOFF.md section 13.

**Goal:** Build the inventory core — items, units of measure, batches, serials, stock
holdings, and the movement ledger with transfers — on top of the completed foundation
(organisations, locations, permissions, audit log, owner tier). This is roadmap stage 2
(HANDOFF.md section 8) and the corrected first step of D1 (build order,
`docs/superpowers/specs/2026-08-20-d1-d4-module-boundary-decisions.md`): no module
dependency, and it is what the module framework will be tested against next.

**Authority:** `docs/superpowers/specs/2026-07-31-steward-core-inventory-design.md`
sections 6.2–6.7 (items, units of measure, batches and serials, stock holdings, the
movement ledger, transfers), section 8 (movements and traceability), section 13
(verification strategy). Requests (6.8) and notifications (6.11) are the **collaboration**
stage, not this plan — do not build them here.

**Out of scope, deliberately:** requests/approvals, the notification engine, the module
framework, cold chain, reports/exports beyond what a test needs to assert correctness,
interface/screens. Each is its own plan.

---

## Global constraints (unchanged, restated for this plan)

- No Docker. Migrations hand-written, tests run against remote `steward-dev`.
- Every table: `org_id uuid not null`, RLS enabled **and** forced.
- Every `security definer` function: `set search_path = ''`, fully-qualified references, no
  `EXECUTE` to `anon`/`public`, never accepts acting user or organisation as a parameter —
  both derive from `auth.uid()`.
- Timestamps `timestamptz`, never `timestamp`.
- No patient data, no exceptions.
- Naming: tables plural snake_case, functions `verb_noun`, migrations
  `YYYYMMDDHHMMSS_description.sql` continuing the existing sequence.
- **New for this plan — the rule the design spec calls out as load-bearing:**
  - `stock_holdings` uniqueness **must** be `UNIQUE NULLS NOT DISTINCT` on
    `(location_id, item_id, batch_id, serial_id)` — batch and serial are null for
    quantity-tracked items, and a plain `UNIQUE` never fires for them (design spec 6.5,
    same defect class the foundation plan already found once in a different table —
    HANDOFF section 6b). The structural gate
    `declares every nullable-column unique constraint as NULLS NOT DISTINCT` in
    `tests/structural/invariants.test.ts` already covers this — do not add a second table
    that constraint misses.
  - The movement ledger is **append-only by trigger**, identical mechanism to the audit
    log (HANDOFF section 9) — an owner keeps privileges regardless of what is revoked, so
    grants alone are not the control.
  - **Tracking mode is immutable once any movement exists for the item** (design spec
    6.2/6.4). Enforce this as a trigger-level check, not an application-level one — the
    `security definer` boundary is the only trust boundary that matters (HANDOFF section
    6a), so a rule the client is merely asked to respect is not a rule.
  - **Holdings writes are `INSERT ... ON CONFLICT ... DO UPDATE`, never separate
    insert-or-update logic** (design spec 6.5) — row locking protects an existing row but
    not a row that does not yet exist, and two simultaneous first receipts would otherwise
    race.

---

## File structure (additions)

| File | Responsibility |
|---|---|
| `supabase/migrations/<ts>_units_of_measure.sql` | UoM table, versioned conversion factors |
| `supabase/migrations/<ts>_items.sql` | Item catalogue, tracking mode |
| `supabase/migrations/<ts>_batches_and_serials.sql` | Batch and serial tables, serial lifecycle |
| `supabase/migrations/<ts>_stock_holdings.sql` | Holdings cache table, upsert function |
| `supabase/migrations/<ts>_movement_ledger.sql` | Ledger table, append-only trigger, `record_movement` |
| `supabase/migrations/<ts>_transfers.sql` | In-transit location, dispatch/receive/cancel functions |
| `tests/inventory/items.test.ts` | Catalogue CRUD, tracking mode immutability |
| `tests/inventory/units-of-measure.test.ts` | Conversion factor correctness and versioning |
| `tests/inventory/batches-serials.test.ts` | Batch identity, serial lifecycle, state transitions |
| `tests/inventory/holdings.test.ts` | Upsert race safety, `NULLS NOT DISTINCT`, negative-stock rejection |
| `tests/inventory/movements.test.ts` | Append-only, reversal rules, idempotency, concurrency |
| `tests/inventory/transfers.test.ts` | Dispatch/receive, shortfall discrepancy, over-receipt rejection, ageing |
| `tests/structural/invariants.test.ts` | Extended: new tables covered by every existing gate |

---

## Task 1: Units of measure

**Design spec:** 6.3.

**Build:**
- `units_of_measure` — org-scoped, code, name, base unit reference.
- `unit_conversions` — from-unit, to-unit, factor, `effective_from`, versioned rather than
  edited in place (design spec 6.3: "so historic movements always resolve correctly").
  Superseding a conversion inserts a new row; it does not update the old one.
- `convert_quantity(from_unit, to_unit, quantity, as_of timestamptz)` — resolves the
  conversion in effect at the given time, defaulting to now.

**Tests:**
- A movement recorded before a conversion factor changes still resolves against the old
  factor when queried historically.
- Converting through an undefined pair fails clearly rather than silently returning the
  input quantity.
- Circular or self-referential conversions rejected.

---

## Task 2: Items

**Design spec:** 6.2, 6.4 (tracking mode).

**Build:**
- `items` — org-scoped, code (unique per org), name, description, category, base UoM,
  `tracking_mode` (`quantity` | `batch` | `serial` | `batch_and_serial`), `is_active`.
- `create_item`, `update_item`, `deactivate_item` — `security definer`, permission-gated.
- Deactivation blocked while the item holds non-zero stock anywhere (mirrors the location
  deactivation rule already shipped — design spec 6.2, consistent with 6.1).
- **Trigger: reject any `tracking_mode` change once a row exists in `stock_movements` for
  that item.** This is the immutability rule from the global constraints above, enforced at
  the table, not the application.

**Tests:**
- Creating, updating, deactivating an item; permission denial on each.
- Tracking mode change succeeds before any movement, fails after — the core assertion,
  written first as the design spec calls it the state "the model says cannot exist."
- Deactivation blocked with non-zero holdings, permitted at zero.
- Item code uniqueness is per-organisation, not global — cross-tenant code collision does
  not error.

---

## Task 3: Batches and serials

**Design spec:** 6.4.

**Build:**
- `batches` — org-scoped, item_id, lot_number, expiry_date, manufacture_date (nullable).
  Identity: unique on `(org_id, item_id, lot_number, expiry_date)` — design spec 6.4: "an
  existing lot number with a differing expiry creates a distinct batch and is flagged for
  review." The flag is a row in the batch table (`created_from_conflicting_lot boolean`)
  plus an audit entry, not a hard rejection — the receipt must still succeed.
- `serials` — org-scoped, item_id, serial_string, optional batch_id, `state`
  (`held` | `in_transit` | `issued` | `returned` | `disposed`). Unique on
  `(org_id, item_id, serial_string)` — design spec 6.4: "unique per organisation and item,
  not globally."
- `disposed` is terminal — no function transitions a disposed serial back to any other
  state (design spec 6.4: "cannot be received again except through an explicit reversal
  recorded as a repair"; a repair reversal is a distinct, audited transition, not a plain
  `UPDATE`).
- State transitions live in the movement functions (Task 5), not here — this task is the
  tables and the terminal-state trigger only.

**Tests:**
- Conflicting-lot-number-different-expiry creates a second batch, flagged, not rejected.
- Serial uniqueness scoped per item within an org; same serial string on two different
  items in the same org is legal.
- A disposed serial cannot be transitioned by a direct `UPDATE` bypassing the movement
  functions — covered by RLS/grant tests, not application logic.

---

## Task 4: Stock holdings

**Design spec:** 6.5.

**Build:**
- `stock_holdings` — location_id, item_id, batch_id (nullable), serial_id (nullable),
  quantity. **`UNIQUE NULLS NOT DISTINCT (location_id, item_id, batch_id, serial_id)`.**
  Serial-tracked rows always carry quantity 1, enforced by a check constraint conditioned
  on the item's tracking mode.
- No direct client write path — this table is written exclusively by the movement
  functions in Task 5, via `INSERT ... ON CONFLICT (location_id, item_id, batch_id,
  serial_id) DO UPDATE SET quantity = stock_holdings.quantity + excluded.quantity`. This
  task ships the table and the upsert helper function; Task 5 is the only caller.
- Design spec 6.5: holdings is a **cache**, reconstructible from the ledger. A
  reconciliation query (holdings vs. summed ledger) belongs here as a function even though
  the operational reconciliation *report* is out of scope — the underlying query is a
  structural test fixture, not a deliverable.

**Tests:**
- Two simultaneous first-receipts of the same location/item/batch/serial combination both
  succeed and sum correctly — concurrency test, per design spec 6.5's explicit race
  scenario and the platform design's stress-testing rule (10.3: "every write path tested
  with simultaneous callers").
- A batch-null/serial-null row for one item at one location cannot be duplicated —
  proves `NULLS NOT DISTINCT` is actually in effect, not merely declared. This is the same
  regression class as HANDOFF section 6b, so the test should fail loudly (not silently
  pass) if the constraint clause is ever dropped by a future migration.
- Reconciliation function agrees with a hand-summed ledger on a seeded dataset.

---

## Task 5: The movement ledger

**Design spec:** 6.6, 8.1–8.3.

**Build:**
- `stock_movements` — org_id, item_id, batch_id, serial_id, from_location_id (nullable for
  receipts), to_location_id (nullable for issues), quantity in base units, movement_type,
  reason_code, acting_user_id, occurred_at, external_reference (nullable), reverses_id
  (nullable, self-reference), client_generated_id (idempotency key, unique per org).
- **Append-only by trigger** — no `UPDATE` or `DELETE` on `stock_movements` for any role,
  identical mechanism to `audit_log` (HANDOFF section 9, "an owner keeps privileges
  regardless of what is revoked").
- `record_movement(item, from_location, to_location, quantity, batch, serial,
  reason_code, external_reference, client_generated_id)` — single entry point,
  `security definer`. Validates: location/item/batch/serial belong to the caller's
  organisation (the D3/cross-tenant lesson from HANDOFF section 12 applied here — validate
  the resource before evaluating the grant); quantity is positive; the resulting holding at
  `from_location` would not go negative; serial-tracked movements carry quantity exactly 1
  and drive the serial's state transition.
- `reverse_movement(movement_id, reason)` — creates a movement with the source and
  destination swapped, `reverses_id` set. **Rejects if the original movement's effect is no
  longer intact** — design spec 6.6: "not valid ... holdings would go negative." Checked
  by re-deriving current holdings at reversal time, not by trusting the original record.
- **Idempotency:** `record_movement` is a no-op returning the original result when called
  again with a `client_generated_id` already recorded for that org — design spec 8.3,
  "applying the same movement twice" must be safe by construction, not by client
  discipline.
- **Backdating:** `occurred_at` may be earlier than `now()` but not earlier than the most
  recent closed stocktake for that location (design spec 6.6's backdating concern) — this
  plan has no stocktake table yet, so the check is a no-op guard now and a real check when
  stocktake ships; write the function signature to take the constraint so it is not a
  breaking change later.

**Tests:**
- A receipt, an issue, and their combination update `stock_holdings` correctly and
  atomically with the ledger row — design spec's "a movement and its audit record are
  inseparable" (section 5.2/127) applies equally to holdings.
- Direct `UPDATE`/`DELETE` on `stock_movements` fails for every role including the table
  owner — structural gate, mirrors the audit-log append-only test.
- Reversal succeeds while the original's effect is intact, fails once intervening
  movements have consumed the stock.
- Same `client_generated_id` submitted twice returns the same result, writes one row.
- Issuing more than is held at a location is rejected — quantity never goes negative.
- Cross-tenant: a caller cannot move stock at a location outside their organisation, and
  cannot reference a batch/serial belonging to another organisation, even indirectly.
- Concurrency: simultaneous issues against the same holding do not both succeed past zero.

---

## Task 6: Transfers

**Design spec:** 6.7.

**Build:**
- One system-owned `in_transit` location per organisation, created alongside the
  organisation (extend `create_organisation` or a migration backfill for the existing
  dev org), excluded from department/site rollups and from availability discovery — design
  spec 6.7.
- `dispatch_transfer(item, from_location, quantity, batch, serial, destination_location,
  external_reference)` — records a movement from source to the org's `in_transit` location,
  creates a `transfers` row (status `dispatched`).
- `receive_transfer(transfer_id, quantity_received)` — records a movement from
  `in_transit` to destination for the quantity actually received. **Quantity received may
  be less than dispatched** (creates a `discrepancy` row requiring a reason, remaining
  quantity stays in transit) but **never more** (rejected outright) — design spec 6.7
  verbatim.
- `cancel_transfer(transfer_id, reason)` — reverses the dispatch movement, returns stock to
  source, only valid while still `dispatched` (not yet received).
- Ageing report query: transfers in `dispatched` status beyond a configurable threshold
  (org-level setting, default from design spec's usability principles — no hard-coded
  constant per platform design section 8, "no artificial limits ... a configuration value
  with a sensible default").

**Tests:**
- Dispatch moves stock out of source into `in_transit` immediately.
- Receipt of the full quantity closes the transfer and lands stock at destination.
- Receipt of a lesser quantity creates a discrepancy, leaves the remainder in transit,
  transfer stays open.
- Receipt greater than dispatched is rejected outright.
- Cancellation before receipt returns stock to source as a recorded (not erased) movement.
- `in_transit` location is excluded from department/site rollup queries and from
  availability discovery.
- Ageing query surfaces a transfer outstanding beyond threshold, does not surface one
  within it.

---

## Task 7: Structural gates extended

**Build:** no new gate logic — extend the existing parametrised gates in
`tests/structural/invariants.test.ts` (RLS enabled+forced, no grant beyond `SELECT`, no
`anon` execute, pinned `search_path`, `org_id` present, `timestamptz` only,
`NULLS NOT DISTINCT` on nullable unique constraints, cross-scope test coverage for every
`security definer` function, authorship marks intact) to enumerate the new tables and
functions from Tasks 1–6 automatically rather than by a maintained list, per the pattern
already in place.

**Tests:** the gates themselves are the tests. This task's own test is that the gate count
increases by exactly the number of new tables/functions and none are silently excluded.

---

## Task 8: Adversarial pass

Per the standing review regime (platform design section 10, three passes, pass 3
mandatory): attack the live `steward-dev` database against Tasks 1–7 with fresh eyes, not
against what the migrations intended. Specifically re-run the class of attack that found
the D1-adjacent cross-tenant flaw (HANDOFF section 12): every function taking a location,
item, batch, or serial identifier, probed with an identifier belonging to another
organisation, checked **before** assuming the permission grant is the only gate.

Concurrency and volume per platform design 10.3: simultaneous callers on every write path
in this plan (holdings upsert, movement recording, transfer dispatch/receive); query plans
checked against a seeded dataset approaching the 10-million-record target for `SELECT`
paths this plan introduces (holdings lookup, movement history for an item).

Deliverable: a dated review document under `docs/superpowers/specs/`, findings resolved or
explicitly deferred with a reason, following the format of
`2026-08-18-full-adversarial-review.md`.

---

## Sequencing within this plan

Tasks 1 → 2 → 3 → 4 → 5 → 6 in order — each depends on the previous (UoM before items,
items before batches/serials, all three before holdings, holdings before the ledger,
ledger before transfers). Task 7 runs continuously alongside every task, not after them,
per the lesson already learned once (HANDOFF section 7: "the gates no longer wait until
the end"). Task 8 closes the plan.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

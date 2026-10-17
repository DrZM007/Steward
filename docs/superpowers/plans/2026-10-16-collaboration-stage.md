# The collaboration stage: availability, requests and approvals, notifications

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-16** (the author: "Approve the collaboration stage plan Q1-Q11 as
recommended. Build it in the order A, B, C, D, test-first, one migration and commit per phase. Do not
push."); **built** 2026-10-16/17 (§12, with its deviations). Not pushed.
**Date:** 2026-10-16
**Source:** the author's "Plan the collaboration stage (requests, approvals, notifications). Plan
only, nothing built until I approve."
**Authority:** core design §6.8 (requests), §6.11 (notifications), §7.3 (two-tier visibility), §5.5
(realtime); platform and modularity design §6 (notification engine); project record §8 (roadmap:
"Collaboration. Cross-department availability, requests and approvals, notifications").
**Prerequisite reading:** §2 before any SQL; the project record §9 (constraints) and the Task 6
plan (`2026-10-13-task-6-transfers.md`), whose transfers this stage builds on.

**Form.** This plan follows the project's own plan form (Task 6, the follow-ups): design, rules,
the failing tests, the sequence and the decisions. It does not carry literal SQL. The standing rule
is that a migration replacing a function or policy is generated from the live definition, with
counted edits, after every earlier migration touching it is applied (`HANDOFF.md` 10:30 entry, §9),
so SQL written into a plan today would be stale by the time it is built.

---

## 1. What the stage has to deliver

From the design:

- **Availability visibility** (§7.3): a directory across the site or organisation showing which
  departments hold a given item, in coarse bands rather than exact figures, batches or history.
  "Enough to know who to ask; not enough to inventory another department's holdings." Item
  categories and locations may be excluded entirely. Gated by `view_cross_department_availability`.
- **Requests** (§6.8): a department requests a quantity of an item from another department.
  States requested, approved, declined, fulfilled, cancelled. Approval leads to a transfer through
  the normal dispatch-and-receive states. Declined and unfulfilled requests are retained as data,
  because repeated requests reveal demand. Gated by `raise_request` and `approve_request`.
- **Notifications** (§6.11; platform §6): a record scoped to organisation and recipient, with a
  type, a reference to its subject and a read state; in-app first; generated in the same
  transaction as the event, because "an alert that can be lost because a separate process failed is
  not an alert". The holding department is notified when a request is raised.

Three permission keys this stage brings into use are defined today and checked by no function:
`view_cross_department_availability`, `raise_request`, `approve_request`.

## 2. What exists today (read from the live database, 2026-10-16)

- **Transfers** (Task 6): `dispatch_transfer(item, from, to, quantity, reason_code, batch, serial,
  client_generated_id, external_reference)` takes the ledger lock, checks the key namespace, refuses
  a reused key, validates both endpoints, and checks `transfer_within_site` or
  `transfer_between_sites` **at the source only**; `receive_transfer` checks the same key **at the
  destination only**. Task 6 split the keys by endpoint so that "a department dispatches what another
  requested, and the receiving department confirms. Neither needs rights in the other's store." The
  request flow therefore needs no change to who may dispatch or receive.
- **FEFO** works on **one location**: `select_batches_fefo(item, location, quantity)` and
  `issue_stock_fefo` read holdings at exactly that location, not its subtree. Stock in a department
  usually sits in storage beneath it (a fridge, a shelf).
- **Visibility** (A4): `visible_location_ids()` is the set of locations under any scope where the
  caller holds a stock-handling key (`receive_stock`, `issue_stock`, the two transfer keys,
  `adjust_stock`) or `view_stock_detail`; `detail_org_wide()` short-circuits it for an
  organisation-wide holder. Both are evaluated once per query (axis E remedy R1). Neither
  `raise_request` nor `approve_request` puts a location in the visible set.
- **`has_permission(key, location)`** validates the location first, then accepts a grant at the
  location, at an ancestor, or organisation-wide.
- **Privacy flags**: `locations.is_private`, `item_categories.excluded_from_availability`.
- **Key namespace**: `refuse_foreign_key_use(key, kind)` keeps one namespace of client keys across
  movements and transfers (C4); every function taking a client key checks it under the ledger lock
  (a structural gate).
- **No notification or request table, type or function exists.** No scheduler is installed
  (`pg_cron` is not), so nothing can fire on a timer.
- **Indexes**: `stock_holdings_location_idx (location_id, item_id)`; no index leads with the item.

## 3. Part A — the availability directory

### 3.1 The read

`list_item_availability(p_item_id uuid, p_after_id uuid, p_limit int)` returns
`(location_id, location_name, band)`, one row per department, keyset-paged by location id, the page
ceiling refused above 200 like every list function.

- **Which departments**: locations of kind `department` in the caller's **availability set**, the
  departments under any scope where the caller holds `view_cross_department_availability`, or every
  department for an organisation-wide holder. Built once per query by a new helper,
  `steward_private.locations_with_key(p_key)` (the R1 shape: scalar subqueries, the organisation-wide
  short circuit), which Part C reuses.
- **Excluded**: a private department; the item when its category is excluded from availability (the
  function answers as for an unknown item, 42704, so exclusion reveals nothing); an inactive item or
  department.
- **The band** for a department comes from the holdings of that item at the department and every
  location beneath it, **except holdings at or beneath a private location**, and, for a
  batch-tracked item, **only unexpired batches** in the site's time zone (expired stock cannot be
  issued, so it is not available). In-transit stock is never counted: the in-transit location is a
  root under no department.
- **Bands** (§10, Q2): `in_stock` or `none` now; `low` arrives with reorder points (stage 2). A
  `low` band needs a threshold per item and place, which is what a reorder point is; inventing one
  now would either pull stage 2 forward or produce a band that means nothing.
- **No quantities, batches or history** leave the function. The accepted limitation in design §7.3
  (bands sampled over time reveal consumption) stands as recorded.

### 3.2 Permission and scope

The caller needs `view_cross_department_availability` somewhere; a caller without it receives no
rows rather than an error, so the directory degrades like every other visibility-filtered read.
Detail access is unchanged: the directory never widens what `visible_location_ids()` allows.

### 3.3 Cost

The read walks the item's holdings, not the organisation's departments: holdings of one item, each
mapped to its department by path. Whether that needs an index leading with the item
(`stock_holdings (org_id, item_id)`) is decided by the read-path plan test (§8), not assumed.

## 4. Part B — notifications

### 4.1 Tables and types

- **`notification_type`**, an enum (§10, Q7): `request_raised`, `request_approved`,
  `request_declined`, `request_cancelled`, `request_fulfilled`, `transfer_dispatched`,
  `transfer_received`. An enum keeps the core set finite and enumerable, as `permission_key` does;
  module types get their own registry when the module framework is designed, the same answer the
  platform design gave for module permission keys (§3.4). A catalogue table would fail the
  `org_id` gate or need an exception, for no present gain.
- **`notifications`**: `id`, `org_id`, `recipient_user_id`, `type`, `subject_table` (text, the
  identifier class: ≤64, clean), `subject_id`, `payload` (jsonb, built only by the server from
  identifiers and quantities, never from free text), `created_at`, `read_at`. Composite tenant keys
  where they apply; RLS enabled and forced; `timestamptz`. **Function-read-only** (direct SELECT
  revoked, joining the D2 list), because it grows without bound. A partial index on
  `(org_id, recipient_user_id, created_at desc) where read_at is null` for the unread view, and one
  without the predicate for the full list.
- **Not built now** (§10, Q8): `notification_preferences` and `notification_deliveries`. In-app is
  the only channel; preferences choose among channels and deliveries record attempts on them, so
  both have nothing to do until a second channel exists. Adding them then is two new tables, not a
  restructuring.

### 4.2 Writing

- `steward_private.notify(p_type, p_subject_table, p_subject_id, p_payload, p_recipients uuid[])`:
  internal (no client execute), called inside the transaction of the event. It drops the acting user
  from the recipients (nobody is notified of their own action), drops users who are not active
  members of the organisation, and inserts one row per remaining recipient. **One row per recipient**
  (design §6.11) gives each person their own read state; the cost is that a recipient chosen by role
  keeps a notification raised before losing that role, which is the right behaviour for an alert
  already sent.
- `steward_private.users_with_key_at(p_key, p_location_id) returns uuid[]`: internal; the active
  members holding the key at the location, at an ancestor of it, or organisation-wide. The location
  is validated against the caller's organisation first (standing rule 3, resource before grant).
- Notifications are **not audited**: they are derived from an audited event, and auditing them would
  double every entry. Marking one read is not audited either.

### 4.3 Reading

- `list_notifications(p_unread_only boolean, p_after_id uuid, p_limit int)`: the caller's own, in
  the caller's organisation, newest first, keyset-paged.
- `count_unread_notifications()`: the badge. Takes no identifier.
- `mark_notification_read(p_notification_id uuid)` and `mark_all_notifications_read()`. Another
  user's notification answers exactly as an absent one (42704). Marking an already-read one is a
  harmless no-op, so a double tap is safe without a client key.

### 4.4 Realtime

Deferred to the interface stage (§10, Q10). Supabase realtime delivers rows only to a client that may
SELECT them under RLS, and the project's rule since D2 is that tables growing without bound are read
only through list functions. The interface stage decides between polling `count_unread_notifications`
and a narrowly granted realtime path; neither is needed while there is no interface.

## 5. Part C — requests and approvals

### 5.1 The table

**`requests`**, a state machine like `transfers`: mutable, changed only by its functions, every
transition audited.

| Column | Notes |
|---|---|
| `id`, `org_id`, `item_id` | composite tenant keys; `unique (org_id, id)` so transfers can reference it |
| `requesting_location_id` | where the stock should go: the requester's department or a place beneath it |
| `supplying_location_id` | whom it is asked of: normally a department |
| `quantity_requested` | base units, positive, not NaN; a whole number for a discrete base unit |
| `quantity_approved` | null until approved; positive and at most what was requested |
| `quantity_dispatched` | running total, default 0; see §5.4 |
| `status` | enum `request_status`: `requested`, `approved`, `declined`, `cancelled`, `fulfilled`, `closed` (§10, Q3) |
| `note` | optional, Note class (≤2,000, no control characters except tab and newline, no direction overrides) |
| `decision_reason` | required on decline and on cancel, Note class |
| `client_generated_id` | unique per organisation; replay of a raise returns the same request |
| `raised_by`, `raised_at`, `decided_by`, `decided_at`, `closed_at` | `timestamptz` |

**Structural guards** (standing rule 6): quantities positive and not NaN; dispatched never above
approved; a CHECK tying each status to its fields (`requested`: nothing approved or dispatched;
`approved`: approved set, dispatched below it; `declined`: nothing approved, a reason; `cancelled`:
nothing dispatched, a reason; `fulfilled`: dispatched equal to approved; `closed`: something
dispatched, less than approved, a reason). The two endpoints differ.

**`transfers.request_id`**, nullable, `(org_id, request_id)` referencing `requests (org_id, id)`, with
an index. A request is fulfilled by one or more transfers (several batches, several serials, several
shipments); the column says which.

### 5.2 Functions

All `security definer`, `search_path = ''`, no organisation or acting-user parameter, resources
validated before the grant, `revoke ... from public, anon` restated, a rationale comment each.

| Function | Rules |
|---|---|
| `raise_request(item, requesting_location, supplying_location, quantity, note, client_generated_id)` returns request id | Ledger lock, then the key namespace (the gate requires both for any function taking a client key; `refuse_foreign_key_use` gains the kind `request`). Replay of the same raise returns the same request; a reused key for a different one is refused. Item active and the organisation's; both locations the organisation's, active, not in transit, and **neither at or beneath the other** (a move inside one department is a transfer, not a request). `raise_request` at the requesting location. Notifies `request_raised` to holders of `approve_request` at the supplying location |
| `approve_request(request_id, quantity)` | Row lock. `requested` only; quantity positive, at most what was requested (a part approval is allowed). `approve_request` at the supplying location. Re-approving an approved request with the same quantity returns without change (double tap); a different quantity is refused. Notifies the raiser |
| `decline_request(request_id, reason)` | `requested` only; reason required. `approve_request` at the supplying location. Notifies the raiser |
| `cancel_request(request_id, reason)` | From `requested` or `approved`. The raiser's side (`raise_request` at the requesting location) or the supplier's (`approve_request` at the supplying location). Nothing dispatched: `cancelled`; something dispatched: `closed`, and what is in transit carries on to be received. Notifies the other side |
| `fulfil_request(request_id, source_location, quantity, reason_code, batch, serial, client_generated_id)` returns transfer ids | Ledger lock, key namespace. Replay of the same fulfil returns the same transfers; the key reused for anything else is refused. `approved` only; quantity at most approved minus dispatched. The source must be the supplying location or beneath it (FEFO works on one location, and stock sits in storage beneath a department); the destination is always the request's `requesting_location_id`. The reason code is a `transferred` code, defaulting to the system `transfer`. Batch-tracked with no batch given: FEFO at the source picks the batches, one transfer per batch, each with a key derived from the client key. Serial-tracked: the serial is required, one per call. Each transfer goes through the dispatch path with `request_id` set, so the key at the source, the ledger rules and the in-transit holding are Task 6's unchanged. Adds to `quantity_dispatched`; when it reaches the approved quantity the request becomes `fulfilled` and the raiser is notified `request_fulfilled` (each transfer's own dispatch notice is Part D's) |
| `list_requests(p_status, p_awaiting_me, p_after_id, p_limit)` | Keyset-paged, newest first, with each request's received and in-transit totals from its transfers. `p_awaiting_me` narrows to `requested` rows the caller may approve (`approve_request` at the supplying location). Visibility in §5.3. There is no delete: declined, cancelled and closed requests stay, as design §6.8 requires |

**Approval and dispatch are two steps, a departure from the design's wording** (§10, Q11). Design
§6.8 says "approval creates a transfer". A transfer moves stock out of the source into transit at the
moment it is created, so creating it at approval would book stock as on its way before anyone has
picked it, and from a location the approver did not choose. Here approval is the decision and
`fulfil_request` is the dispatch, which creates the transfer when the stock physically leaves. The
design's intent, that stock never changes hands without a record and both departments' figures stay
right, holds either way.

**`fulfil_request` dispatches through a shared internal**, not by calling `dispatch_transfer`
from inside another function: the body of `dispatch_transfer` after its replay check moves into
`steward_private.dispatch_transfer_impl(..., p_request_id)`, generated from the live definition with
counted edits, and `dispatch_transfer` keeps its nine parameters and passes null. This is the pattern
`record_movement` and `record_movement_impl` already follow, and it keeps one implementation of the
dispatch rules.

**`cancel_transfer` on a request's transfer** reduces the request's `quantity_dispatched` by what it
returns to the source, and a `fulfilled` request goes back to `approved` (§10, Q4). The stock came
back, so the approved remainder is open again; leaving the request `fulfilled` would report a delivery
that did not happen. Generated from the live definition with counted edits. A write-off does not
reduce it: the stock left the supplier and was lost on the way, which the transfer records.

### 5.3 Who sees a request

A request is visible to a caller when **either endpoint is in the caller's visible set**
(`visible_location_ids()`, the A4 rule) **or the caller holds `raise_request` at the requesting
location or `approve_request` at the supplying location** (built once per query with
`locations_with_key`) (§10, Q6). Without the second half, an approver who handles no stock could not
see what they are asked to approve. The organisation-wide short circuit applies as in
`list_transfers`. Raising a request to a department reveals nothing beyond what the caller asked for;
location names are already readable by members.

### 5.4 What "fulfilled" means

**Fulfilled when dispatched, not when received** (§10, Q4). The supplier's part is done when the stock
leaves; whether it arrives is the transfer's business and is already recorded there (part receipts,
discrepancies, write-offs). `list_requests` returns, per request, the received and in-transit totals
of its transfers, so the requester sees delivery without a second status.

### 5.5 Decided here unless overruled

- **Approval does not check stock.** It is a promise; stock may arrive before fulfilment, and
  fulfilment fails on insufficient stock through the ledger's existing check.
- **Self-approval is allowed** (§10, Q5): a person holding both keys can approve their own request,
  and the record shows the same user as raiser and decider. Refusing it would block a one-person
  department outright, and the standing rule says a guard that only blocks is an outage.
- **Requests for excluded categories and to private locations are allowed.** Exclusion keeps them out
  of the directory, not out of the workflow; a pharmacy issuing a controlled item to a clinic is a real
  request. The controlled register module later adds dual custody.
- **No needed-by date, no priority, no recurring requests.** Not in the design; each can be added
  later without restructuring.
- **The note is free text**, so it inherits the identifier question recorded in the fit-gap
  preparation (#9); it is decided there, for every free-text field at once, not here.

## 6. Part D — transfer notifications

`dispatch_transfer_impl` notifies `transfer_dispatched` to holders of the receiving key at the
destination; `receive_transfer` notifies `transfer_received` to the dispatcher. For every transfer,
not only a request's (§10, Q9): the design's event list names both, and a department expecting stock
needs to know it is on the way whether or not it asked. Both changes generated from the live
definitions with counted edits.

**Not in this stage**: "transfer overdue in transit" and every other timed alert (expiry approaching,
reorder point, integrity mismatch). They need a scheduler, which is not installed, and are stage 1b's
with the expiry and reconciliation work.

## 7. The structural gates every new object must pass

Each is an existing gate in `tests/structural/invariants.test.ts`; nothing here weakens one.

- RLS enabled and forced; `org_id` on every table; `timestamptz` only; no client grant beyond SELECT,
  and none at all on `requests` and `notifications` (function-read-only, added to the D2 list).
- Every security definer function: `search_path` pinned, a rationale comment, no `anon`/`public`
  execute, resource before grant, no organisation or acting-user parameter, a named cross-scope test
  in the scope map.
- Every foreign key between tenant tables carries `org_id`; nullable unique constraints are
  `NULLS NOT DISTINCT`; numeric columns refuse NaN; text columns bounded and character-checked.
- Every function taking a client key takes the ledger lock, then checks the namespace.
- Every list function: a page ceiling, planned per call (the custom-plan pin), and its helper calls
  evaluated once per query.
- The cross-tenant probe requires every uuid parameter to be a slot in at least one probe; its
  configuration gains the new functions.

## 8. Tests, failing first

New files `tests/collaboration/availability.test.ts`, `notifications.test.ts`, `requests.test.ts`;
additions to `read-path-plans.test.ts`, `transfers.test.ts`, the probe and the gates. Every refusal has
a permitted twin (standing rule 7).

| Part | Test | Today |
|---|---|---|
| A | A holder of the key sees departments holding the item as `in_stock` and others as `none`; no quantity, batch or expiry in the result | fails (no function) |
| A | Stock in a fridge beneath a department counts for the department | fails |
| A | Expired batches do not count; an item with only expired stock reads `none` | fails |
| A | A private department is absent; stock in a private fridge beneath a public department does not count | fails |
| A | An excluded-category item answers as unknown (42704) | fails |
| A | A site-scoped holder sees that site's departments only; a caller without the key sees nothing | fails |
| A | Another organisation's item answers as unknown (42704) | fails |
| A | Limit above 200 refused | fails |
| B | `notify` drops the actor and non-members, one row per recipient | fails |
| B | `users_with_key_at` finds department, site and organisation-wide holders, and refuses another organisation's location | fails |
| B | A user lists and counts only their own notifications in their organisation | fails |
| B | Marking another user's notification answers as absent (42704); marking twice is harmless | fails |
| B | No client role can SELECT `notifications` directly | fails (no table) |
| C | Raise needs `raise_request` at the requesting location; refused without it, permitted with it at an ancestor | fails |
| C | Raise refuses nested endpoints, in-transit and inactive locations, a fractional quantity of a discrete unit, another organisation's item or location (42704) | fails |
| C | Raise replay returns the same request; the key reused for a different request is refused; a transfer's key is refused | fails |
| C | Raising notifies the supplying location's approvers and not the raiser | fails |
| C | Approve needs `approve_request` at the supplying location; part approval allowed; above requested refused; double approve same quantity harmless, different quantity refused | fails |
| C | Decline needs a reason; notifies the raiser | fails |
| C | Cancel from either side with a reason; `cancelled` with nothing dispatched, `closed` with something | fails |
| C | Fulfil from a fridge beneath the supplying department; from outside its subtree refused | fails |
| C | Fulfil a batch-tracked item across two batches: FEFO order, two transfers each carrying `request_id`, `quantity_dispatched` summed, `fulfilled` | fails |
| C | Fulfil above the remainder refused (22023) and nothing changes | fails |
| C | Fulfil replay returns the same transfers and moves nothing twice; the key reused for a different fulfil is refused | fails |
| C | Fulfil with a reason code of another system type is refused; the default `transfer` code works | fails |
| C | The fulfiller needs only the transfer key at the source, not `approve_request` | fails |
| C | The requester receives through `receive_transfer` with the key at the destination only | passes today for a plain transfer; pinned for a request's |
| C | Cancelling a request's transfer reopens the remainder: `fulfilled` back to `approved` | fails |
| C | Visibility: the raiser, the approver without stock keys, and a stock handler at either end see it; an unrelated department member does not | fails |
| C | The status CHECK refuses every inconsistent row written directly by the owner | fails |
| C | Two concurrent fulfils of the whole remainder: exactly one succeeds (committed, sentinel organisation) | fails |
| D | Dispatch notifies the destination's receivers; receipt notifies the dispatcher | fails |
| All | Read-path plans: `list_item_availability`, `list_requests`, `list_notifications` for the organisation-wide, site, busy and quiet readers, no walk proportional to the organisation, correct rows against an oracle | fails (no functions) |

The read-path fixture (`tests/helpers/volume-fixture.ts`) gains seeded copies of `requests` and
`notifications`; the plan-shape assertions are the existing ones.

## 9. Sequence: one migration and one commit per phase

0. **Tests and gate entries for the phase, red.**
1. **Part A**: `locations_with_key`, `list_item_availability`; an index on holdings only if its plan
   test asks for one.
2. **Part B**: the enum, `notifications`, `notify`, `users_with_key_at`, the read and mark functions.
3. **Part C, tables**: `request_status`, `requests`, `transfers.request_id`, the guards, the namespace
   kind.
4. **Part C, functions**: `dispatch_transfer_impl` extracted, raise, approve, decline, cancel, fulfil,
   list; `cancel_transfer` reopening the remainder.
5. **Part D**: the two transfer notifications.
6. Verification, one at a time and never together: the structural suite, the full suite (in the
   background, about 30 minutes plus this stage's files), the cross-tenant probe with its new slots.
   No axis E harness run: nothing here is a performance change, and the new reads carry their own
   plan-shape tests. Then docs and `HANDOFF.md`. **Push only on the author's word, after the secrets
   scan with a positive control.**

A security finding met on the way ships alone, in its own migration and commit, before anything else
continues (standing rule).

Estimated size: about seven migrations, three new test files and roughly seventy tests.

## 10. Decisions for the author

- **Q1. Approve the plan**, in the order A, B, C, D.
- **Q2. Two bands now** (`in_stock`, `none`), `low` with reorder points in stage 2. Recommended.
  Alternative: a per-item, per-department threshold now, which is stage 2's reorder point under
  another name.
- **Q3. Six request states**: the design's five plus `closed` (part dispatched, then stopped), as
  transfers have. Recommended; without it a stopped part-delivery has to be called fulfilled or
  cancelled, and both misreport it.
- **Q4. Fulfilled on dispatch, and a cancelled transfer reopens the remainder.** Recommended.
  Alternative: fulfilled on receipt, which duplicates the transfer's own receipt states.
- **Q5. Self-approval allowed**, visible in the record. Recommended. Alternative: refused, at the cost
  of blocking one-person departments.
- **Q6. Request visibility**: either endpoint in the detail set, or the request key at the matching
  endpoint. Recommended.
- **Q7. Notification types as an enum**, module types later through a registry. Recommended.
- **Q8. Preferences and deliveries deferred** until a second channel. Recommended.
- **Q9. Transfer notifications for every transfer** (Part D), not only a request's. Recommended.
- **Q10. Realtime deferred** to the interface stage. Recommended.
- **Q11. Approval and dispatch as two steps** (§5.2), rather than a transfer created at approval as
  design §6.8 words it. Recommended.

## 11. Out of scope

The interface; realtime; email, SMS and push channels with their preferences and deliveries; every
timed alert (overdue transfers, expiry, reorder points, integrity mismatches), which needs a
scheduler; a `low` band; exact quantities in the directory (design §7.3's per-organisation loosening);
reports on declined and unfulfilled requests (the data is kept, the report is stage 1b's engine);
needed-by dates, priorities and recurring requests; the module framework.

## 12. Built, 2026-10-16/17

All four parts, in order, each test-first (the new tests run red against the missing objects, then
green), each committed locally; none pushed.

| Part | Commit | Migration | Tests |
|---|---|---|---|
| A availability | `146b80b` | `20261016110000_availability_directory.sql` | `tests/collaboration/availability.test.ts`, 11 |
| B notifications | `52b23ee` | `20261016120000_notifications.sql` | `tests/collaboration/notifications.test.ts`, 10 |
| C requests | `f51934d` | `20261016130000_requests.sql`, `20261016140000_request_functions.sql` | `tests/collaboration/requests.test.ts`, 31 |
| D transfer notifications | `97f7c43` | `20261016150000_transfer_notifications.sql` | 3 more in `notifications.test.ts` |

Then the read-path plan tests gained the four new reads for every kind of reader, with requests and
notifications seeded and swapped in, and a negative control for the request read (`0c3bbfa`, 7/7:
every read returns its oracle's rows, none walks the organisation, and with the copied request
indexes dropped the quiet reader's request list walks it and the check fires). The cross-tenant
probe gained templates and seeds for every new client function (`c14f7dc`): 46 client-callable
definer functions, 15 internal, 128 slots pass, 0 findings, every planted leak caught.

**Verified**: the full suite 508/508 across 42 files (2,182 s, 2026-10-17); structural 64/64; the
probe as above, run before the suite and never alongside it. 87 migrations live and in the folder;
database 26 MB. No axis E harness run: nothing here is a performance change, and the new reads carry
their own plan-shape tests. The structural gates map every new
function (the scope map, the function-read-only list); no gate was weakened.

Three functions were regenerated from their live definitions with counted edits, each edit required
to match exactly once: `refuse_foreign_key_use` (four edits: the `request` kind and the requests
table), `cancel_transfer` (one: reopening a request's remainder), `dispatch_transfer` and
`receive_transfer` (one each: the notification). Each changed function's comment was extended, not
replaced.

**Deviations, each with its reason.**

1. **`fulfil_request` calls `public.dispatch_transfer` rather than a new `dispatch_transfer_impl`**
   (§5.2). Calling the public function keeps the dispatch rules in one place, which was the
   extraction's purpose, without rewriting a security-critical body; it also leaves
   `dispatch_transfer` where the resource-before-grant gate's coverage list expects it. The first
   transfer of a fulfilment carries the client's key itself and the others keys derived from it, so
   the existing `transfer` namespace holds it and a replay finds it.
2. **The helper is `visible_locations_for_key`, not `locations_with_key`.** The `visible_` prefix
   puts it under the existing gate that every visibility helper evaluates its constant calls once per
   query.
3. **Part C's two migrations are one commit.** The read-only-table gate requires `requests` to name
   an existing `list_requests`, which is in the functions migration; a tables-only commit would have
   left the structural suite red for a reason that was not a defect.
4. **`notifications.recipient_user_id` references `memberships (org_id, user_id)`.** Not in the plan;
   added so a notification cannot name a recipient outside its organisation on any path (Task 8 A3's
   tenant keys).
5. **`cancel_request` notifies both sides** (the raiser and the supplying place's approvers), the
   canceller dropped as for every notification, rather than "the other side" worked out per caller.
6. **Decline and cancel are idempotent on the same reason**, as approve is on the same quantity: a
   repeated call changes nothing; a different one is refused.
7. **The read-path plan additions came after Part D**, in one change to the fixture, rather than with
   Part A. Holdings already had an item-leading index (`stock_holdings_item_idx`), so Part A needed
   none, and the plan test confirmed it.


Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

# Steward — Adversarial Review of the Core Inventory Design

**Date:** 2026-07-31
**Reviews:** `2026-07-31-steward-core-inventory-design.md`
**Method:** Threat model per role, privilege escalation hunt, data model integrity
under concurrency, operational failure analysis.

Nineteen findings. Three critical, eight high, eight medium. Every finding is a gap in
the design document being reviewed — this is a review of my own work and the findings
are stated as defects, not suggestions.

---

## Critical

### C1. Postgres grants EXECUTE on functions to PUBLIC by default

**The flaw.** The design places all trusted logic in `security definer` functions and
removes direct table access from clients. But in Postgres, a newly created function is
executable by `PUBLIC` unless explicitly revoked. Combined with Supabase's publicly
distributed anonymous key, this means every movement, role assignment, and approval
function would be callable **by an unauthenticated caller** the moment it is created.

`security definer` makes this worse rather than better: the function executes with the
privileges of its owner, so it bypasses RLS entirely. The design's central safety
mechanism becomes its largest hole.

**Why the design missed it.** Section 5.2 states that clients have no write permission on
tables. It says nothing about who may execute functions, treating "the client can only
call defined operations" as inherently safe.

**Resolution.** Default-deny on execution, applied as a migration rule rather than
per-function discipline:

- `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon;`
- `ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon;`
- Grant `EXECUTE` explicitly to the `authenticated` role, function by function.
- CI test: enumerate every function and fail if `anon` or `PUBLIC` holds `EXECUTE` on any
  function not on an explicit allowlist.

### C2. `security definer` functions without a pinned `search_path` are hijackable

**The flaw.** A `security definer` function that references objects unqualified resolves
them through the caller's `search_path`. A caller who can create objects in a schema
earlier in that path can substitute their own table or function and have it executed with
the function owner's privileges. This is the textbook Postgres privilege escalation and it
applies to every function in the design.

**Resolution.**

- Every `security definer` function declares `SET search_path = ''`.
- Every object reference inside those functions is schema-qualified.
- Revoke `CREATE` on `public` from application roles so no user can introduce shadowing
  objects.
- CI test: fail if any `security definer` function lacks an explicit `search_path`
  setting.

### C3. Functions that trust client-supplied identity or scope

**The flaw.** The design describes functions that accept an item, a location, a quantity,
and an acting user. If the function accepts the acting user, the organisation, or the
scope as parameters and trusts them, then a Lab technician can issue Pharmacy stock by
passing a Pharmacy location, or attribute a movement to a colleague by passing their
identifier. Every permission check in Section 7 is bypassed by lying about a parameter.

This is the single most common defect in real systems built this way, and the design does
not state the rule that prevents it.

**Resolution.** Stated as an invariant the implementation must follow:

- The acting user is **always** derived inside the function from `auth.uid()`. It is never
  a parameter. `performed_by` cannot be supplied by a caller.
- The organisation is **always** derived from the acting user's membership. It is never a
  parameter.
- Location, item, batch, and serial identifiers *are* parameters, and every one is
  validated against the acting user's scope inside the function before use — not merely
  used in a query and left to RLS.
- CI test per function: a user scoped to department A calling with department B's
  identifiers is rejected, not silently filtered.

---

## High

### H1. Reversal cannot always "restore the prior position exactly"

**The flaw.** Section 13.3 asserts that a reversing movement restores the prior position
exactly. This is false in a common case. Receive 10 units of batch A; issue all 10; then
reverse the receipt. The reversal would drive holdings to −10, or fail, or silently clamp.
The design does not say which.

**Resolution.** Reversal is only valid while the reversed movement's effect is still
intact. The implementation must check at reversal time and, where the stock has since
moved on, refuse the reversal and direct the user to an adjustment with a reason instead.
The test assertion is rewritten to: a reversal either restores the prior position exactly
or is rejected with a specific reason — never a partial or negative result.

### H2. Concurrent creation of the same holding row

**The flaw.** Section 8.2 relies on row locking, which protects an existing holding row.
It does not protect the case where the row does not yet exist: two simultaneous receipts
of the same item, batch, and location both attempt an insert and one fails on the
uniqueness constraint. The design's stated concurrency protection has a hole exactly at
first receipt.

**Resolution.** All holding updates use `INSERT ... ON CONFLICT (location, item, batch,
serial) DO UPDATE` so creation and update are one atomic, lock-taking operation. Test:
concurrent first receipts of the same combination produce one row with the summed
quantity.

### H3. Batch identity is undefined

**The flaw.** Section 6.4 describes a batch as lot number, expiry, and dates, but never
states what makes two batches the same batch. If the key is item plus lot number, two
deliveries carrying the same lot number but different expiry dates silently merge, and the
resulting expiry is whichever was written last. That corrupts expiry handling, FEFO, and
recall scope simultaneously.

**Resolution.** A batch is uniquely identified by organisation, item, lot number, **and**
expiry date. A receipt presenting an existing lot number with a differing expiry is a
distinct batch and is flagged for review, since it usually indicates a data entry error at
receipt. Test: same lot with different expiry produces two batches, not one.

### H4. Serial lifecycle is undefined

**The flaw.** Section 6.4 defines a serial as identifying one unit but never states its
uniqueness scope or its lifecycle. Two different items may legitimately carry the same
manufacturer serial string. And once a serial is disposed of, the design does not say
whether that identifier may appear again — which it must, for equipment returned after
repair.

**Resolution.** A serial is unique per organisation and item, not globally. A serial
carries an explicit state: held, in transit, issued, returned, disposed. Transitions are
enforced by the movement function. A disposed serial cannot be received again without an
explicit reactivation that is audited. Test: a serial exists in exactly one location in
exactly one state at any time.

### H5. Changing an item's tracking mode corrupts existing stock

**The flaw.** Section 6.2 states the tracking mode is set once per item and enforced, but
does not prohibit changing it. An item created as quantity-tracked accrues holdings with
no batch. Switching it to batch-tracked leaves existing holdings in a state the model says
cannot exist, and every subsequent batch-aware query returns wrong results.

**Resolution.** The tracking mode is immutable once any movement exists for the item.
Changing it requires creating a new item and transferring stock through recorded
movements. Test: a mode change is rejected when movements exist.

### H6. Owner-tier blanket access is the wrong default

**The flaw.** Section 7.6 gives the owner tier unrestricted access across every
organisation, protected by MFA and audit logging. Once there are customers, that is a
single account whose compromise exposes every client's operational data. Logging an
intrusion is not the same as preventing it, and "the developer can read everything at any
time" is a difficult position to defend to a customer's compliance officer.

**Resolution.** Break-glass rather than standing access. The owner tier holds platform
administration rights permanently — schema, deployment, configuration — but access to a
customer organisation's operational data requires an explicit elevation that is
time-boxed, reason-tagged, logged distinctly, and visible to that organisation's
administrators. This is stronger protection for the customer and better cover for the
author: an auditable, bounded, justified access record rather than an unbounded standing
right.

### H7. Email change enables account takeover

**The flaw.** The design covers invitation, deactivation, and MFA, but says nothing about
changing an existing user's email address. If an administrator can set another user's
email, they can redirect a password reset and take over that account, including accounts
with higher privileges. It is a privilege escalation path that bypasses every rule in
Section 7.5.

**Resolution.** A user's email may only be changed by that user, confirmed at both the old
and new addresses. Administrators may deactivate and re-invite, which is visible, but may
never silently redirect an existing identity. Test: an administrator cannot alter another
user's email.

### H8. Transfers have no short-receipt or abandonment handling

**The flaw.** Section 6.7 defines dispatch and receive but assumes the received quantity
equals the dispatched quantity and that receipt always happens. Neither holds. Fifty
dispatched and forty-eight arriving is routine, and the design has no path for it — the
receiver must either record a lie or leave the transfer open forever. Stock dispatched and
never received sits in an in-transit holding indefinitely with nothing surfacing it.

**Resolution.** Receipt records an actual quantity. A shortfall creates a discrepancy
record requiring a reason, and the missing quantity remains in transit pending
investigation rather than vanishing. Receiving more than was dispatched is rejected
outright. In-transit holdings age, and a report surfaces anything outstanding beyond a
configurable threshold. A transfer can be cancelled, returning stock to source as a
recorded movement.

---

## Medium

### M1. Unit conversion may produce fractional base units

Section 6.3 mandates a single base unit and per-item conversion factors but never
constrains the factors. A non-integer factor applied to a count-tracked item yields
fractional units of a thing that cannot be divided. **Resolution:** base quantities are
`numeric` with a declared scale; items whose base unit is a discrete count reject
conversions producing a non-integer result; rounding behaviour is defined explicitly
rather than inherited from the database.

### M2. Moving a location in the hierarchy

Reparenting a department updates its `ltree` path and every descendant's. The design does
not require this, and stale paths silently break every rollup query. Separately, moving a
location that holds stock changes where that stock appears without any movement being
recorded. **Resolution:** a trigger maintains descendant paths, with a test; reparenting a
location holding stock is either blocked or recorded as an explicit, audited relocation
event.

### M3. Deactivating a location or item that holds stock

Undefined in the design. **Resolution:** blocked while holdings are non-zero.

### M4. Backdating has no bound

Section 6.6 allows the client to supply when an action happened, validated "against a
sensible window". Undefined. Unbounded backdating lets a user place a movement before a
completed stocktake to disguise a discrepancy. **Resolution:** a configurable maximum
backdating window, defaulting to something short; anything beyond requires a permission
and is flagged.

### M5. Availability bands leak information under repeated observation

Section 7.3 shows coarse bands to protect other departments' detail. Bands derived from
exact quantities shift as stock moves, so an observer sampling over time infers
consumption patterns. Low severity given these are internal colleagues, but it should be a
known property rather than an accidental one. **Resolution:** documented as accepted; band
thresholds configurable; discovery visibility itself is a permission that can be withheld.

### M6. Timezone handling for departmental logs is unspecified

A "daily Pharmacy log" needs a day boundary. The design stores timestamps with timezone
but never gives locations a timezone, so report boundaries are ambiguous. **Resolution:**
sites carry a timezone; period reports use the site's local day, week, and month
boundaries; the timezone used appears in the report header.

### M7. Integrity reconciliation has no alerting path

Section 6.5 says a mismatch raises an alert, without saying to whom or how. An alert
nobody receives is not a control. **Resolution:** mismatches write a system alert record
visible to administrators in the application, with an explicit decision on external
notification before go-live.

### M8. Request notifications are undefined

Requests move to stage 1a, but the design never states how the holding department learns a
request exists. Without this, requests sit unseen and staff revert to informal channels —
defeating the reason for building it in 1a. **Resolution:** in-app notification with an
unread indicator for stage 1a; email deferred with scheduled reports.

---

## Assessment

The architecture survives the review. The ledger-as-truth model, derived holdings,
two-layer permission enforcement, and transactional audit are sound and none of the
findings undermine them.

The three critical findings share one root cause: the design specified *what* the trust
boundary is without specifying *how Postgres is configured to enforce it*. Postgres
defaults are permissive — functions are executable by everyone, `search_path` is
caller-controlled, and parameters are trusted unless validated. A design that relies on
`security definer` functions as its security boundary must state these configurations
explicitly, because the defaults are wrong in every case.

The high findings cluster around state transitions that were described in their happy
path only: reversal, transfer, serial lifecycle, tracking mode. Each needs its invalid
transitions defined, not merely its valid ones.

**Recommendation:** fold all nineteen resolutions into the design document before writing
the implementation plan. The critical findings in particular must appear as explicit
migration requirements and CI tests, since all three are invisible in normal operation and
would be found only by an attacker or an audit.

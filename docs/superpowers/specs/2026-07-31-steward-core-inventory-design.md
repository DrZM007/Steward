# Steward — Core Inventory Design

**Date:** 2026-07-31
**Stage:** 1 (1a spine, 1b trust layer)
**Status:** Reviewed twice, resolutions folded in. Ready for implementation planning.

---

## 1. Purpose

Steward is a multi-site, multi-department inventory management system for a clinical
research organisation. It tracks what stock is held, where it is, what condition it is
in, and every change that has ever been made to it, with a record complete enough to
satisfy a recall, an accountability reconciliation, or a regulatory inspection.

The first deployment is a single clinical research site. The intended path is: the
author's own site, then the wider company, then sale to other organisations once the
product has been field-tested. That path is a design input, not a distant aspiration —
it is why the system is single-tenant in behaviour but multi-tenant in shape from the
first migration.

Steward is a new project. It is not derived from PantryAid, though two ideas carry over:
the operation-log approach to concurrent writes, and the discipline around authorship
and access that the author applies to their other work.

## 2. Domain context and its consequences

The deploying organisation is a clinical research site. Stock includes laboratory
reagents, consumables, study supplies, and pharmacy stock. This raises the bar in
specific ways:

- Batch, lot, and expiry tracking are mandatory for a large fraction of items, not
  optional refinements.
- Some items are individually identified and must be traceable as single units.
- Chain of custody matters. Good Clinical Practice expects investigational product
  accountability: receipt, storage, dispensing, return, and destruction all documented
  and reconcilable.
- Recall queries must be answerable: given a lot, where is every remaining unit and
  where did the rest go.

**Hard boundary: Steward holds no patient data.** Stock issued for use is recorded as a
movement out of the system with a reason code, a timestamp, the acting staff member, and
the batch or serial. No patient identifier, name, study participant code, or clinical
detail is stored anywhere in the system. This keeps Steward outside health-data scope
under POPIA and materially reduces its compliance burden and breach exposure. This
boundary is load-bearing and must not erode: adding a patient reference field, even for
convenience, changes the regulatory position of the entire system and requires a
deliberate decision, not a pull request.

**Compliance limits.** Steward can be built to support these requirements. It cannot be
certified as compliant by its developer. Formal regulatory sign-off requires an
accountable party at the deploying organisation and is out of scope for this design.

## 3. Staged plan

The full ambition — stock, procurement, warehouse operations, multi-tenant SaaS — is
several independent subsystems. Building them together produces no working software for
months and a specification too large to hold in mind. Each stage gets its own spec, plan,
and implementation cycle.

**Stage 1a — the spine.** Organisation, sites, departments, item catalogue, stock
holdings with batch/serial/units, the movement ledger, authentication, roles and
permissions, audit log, cross-department availability visibility, and the request and
approval workflow. Ends with a system that can be genuinely used: receive stock, move it,
issue it, see what is where, ask another department for stock, and trust the record.

First-expiring-first batch selection is included in 1a, not deferred. Issuing a
batch-tracked item requires choosing a batch from the first day the system is used, and
leaving that choice to the user is precisely the decision Section 9 argues the system
should make. What 1a does not include is expiry *alerting* — warning before stock expires,
rather than simply picking correctly when it is issued.

**Stage 1b — trustworthy in practice.** Stocktake and variance reporting, expiry alerting
and expiry reports, manual temperature logging with excursion handling, and the report and
export engine.

Permission keys are defined as a complete set in 1a even where the corresponding feature
arrives in a later stage. Keys for stocktake, reporting, and audit export exist from the
start and simply have nothing to gate until their feature ships. This avoids migrating the
permission model each time a stage lands.

**Stage 2 — procurement.** Suppliers, purchase orders, receiving against orders, reorder
points.

**Stage 3 — warehouse operations.** Barcode and scanning workflows, bin-level placement,
picking and packing.

**Stage 4 — multi-tenancy and SaaS.** Organisation onboarding, billing, platform
administration. The data model is shaped for this from stage 1a; stage 4 activates it.

**Deferred, each its own decision:** offline device queueing, automated temperature sensor
integration, scheduled report delivery by email.

## 4. Hard constraints

These govern every decision in this and later stages.

1. **Security is structural, not procedural.** Every security property is enforced by a
   test that fails the build, never by anyone remembering.
2. **No patient data.** Section 2.
3. **Multi-tenant in shape.** Every table carries an organisation reference and every
   access policy scopes on it, from the first migration.
4. **Usable by staff with basic computer literacy.** The system carries complexity so the
   user does not. Section 9.
5. **The ledger is the truth.** No quantity is ever edited directly. Section 6.
6. **Extensible per department without schema changes.** Departmental requirements are
   still being gathered; the model must absorb them as configuration. Section 12.

## 5. Architecture

Four layers, with a strict rule about who may write what.

### 5.1 Client

React with TypeScript, built by Vite, deployed as static files on Netlify.

TypeScript rather than JavaScript is a deliberate change from the author's previous
project. With tracking modes, batches, serials, units of measure, and a permission model
in play, the number of ways to pass a wrongly shaped object into the wrong function is
high, and compile-time detection of those is worth the overhead.

The client renders, and validates input for fast user feedback only. It is never trusted
and is never the authority on anything.

### 5.2 Database functions — the real API

Every stock movement, role assignment, stocktake adjustment, request approval, and
temperature reading goes through a Postgres function marked `security definer`. Each
function validates permissions, performs the change, writes the ledger entry, updates
derived holdings, and writes the audit record as one atomic transaction.

The client has no direct write permission on the stock, ledger, or audit tables. This is
the most important structural decision in the build. It means:

- A compromised or buggy client can only invoke operations that have been explicitly
  defined, with validation that cannot be bypassed.
- Partial writes are impossible; a movement and its audit record are inseparable.
- There is exactly one implementation of every rule, regardless of what calls it — the
  web app, a future mobile scanner, an import script, or an engineer at a SQL console.
- The logic travels with the database if the project ever leaves Supabase.

### 5.3 Row-Level Security — the last line of defence

RLS enabled on every table without exception. Policies scope on organisation first, then
site, then department, then role. Even if a function contained a bug, RLS still constrains
which rows the session may touch.

**RLS and function checks guard two different paths, not one path twice.** An earlier
draft of this document claimed they stack — that a bug in a function would still be caught
by RLS. Verification against the live database (recorded in
`2026-08-03-platform-verification-findings.md`) refuted this. On Supabase the `postgres`
role carries `BYPASSRLS`, and `BYPASSRLS` takes precedence over `FORCE ROW LEVEL SECURITY`.
A table with RLS enabled, forced, and carrying no policies at all still returned its rows
to `postgres`. Since `security definer` functions execute as their owner, those functions
bypass RLS entirely.

The accurate model:

| Path | Executes as | Guarded by |
|---|---|---|
| Direct table access through the Data API | `authenticated` / `anon` | RLS policies |
| `security definer` functions | `postgres` (`BYPASSRLS`) | The function's own checks |

Both paths are guarded; neither backstops the other. RLS is still essential — it is the
only barrier between a publicly distributed anonymous key and the tables, which is by far
the larger attack surface.

**The consequence is that Section 5.11's parameter rules become load-bearing rather than
defence in depth.** Inside a function there is no second net: deriving the acting user from
`auth.uid()`, deriving the organisation from membership, and validating every entity
identifier against the caller's scope are the only protection on that path. This makes two
things mandatory:

- Every `security definer` function that accepts an entity identifier has an explicit test
  proving a caller from one scope cannot act on another scope's data by passing its
  identifiers.
- Functions stay few and narrow. Each one is a doorway whose only lock is its own code.

`FORCE ROW LEVEL SECURITY` is still applied to every table. It costs nothing and does
constrain any future role that lacks `BYPASSRLS`.

An alternative was considered and rejected: owning the functions with a dedicated role
lacking `BYPASSRLS` would make them subject to policy and restore genuine stacking. It
would require policies targeting that role alongside `authenticated`, explicit table grants
for every function, and an arrangement that works against the platform's own design. The
added failure modes outweigh a second net that correct function code does not need.

Enforcement is automated. A test queries the system catalogue and fails the build if any
table lacks RLS or lacks forced RLS.

### 5.4 Server-side functions

A small surface of Netlify functions for operations requiring the `service_role` key:
initial organisation setup, certain administrative actions, scheduled jobs such as
reconciliation and expiry sweeps, and large report generation.

The `service_role` key exists only in Netlify environment variables. It never appears in
the client bundle, enforced by a build-time scan that fails the deploy if it does.

### 5.5 Realtime

Supabase realtime subscriptions push stock changes to connected clients so staff working
the same department see each other's movements without refreshing. Subscriptions are
subject to the same RLS policies, so realtime cannot leak rows a user could not otherwise
read.

### 5.6 Offline readiness

Every movement operation carries a client-generated identifier, and applying the same
identifier twice is a no-op. This single property makes device-side queueing addable in a
later stage without touching the data model — replay becomes safe by construction.

### 5.7 Environments

Separate Supabase projects for development and production. Schema managed as migration
files in the repository, never by hand in the dashboard. Every schema change is reviewed,
versioned, and reproducible.

**The production project cannot exist yet.** The free plan allows two projects in total
across every organisation where the author is an owner or administrator, and both slots are
now used — one by an unrelated project, one by `steward-dev`. Creating the production
project requires upgrading the `Steward` organisation to Pro, which is a prerequisite of
go-live rather than an afterthought, and is needed for daily backups regardless.

### 5.8 Infrastructure

Decided and provisioned.

- **Organisation:** a separate Supabase organisation named `Steward`, distinct from the
  author's existing organisation. Supabase cannot mix free and paid projects within one
  organisation, so separating them means upgrading for Steward's go-live bills only
  Steward. The cost of this choice is that tooling authorised against the original
  organisation cannot see the new one until it is re-authorised.
- **Project:** `steward-dev`.
- **Region:** `eu-west-1` (Ireland), chosen explicitly rather than as a general "Europe"
  region, since general regions do not support read replicas or management through the API.
  Region is permanent.

  Rationale for Europe: Supabase offers no African region. POPIA section 72 permits
  cross-border transfer where the recipient is subject to a law giving substantially
  similar protection, and GDPR is the clearest available case for that — so an EU region is
  the strongest transfer basis, not a compromise. Exposure is limited in any case, since
  Steward holds no patient data and the only personal information is ordinary staff data.
  Latency from South Africa is roughly 150–180ms, immaterial for a form-based application.
- **Project security settings:** the Data API enabled (the client library requires it),
  automatic exposure of new tables **disabled** so no table is client-reachable by default,
  and automatic RLS **enabled** so every new table has row-level security from the moment
  it exists. The last is a second layer beneath the CI test in Section 5.3, not a
  replacement for it.

### 5.9 Authentication hardening

Supabase Auth with email and password. Multi-factor authentication available to all users
and mandatory for privileged roles and the owner tier. Rate limiting on authentication
attempts, session expiry with a configurable idle timeout appropriate to shared clinical
workstations, and immediate session revocation on deactivation or role change.

### 5.10 Backup and recovery

Production runs on a Supabase plan with daily backups; the free tier is explicitly
inadequate for live operational data. Point-in-time recovery is a paid add-on above the
Pro plan and is a separate decision — it is the difference between losing up to a day of
movements and losing minutes. Restore procedure is documented and tested before go-live,
not after an incident. Because the ledger is append-only and holdings are derived, a
restore followed by ledger replay is a coherent recovery path rather than a guess.

### 5.11 Postgres security configuration

The trust boundary in Section 5.2 depends entirely on how Postgres is configured. Postgres
defaults are permissive in three ways that each individually defeat the design. These are
migration requirements and CI-enforced invariants, not implementation preferences.

**Execution is default-deny.** Postgres grants `EXECUTE` on new functions to `PUBLIC`.
Because the Supabase anonymous key is public by design, an unrevoked function is callable
by an unauthenticated caller — and a `security definer` function runs with its owner's
privileges, bypassing RLS entirely. The safety mechanism becomes the largest hole in the
system.

- `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon`
- `ALTER DEFAULT PRIVILEGES` revokes `EXECUTE` from `PUBLIC` and `anon` for future
  functions
- `EXECUTE` granted explicitly to `authenticated`, function by function
- CI test: fail if `anon` or `PUBLIC` holds `EXECUTE` on any function outside an explicit
  allowlist

**`search_path` is pinned on every `security definer` function.** A function referencing
objects unqualified resolves them through the caller's `search_path`. A caller able to
create objects earlier in that path substitutes their own and has it executed with the
function owner's privileges. This is the standard Postgres privilege escalation.

- Every `security definer` function declares `SET search_path = ''`
- Every object reference inside those functions is schema-qualified
- `CREATE` on `public` revoked from application roles
- CI test: fail if any `security definer` function lacks an explicit `search_path`

**Functions never trust caller-supplied identity or scope.** If a function accepts the
acting user or the organisation as a parameter and trusts it, a user in one department
issues another department's stock by passing its location, or attributes a movement to a
colleague. Every rule in Section 7 is bypassed by lying about a parameter.

- The acting user is always derived inside the function from `auth.uid()`. It is never a
  parameter, and `performed_by` cannot be supplied by a caller.
- The organisation is always derived from the acting user's membership. Never a parameter.
- Location, item, batch, and serial identifiers are parameters, and each is validated
  against the acting user's scope inside the function before use — not merely used in a
  query and left to RLS to filter.
- CI test per function: a user scoped to one department calling with another department's
  identifiers is rejected explicitly, not silently filtered to an empty result.

## 6. Data model

**Central principle: the ledger is the truth, everything else is derived.** Stock levels
are not stored and edited. They are a running total maintained from an append-only record
of movements. Nothing updates a quantity directly — a movement is recorded and the total
follows. This gives complete history by construction, the ability to rebuild every figure
and prove it matches, and no possibility of a quantity changing without a traceable reason
attached.

### 6.1 Locations

One `locations` table with a self-reference to its parent and a `kind` marking each row as
a site, a department, or a storage location within a department (a fridge, a shelf, a
cupboard).

This handles the motivating example — Lab and Pharmacy as departments under one site, with
site totals as the sum of everything beneath — and the depth a research site actually
needs, such as a specific temperature-monitored fridge inside the lab.

Postgres `ltree` stores each location's path, making "everything at or below this
location" a single indexed query rather than a recursive walk. Adding a department is a
row insert, never a migration.

A location may be marked private, excluding it from cross-department availability
visibility entirely.

Sites carry a **timezone**. Period reports use the site's local day, week, and month
boundaries, and the timezone used appears in the report header. Without this, "the daily
Pharmacy log" has no defined start and end.

**Reparenting.** Moving a location updates its `ltree` path and every descendant's,
maintained by a trigger with a test. Stale paths silently break every rollup query, so
this is not left to application code. Reparenting a location that holds stock is recorded
as an explicit audited relocation event rather than silently changing where stock appears
with no movement in the ledger.

**Deactivation** of a location holding non-zero stock is blocked.

### 6.2 Items

An item is a catalogue entry: code, name, description, category, base unit of measure,
tracking mode, active flag, and a validated custom-attributes field.

**Tracking mode** is the significant field. An item is tracked by:

- **quantity** — a plain count. Gloves, disposables.
- **batch** — lot number and expiry required. Reagents, consumables with shelf life.
- **serial** — every unit individually identified. Equipment, high-value items.
- **batch and serial** — both. Individually identified units with an expiry.

The mode is set once per item and enforced by the movement functions. A batch-tracked item
cannot be received without a batch. A serial-tracked item cannot move in quantities other
than one.

**The tracking mode is immutable once any movement exists for the item.** Switching a
quantity-tracked item to batch-tracked would leave existing holdings with no batch — a
state the model says cannot exist — and every subsequent batch-aware query would return
wrong results. Changing how an item is tracked requires creating a new item and moving
stock across through recorded movements. Deactivation of an item holding non-zero stock is
blocked.

Item categories may be excluded from cross-department availability visibility, so
controlled or restricted stock never appears in a discovery directory. This is a
deliberate exclusion, not something an administrator must remember to apply.

### 6.3 Units of measure

Each item has one base unit. **Every stored quantity in the entire system is in that base
unit.** Alternate units — case, box, pallet — are defined per item with a conversion
factor, and conversion happens exactly twice: when a user enters a number, and when a
number is displayed. Nothing in between ever sees a mixed unit.

This is deliberately strict. The alternative — storing quantities alongside their unit and
converting during aggregation — produces totals that are silently wrong when a factor is
entered incorrectly, and such errors are very hard to find after the fact.

Conversion factors are versioned rather than edited, so historic movements always resolve
using the factor that applied at the time.

**Conversion constraints.** Base quantities are `numeric` with a declared scale. An item
whose base unit is a discrete count rejects any conversion producing a non-integer result —
a factor that yields half a vial is a data error, not a quantity. Rounding behaviour is
defined explicitly rather than inherited from the database, and conversions are tested to
round-trip exactly.

### 6.4 Batches and serials

A **batch** record holds lot number, expiry date, manufacture date where known, and
receipt date, for a specific item.

A **serial** record identifies one physical unit, optionally belonging to a batch.

Both are organisation-scoped and both are referenced by movements. Expiry lives on the
batch, which makes expiry sweeps, first-expiring-first picking, and recall queries
straightforward: "every location currently holding any stock from batch X" is one query,
and it answers the question a recall actually asks.

**Batch identity.** A batch is uniquely identified by organisation, item, lot number, *and*
expiry date. Keying on lot number alone would silently merge two deliveries sharing a lot
number but carrying different expiry dates, leaving whichever expiry was written last — 
corrupting expiry handling, FEFO, and recall scope simultaneously. A receipt presenting an
existing lot number with a differing expiry creates a distinct batch and is flagged for
review, since it usually indicates a data entry error at receipt.

**Serial identity and lifecycle.** A serial is unique per organisation and item, not
globally — two different items may legitimately carry the same manufacturer serial string.
A serial carries an explicit state: held, in transit, issued, returned, or disposed, with
transitions enforced by the movement functions. A disposed serial cannot be received again
without an explicit audited reactivation, which is required for equipment returning from
repair. At any moment a serial exists in exactly one location in exactly one state.

### 6.5 Stock holdings

One table records current holdings: location, item, optional batch, optional serial, and
quantity in base units, with a uniqueness constraint across that combination.
Serial-tracked rows always carry a quantity of one.

**The constraint must be declared `UNIQUE NULLS NOT DISTINCT`.** Batch and serial are null
for quantity-tracked items, and Postgres treats nulls as distinct in unique constraints by
default — so two rows for the same item at the same location, both with null batch and null
serial, would not violate an ordinary constraint. The effect would be silent and severe:
for every quantity-tracked item, which is the highest-volume stock in the building, the
constraint never fires, the upsert below never conflicts, and each receipt creates another
holding row. Stock levels would then depend on summing rows that were meant to be unique.
The project runs Postgres 17, where `NULLS NOT DISTINCT` is available and is the correct
construct.

This unified shape means every query — department stock, site rollup, organisation totals,
expiry report, recall trace — reads from one place with the same joins, keeping indexing
simple enough to stay fast well beyond expected scale.

**This table is a cache maintained transactionally by the movement functions and is never
written directly.** A scheduled **integrity reconciliation** rebuilds it from the ledger
and alerts on any discrepancy. If the two disagree, the ledger wins and the discrepancy
surfaces immediately rather than as drift discovered months later.

Note on terminology: *integrity reconciliation* is this internal system check that
holdings match the ledger. It is distinct from the *accountability reconciliation* report
in Section 10.1, which is an operational document showing opening balance, movements, and
closing balance for a period. The two are unrelated despite the shared word, and the
distinction matters when reading the failure modes in Section 11.

**Holdings are written by upsert, never by separate insert-or-update logic.** Row locking
protects an existing holding row but does nothing for a row that does not yet exist: two
simultaneous first receipts of the same item, batch, and location would both attempt an
insert and one would fail on the uniqueness constraint. All holding writes use `INSERT ...
ON CONFLICT (location, item, batch, serial) DO UPDATE`, making creation and update one
atomic lock-taking operation.

**Mismatch alerting.** An integrity mismatch writes a system alert record visible to
administrators inside the application. An alert nobody receives is not a control, so the
question of external notification — email or otherwise — is an explicit decision required
before go-live rather than an implementation detail.

### 6.6 Movements — the ledger

One append-only table expresses every stock change, distinguished by type: receipt, issue,
transfer, adjustment, disposal, return.

A movement carries: item; batch and serial where applicable; quantity in base units;
source and destination locations; reason code; acting user; the time it happened; the time
it was recorded; an optional external reference; an optional reference to a movement it
reverses; and the client-supplied identifier that makes replay harmless.

Source or destination is empty when stock crosses the system boundary — a receipt has no
source, an issue has no destination.

**Recording use.** Stock issued for use is an issue movement with a reason code,
timestamp, acting staff member, and batch or serial. No patient identity is recorded
anywhere. This record answers a recall or accountability audit fully while holding no
health data.

**Time is recorded twice** — when the action physically happened and when the system
received it. Usually identical; they diverge on a late or queued entry, and the difference
is what an auditor needs to interpret the record. Both stored with timezone.

**Backdating is bounded.** The client supplies when the action happened, but unbounded
backdating would let a user place a movement before a completed stocktake to disguise a
discrepancy. A configurable maximum backdating window applies, defaulting to something
short; recording anything beyond it requires a specific permission and is flagged.

**Corrections reverse, never erase.** A mistake is corrected by a reversing movement that
references the original, with a reason. The history shows both the error and its
correction, by whom and when. The interface presents this as a simple undo on a recent
action; the underlying record stays complete and honest. This is also what an inspector
expects — errors visibly corrected rather than invisibly removed.

**Reversal is only valid while the reversed movement's effect is intact.** It is not
universally possible to restore the prior position: receive ten units, issue all ten, then
reverse the receipt, and holdings would go negative. The reversal function checks at the
time of reversal and, where the stock has since moved on, refuses and directs the user to
an adjustment with a reason instead. A reversal either restores the prior position exactly
or is rejected with a specific explanation — never a partial, clamped, or negative result.

### 6.7 Transfers

Movements between locations use a small state machine rather than a single entry:
dispatched, then received. Stock leaves the source immediately into a system-owned
in-transit holding, and lands at the destination only on confirmation.

**In-transit is a location kind.** Holdings require a location, so in-transit stock needs
somewhere to be. One `in_transit` location per organisation, system-owned and not
user-manageable, excluded from availability discovery and from department and site rollups,
and reported separately. In-transit stock belongs to the organisation but to no department,
which is precisely what the ageing report below needs to surface.

Nothing is counted twice or lost between two departments or two sites, and stock currently
in motion is visible.

**Receipt records an actual quantity, which may differ from the quantity dispatched.**
Fifty dispatched and forty-eight arriving is routine; a model assuming they always match
forces the receiver either to record something untrue or to leave the transfer open
indefinitely. A shortfall creates a discrepancy record requiring a reason, and the missing
quantity remains in transit pending investigation rather than silently disappearing.
Receiving more than was dispatched is rejected outright.

**In-transit stock ages and is surfaced.** Stock dispatched and never received would
otherwise sit in an in-transit holding forever with nothing drawing attention to it. A
report surfaces anything outstanding beyond a configurable threshold. A transfer can be
cancelled, returning stock to its source as a recorded movement.

### 6.8 Requests

A department requests a quantity of an item from another department. States: requested,
approved, declined, fulfilled, cancelled. Approval creates a transfer, which flows through
the normal dispatch-and-receive states.

Stock never changes hands without a record, and both departments' figures stay correct.

Declined and unfulfilled requests are retained as data. Repeated requests for the same
item reveal that the requesting department should be stocking it — demand that is
otherwise invisible.

**Notification.** The holding department is notified in-app with an unread indicator.
Without this, requests sit unseen and staff revert to informal channels, defeating the
reason for building the workflow in 1a at all. Email notification is deferred alongside
scheduled reports.

### 6.9 Access control tables

**Organisation membership** links a user to an organisation with a role and a scope: the
whole organisation, one or more sites, or specific departments.

**Roles** are data, not code. An administrator composes a role by selecting permission keys
and naming it. New roles require no deployment.

**Permission keys** are defined by the system and fixed at deploy time. Keeping them in
code means the security surface is finite, enumerable, auditable, and testable.

**Owner tier** is platform-level, stored outside the organisation's role tables, and
invisible to and uneditable by organisation administrators. Detailed in Section 7.

**Users are deactivated, never deleted.** Movements reference the person who made them and
that reference must remain resolvable for the life of the record. Deactivation revokes
access immediately and terminates active sessions; the historical trail stays intact.

### 6.11 Notifications

A notification record scoped to organisation and recipient, carrying a type, a reference to
the subject record, and a read state. Required by the request workflow in Section 6.8,
which is stage 1a, and reusable for the integrity alerts in Section 6.5 and the in-transit
ageing warnings in Section 6.7. Small, but a stage 1a requirement needs a home in the
model.

### 6.10 Audit log

A separate append-only log capturing who did what, when, to which record, with before and
after values. Written in the same transaction as the change, so an action and its audit
entry are inseparable.

**Append-only is enforced by a trigger, not by grants.** Revoking `UPDATE` and `DELETE`
is insufficient: a table's owner retains full rights regardless of grants and can restore
any revoked privilege. A trigger on both the audit log and the movement ledger raises an
exception on any update or delete, whatever role attempts it. Revoked grants remain as
defence in depth, but the trigger is the mechanism. Tested by attempting an update as the
table owner and asserting it raises.

Retention is long; archival rather than deletion when it grows.

## 7. Permissions and roles

### 7.1 Three layers

**Permission keys** — system-defined and fixed. Examples: receive stock, issue stock,
transfer within site, transfer between sites, view stock detail, view cross-department
availability, raise request, approve request, perform stocktake, adjust stock, manage
users, manage roles, manage item catalogue, manage locations, view reports, export audit
log, configure departments.

**Roles** — named bundles of permission keys, composed by administrators. The system ships
sensible starting roles which administrators may edit or ignore.

**Membership** — binds a user to an organisation with a role and a scope.

### 7.2 Effective access is the intersection

A role grants capabilities; scope limits where they apply. A user with "issue stock"
scoped to the Lab can issue Lab stock and nothing else. This composes cleanly and avoids
roles multiplying because each encodes both a job and a place.

### 7.3 Two-tier visibility

Separating "knowing something exists" from "seeing its detail" is a distinct permission,
because strict department isolation otherwise pushes staff into working around the system.

**Detail access** — exact quantities, batches, serials, expiry dates, full movement
history, and the ability to act on stock. Scoped to the user's own departments.

**Availability visibility** — a directory across the site or organisation showing which
departments hold a given item, in coarse bands (in stock, low, none) rather than exact
figures, batch numbers, or history. Enough to know who to ask; not enough to inventory
another department's holdings.

Coarse bands are the default. Administrators may loosen this per organisation. Item
categories and locations may be excluded from discovery entirely.

**Accepted limitation.** Bands derived from exact quantities shift as stock moves, so an
observer sampling the directory over time can infer another department's consumption
patterns. The severity is low — these are internal colleagues, not external parties — but
it is recorded as a known property rather than an accidental one. Band thresholds are
configurable, and discovery visibility is itself a permission that can be withheld.

### 7.4 Enforced in two independent places

The database function checks permission before acting. RLS constrains which rows a session
may see or touch when it reaches the tables directly through the Data API.

These are two doors with a lock each, not two locks on one door — see Section 5.3. A
mistake in a function is *not* caught by RLS, because `security definer` functions run as a
role that bypasses it. That is why every function derives the acting user and organisation
rather than accepting them, validates every identifier against the caller's scope, and
carries a test proving a caller from one scope cannot act on another's.

### 7.5 No privilege escalation

A user cannot grant a permission they do not themselves hold, and cannot grant access to a
scope they do not themselves have. Without this, "manage users" quietly becomes "become an
administrator". Enforced in the role assignment function and covered by tests, not by
convention.

### 7.6 Owner tier

Platform-level maintenance access for the system's author, outside the organisation's role
tables, invisible to and uneditable by organisation administrators.

Rationale: anything an organisation administrator can edit, they can also remove or grant
to someone else. Maintenance access that can be revoked by a customer's administrator is
not maintenance access.

Multi-factor authentication is required unconditionally, since this tier crosses every
organisation once there are customers.

**Break-glass, not standing access.** The owner tier holds platform administration rights
permanently — schema, deployment, configuration, and the health of the system itself. It
does **not** hold standing read access to any organisation's operational data. Reaching
customer data requires an explicit elevation that is time-boxed, tagged with a reason,
logged distinctly, and visible to that organisation's administrators.

Rationale: once there are customers, a single account with permanent unrestricted access
across every organisation is one compromise away from exposing all of them, and logging an
intrusion is not the same as preventing it. "The developer can read everything at any
time" is also difficult to defend to a customer's compliance officer. Break-glass is
stronger protection for the customer and better cover for the author — a bounded,
justified, auditable access record rather than an unbounded standing right.

Every owner action is written to the audit log and distinctly flagged, so its use is
visible rather than silent. This protects the author as much as the customer: a clean
record of what maintenance access did and when is what is needed if a data change is ever
queried.

### 7.7 Onboarding

By invitation. An administrator invites an email address with a role and scope; the
recipient sets their own password. Nobody creates accounts on someone else's behalf with a
password they know — shared or known credentials are the fastest route to a worthless
audit trail.

Multi-factor authentication is available for all users and required for privileged roles.

**Email addresses may only be changed by their owner**, confirmed at both the old and the
new address. If an administrator could set another user's email, they could redirect a
password reset and take over that account — including accounts more privileged than their
own, bypassing the no-escalation rule in Section 7.5 entirely. Administrators may
deactivate and re-invite, which is visible in the audit log, but may never silently
redirect an existing identity.

## 8. Movements and traceability

### 8.1 Validation rules

Every stock change goes through the same function. One code path, one set of rules.

- Quantity must be positive. Direction is expressed by movement type and locations, never
  by a negative number.
- A batch-tracked item cannot move without a batch.
- A serial-tracked item moves one unit at a time, and only if that serial is currently
  where the movement claims it is.
- Stock cannot be taken from a location that does not have it, checked inside the
  transaction.
- Expired batches cannot be issued for use, but can be moved for quarantine or disposal —
  expired stock still has to go somewhere and that journey must be recorded. Expiry is
  evaluated against the current date in the **site's** timezone, consistent with the report
  boundary rule in Section 6.1. Without that, a site in South Africa running against a
  database in Ireland would find stock issuable or blocked inconsistently around midnight.

### 8.2 Concurrency

The holding row is locked for the duration of the transaction, so simultaneous movements
against the same stock serialise correctly. Two people issuing the last units cannot both
succeed.

This is the most common source of silent corruption in inventory systems and is solved
explicitly rather than by assuming two people will not act at the same moment.

### 8.3 Idempotency

The client generates the movement identifier before sending. Submitting the same
identifier twice applies once and returns the same result. This covers a flaky connection,
a double-tap on a phone, and a retry — and is the property that allows device-side offline
queueing to be added later without redesign.

**Replay returns success, not an error.** The naive implementation lets the second call hit
a uniqueness violation on the identifier and return a database error — which is not "the
same result", and a client treating errors as failure would retry indefinitely or show a
false failure to the user. The movement function detects an existing movement with the same
identifier and returns that movement's outcome as a success without writing anything. A
client cannot distinguish a first application from a replay, which is what makes retry
safe.

### 8.4 What traceability delivers

- **From a batch or serial:** every location holding it now, its complete movement
  history, who touched it and when, and what has been issued. This is the recall query.
- **From a location:** current holdings by item and batch, with expiry.
- **From a date range:** everything that moved, by whom, with reasons. This is the shape of
  an accountability reconciliation.

Because these read the same ledger, they cannot disagree with each other.

### 8.5 Reason codes

Configurable per department, with a small set of system reason types underneath that
reporting relies on. A department may use its own vocabulary while "issued for use" versus
"discarded" versus "returned" stays consistent for reconciliation across the organisation.

## 9. Usability

The data model is precise: tracking modes, batches, serials, base units, conversion
factors. **A user with basic computer literacy must never encounter any of it.** Every
piece of precision in the model exists so the interface can ask less, not more.

**The system picks the batch, not the user.** Issuing a reagent applies first-expiring-first
automatically and tells the user which batch was selected, for confirmation against what
they are holding. Choosing between lot numbers produces errors and hesitation, and it is a
decision the system can make correctly every time.

**Users speak in the units they physically handle.** Someone receiving stock says "three
boxes", not "seventy-two units". The conversion is invisible. This is the purpose of the
strict base-unit rule: precision underneath so plain language works on top.

**Screens are tasks, not tables.** Not "Movements" and "Stock Holdings" but "Receive
stock", "Take stock out", "Move stock somewhere else", "Count what's here", "Ask another
department". Named as actions staff recognise from their job. Each is a short guided
sequence with a single decision per step, rather than a dense form where any of fifteen
fields might be wrong.

**Scanning wherever possible.** Scanning a barcode replaces typing an item code, lot
number, and expiry date in one motion. It is the single largest reduction in literacy
burden available and eliminates transcription errors. Full scanning workflows belong to
stage 3, but item codes, batch identifiers, and labels must be barcode-shaped from stage
1a so nothing is re-coded later. A phone camera is sufficient.

**Errors prevented rather than explained.** Options a user lacks permission for,
quantities exceeding what is present, and expired batches are filtered out or blocked at
the point of choosing, rather than accepted then rejected. Error messages are a last
resort and say what to do next rather than what went wrong.

**Plain language throughout.** No SKU, no UoM, no "adjustment transaction". Item code,
unit, correction. The vocabulary should match what staff already say aloud — another
reason reason codes and category labels are configurable data.

**Built for a phone in a lab, not a desktop in an office.** Large touch targets, usable
one-handed, readable with gloves and under poor lighting. Retrofitting a dense desktop
interface for mobile use is a rewrite.

**Second-person confirmation must be fast.** Where a department configures two-person
confirmation, the second person must be able to confirm quickly on their own device, or
staff will route around it — usually by sharing a login, which destroys the audit trail. A
security control people circumvent is worse than one that does not exist.

**Professional feel** comes from consistency, predictability, speed, and never losing what
someone typed — more than from visual flourish. Effort goes to optimistic updates and
reliable state first.

## 10. Reports and exports

One report engine driven by three inputs: **scope** (organisation, site, department, or
storage location), **period** (date range or preset), and **type**. A month of Lab
activity, a daily Pharmacy log, and a weekly stock-room summary are the same query with
different arguments. A new departmental requirement is usually a saved configuration, not
a development task.

### 10.1 Report types

- **Movement log** — every movement in scope and period with timestamp, item, batch or
  serial, quantity, source and destination, reason, and staff member. The departmental
  daily or monthly log.
- **Stock on hand** — current holdings by item and batch with expiry and quantities, at a
  point in time.
- **Expiry report** — what expires within a chosen window.
- **Accountability reconciliation** — opening balance, receipts, issues, adjustments,
  closing balance for a period and scope. The shape a GCP accountability review expects.
  Distinct from the internal integrity reconciliation described in Section 6.5.
- **Audit log export** — who did what in the system. Separately permissioned.

### 10.2 Formats

**CSV** for analysis and spreadsheets. **PDF** for anything printed, signed, or handed to
an inspector, with organisation, scope, period, generation timestamp, and generating user
in the header, so a printed page is self-describing.

### 10.3 Properties

**Permission-scoped automatically.** A report contains only rows the requesting user could
already see, because it runs through the same access rules as everything else. There is no
separate export permission model to keep in sync.

**Exports are audited.** Who generated which report, over what scope and period, and when.

**Historic reports are reproducible.** Because the ledger is append-only, re-running last
month's log a year later returns the same rows, with subsequent corrections appearing as
explicit reversing entries rather than silently altering history. Each generated report
carries a reference and a content checksum, allowing verification that a document produced
later is the one the system generated.

**Generation location.** Small reports render in the browser. Large ranges run server-side
in a Netlify function and stream the result, so a large export never blocks the interface
or times out. The threshold is configuration, not a hard-coded number.

**Scheduled delivery is out of scope** for stage 1. The engine is built so scheduling is a
thin layer on top, but email delivery of operational data warrants its own decision.

## 11. Failure modes and error handling

| Failure | Response |
|---|---|
| Two people move the same stock simultaneously | Row locking inside the transaction. One succeeds; the other is told the stock is no longer available. |
| A request is submitted twice | Client-generated identifiers make replay a no-op. |
| A movement partially applies | Impossible. Ledger entry, holdings update, and audit record are one transaction. |
| Holdings drift from the ledger | Scheduled integrity reconciliation rebuilds holdings from movements and alerts on mismatch. The ledger is authoritative. |
| Clock skew between devices | The database stamps the recorded time. Only the "when it happened" time comes from the client, validated against a sensible window and flagged if implausible. |
| Connection lost mid-action | Nothing commits until the server confirms. The interface shows a clear failed state and offers a retry reusing the same identifier, so retrying cannot double-apply. |
| Credentials compromised | Blast radius bounded by role and scope. Every action attributed and logged. Sessions revocable immediately. MFA on privileged roles. |
| A stocktake races a movement | The count is recorded against a specific moment; movements landing after apply on top. A movement timestamped before a completed count is flagged for review rather than silently applied. |

**Error handling philosophy.** Validation happens in the database function, the only place
it cannot be bypassed. The client validates too, purely for fast feedback, never as the
authority. Errors returned to the client are structured and specific enough for the
interface to say something useful; messages shown to users describe what to do next in
plain language. Errors are logged server-side with enough context to diagnose, and never
expose internal detail to the browser.

## 12. Extension points

Departmental requirements are still being gathered. Three extension points exist so those
requirements arrive as configuration, not restructuring:

1. **Validated custom attributes** on items and movements, with permitted attributes
   defined per item category. A department needing to record a storage condition or a
   study reference on every issue gets it without a schema change.
2. **Per-department configuration** for behaviours that vary: whether a second person must
   confirm certain movements, whether expiry is mandatory, which reason codes are
   available, what discovery visibility applies.
3. **Configurable reason codes**, mapped to a small fixed set of system reason types that
   reporting depends on.

A fourth, forward-looking: **temperature readings are modelled so an automated sensor feed
writes the same records a human would**, meaning sensor integration in a later stage
requires no rework of the temperature data model.

## 13. Verification strategy

This is where the "bulletproof" requirement is either real or is not. All of the following
run in continuous integration on every change. A failure blocks the merge.

### 13.1 Structural security tests

- Every table has RLS enabled *and forced*, verified by querying the system catalogue.
- Tables and `security definer` functions do not share an owning role.
- No table grants direct write access to client roles where a function should be used.
- The `service_role` key does not appear anywhere in the client bundle.
- No function outside an explicit allowlist grants `EXECUTE` to `anon` or `PUBLIC`.
- Every `security definer` function declares an explicit `search_path`.
- No application role holds `CREATE` on the `public` schema.
- No function accepts the acting user or the organisation as a parameter.

### 13.2 Permission tests

One per permission key, per role, asserting both directions — the role can do what it
should and cannot do what it should not. Including specifically:

- A Lab user cannot read Pharmacy stock detail.
- A Lab user can see coarse Pharmacy availability only where discovery permits it.
- A user scoped to one site cannot read another site.
- A user cannot grant themselves a permission they lack.
- A user cannot grant a scope they do not hold.
- An organisation administrator cannot read or modify owner-tier records.
- Once multiple organisations exist, no query crosses between them.
- Private locations and excluded item categories never appear in discovery.
- An unauthenticated caller holding the anonymous key cannot invoke any movement, role, or
  approval function.
- A user calling a function with another department's location identifier is rejected
  explicitly, not silently filtered to an empty result.
- An administrator cannot change another user's email address.
- The owner tier cannot read an organisation's operational data without an active,
  reason-tagged elevation, and that elevation is visible to the organisation's
  administrators.

### 13.3 Data integrity tests

- Stock cannot go negative.
- Concurrent movements produce correct totals.
- Concurrent *first* receipts of the same item, batch, and location produce one holding row
  with the summed quantity, not a uniqueness violation.
- Two consecutive receipts of a **quantity-tracked** item at one location produce exactly
  one holding row, proving the null-bearing uniqueness constraint actually fires.
- Replayed operations apply exactly once, and the replay returns success with identical
  content rather than an error.
- A batch expiring today behaves identically regardless of the database server's timezone.
- Unit conversions round-trip exactly, and a conversion yielding a fractional quantity of a
  discrete item is rejected.
- Rebuilding holdings from the ledger reproduces stored values.
- A serial exists in exactly one location in exactly one state at a time.
- A batch-tracked item cannot be received without a batch.
- The same lot number received with a different expiry produces two batches, not one.
- A reversing movement either restores the prior position exactly or is rejected with a
  specific reason. It never produces a partial, clamped, or negative result.
- An item's tracking mode cannot be changed once movements exist for it.
- A location or item holding non-zero stock cannot be deactivated.
- Reparenting a location updates every descendant path.
- Transfers cannot double-count or lose stock in transit.
- A transfer receipt exceeding the dispatched quantity is rejected; a shortfall creates a
  discrepancy record and leaves the difference in transit.
- Backdating beyond the configured window is rejected without the relevant permission.

### 13.4 Audit tests

- Every mutating operation writes an audit record.
- An update or delete on the audit log or the movement ledger raises an exception even when
  attempted as the table owner.
- Owner-tier actions are flagged distinctly.

## 14. Open decisions

Deferred deliberately; none block design.

- **Pro upgrade timing.** Required before go-live for daily backups and to create the
  production project. Whether to add point-in-time recovery on top is a separate decision —
  the difference between losing a day of movements and losing minutes.
- **Scale targets.** Designed for a few thousand items and hundreds of daily movements,
  with indexing and pagination sized for an order of magnitude more. The implementation
  plan names an index for each access pattern in Section 8.4, including the `ltree` GiST
  index without which the subtree rollup in Section 6.1 degrades to a sequential scan.
- **Departmental requirements** from Lab, Pharmacy, and stock room, expected to arrive as
  configuration against the extension points in Section 12.
- **Retention periods.** Audit log and movement history retention are set long by default,
  but the specific periods should be set against the organisation's record-retention
  policy and any applicable trial-master-file requirements before go-live. Archival rather
  than deletion in all cases.
- **Session idle timeout.** Appropriate duration for shared clinical workstations, balanced
  against staff having to re-authenticate mid-task.

## 15. Review status

This spec has been through an internal consistency review. Issues found and resolved:

- First-expiring-first selection was placed in stage 1b while Section 9 depended on it in
  1a. Resolved by moving FEFO selection to 1a and keeping only expiry *alerting* in 1b.
- "Reconciliation" was used for two unrelated things. Now distinguished as integrity
  reconciliation (system check) and accountability reconciliation (operational report).
- A cross-reference pointed to the wrong section number.
- Permission keys spanning stages were unexplained; now stated as a complete set defined in
  1a.
- Authentication hardening, backup and recovery, and retention were absent despite the
  security bar; now covered in Sections 5.9, 5.10, and 14.

**Adversarial review complete.** Recorded in
`2026-07-31-steward-adversarial-review.md`: nineteen findings, three critical, eight high,
eight medium. All nineteen resolutions are folded into this document.

The three critical findings shared one root cause — the design named the trust boundary
without specifying how Postgres is configured to enforce it. Postgres grants `EXECUTE` on
functions to `PUBLIC`, resolves `search_path` through the caller, and trusts parameters
unless they are validated. Each default individually defeats the design. Now covered in
Section 5.11.

The high findings clustered around state transitions described only in their happy path:
reversal, transfer receipt, serial lifecycle, and tracking mode. Each now has its invalid
transitions defined, not merely its valid ones.

The architecture itself survived the review unchanged. Ledger-as-truth, derived holdings,
two-layer permission enforcement, and transactional audit were not undermined by any
finding.

**Second review complete.** Recorded in `2026-08-01-steward-second-review.md`: eleven
findings, three critical, three high, five medium. All eleven resolutions are folded in.

Where the first review asked whether the rules were correct, the second asked whether
Postgres enforces them as written. In three places it does not, and each gap is invisible
in normal operation:

- Nulls are distinct in unique constraints by default, so the holdings constraint would
  never have fired for quantity-tracked items — silently duplicating rows for the
  highest-volume stock in the building and defeating the concurrency fix from the first
  review. Now `UNIQUE NULLS NOT DISTINCT`.
- Table owners are exempt from RLS, and `security definer` functions run as their owner, so
  the "second independent layer" would have been absent exactly where it was claimed. Now
  resolved by ownership separation and forced RLS.
- Append-only cannot be achieved by revoking privileges, because an owner keeps rights
  regardless of grants. Now enforced by triggers on the ledger and the audit log.

The high findings closed genuine holes rather than ambiguities: in-transit stock had no
location to occupy, replay would have returned an error instead of success, and "expired"
had no defined moment across timezones.

The architecture again survived unchanged. Remaining risk is implementation fidelity rather
than design, which is what the CI tests in Section 13 exist to catch. A third review is not
warranted.

**Status: ready for implementation planning.**

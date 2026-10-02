# Steward — Handoff

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](LICENSE) and [AUTHORSHIP.md](AUTHORSHIP.md). Authorship
notices throughout this repository are integral to the work and must not be removed;
`tests/structural/authorship.test.ts` enforces this.

**Stage:** Foundation complete. **Inventory core Tasks 1–5 complete**, then **two full
review rounds** (2026-08-20) and complete remediation of both. Round one, two axes, found a
confirmed cross-tenant breach and nine spec gaps. Round two, four axes, reviewed the
remediation itself and found seven more confirmed defects — **five of them introduced by the
round-one fixes**. All closed. Then **D2, keyset pagination**, which also closed the
direct-read door on the three unbounded-growth tables. Then **D4** (2026-09-15), the
site-lookup equality rewrite. Then **D6** (2026-10-01), the bounded FEFO selection:
1–2 s down to 2–3 ms at 300k batches, refusing rather than clamping. **49 migrations**,
**26 test files, 325 tests**, all passing 2026-10-01.

Remaining in the core plan: Task 6 (transfers), Task 7 (structural gates extended), Task 8
(adversarial pass). **D3 closed, not built** (2026-10-01): measured at 1–5 statements
saved per movement, not worth rewriting the helper signatures — see §8 of
`docs/superpowers/plans/2026-09-08-d3-d4-movement-round-trips.md`. **D6 done**
(`docs/superpowers/plans/2026-10-01-d6-bound-fefo.md`). **D8 and C4 are next.**

**→ For the next session, read
[`docs/superpowers/SESSION-HANDOFF-2026-09-08.md`](docs/superpowers/SESSION-HANDOFF-2026-09-08.md)
first.** It carries the current state, the D2 work and what it left open, the open-work list
in priority order, and the environment traps. Read
[`SESSION-HANDOFF-2026-08-20.md`](docs/superpowers/SESSION-HANDOFF-2026-08-20.md) second — it
is not obsolete: its record of every confirmed defect, the reasoning behind each decision,
and the standing rules is still the best account of why the inventory core is shaped as it
is. This file is the project-level companion.

**Project folder:** `C:\Users\ziyaad.moolla\CLAUDE\steward`
**Handoff updated:** 2026-10-01 (counts, D4, keepalive; the 2026-09-08 session handoff
remains the narrative). Header kept in
step with the commit log — check it against `git log --oneline` if in doubt.

> **Pushed on 2026-09-02**, on the author's instruction, after the scan below. The remote
> `github.com/DrZM007/Steward.git` is **private**, confirmed before pushing, and the secrets
> scan was re-run across the whole unpushed range with a positive control proving it could
> detect a planted connection string. The 2026-08-20 POPIA and secrets scan came back
> **clean** — no participant or specimen identifiers, no staff or organisation names, no
> share paths, no secrets in files or in git history, `.env` correctly ignored. Nothing
> needed scrubbing. **Pushing still is not automatic**: ask before pushing, as before.

---

## 1. What this project is

Multi-site, multi-department inventory management for a clinical research organisation.
Postgres-on-Supabase backend. No frontend in this repo yet.

**Deployment path, and it is a design input rather than an aspiration:** the author's own
clinical research site first, then the wider company, then sale to other organisations
after field testing. This is why the system is single-tenant in *behaviour* but
multi-tenant in *shape* from the first migration — every table carries `org_id` even
though there is only one organisation today. Retrofitting tenant isolation into a live
system with real data is the migration nobody wants.

**Hard boundary — no patient data, ever.** Stock issued for use is recorded as a movement
out with a reason code, timestamp, acting staff member, and batch or serial. No patient
identifier, name, participant code, or clinical detail anywhere. This keeps Steward
outside health-data scope under POPIA. It is load-bearing: adding a patient reference
field, even for convenience, changes the regulatory position of the entire system and is
a deliberate decision, not a pull request.

---

## 2. Naming history (so nobody "corrects" it back)

Originally codenamed **Warden**. Renamed to **Steward** on 2026-07-31.

Reason: in South African and British English, "warden" reads as prison warden or traffic
warden — an enforcement word. For software that lab and pharmacy staff use dozens of times
daily, and that may later be sold, a name implying surveillance of staff sets the wrong
tone. "Steward" names the role the system performs: managing stores on behalf of others.

Also considered and rejected: Custos, Custodes (Warhammer 40k collision, plus the
"quis custodiet ipsos custodes" irony), Custodia, Barbican, Keep, Muniment, Aegis,
Quartermaster, Stockade, Trove, Bulwark, Cairn, Reserve, Ravelin. Citadel and Vault were
ruled out for collisions with a hedge fund and HashiCorp respectively.

---

## 3. Infrastructure — decided and provisioned

| Item | Value |
|---|---|
| Supabase organisation | `Steward` (id `kesgvrpprecbvzfaehaq`) — **separate** from WingsOfChange |
| Project | `Steward-Dev`, ref `snrupoesvnotsvemlccm` |
| Region | `eu-west-1` (Ireland), chosen explicitly, **permanent** |
| Postgres | 17.6 |
| Plan | Free |
| Frontend host (planned) | Netlify |

**Why a separate organisation:** Supabase cannot mix free and paid projects in one
organisation. Keeping Steward separate means upgrading for go-live bills only Steward, not
the author's unrelated PantryAid project.

**Cost of that choice:** tooling authorised against the original organisation could not see
the new one until the Supabase connector was re-authorised. It has been.

**Free project slots are full.** The free plan grants two projects *per person*, across
every organisation where you are owner or administrator — creating a new organisation does
**not** grant new slots. PantryAid uses one, Steward-Dev the other. Consequences:

- `steward-prod` cannot be created until the Steward organisation upgrades to Pro (~$25/mo).
- That upgrade is a **go-live prerequisite** anyway: the free tier has no daily backups and
  pauses projects after a week of inactivity, neither acceptable for live operational data.
- Point-in-time recovery is a **paid add-on above Pro**, not included. Separate decision —
  it is the difference between losing a day of movements and losing minutes.

**Region rationale:** Supabase offers no African region. POPIA section 72 permits
cross-border transfer where the recipient is subject to substantially similar protection,
and GDPR is the clearest case for that — so an EU region is the *strongest* transfer basis,
not a compromise. Exposure is limited regardless: no patient data, only ordinary staff
personal information. Latency from South Africa is ~150–180ms, immaterial for a form-based
application.

**Project security settings chosen at creation:**
- Data API **enabled** (the client library needs it)
- "Automatically expose new tables" **disabled** — no table is client-reachable by default
- "Enable automatic RLS" **enabled** — every new table gets RLS from the moment it exists

---

## 4. Local environment — quirks that will bite

- **No Docker on this machine, and the user has asked that it not be raised again.** No
  local Supabase stack, no `supabase db diff`, no `supabase test db`. Migrations are
  hand-written; tests run against remote `steward-dev`.
- **`C:\Users\ziyaad.moolla\CLAUDE\package.json` breaks `npm install`** (it declares a
  GitHub dependency, `hyperframes-monorepo`). Steward sits inside that folder, so it has
  its own `package.json` specifically to stop npm walking up. Never run npm in Steward
  before that file exists.
- **Supabase CLI is a devDependency, not global** — version pinned at 2.111.0 and
  reproducible from the repo. Invoke as `npx supabase`.
- Node 22.22.3, npm 10.9.8, git 2.54.0.
- Git prints CRLF warnings on every commit. Cosmetic on Windows; ignore.
- **Keepalive.** `scripts/keepalive.cjs` runs one read so the free tier does not
  idle-pause `steward-dev`. Windows scheduled task **`Steward keepalive`**, every 3 days at
  09:00, catches up if the machine was off (registered 2026-10-01). Each run appends one
  line to `scripts/keepalive.log` (gitignored). Before that date the script existed but
  nothing scheduled it — it had been run by hand twice. Delete the script and the task the
  day Steward moves to Pro.

### `.env` — the connection string specifics

`.env` exists, is gitignored (`.gitignore:3`), and holds a **working** connection string.
`.env.example` documents the shape.

**It must be the Session pooler string (port 5432).** The other two options both fail:
- *Direct connection* — IPv6-only without the paid IPv4 add-on; times out.
- *Transaction pooler* — drops session state, breaking `SET LOCAL ROLE`, which every RLS
  test depends on.

If the password ever needs replacing: Project Settings → Database → Reset database
password. Prefer a long alphanumeric password — symbols like `@ : / ? #` have structural
meaning in a URI and must be percent-encoded, which is a common and confusing failure.

---

## 5. Documents, in the order they were written

1. **Design spec** — `docs/superpowers/specs/2026-07-31-steward-core-inventory-design.md`
   (~1,050 lines). The authority. Contains all review resolutions folded in.
2. **Adversarial review** — `docs/superpowers/specs/2026-07-31-steward-adversarial-review.md`.
   19 findings (3 critical, 8 high, 8 medium), all resolved into the design.
3. **Second review** — `docs/superpowers/specs/2026-08-01-steward-second-review.md`.
   11 findings (3 critical, 3 high, 5 medium), all resolved into the design.
4. **Platform verification** — `docs/superpowers/specs/2026-08-03-platform-verification-findings.md`.
   Assumptions run against live `steward-dev`. One refuted — see section 6.
5. **Foundation plan** — `docs/superpowers/plans/2026-08-03-steward-foundation.md`
   (~2,000 lines). Tasks 0–7, checkbox-tracked, every step carrying real SQL and test code.
6. **Implementation review** — `docs/superpowers/specs/2026-08-07-implementation-review.md`.
   Five defects in shipped code, one critical and live. All fixed.
7. **Audit and privilege review** — `docs/superpowers/specs/2026-08-16-audit-and-privilege-review.md`.
   Three passes on the audit log. Found the critical TRUNCATE exposure.
8. **Platform and modularity design** — `docs/superpowers/specs/2026-08-17-platform-and-modularity-design.md`.
   Capability model, module system, cold chain, storage config, notifications, printing,
   scale, authorship, review regime.
9. **Full adversarial review** — `docs/superpowers/specs/2026-08-18-full-adversarial-review.md`.
   Thirteen live attacks plus a contradiction hunt. One critical fix, one impossible build
   sequence, nine design gaps. **Read this before building anything.**
10. **D1–D4 module boundary decisions** —
    `docs/superpowers/specs/2026-08-20-d1-d4-module-boundary-decisions.md`. Build order,
    capability-equals-module, module isolation enforcement, enablement versus break-glass.
11. **Inventory core plan** — `docs/superpowers/plans/2026-08-20-steward-inventory-core.md`.
    Tasks 1–8; 1–5 built.
12. **Spec-gap remediation plan (round one)** —
    `docs/superpowers/plans/2026-08-20-inventory-core-spec-gap-remediation.md`. The nine
    spec gaps from the first review, in six phases, all applied. Its closing section
    records what the plan itself got wrong, which is the part worth reading.
13. **Review round two remediation plan** —
    `docs/superpowers/plans/2026-08-20-review-round-two-remediation.md`. The four-axis review
    of the round-one remediation: seven confirmed defects, five of them introduced by those
    very fixes. Closing section records the three mistakes made while fixing the mistakes.
14. **Session handoff** —
    `docs/superpowers/SESSION-HANDOFF-2026-08-20.md`. **The document to read first.**
    Complete state, every decision and its reasoning, every mistake and its cost, the open
    work in priority order, and the environment traps that will otherwise be rediscovered
    the hard way.

**Reviews have repeatedly earned their cost.** Every serious defect so far was invisible to
reading the code and was found by asking the live database a question the tests had not
thought to ask.

---

## 6. The three findings that shaped the design most

Anyone resuming should understand these before writing SQL.

**a) Postgres defaults defeat the trust boundary in three ways.** The design puts all
trusted logic in `security definer` functions and removes table write access from clients.
But Postgres grants `EXECUTE` on new functions to `PUBLIC`; resolves `search_path` through
the caller; and trusts parameters unless validated. Each individually defeats the design.
Hence the default-deny migration in Task 1 and the structural gates in Task 6.

**b) `UNIQUE` treats nulls as distinct.** The holdings table's constraint spans location,
item, batch, and serial — but batch and serial are null for quantity-tracked items. A plain
`UNIQUE` would never fire for gloves and disposables, the highest-volume stock in the
building: every receipt would create another row, and the `ON CONFLICT` upsert would never
trigger. **Must be `UNIQUE NULLS NOT DISTINCT`** (Postgres 15+; we have 17.6). Both
behaviours are now proven by test.

**c) `BYPASSRLS` defeats `FORCE ROW LEVEL SECURITY` — the refuted assumption.** The design
claimed RLS was an independent second layer that would catch a bug in a function. It is
not. On Supabase, `postgres` carries `rolbypassrls`, and that takes precedence over forcing
RLS. A table with RLS enabled, forced, and carrying **no policies at all** still returns its
rows to `postgres`. Since `security definer` functions execute as their owner, they bypass
RLS entirely.

The corrected model is **two doors with a lock each, not two locks on one door**:

| Path | Executes as | Guarded by |
|---|---|---|
| Direct table access via Data API | `authenticated` / `anon` | RLS policies |
| `security definer` functions | `postgres` (BYPASSRLS) | The function's own checks |

**Consequence:** deriving the acting user from `auth.uid()`, deriving the organisation from
membership, and validating every entity identifier against the caller's scope are now
*load-bearing*, not defence in depth. There is no second net on the function path. Every
`security definer` function taking an entity identifier needs its own scope-violation test,
and this is a structural gate in Task 6.

A fix restoring true layering — owning functions with a non-`BYPASSRLS` role — was
considered and **rejected**: it needs policies targeting that role alongside
`authenticated`, per-function table grants, and works against the platform's design.
`FORCE ROW LEVEL SECURITY` is still applied everywhere; it costs nothing and constrains any
future non-bypassing role.

---

## 7. Current state — precisely

**Done:**
- Design, two reviews, platform verification, foundation plan — all committed.
- Supabase CLI scaffolded; `supabase init` run; `config.toml` committed.
- Repo linked to `steward-dev` (link state is gitignored — it is per-developer).
- `.env` working, verified by live connection.
- **Foundation Tasks 0–7, inventory core Tasks 1–5, and two complete review-remediation
  rounds, then D2 pagination, D4, and D6.** 49 migrations applied, 325 tests across 26
  files, all passing 2026-10-01. The migration count was verified against the live
  database's own `schema_migrations`, not counted from the folder: 47 applied, 47 files on
  2026-10-01 before D6, which applied two more.
  Earlier revisions of this file said 43 and then 45. Each was right or wrong at its date —
  do not "correct" the number without asking the database first.
- **Implementation review (2026-08-07)** —
  `docs/superpowers/specs/2026-08-07-implementation-review.md`. Five defects found in
  shipped code, one critical and live, all fixed and covered by tests. Read it before
  writing further SQL; two of the five were failures to apply lessons already written
  down.
- **Structural gates pulled forward** from Task 6 into
  `tests/structural/invariants.test.ts`, and they now run continuously. Tasks 2 and 3
  shipped a live defect in the gap between a control being written and its proof being
  written, so the gates no longer wait until the end.

**Operational note — the free tier pauses the project.** `steward-dev` went `INACTIVE`
after a few idle days and every test failed with `tenant/user … not found` from the
pooler. It is not a credentials problem. Check project status and restore it. This is
one of the reasons Pro is a go-live prerequisite. The keepalive task (§4) is the stopgap;
if it ever stops firing, `scripts/keepalive.log` stops growing — check that first.

**Not done:**
- **Performance and conformance items still open after round two**: D2 pagination (the
  largest gap), D3 round trips, D4 subtree-versus-equality lookup, D6 unbounded FEFO window,
  D8 grant ceremony removal, C4 conversion discreteness anchor. Full detail and priority
  order in `docs/superpowers/SESSION-HANDOFF-2026-08-20.md` §6.
- **Inventory core Tasks 6–8: transfers, extended structural gates, the adversarial pass.**
- Task checkboxes in the plan files are still unchecked. Reconcile or ignore — the tests
  passing is the real record.
- `steward-prod` project (blocked on Pro upgrade).
- Collaboration (requests, approvals, notifications) and the interface. Requests are
  deliberately NOT in the inventory core plan; they are the collaboration stage.

**Seven permission keys are defined but referenced by no SQL**, because they gate features
not yet built: `view_stock_detail`, `view_cross_department_availability`, `raise_request`,
`approve_request`, `perform_stocktake`, `manage_users`, `manage_roles`. That is by design —
the enum was written once so the permission model would not need migrating every stage — but
it means "the key exists" is not evidence the control does. `transfer_between_sites` sat in
that list unreferenced for months and turned out to be a real hole.

**Test suite:** `npm test` → `vitest run`. **325 tests across 26 files, roughly 16 minutes**:
every query is a round trip to Ireland, so the suite is slow by construction rather than by
inefficiency. Budget for that before assuming something has hung.

**Harness** (`tests/helpers/db.ts`): `withRollback()` wraps each test in a transaction that
always rolls back — isolation without a disposable database. `asUser()` sets the
`authenticated` role plus the JWT claim `auth.uid()` reads. `asAnon()` does the same for
unauthenticated callers. Verified working end to end.

`vitest.config.ts` sets `fileParallelism: false` deliberately — tests share one remote
database and parallel files deadlock on the same rows.

**Tests that must commit** cannot use `withRollback`: two transactions must be genuinely
concurrent and each must see the other's committed effect. Those use the fixed sentinel
organisation `00000000-0000-4000-8000-00000000c0de`, swept clean **before** use rather than
after. Sweeping first is what makes such a test survive its own previous crash — a run killed
mid-test never reaches its own cleanup, and a suite that only tidied up afterwards would then
fail for reasons unrelated to the code. Note also the interleaving trap: awaiting two
concurrent inserts together deadlocks the *test* rather than exercising the code, because the
second blocks on the first's uncommitted row while the first cannot commit.

---

## 8. Roadmap

Stage 1a was split into four plans because a single plan meeting the "every step contains
real code" bar would have been unreviewable.

1. **Foundation** — done. Security config, organisations, permissions, locations, audit,
   owner tier.
2. **Inventory core** ← current, Tasks 1–5 of 8 done. Items, batches, serials, units of
   measure, holdings, movement ledger; transfers and the adversarial pass remain.
3. **Collaboration.** Cross-department availability, requests and approvals, notifications.
4. **Interface.** Task-shaped screens.

Then: **1b** (stocktake, expiry alerting, manual temperature logging, reports and exports),
**stage 2** procurement, **stage 3** warehouse operations and barcode scanning, **stage 4**
multi-tenancy and SaaS.

Deferred, each its own decision: offline device queueing, automated temperature sensors,
scheduled report delivery by email.

---

## 9. Constraints — do not relitigate without re-reading the reviews

- No Docker. Do not suggest it.
- Every table: `org_id uuid not null`, RLS enabled **and** forced.
- Every `security definer` function: `set search_path = ''`, fully-qualified references, no
  `EXECUTE` to `anon`/`public`, never accepts acting user or organisation as a parameter.
- Holdings uniqueness: `NULLS NOT DISTINCT`.
- Audit log and movement ledger: append-only **by trigger**, not by grants — an owner keeps
  privileges regardless of what is revoked.
- Timestamps are `timestamptz`, never `timestamp`.
- No patient data.
- Owner tier is **break-glass**, not standing access: platform administration is permanent,
  but reaching an organisation's operational data needs a time-boxed, reason-tagged
  elevation visible to that organisation's administrators.
- Usability constraint: staff may have very low computer literacy. The system carries the
  complexity — FEFO picks the batch, users speak in the units they physically handle,
  screens are tasks not tables.

**Added 2026-08-20, each earned by a confirmed defect. Full reasoning in
`docs/superpowers/SESSION-HANDOFF-2026-08-20.md` §4–5.**

- **Prefer a structural guard to a careful function body.** Six defects were introduced
  this session while fixing defects, three of them cross-tenant leaks, and every one came
  from writing a check rather than a constraint. A check makes a failure legible; a
  constraint makes it impossible.
- **Validate the resource before evaluating the grant.** Broken four times. Now enforced by
  a structural test that carries its own positive and negative controls.
- **A gate must prove it can fail before its passing means anything.** The ordering gate was
  written with a malformed quantifier, could not fire at all, and passed for it — the same
  failure as the false waiver it was written to prevent.
- **A waiver is only as strong as the probe behind it.** A `site_timezone` waiver cited a
  test that exercised the *absent*-location case and claimed it covered the *foreign* one.
  It hid a live cross-tenant leak. Every waiver now names a test exercising the cross-org
  case specifically, and every one has been re-probed rather than re-read.
- **Removing a dangerous parameter beats validating it.** A signature that accepts an
  organisation is the vulnerability, not its misuse. Five documented exceptions remain, each
  granted to no client role, each argued *and* asserted by test.
- **On an append-only table there is no afterwards.** Nothing can be stamped onto a
  `stock_movements` row after insert. This has caught two separate attempts.
- **A guard that only ever blocks is an outage.** Test the case that must be permitted as
  carefully as the case that must be refused.
- **Security fixes ship alone**, in their own migration and commit.

---

## 10. Open decisions

- **The product name, before any commercial use.** Knockout search 2026-10-02
  (`docs/superpowers/specs/2026-10-02-name-conflict-knockout.md`) rates plain "Steward" high
  risk: a live Kenyan "Steward" ERP with inventory, crowded STEWARD software marks in the US,
  a new UK filing, and the Steward Health Care association. South Africa's register is
  unsearched. Fine as an internal name; needs an attorney search or a rename before sale.

- Pro upgrade timing (before go-live) and whether to add point-in-time recovery.
- Retention periods for audit log and movement history — set against the organisation's
  record-retention policy and any trial-master-file requirements.
- Session idle timeout appropriate to shared clinical workstations.
- Departmental requirements from Lab, Pharmacy, and stock room. The user has spoken to
  department members and will supply specifics. These should arrive as **configuration**
  against the extension points (custom attributes, per-department configuration,
  configurable reason codes) — not as schema changes. If a requirement cannot be absorbed
  that way, that is a design signal worth surfacing.

---

## 11. Modularity — designed, pending review

**Raised by the author 2026-08-16. Decision taken: proceed as recommended below.**

### The idea

Split the system into an inventory core plus **capability modules** that an organisation
installs only if it needs them. The overall manager stays central; areas such as Lab or
Pharmacy become modules that can stand alone or integrate. Not every business needs every
module, and some will need modules not yet built.

### Why it is stronger than it first appears

"Cold chain in a lab" and "cold chain in a butcher" are the same problem: monitored
storage with temperature limits, excursions, and stock that becomes unusable when limits
are breached. The domain vocabulary differs; the mechanics do not. The same holds for
controlled-substance registers versus firearms or precious-metals registers — dual
custody, sequential numbering, reconciliation. These are reusable **capabilities**, not
industry features.

### Why it strengthens the SaaS path

A clinical-research-only product has a small market and a long sales cycle. An inventory
core with pluggable capability modules sells to labs, pharmacies, butchers, breweries and
workshops from one codebase, with each customer paying for what they switch on. That is a
materially better business than a single-vertical product.

### The honest problem

Modularity is an architectural change, not a feature. It has to be designed in from the
schema up: module registration, per-organisation enablement, module-owned tables and
permission keys, and explicit rules about what a module may and may not touch.
Retrofitting it after the inventory core, procurement and warehouse operations exist means
unpicking all three. Same class of decision as multi-tenancy, which was built in from the
first migration precisely because retrofitting is horrible.

### What the foundation already anticipates

Most of it, which is why this is recoverable rather than a rewrite:

- Organisations and per-organisation scoping
- Locations as an arbitrary tree, not a fixed site/department pair
- Roles composed from permission keys rather than hard-coded
- Configurable reason codes
- Validated custom attributes on items and movements

**Real gaps to close in the modularity pass:**

1. `permission_key` is a fixed Postgres enum. A module cannot extend it.
2. No module registry, and no per-organisation enablement.
3. Nothing defines the boundary a module may not cross.

### Decisions taken 2026-08-17

Scope widened: Steward is to be the only inventory system an organisation of any size
needs — multi-purpose, future-proof, personalisable per customer.

- **Capabilities, not verticals.** Cold chain in a lab and cold chain in a butcher are the
  same mechanics. A vertical is a configuration of capabilities, so entering a new industry
  is usually configuration rather than development.
- **First module: cold chain**, built alongside the framework. A framework with no consumer
  is usually wrong in ways only a real module reveals.
- **Module enablement by the platform owner after purchase.** Keeps commercial control
  while there is no billing system, and makes enablement an audited owner-tier action.
- **Private modules per organisation** are supported, which is what makes bespoke work for
  a single customer real.
- **Storage devices hold contents flat**, with device properties (type, capacity,
  temperature range, notes). Shelf-level precision remains available through the location
  tree if a customer needs it.
- **Printing both ways:** browser print for everyday lists, server PDF with a verifiable
  reference for anything official.
- **Notifications:** one engine, pluggable channel adapters, preferences per user and per
  event type. In-app first; email, SMS and push are adapters.
- **Scale target 10 million stock records.** No artificial limits anywhere; every limit is
  configuration with a default.
- **Authorship in four layers:** database comments and a provenance table, discreet output
  marks (a small ZM monogram on PDFs, a provenance line in CSVs), canary markers, and
  build/runtime marks. All tripwire-tested.
- **Review regime, three passes:** design review before code, implementation review against
  spec, then an adversarial pass on the live database with fresh eyes. Pass 3 is not
  optional — the critical TRUNCATE vulnerability was invisible in passes 1 and 2.
- **Interface and manuals are a separate document**, written after the module design.

### Agreed sequencing

Finish the foundation (Tasks 5–7: audit log, structural gates, owner tier — small and
nearly done), **then** a focused modularity design pass **before** the inventory core.
That is the last cheap moment: the core is where module boundaries actually get tested,
and it has not been built yet. Doing the pass earlier would strand Task 4's work
mid-flight.

### Decision already taken — module events share the central audit log

**Module-specific events write to the central audit log, not to per-module logs.** The
author's reasoning: modules are meant to integrate into the whole, not sit beside it. A
fragmented audit trail is the worse failure in a regulated setting — an inspector asks
one question and must get one answer.

**Consequences for Task 5, which builds the audit log:**

- `audit_log.entity_table` must accommodate module-owned tables, so it stays `text` rather
  than becoming an enum.
- A nullable `module` column identifying the writing module, null for core events.
- `write_audit` must remain callable by module functions, so its grant and signature are
  part of the module boundary contract rather than an internal detail.
- The append-only trigger applies to module writes identically. No module may be exempt.

---

## 12. Adversarial review findings — 2026-08-18

Full record: `docs/superpowers/specs/2026-08-18-full-adversarial-review.md`. Thirteen live
attacks plus a contradiction hunt across every design document.

### Fixed — a cross-tenant authorisation flaw

`has_permission` returned **true** for another organisation's location, and for a location
that did not exist, whenever the caller held the permission organisation-wide. The scope
predicate short-circuited on `scope_location_id is null` and never examined the location.

Latent rather than exploited — no shipped function used it as the sole location gate, and
`create_location` was saved by independently re-checking the parent's organisation. It would
have become a cross-tenant data breach the moment the inventory core shipped
`record_movement(p_location_id, …)`.

Fixed in `20260818064002`, three regression tests added.

**Carry this rule into every module:**

> A permission check that takes a resource identifier must validate the resource before it
> evaluates the grant. Checking "do you hold this permission" before "is this resource
> yours" makes the second check unreachable on the permissive path.

### Twelve attacks blocked

Deactivated sessions, claim-less sessions, empty-permission roles, organisation and role
existence probing, audit truncation, trigger dropping, function redefinition, audit forgery
and backdating, and erasing a trail by deleting its organisation.

### Open design questions — answer before building

| # | Question | Recommendation |
|---|---|---|
| D1 | Build order is impossible — cold chain needs the inventory core | **Inventory core first**, then framework and cold chain |
| D2 | Is a capability the same thing as a module? | One-to-one; "capability" becomes documentation vocabulary |
| D3 | Module isolation is asserted but not enforceable by test alone | Either state it is review-enforced, or own module functions with per-module roles |
| D4 | Module enablement contradicts break-glass — owner writes into a tenant | Decide whether enablement requires an elevation |
| D5 | Module registry has no `org_id`, violating the tenancy gate | Put it in `steward_private` |
| D6 | Notification delivery has no queue or worker | Queue plus worker with retry and dead-letter |
| D7 | Multi-org membership will surface as a broken app under SaaS | Explicit organisation selection in session |
| D8 | Audit growth and retention undesigned at 10M scale | Archival and customer-offboarding path |
| D9 | Server-side PDF has no costed renderer | Pick renderer; large exports as background jobs |
| D10 | Storage device placement and room-config versioning ambiguous | Resolve when the storage module is built |
| D11 | `is_platform_owner_safe()` is now a redundant duplicate | Collapse into `is_platform_owner()` |

---

## 13. Next action

**→ Start here: [`docs/superpowers/SESSION-HANDOFF-2026-08-20.md`](docs/superpowers/SESSION-HANDOFF-2026-08-20.md)**,
section 6, which lists the open work in priority order with the reasoning for that order.

**Recommended next, in this order** (revised 2026-10-01; D2 done 2026-09-07, D4 done
2026-09-15):

1. **D8, C4** — the remaining conformance items, both small. (D6 done 2026-10-01; D3
   closed after measurement.)
2. **The D2 index-selection measurement** — `scripts/measure-fefo.cjs` shows how to seed
   volume in a rolled-back transaction, and now cleans up after itself.
3. **Then Task 6 (transfers)**, which the original inventory core plan left open.

**Brand starter pack (2026-10-01).** `brand/` holds the Ledger Card identity: symbol in
three drawn tiers, hand-built wordmark, lockups, ZM authorship seal, icon set, four empty
states, social card, PDF header. Consumers use logical ids through `brand/dist/outputs.json`;
colours live only in `brand/tokens.json`. Build with `node scripts/build-brand.cjs` (headless
Edge, from an ordinary terminal), review with `node scripts/brand-contact-sheet.cjs`. Tripwires
in `tests/structural/brand.test.ts`. Design record: `PRODUCT.md`, `DESIGN.md` and
`.impeccable/surfaces/brand.md`; impeccable leads all Steward visual work. "Steward" is **not**
trademark-checked.

**Housekeeping owed:** `steward-dev` is 320 MB of the free tier's 500 MB, about 300 MB of
it reclaimable space left in `batches` and `stock_holdings` by the D6 measurement runs. A
`VACUUM FULL public.batches, public.stock_holdings` returns it; it was not run in-session.
   `stock_movements.operation_id` was built with transfers in mind and will tie a dispatch
   to its receipt.

**Deferred deliberately, with reasons recorded**: per-category item attributes and movement
attributes, FEFO routing (an interface promise, not a database one), a configurable
backdating window, and the flagged-batch report. None are bugs.

---

### Historical note — the foundation

Tasks 0–7 complete, thirteen migrations, 110 tests.

**D1–D4 decided 2026-08-20** —
`docs/superpowers/specs/2026-08-20-d1-d4-module-boundary-decisions.md`. Summary: inventory
core first (D1); capability and module are one entity (D2); module isolation is
structural-test enforced, gate written before the first module (D3); module enablement is
standing owner-tier configuration, audited, not break-glass (D4). Platform design section 12
sequencing corrected to match.

**Building now:** the inventory core —
`docs/superpowers/plans/2026-08-20-steward-inventory-core.md`. Tasks 1–5 are done and
committed; Task 6 (transfers) is next, then Task 7 and the Task 8 adversarial pass. Module
framework and cold chain follow once this ships, now with a real ledger to test the module
boundary against.

**What Tasks 1–5 shipped, and the decisions inside them that are not in the plan:**

- **Units of measure** with conversions versioned rather than edited, so a historic
  movement resolves against the factor in force when it happened.
- **Items** with a tracking mode that is immutable once a movement exists, enforced by
  trigger rather than in `update_item` — the rule must hold however the row is reached.
- **Batches** identified by organisation + item + lot number **+ expiry**. `create_batch`
  is idempotent on that identity, so a receipt need not know whether it is the first of its
  lot. A same-lot-different-expiry arrival creates a distinct batch, flagged, and writes a
  separate `create_batch_conflicting_lot` audit action — never refused, because the stock is
  physically present either way.
- **Serials** unique per organisation *and item*, not globally. A serial's batch must belong
  to the same item, or a recall query misses it. `disposed` is terminal by trigger.
- **Holdings** as a derived cache written only by `steward_private.apply_holding_delta`,
  which is deliberately **not granted to authenticated** — a client able to call it directly
  could move stock without writing a ledger entry. Positive deltas upsert (where the
  creation race lives); negative deltas take the row lock and verify sufficiency. Reaching
  exactly zero deletes the row.
- **The ledger**, append-only by trigger with a separate statement-level TRUNCATE trigger.
  Idempotency keyed on `(org_id, client_generated_id)` and checked first, so a retry is
  cheap. Reversal re-derives validity from current holdings, and the reversal link is passed
  in at insert time because on an append-only table there is no afterwards.
- **Reconciliation** (`steward_private.reconcile_holdings`) ships with the ledger, not with
  holdings: a check that cannot see the ledger would answer "clean" to everything.

**Two traps worth carrying forward.** A SELECT *policy* without a SELECT *grant* makes a
table unreadable and looks identical in a migration file — it shipped that way for two tasks
before anything read a table as a client (fixed in `20260820140000`, and a structural gate
now asserts it). And committed test data can never be fully removed: the audit log is
append-only and references organisations with ON DELETE RESTRICT, so concurrency tests share
one fixed sentinel organisation swept clean *before* use rather than after. The same
append-only rule pins everything the ledger references — an item named by a movement cannot
be deleted either, so such tests use idempotent setup instead of cleanup.

---

### The 2026-08-20 review, and what it cost

A two-axis review (standards and spec, run as parallel agents) was run over the whole
project. It found one **critical live defect** and nine spec gaps. All are fixed; the detail
is in `docs/superpowers/plans/2026-08-20-inventory-core-spec-gap-remediation.md`, whose
closing section deliberately records what the plan itself got wrong.

**The critical one: `steward_private.reconcile_holdings` was a cross-tenant read.** It took
the organisation as a parameter, filtered on it, checked nothing else, ran `security definer`
(so bypassing RLS) and was granted to `authenticated`. Confirmed live before the fix: a user
in organisation A holding an **empty permission set** called `reconcile_holdings(B)` and
received B's location ids, item ids and stock quantities. Fixed in `20260820180000` by
dropping the signature — the signature *was* the vulnerability.

Two lessons, and the second matters more than the first:

1. It was written hours after reading the 2026-08-17 fix for the same defect class. That
   lesson had been recorded as "validate the resource before evaluating the grant", which was
   too narrow: here there was no grant evaluation to order, because there was no check at
   all. The durable form is the rule already in section 9 — **a security definer function
   never accepts the acting user or the organisation as a parameter.**
2. **The two structural gates that would have caught it were filtering on
   `nspname = 'public'`, and the function lives in `steward_private`.** A gate with a schema
   blind spot is not a weaker control, it is a false one: it reports success over ground it
   never examined. Both now span both schemas, which brought `apply_holding_delta`,
   `has_permission`, `is_member_of`, `is_elevated_for` and `write_audit` under review for the
   first time. Every documented exception now carries a written argument, because an exception
   without one is an oversight wearing an exemption.

**The nine spec gaps**, briefly: the serial lifecycle was inert (`record_movement` never
touched `serials`, so the state enum, its index and its terminal-state trigger were all dead
and the trigger *could not fire*); `disposal` and `return` movement types were missing, which
made the disposed state unreachable by construction; `occurred_at` was completely
unvalidated, so a movement could be dated 2099 and `backdate_movement` was referenced by zero
SQL; expired batches issued freely; `transfer_between_sites` was unreachable; FEFO was absent
though the spec says it is "not deferred"; reversal uniqueness raced; conversion factors were
"versioned" by comment only; and items lacked validated attributes and category-level
availability exclusion. Plus one scope-creep finding: transfer types shipped reachable before
the transfer machinery, so stock could leave a source and vanish.

Also folded into the platform design (section 2's vertical table): six more verticals
suggested by the author 2026-08-20 — cleaning/janitorial, vehicle fleet, facilities/PPE,
library/education resources, events/AV equipment, construction/site tools. Same capability
reuse, no new mechanics.

Write the failing test first, confirm it fails, then the migration, then
`npx supabase db push --db-url "$STEWARD_DB_URL"`, then the tests, then commit.

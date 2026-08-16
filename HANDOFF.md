# Steward — Handoff

**Stage:** Foundation plan, Task 0 complete. **Zero migrations written or applied** —
`supabase/migrations/` is empty. Next action is Task 1.
**Project folder:** `C:\Users\ziyaad.moolla\CLAUDE\steward`
**Handoff updated:** 2026-08-06 (supersedes the 2026-08-05 version)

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

**A third design review is explicitly not warranted.** The architecture survived both
passes unchanged; remaining risk is implementation fidelity, which is what the CI tests
exist to catch.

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
- **Tasks 0–3 complete. 45 tests passing.** Five migrations applied:
  extensions and conventions, security defaults, organisations, permissions,
  review fixes.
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
one of the reasons Pro is a go-live prerequisite.

**Not done:**
- **Tasks 4–7: locations, audit log, remaining structural gates, owner tier.**
- Task checkboxes in the plan file are still unchecked, including Task 0's. Reconcile or
  ignore — the tests passing is the real record.
- `steward-prod` project (blocked on Pro upgrade).
- Everything after the foundation plan: inventory core, collaboration, interface.

**Test suite:** `npm test` → `vitest run`. Nine tests in
`tests/structural/platform-assumptions.test.ts`, ~12s (remote database, so each query is a
round trip to Ireland).

**Harness** (`tests/helpers/db.ts`): `withRollback()` wraps each test in a transaction that
always rolls back — isolation without a disposable database. `asUser()` sets the
`authenticated` role plus the JWT claim `auth.uid()` reads. `asAnon()` does the same for
unauthenticated callers. Verified working end to end.

`vitest.config.ts` sets `fileParallelism: false` deliberately — tests share one remote
database and parallel files deadlock on the same rows.

---

## 8. Roadmap

Stage 1a was split into four plans because a single plan meeting the "every step contains
real code" bar would have been unreviewable.

1. **Foundation** ← current. Security config, organisations, permissions, locations, audit,
   owner tier.
2. **Inventory core.** Items, batches, serials, units of measure, holdings, movement ledger.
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

---

## 10. Open decisions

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

## 11. Next action

Start **Task 4** of the foundation plan: the location hierarchy
(ltree tree, reparenting trigger, per-site timezone, subtree rollup) plus
`tests/foundation/locations.test.ts`.

Write the failing test first, confirm it fails, then the migrations, then
`npx supabase db push`, then the tests, then commit. The plan spells out every step.

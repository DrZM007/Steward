# Steward — Session Handoff, 2026-08-20

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../LICENSE) and [AUTHORSHIP.md](../../AUTHORSHIP.md).

**Purpose.** This document exists so the next session can continue without
re-deriving anything. It records what was built, what was found, every decision
taken and why, every mistake made and what it cost, and exactly what is still
open. Read this first; `HANDOFF.md` is the project-level companion and is also
current.

**Read alongside:**
- `HANDOFF.md` — project state, infrastructure, standing constraints
- `docs/superpowers/specs/2026-07-31-steward-core-inventory-design.md` — **the authority**
- `docs/superpowers/plans/2026-08-20-inventory-core-spec-gap-remediation.md` — round one
- `docs/superpowers/plans/2026-08-20-review-round-two-remediation.md` — round two

---

## 1. Where the project stands

| | |
|---|---|
| Stage | Inventory core Tasks 1–5 built, then **two full review rounds and their remediation** |
| Migrations | **45** (live `schema_migrations` and the folder agree, one for one) |
| Test files | **26** |
| Tests | **319, all passing** (301 + 18 from D2; verified 2026-09-08) |
| Suite runtime | ~16 minutes - every query is a round trip to Ireland |
| Database | `steward-dev`, `snrupoesvnotsvemlccm`, ACTIVE_HEALTHY |
| Working tree | clean as of 2026-09-08, all work committed |
| Commits | 20 through 2026-09-02, plus the D2 commits of 2026-09-08 |
| Pushed | **Yes, 2026-09-02**, on the author's instruction, to the **private** remote `github.com/DrZM007/Steward.git`. Do not push again unprompted. |

### POPIA and secrets scan - done 2026-08-20, clean

Run before the push question was raised, so the next session need not repeat
it. Scope: the six then-uncommitted files, then all 88 tracked files, then git
history.

| Check | Result |
|---|---|
| Participant / specimen / cohort identifiers | none, repo-wide |
| Staff or person names | none - only intended authorship marks |
| Real organisation names | none |
| UNC / network share paths | none |
| Email addresses | none real (one commented-out Supabase default in `config.toml`) |
| Secrets, keys, tokens | none |
| Connection strings | placeholders only |
| Git history credentials | none |
| `.env` | correctly gitignored (`.gitignore:3`); no variant tracked |

**Two things that look sensitive and are not.** The Supabase project ref is
public in every client URL by design - an address, not a credential. The
developer machine path in HANDOFF is long committed and is not a study share.

**One false positive worth knowing about**, because it will recur: scanning git
history for a connection-string pattern returns a hit that is the foundation
plan's own verification checklist line, containing that pattern as text and
matching itself. Not a credential.

**Nothing needs scrubbing.** Steward holds no patient data by design and has
never been pointed at real study material.

**Not built:** Task 6 (transfers state machine), Task 7 (extended structural
gates), Task 8 (adversarial pass) of the inventory core plan. Collaboration
(requests, approvals, notifications), interface, and the module framework all
remain untouched, as designed.

### Schema as it now exists

**18 tables:** `audit_log`, `batches`, `item_attribute_definitions`,
`item_categories`, `items`, `locations`, `memberships`, `organisations`,
`owner_elevations`, `reason_codes`, `role_assignments`, `roles`, `serials`,
`stock_holdings`, `stock_ledger_snapshots`, `stock_movements`,
`unit_conversions`, `units_of_measure`.

**7 enums:**
- `location_kind`: site, department, storage, in_transit
- `movement_type`: receipt, issue, transfer_out, transfer_in, adjustment, reversal, disposal, return
- `permission_key`: 18 keys — note `view_stock_detail`, `view_cross_department_availability`, `raise_request`, `approve_request`, `perform_stocktake`, `manage_users`, `manage_roles` are **defined but not yet referenced by any SQL**; they gate features not yet built
- `serial_state`: held, in_transit, issued, returned, disposed
- `system_reason_type`: received, issued_for_use, discarded, returned, transferred, adjusted, reversed
- `tracking_mode`: quantity, batch, serial, batch_and_serial

**46 security definer functions**, 20 in `public` (client-callable) and 26 in
`steward_private` (internal). The split matters: anything in `steward_private`
that is *not* granted to `authenticated` is unreachable by a client, and three
functions depend on that for their safety — see §4.

---

## 2. What happened this session, in order

1. **Read the handoff, confirmed state** — foundation complete, 110 tests, D1
   (build order) unresolved.
2. **Resolved D1–D4** and wrote the inventory core plan.
3. **Built inventory core Tasks 1–5** — units of measure, items, batches and
   serials, stock holdings, the movement ledger. 175 tests.
4. **Review round one** (two axes: Standards, Spec) — found one **confirmed live
   cross-tenant breach** plus nine spec gaps.
5. **Remediated round one** in six phases. 250 tests.
6. **Review round two** (four axes: Standards, Spec, Security, Performance) over
   the remediation itself — found **seven confirmed defects, five of them
   introduced by the round-one remediation**.
7. **Remediated round two** — phases A, B, E, D1, D5, C. 288 tests.
8. **Remediated the defect that remediation introduced** - `resolve_reason_code`
   shipped as a cross-tenant existence oracle and the organisation-parameter
   gate caught it before it reached a passing suite.
9. **D7 extraction** - five helpers pulled out of `record_movement_impl`,
   rationale moved into `comment on function`. **301 tests passing.**
10. **POPIA and secrets scan** - clean, recorded in section 1.
11. **Documentation finalised** - this file, `HANDOFF.md`, and both remediation
    plans.

**Nothing was pushed.** All 19 commits are local on `master`.

---

## 3. Every confirmed defect, and what it taught

All of these were **reproduced against the live database**, not inferred.

### Round one

| Defect | What it was | Why it survived |
|---|---|---|
| **`reconcile_holdings` cross-tenant read** | Took org as a parameter, filtered on it, checked nothing else; `security definer` so RLS-bypassing; granted to `authenticated`. A user in org A with an **empty permission set** read org B's stock. | The two structural gates that would have caught it filtered on `nspname = 'public'`; the function lived in `steward_private`. **A gate with a schema blind spot is not a weaker control, it is a false one** — it reports success over ground it never examined. |
| Serial lifecycle inert | `record_movement` never touched `serials`. State set to `held` at creation, never changed. The enum, its index, and the terminal-state trigger were dead — **the trigger could not fire**, because nothing wrote the column it guards. | A control that cannot execute is indistinguishable, in a migration file, from one that works. |
| `disposal`/`return` missing | Absent from `movement_type`, so `disposed` was unreachable **by construction** and spec 8.5's reporting split could not be computed. | — |
| `occurred_at` unvalidated | No window, no permission, no future check. A movement could be dated 2099. `backdate_movement` existed and was referenced by zero SQL. | — |
| Expired stock issued freely | No expiry check at all. | — |
| `transfer_between_sites` unreachable | Both transfer types mapped unconditionally to `transfer_within_site`. | — |
| FEFO absent | Spec says "not deferred"; no plan task assigned it, so it was never scheduled rather than dropped. | — |
| Reversal race | Check-then-act with no lock, no unique index. | — |
| Conversions "versioned" by comment | No append-only trigger, no uniqueness on `effective_from`. | A comment is not a control — the repo's own doctrine, applied inconsistently. |
| Items missing attributes/category exclusion | — | — |
| **Scope creep**: transfer types shipped reachable before the transfer machinery | Stock could leave a source and vanish. | — |

### Round two — five of seven introduced by the round-one fixes

| Defect | Reproduction | Introduced by |
|---|---|---|
| **`site_of`/`site_timezone` cross-tenant leak** | Caller in **no organisation** got victim's `Asia/Tokyo` and pivoted a child location id to the parent site id | round-one Phase 1 |
| **`operation_id` poisoning** | FEFO asked to issue 50, returned success, moved nothing (101 → 101) | round-one Phase 4 |
| **Serial in two locations** | One serial, two sites, qty 1 each | round-one Phase 3 |
| `reverse_movement` universal undo | User with **only** `adjust_stock` couldn't create a receipt but could reverse one | pre-existing (Task 5) |
| `update_item` ordering | Foreign category → "not permitted" instead of "not found" | round-one Phase 6 |
| Per-department reason codes impossible | `unique (org_id, code)` rejected the second department's code | round-one Phase 1 |
| Grant ceremony unnecessary | `revoke ... from public, anon` does **not** strip `authenticated` | pre-existing belief |

### Round two remediation introduced one more

| Defect | Reproduction | Caught by |
|---|---|---|
| **`resolve_reason_code` existence oracle** | Attacker in another org got `issued_for_use` for a code that existed, `null` for one that didn't — enumerating another tenant's department vocabulary | **The organisation-parameter gate, before it reached a passing suite** |

---

## 4. Decisions taken, and the reasoning

These are the ones that will look arbitrary later without the why.

### Architecture and safety

**A `security definer` function never takes the acting user or the
organisation.** Both derive from `auth.uid()`. This has been violated three
times and caused two confirmed cross-tenant leaks. There are now **five
documented exceptions**, each granted to *no client role*, each argued in the
gate *and* asserted by a test:
`apply_holding_delta`, `begin_owner_elevation`, `is_member_of`,
`is_elevated_for`, `reconcile_holdings_full`.

**The wrong exit is always available.** When the gate fires, one can either
remove the parameter or write a paragraph explaining why this case is special.
Twice now the honest answer was that it is not special —
`validate_item_attributes` and `resolve_reason_code` both simply lost the
parameter. Making that call the same way twice is the consistency the rule
exists to produce.

**Structural guards over careful function bodies.** Every round-two fix ships a
constraint, an index, or a gate, because careful function bodies are precisely
what kept failing. Specifically:
- `stock_holdings_one_location_per_serial` (unique, partial) — the guarantee;
  the check in `record_movement` only makes the failure legible
- `stock_movements_one_reversal_per_movement` (unique, partial) — the in-function
  check races and is an optimisation, not a control
- `stock_holdings_unique_placement` **NULLS NOT DISTINCT** — without it, null
  batch/serial rows never collide and gloves accumulate duplicate rows silently
- `reason_codes_unique_per_scope` **NULLS NOT DISTINCT** — without it, two
  organisation-wide codes of the same name are different keys

**Removing the parameter beats validating it.** `record_movement` is back to 12
parameters so a client cannot express `operation_id` at all. A signature that
accepts a dangerous value is the vulnerability, not its misuse.

### Product and spec

**Backdating window default: 72 hours.** Spec says "something short" without a
number. 24 hours flags stock received Friday and entered Monday — routine, not
suspicious — and a default that flags routine work teaches staff to read the
flag as noise, destroying the control. 72 hours covers a weekend. Per-org
configurable.

**Reason codes: made department scoping work rather than deleting the column**
(your call). Resolution prefers the most specific scope, so a department code
shadows an organisation-wide one. Scoping to a *site* covers everything beneath
it, matching how permission scoping already works — one tree, one rule.

**Expiry blocks `issue` and outbound `adjustment` only.** Spec 8.1 sanctions
quarantine and disposal explicitly: expired stock physically exists and its
journey must be recorded. An outbound adjustment was an untracked exit that
bypassed the disposal reason codes reporting depends on.

**Reversal requires `adjust_stock` AND the original movement's permission.**
Rejected the alternative ("whoever may do X may undo X") because reversal after
the fact is the *stronger* action — it changes what the record says happened,
which is what an auditor reads.

**`reactivate_serial` lands in `returned`, not `held`.** The unit has been out
of the system and come back, which is what `returned` names. Calling it `held`
would erase the distinction the state enum exists to draw.

**No `serials.current_location_id`.** A serial in the system already has exactly
one holdings row at quantity 1, so location is derivable. A second column could
disagree with holdings — the drift this design avoids everywhere else.

**Reconciliation must name a scope.** The unbounded form is *refused*, not
discouraged, because a control that is merely discouraged gets called anyway.
The whole-org form moved to `reconcile_holdings_full`, granted to no client
role — separating by GRANT is stronger than a flag inside one function.

**Index `backdated_idx` kept though unused** (your call), with its future
consumer named in a comment so the next person doing index cleanup doesn't drop
it and then wonder why the audit report is slow.

**No scheduler was wired up** for ledger snapshots. There is no job runner in
this repo, and inventing one to satisfy a performance fix would be building
infrastructure nobody asked for. The scoping closes the DoS; the snapshot
machinery is ready for whatever runs jobs later.

### Testing

**Every gate waiver must name a test that exercises the cross-org case
specifically.** A waiver citing a test that exercises a *nearby* case is how the
`site_timezone` leak survived: the cited test only ever covered the
absent-location case, never the foreign one.

**Gates carry positive and negative controls.** The ordering gate must flag a
deliberately-broken function and spare a correct one, every run. It was written
broken and passed for it — see §5.

**Tests that must commit** use a fixed sentinel organisation swept clean
*before* use, because the audit log is append-only and references organisations
with `ON DELETE RESTRICT`, so a committed test org can never be fully removed.
Sweeping first also survives a run killed mid-test.

**Append-only pins its referents.** Items named by a movement cannot be deleted,
so tests that commit use idempotent setup rather than cleanup.

---

## 5. Mistakes made, and what they cost

Recorded because the pattern matters more than any single instance.

**Six defects introduced while fixing defects**, three of them cross-tenant
leaks. Every one came from writing a careful function body rather than a
structural constraint.

**1. The ordering gate was broken and passing.** Its pattern contained
`{0,400?}` — a malformed quantifier — so the regex never matched and the gate
could not fire under any circumstances. It reported a clean bill of health over
ground it never examined: the *identical* failure to the `site_timezone` waiver
it was written to prevent, about ninety minutes later. Caught only by giving it
a deliberately broken function to catch. **Both controls are now permanent.**

**2. A closing `UPDATE` on an append-only table, twice.** First with
`reverses_id`, then with `operation_fingerprint`. The reflex "stamp it
afterwards" keeps being reached for on a table that has no afterwards. Both are
now written at insert time; the tell is recorded in the migrations.

**3. A guard that only blocked.** The first serial-arrival check refused
legitimate transfers, because the serial is held at the source and the source is
not the destination. A guard that only ever blocks is an outage.

**4. Two probes that proved nothing.** The enum-transaction probe created the
enum inside the same transaction — a case Postgres exempts — so it passed for a
reason unrelated to the question. The `null`-exclusion lookahead backtracked
past whitespace and matched anyway, sparing five correct functions.

**5. Consensus substituted for evidence.** On the grant ceremony I concluded the
blocks were forced; a review agent independently agreed. Both reasoned from the
rule's wording. One `has_function_privilege` call settled it. **Two reviewers
agreeing is not evidence when both read the same sentence.**

**Two tests were passing for the wrong reason**, both found by changes that
should not have affected them:
- The UTC-fallback test called `site_timezone` as `postgres` — a caller with no
  organisation — and asserted the fallback. It was proving the function never
  looked at the caller. **And it was the test cited to waive `site_timezone`
  from the gate.**
- `refuses to create an item without manage_item_catalogue` passed a bogus unit
  id, so once resource-checking correctly ran first it never reached the
  permission check it claimed to assert.

---

## 6. What is still open

Ordered by my recommendation for the next session.

### 0. D7 is DONE — read this before touching `record_movement`

Completed at the end of this session. `record_movement_impl` is now an
**orchestrator** over five named helpers in `steward_private`:

| Helper | Owns |
|---|---|
| `validate_tracking_mode` | what the tracking mode obliges the caller to supply |
| `resolve_required_permission` | which key gates a movement, **including the in-transit rule** |
| `check_batch_expiry` | spec 8.1's line on expired stock |
| `next_serial_state` | the state machine, including the reversal case |
| `validate_serial_placement` | both halves of "exactly one location" |

**Why it was worth touching the hottest function in the system.** It carried
fifteen concepts in ~350 lines and had been rewritten by full copy-paste
**six times in one session**. No logic was ever lost — that was checked by
diffing every version — but roughly sixty lines of rationale were, repeatedly.
The in-transit permission explanation was deleted twice and re-added by hand
twice. Re-adding a comment by hand on every rewrite is a habit that lapses, and
the comment it kept losing explains a security decision a maintainer would
otherwise "fix" into a bug.

**The extraction had to reduce complexity, not relocate it, and the test that
proves it did:** the in-transit fallback now has a **direct test**, where before
it existed only as prose. Each helper is pure, `stable`/`immutable`, inlines
into the caller's transaction, and raises identically — so the
single-transaction guarantee is untouched.

**The real fix for comment loss is storage, not discipline.** Rationale now
lives in `comment on function`, which is stored separately from the body and
survives `create or replace`. A future rewrite of the orchestrator physically
cannot delete it. **When you edit these functions, put the reasoning in the
function comment, not in the body.**

**Behaviour is unchanged by design.** All 288 pre-existing tests passed
untouched; the only failure was the structural gate demanding the five new
functions be registered, which is the gate working. If you change these helpers
and an existing test changes result, that is a regression.

### 1. D2 — pagination — DONE 2026-09-08

Plan: `docs/superpowers/plans/2026-09-02-d2-pagination.md`. Four migrations,
`20260907100000` through `20260907130000`, and 18 tests in
`tests/inventory/pagination.test.ts`.

**Four list functions**, all deriving the organisation from `current_org_id()`:
`list_stock_movements`, `list_stock_movements_by_seq`, `list_stock_holdings`,
`list_audit_log`. Page size defaults to 50 and is REFUSED above 200 rather than
clamped, because clamping hides a client bug — the caller believes it received
everything and stops paging.

**Two orderings, and neither substitutes for the other.** `(occurred_at desc,
id desc)` is business time, for anything a person reads; `seq` is insertion
order, for replay, export and reconciliation. A backdated movement takes a high
seq and an old occurred_at, so they genuinely differ. The round-two finding
proposed only the first.

**The direct-read door was closed, not just supplemented.** `authenticated`'s
SELECT on `stock_movements`, `stock_holdings` and `audit_log` is revoked, so
pagination is the only way in rather than the polite way in — the same
reasoning that refused the unbounded `reconcile_holdings` form. Reference
tables keep their direct grants: they are bounded by catalogue size, and free
filtering there is wanted.

**Three defects found in this work before it reached a passing suite**, all by
probe or gate rather than by re-reading code:

1. **The cursor could not survive a client round trip.** It was the two sort
   keys, handed back as received. `timestamptz` is microsecond; a JavaScript
   `Date` is millisecond; the truncated cursor excluded every remaining row
   sharing a timestamp. Not an error — a page that ends early, which the client
   reads as the end of the list. Fixed in `20260907110000`: **the cursor is now
   the id alone** and the timestamp is looked up server-side, which is lossless
   in every client. Safe only because both tables are append-only.
2. **All five functions shipped with EXECUTE granted to PUBLIC** — the Postgres
   default, trap (a) in HANDOFF section 6. Caught by the existing gate. This
   came close to hollowing out the whole change: an anonymous caller could not
   read `stock_movements`, but could call `list_stock_movements`, which reads it
   as postgres. The bound would have held and the boundary would not.
3. **Two tests passed against a database with no functions in it.** A ceiling
   test matched `/limit/` against "...(p_limit => unknown) does not exist", and
   an oracle test compared two identical missing-function errors. Both now
   assert the rejection is not SQLSTATE 42883.

**Gates.** `invariants.test.ts:172` was the complement of this change and had to
be amended in the same commit: it now distinguishes unreadable-by-accident from
unreadable-by-decision, and a table may opt out only by naming a list function
that exists and is executable. Two gates added: no client role may hold SELECT
on a function-read-only table, and every `list_*` function must take `p_limit`
— the latter carrying a negative control that creates a deliberately unbounded
function and confirms the gate flags it.

**Blast radius on existing tests: 23**, all reading the revoked tables from
inside `asUser`. Resolved with a new `asOwner` helper drawing the distinction
that matters — `asOwner` asks "is the row there", a fact about DATA; `asUser`
asks "may this caller see it", a fact about ACCESS. `audit.test.ts`'s
visibility block is the second kind and now goes through `list_audit_log`;
using `asOwner` there would have made it assert the log is readable by a role
no longer permitted to read it.

**LEFT OPEN, and it is a real gap.** Index selection is unmeasured. The keyset
predicate does become an `Index Cond` with no `Sort`, so the mechanism works.
But which index the planner chooses for the item-filtered query is unknown,
because every probe ran against an EMPTY table, where cost estimates are
degenerate and plan choice proves nothing. `stock_movements_item_time_idx` may
now be dead weight on the hottest write table in the system, which is precisely
what D5 was about. This needs a populated measurement, the way D6 was measured
over 300k rows. Do not assume either answer from the probes in this session.

**Also left:** `stock_ledger_snapshots` grows unbounded and still carries a
direct grant. Named in `20260907120000` so it is not rediscovered.

### 2. D3 — round trips in `record_movement`

~24 table round trips per movement, including **five** reads of `locations`
(source check, destination check, inside `site_timezone`, twice inside
`site_of`, plus `to_kind`) and two of `batches`. Collapse to one `locations`
fetch (`where id in (from, to)`) and one `batches` fetch. Multiplies through
FEFO: 5 legs × 24 = 120 statements per issue.

**Now easier than before D7**, since the reads are in named helpers.

### 3. D4 — `site_of`/`site_timezone` use subtree search where equality suffices

Paths are rooted at the site label, so the site is `subpath(l.path, 0, 1)` — an
equality probe, not a GiST subtree search. Measured 2.6 ms and 11 buffers per
call, three calls per movement.

### 4. D6 — bound `select_batches_fefo`

Window function has no bound: measured 2,110 ms over 300k candidate holdings
with an external merge sort. Irrelevant at realistic batch counts, but one bad
distribution makes it the slowest thing in the system. Add
`fetch first 200 rows` inside the ordered CTE before the window runs.

### 5. D8 — remove ~950 lines of grant ceremony

**Proven unnecessary.** The blanket revoke targets `public, anon` and does not
strip `authenticated`. Only newly created functions need a grant. Add a gate
asserting every client-intended function is executable by `authenticated`, so a
*forgotten* grant fails loudly — that is the real risk the ceremony was
ineffectively guarding against.

### 6. C4 — `convert_quantity` anchors discreteness to the wrong side

Checks `p_to_unit_id`; spec 6.3 ties the rule to the *base* unit. The function
has no item so it cannot know which side is base. Take an optional `p_item_id`.

### 7. Deferred with reasons (not bugs)

- **Attribute definitions per category, and attributes on movements** (spec 12).
  Real gaps; they widen the schema and belong with the module framework.
- **FEFO routing.** "The system picks the batch" is an *interface* promise. The
  database offers the picker; routing callers to it is the interface stage.
- **Configurable backdating window.** Needs a `configure_organisation` function;
  trivial but no consumer yet.
- **Flagged-batch report** (finding A7). The flag and audit action exist; the
  report belongs with reports and exports.

### 8. Then the original plan resumes

Inventory core **Task 6 (transfers)**, Task 7, Task 8 adversarial pass. Note
`operation_id` was built with transfers in mind — it will tie a dispatch to its
receipt.

---

## 7. Things that will bite the next session

- **The suite takes 11–13 minutes.** Every query is a round trip to Ireland.
  Budget for it; it is slow by construction, not by inefficiency. Use
  `run_in_background`.
- **`npx supabase db push` prints Docker errors and succeeds anyway.** There is
  no Docker on this machine and that is settled. Grep them out.
- **Run everything from the repo directory.** `pg` resolves from
  `steward/node_modules`; a probe script written to `CLAUDE/` fails with
  `ERR_MODULE_NOT_FOUND`.
- **Probe scripts must live inside the repo** and be deleted after. Several were
  written this session; none remain.
- **The free tier pauses `steward-dev` after about a week idle.** Every test
  then fails with `tenant/user not found` from the pooler. It is not a
  credentials problem.
- **A whole-suite run drops connections mid-flight, repeatedly, and it is not a
  regression.** Seen on 2026-09-02 and in three of four full runs on 2026-09-08.
  The project was `ACTIVE_HEALTHY` throughout every one, so this is not the pause
  trap above, and an immediate rerun of the affected file has passed every time.

  **It hits a different file each run** — `movements`, `batches-serials`,
  `locations`, `audit`, `reconciliation-scale` — which is itself the strongest
  evidence that it is the connection and not the code. A real regression picks
  the same test every time.

  **It wears three different faces, and only one of them looks like a network
  problem:**
  - `Error: Connection terminated unexpectedly` (uncaught, names a file)
  - `Client has encountered a connection error and is not queryable`
  - **`Test timed out in 30000ms`** — the dangerous one, because it looks like a
    hang in the test itself

  That third face cost forty minutes on 2026-09-08. `rejects TRUNCATE, which a
  row-level trigger would not catch` timed out twice in a row, and TRUNCATE takes
  an ACCESS EXCLUSIVE lock, so a lock-contention theory fit it perfectly. It was
  wrong. `pg_stat_activity` showed no open transaction and no lock holder, the
  test passed alone and passed with its whole file, and it passed in the next
  full run untouched. **A plausible mechanism is not evidence that the mechanism
  is operating.**

  So: rerun the affected file before investigating, and read the rerun rather
  than assuming it. A real regression survives a rerun. If it does not survive,
  the finding is about the connection, and the time is better spent elsewhere.
- **Never pipe `npm test` through `tail`.** The pipeline's exit status becomes
  `tail`'s, so a failing suite reports success, and the failing test names scroll
  past the window and are lost. That cost a second 17-minute run this session.
  Redirect the whole output to a file and read the tail of the *file*.
- **Enum values cannot be used in the transaction that adds them** — unless the
  enum was also created there, which is why a careless probe appears to
  disprove it. Split the migration.
- **A view pins column types.** `ALTER COLUMN TYPE` on `stock_movements` fails
  while `movement_effects` selects the column; drop and recreate the view.
- **`stock_movements` is append-only by trigger.** Nothing can be stamped onto
  a row after insert. This has caught me twice.

---

## 8. The standing rules, in one place

1. A `security definer` function never takes the acting user or organisation.
2. Validate the resource before evaluating the grant.
3. Ask the database what is true, not the code what was intended.
4. A check reporting an absence must first prove it can detect a presence.
5. A waiver is only as strong as the probe behind it.
6. Structural guards over careful function bodies.
7. A guard that only ever blocks is an outage; test the permitted case too.
8. On an append-only table there is no afterwards.
9. Two reviewers agreeing is not evidence when both read the same sentence.
10. Security fixes ship alone.
11. Rationale belongs in `comment on function`, not in the body — a body is
    replaced wholesale by every migration, and the reasoning is what gets lost.

---

## 9. If you read only one thing

The single most useful fact for the next session: **this project's defects do
not live in the code, they live in the gap between what a control claims and
what it does.**

Every serious finding across both rounds was one of:
- a gate that could not fire (schema blind spot; malformed regex)
- a waiver believed rather than probed
- a permission key defined but referenced by nothing
- a comment asserting a property nothing enforced
- a test passing for a reason unrelated to its name

None were found by reading the code more carefully. All were found by **asking
the database what is true** — and the two that were nearly missed were the ones
where I reasoned from a rule's wording instead.

So: when you add a control, add the probe that proves it can fail. When you find
an exception, remove the need for it rather than arguing it. When something
passes, ask what it would take for it to fail, and check that too.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

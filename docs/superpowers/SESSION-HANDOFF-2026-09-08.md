# Steward — Session Handoff, 2026-09-08

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../LICENSE) and [AUTHORSHIP.md](../../AUTHORSHIP.md).

> **Overtaken in part, 2026-10-01.** D4 was built after this was written (2026-09-15,
> `ca16a17`): 47 migrations, 321 tests. The counts and the "D3/D4 not started" lines
> below are true as of 2026-09-08 and are left as written. Current counts live in
> `HANDOFF.md`; D3's status lives in the plan's header and §8.

**Read this first.** It supersedes `SESSION-HANDOFF-2026-08-20.md` as the current
state of play. That document is **not** obsolete — its §3–§5 (every confirmed
defect, the decisions and their reasoning, the mistakes and their cost) remain
the best record of how the inventory core came to be shaped the way it is, and
§8's standing rules are still in force. Read it second.

**Read alongside:**
- `HANDOFF.md` — project state, infrastructure, standing constraints
- `docs/superpowers/specs/2026-07-31-steward-core-inventory-design.md` — **the authority**
- `docs/superpowers/plans/2026-09-02-d2-pagination.md` — what D2 set out to do
- `docs/superpowers/plans/2026-09-08-d3-d4-movement-round-trips.md` — **the next task, planned, not started**

---

## 1. Where the project stands

| | |
|---|---|
| Stage | Inventory core Tasks 1–5, two review rounds and their remediation, **then D2 pagination** |
| Migrations | **45** — live `schema_migrations` and the folder agree, name for name |
| Test files | **26** |
| Tests | **319**, all passing |
| Suite runtime | ~16 minutes; every query is a round trip to Ireland |
| Database | `steward-dev`, `snrupoesvnotsvemlccm`, ACTIVE_HEALTHY |
| Working tree | clean |
| Pushed | **Yes, through `f07ffc6`.** Local and remote `master` identical. |

**Not built:** inventory core Task 6 (transfers), Task 7 (extended structural
gates), Task 8 (adversarial pass). Collaboration, interface and the module
framework remain untouched, as designed.

**Counts are verified, not remembered.** The migration count came from the live
`schema_migrations` compared against the folder, one for one. An earlier
revision of `HANDOFF.md` said 43 when the truth was 41; that was a miscount, not
a missing pair, and it is now recorded where it can be checked rather than
recalled.

---

## 2. What happened this session, in order

1. **Reconciled the migration count** against the live database. 43 → 41.
2. **Pushed 19 previously-unpushed commits**, on the author's instruction, after
   confirming the remote is private and re-running the secrets scan with a
   positive control. The repo had never been pushed since 2026-08-18.
3. **Planned D2**, including one decision put to the author: whether to add
   paginated functions beside the direct read, or close the direct read behind
   them. **Answer: close it.**
4. **Built D2** — four migrations, `20260907100000` through `20260907130000`.
5. **Fixed 23 existing tests** broken by the revoke, and rewrote three that were
   making the opposite kind of claim.
6. **Committed in three parts** and pushed.
7. **Planned D3 and D4**, which the investigation showed are one piece of work
   in the reverse order to the one the review assumed. Not started.

---

## 3. D2 — what shipped

Plan: `docs/superpowers/plans/2026-09-02-d2-pagination.md`.

**Four list functions**, each deriving the organisation from `current_org_id()`
and taking neither an acting user nor an organisation: `list_stock_movements`,
`list_stock_movements_by_seq`, `list_stock_holdings`, `list_audit_log`.

**Page size defaults to 50 and is refused above 200, not clamped.** Clamping
hides a client bug: the caller believes it received everything and stops paging,
so the fault surfaces later as missing data rather than immediately as an error.
Same judgement as refusing the unbounded `reconcile_holdings` form.

**Two orderings, because they are different questions.** `(occurred_at desc, id
desc)` is business time, for anything a person reads. `seq` is insertion order,
for replay, export and reconciliation. A backdated movement takes a high `seq`
and an old `occurred_at`, so neither is derivable from the other. The review
proposed only the first.

**The `id` tiebreaker is load-bearing.** `occurred_at` alone is not a total
order, and movements sharing a second are routine — a FEFO issue writes one leg
per batch in one transaction, all on the same `now()`. A page boundary inside
such a group drops or repeats rows silently, because the client receives a full
page either way.

**The direct-read door is closed**, not merely supplemented. `authenticated`'s
`SELECT` on `stock_movements`, `stock_holdings` and `audit_log` is revoked, so
pagination is the only way in rather than the polite way in. Reference tables
keep their direct grants: they are bounded by catalogue size, and free filtering
there is wanted.

**`list_audit_log` performs its own permission check, and that check IS the
control.** The `audit_log` RLS policy requiring `export_audit_log` cannot fire on
this path — a `security definer` function runs as `postgres`, and BYPASSRLS
beats FORCE ROW LEVEL SECURITY. With the direct grant gone, that policy guards
nothing anyone uses. Deleting the line in the body deletes the requirement
entirely, which is why a test fails without it.

### Three defects found in this work, before it reached a passing suite

Every one was caught by a probe or a gate. None by reading the code again.

**1. The cursor could not survive a client round trip.** It was the two sort
keys, handed back as received. `timestamptz` carries microseconds; a JavaScript
`Date` carries milliseconds; the truncated cursor excluded every remaining row
sharing that timestamp. The symptom is the dangerous part — not an error, but a
page that ends early, which the client reads as the end of the list. Fixed in
`20260907110000`: **the cursor is the id alone** and the timestamp is looked up
server-side. Rejected the alternative of documenting that clients must send full
precision — a correct instruction and a bad control, holding only while every
future caller remembers it. Safe because both tables are append-only, so a
cursor row cannot vanish mid-walk.

**2. All five functions shipped with `EXECUTE` granted to `PUBLIC`.** Postgres
does that by default for every new function — trap (a) in `HANDOFF.md` §6. Caught
by the existing gate. This came close to hollowing out the whole change: an
anonymous caller could not read `stock_movements`, but could call
`list_stock_movements`, which reads it as `postgres`. The bound would have held
and the boundary would not.

**3. Two tests passed against a database with no functions in it.** A ceiling
test matched `/limit/` against `...(p_limit => unknown) does not exist`, and an
oracle test compared two identical missing-function errors. Both now assert the
rejection is not SQLSTATE `42883`. The general form is in §7.

### Gates

`invariants.test.ts:172` was the exact complement of this change and had to be
amended in the same commit, or the suite would have failed for the wrong reason
and someone would have "fixed" the revoke. It now distinguishes unreadable **by
accident** — the failure it was written for — from unreadable **by decision**: a
table may opt out only by naming the function that replaces the direct read, and
that function must exist and be executable by `authenticated`.

Two gates added: no client role may hold `SELECT` on a function-read-only table,
and every `list_*` function must take a `p_limit`. The second carries a negative
control that creates a deliberately unbounded function and confirms the gate
flags it.

**The table list driving both read-only gates is one module-scoped constant.** It
was briefly duplicated. Adding a fourth table to one gate and not the other would
have left the second silently not covering it — the same shape as the schema
blind spot that let a cross-tenant leak through on 2026-08-20.

### The test-suite change worth understanding before editing tests

The revoke broke 23 existing tests, all reading the revoked tables from inside
`asUser`. A new helper, `asOwner`, resolves them, and the distinction it draws
matters:

| Helper | Question | Kind of claim |
|---|---|---|
| `asOwner` | is the row there? | a fact about **data** |
| `asUser` | may this caller see it? | a fact about **access** |

Most sites are the first kind — "did the holding go up" — and reading them
through a list function would test the list function twice and the effect not at
all. **`audit.test.ts`'s visibility block is the second kind** and goes through
`list_audit_log`; using `asOwner` there would have asserted the log is readable
by a role no longer permitted to read it, and passed for that reason.

### What D2 left open

**Index selection is unmeasured, and this is a real gap.** The keyset predicate
does become an `Index Cond` with no `Sort`, so the mechanism works. But which
index the planner chooses for the item-filtered query is unknown, because every
probe ran against an **empty table**, where cost estimates are degenerate and
plan choice proves nothing. `stock_movements_item_time_idx` may now be dead
weight on the hottest write table in the system, which is exactly what D5 was
about. This needs a populated measurement, the way D6 was measured over 300k
rows. **Do not assume either answer from the probes in this session.**

**`stock_ledger_snapshots`** grows without bound and still carries a direct
grant. It holds watermarks rather than events, so it grows far more slowly.
Named in `20260907120000` so it is not rediscovered.

---

## 4. The next task, already planned

`docs/superpowers/plans/2026-09-08-d3-d4-movement-round-trips.md`. **Planned, not
started.** Three findings from the investigation change the shape of it:

**D4 comes first, not second.** It is not confined to `record_movement`.
`site_timezone` is also called by `select_batches_fefo` and inside
`check_batch_expiry` — a locations self-join two levels down that D3's "five
reads of `locations`" never counted. `site_of` is also called by
`reverse_movement`. D4 changes no signature, cannot alter behaviour, and improves
four call paths.

**D4's premise holds for a stronger reason than the review gives.** The site is
the first path label not because `create_location` happens to build paths that
way, but because a table constraint forbids a site from having a parent:

```sql
constraint root_kinds_have_no_parent check (
  (kind in ('site','in_transit') and parent_id is null) or
  (kind not in ('site','in_transit') and parent_id is not null)
)
```

The table refuses to hold a counterexample, so `subpath(l.path, 0, 1)` is
provably equivalent to the `@>` subtree search rather than probably safe. The
`in_transit` root falls out correctly: it is a root, it is not a site, the join
finds nothing, and the `'UTC'` fallback stands. **That fallback was the subject
of the 2026-08-20 cross-tenant fix — it must not shift.**

**D3 costs a change to the D7 helpers.** Collapsing to one location fetch means
`resolve_required_permission` and `check_batch_expiry` take pre-fetched values
rather than looking them up. That makes them more pure, not less — no definer
lookup at all — but it rewrites signatures set three weeks ago, and **every
`comment on function` must be carried across rather than dropped**, since losing
that rationale is precisely what D7 existed to prevent.

**One claim deliberately not made.** D4's headline is "2.6 ms and 11 buffers per
call". That is not verifiable on this database as it stands, for the same reason
the D2 index question is not. The plan commits to reporting the **statement-count
reduction**, which is real and measurable without volume via
`pg_stat_statements`, and to not reporting a latency improvement that has not
been measured.

---

## 5. Everything else still open, in priority order

1. **D3 / D4** — planned above.
2. **D6** — bound `select_batches_fefo`. Measured at 2,110 ms over 300k candidate
   holdings with an external merge sort. `fetch first 200 rows` inside the
   ordered CTE, before the window runs.
3. **D8** — remove ~950 lines of grant ceremony, proven unnecessary because
   `revoke ... from public, anon` does not strip `authenticated`. Add a gate
   asserting every client-intended function IS executable by `authenticated`, so
   a forgotten grant fails loudly — that is the real risk the ceremony was
   guarding against ineffectively. **Note the interaction with D2:** the
   ceremony is unnecessary, but the `revoke ... from public` is NOT, as
   `20260907130000` demonstrates.
4. **C4** — `convert_quantity` anchors discreteness to `p_to_unit_id`; spec 6.3
   ties it to the base unit. Take an optional `p_item_id`.
5. **The index measurement D2 left open** (§3). Pairs naturally with D6, since
   both need seeded volume.
6. **Task 6 (transfers)**, then Task 7, then the Task 8 adversarial pass.
   `stock_movements.operation_id` was built with transfers in mind and will tie a
   dispatch to its receipt.

**Deferred with reasons, not bugs:** per-category item attributes and movement
attributes, FEFO routing (an interface promise, not a database one), a
configurable backdating window, the flagged-batch report.

---

## 6. Mistakes made this session, and what they cost

Recorded because the pattern is worth more than any single instance.

**1. A wrong blast-radius estimate, from a probe that could not work.** Before
revoking, I estimated impact with `grep -B2 "<the read>" | grep -c "asUser"`. It
returned 0, and I reported "~10 call sites, most run as postgres". The real
number was 23, essentially all under the affected role. A two-line window asks
about TEXT ADJACENCY; I read the answer as one about LEXICAL SCOPE. The estimate
was wrong because the measurement was wrong, and **zero was the most dangerous
possible output, because zero reads as reassurance.**

**2. Forty minutes on a plausible theory that was not operating.** The `TRUNCATE`
test timed out twice running. `TRUNCATE` takes an `ACCESS EXCLUSIVE` lock, so
lock contention fit the symptom exactly and was worth checking. It was wrong:
`pg_stat_activity` showed no open transaction and no lock holder, the test passed
alone, passed with its whole file, and passed untouched in the next full run. **A
plausible mechanism is not evidence that the mechanism is operating.**

**3. A stale read reported as fact.** Early in the session I reported the working
tree dirty with uncommitted D7 work. It was not — the status was stale, the work
had been committed. Corrected within the same session on re-checking, but it was
asserted before it was verified.

**4. `npm test` piped through `tail`.** The pipeline's exit status became
`tail`'s, so a failing suite reported success and the failing test names scrolled
past and were lost. Cost a second seventeen-minute run.

---

## 7. Traps that will bite the next session

Carried forward from 2026-08-20, plus what this session added.

- **The suite takes ~16 minutes.** Slow by construction — every query crosses to
  Ireland. Use `run_in_background`, and redirect to a file.
- **Never pipe `npm test` through `tail`** (§6.4). Redirect the whole output and
  read the tail of the *file*.
- **Whole-suite runs drop connections, repeatedly, and it is not a regression.**
  Seen in three of four full runs on 2026-09-08. It hits **a different file each
  run**, which is the strongest single signal that it is the connection and not
  the code — a real regression picks the same test every time. It wears three
  faces, and only two look like a network problem:
  `Connection terminated unexpectedly`; `Client has encountered a connection
  error and is not queryable`; and **`Test timed out in 30000ms`**, which is the
  one that misleads (§6.2). Rerun the affected file, and READ the rerun.
- **An empty table cannot answer a cost question.** `EXPLAIN` on `steward-dev`
  tells you whether a predicate CAN use an index; it tells you nothing about
  which index the planner would choose on real data. Both open measurement items
  (§3, §5.5) exist because of this.
- **A test asserting a refusal must distinguish "refused" from "absent"** (§3,
  defect 3). Assert the error identity — SQLSTATE — not the error prose, and
  exclude `42883` (undefined_function) by name. The not-found error tends to
  quote your own parameter names back at you, so the more natural the regex, the
  more likely the false pass.
- **`npx supabase db push` prints Docker errors and succeeds anyway.** No Docker
  on this machine and that is settled. Grep them out.
- **Run everything from the repo directory.** `pg` resolves from
  `steward/node_modules`.
- **The free tier pauses `steward-dev` after about a week idle.** Every test then
  fails with `tenant/user not found` from the pooler. Not a credentials problem.
- **Enum values cannot be used in the transaction that adds them** unless the
  enum was also created there. Split the migration.
- **`stock_movements` is append-only by trigger.** Nothing can be stamped onto a
  row after insert.

---

## 8. Standing rules

The eleven in `SESSION-HANDOFF-2026-08-20.md` §8 are unchanged and still in
force. This session earned three more.

12. **A value the caller hands back must be lossless in the CALLER's type
    system, not merely in the store's.** Otherwise it drifts silently, and where
    it drives a comparison the result is quietly wrong data rather than an error.
    Prefer round-tripping an identifier the store can resolve over the sensitive
    value itself — that turns a precision contract every future client must
    honour into a structural guarantee none of them can break.
13. **A test asserting a refusal must prove the subject exists.** Until it does,
    the absence error is available to satisfy any loose assertion about the
    refusal.
14. **Text proximity is not scope**, and a reassuring zero from a proximity probe
    is a statement about the window rather than about the code. Estimate blast
    radius from structure or from execution.

---

## 9. If you read only one thing

The 2026-08-20 handoff said this project's defects live in the gap between what a
control claims and what it does. This session did not contradict that; it added a
second gap worth naming.

**The first gap is between a control's claim and its behaviour.** All three
defects found in D2 were of that kind — a cursor that claimed to page and
silently truncated, a revoke that claimed to close a door while the function
beside it stood open to `PUBLIC`, two tests that claimed to assert a refusal and
would have passed against an empty database.

**The second gap is between a measurement and the question it was asked.** The
blast-radius grep, the empty-table `EXPLAIN`, the lock theory that fit perfectly
and was not operating — each produced a confident answer to a question slightly
different from the one being asked, and in every case the answer was reassuring.

So: when a check comes back clean, ask what it actually examined. When a probe
returns zero, run it once against a case it must find. And when a mechanism
explains a symptom perfectly, confirm the mechanism is present before acting on
it — a good story is not evidence.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

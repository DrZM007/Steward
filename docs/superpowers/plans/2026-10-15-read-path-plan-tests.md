# Read-path plan tests: every read, every kind of reader, in the suite

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-15** as written (the author: "Approve Q1-Q4 ... Build after the
harness results are recorded"); **built and verified 2026-10-15** (§7, with five deviations).
**Date:** 2026-10-15
**Source:** the author's question "shouldn't we add and plan for more unit tests?", after the
organisation-wide short circuit passed every test and still regressed department batch reads
(`2026-10-15-org-wide-short-circuit.md` §7).

## 1. What the suite misses, and why "unit tests" is not the answer here

The suite has 440 tests in 37 files. All but two files run against the real `steward-dev` database
inside a transaction that rolls back. That is deliberate: every serious defect in this project was
a behaviour of the real Postgres (BYPASSRLS beating FORCE RLS, nulls in UNIQUE, the planner's
choices), and a mocked or substitute database would have passed over each one. Almost all of the
logic is SQL, so there is little that a unit test in the narrow sense (no database) could reach.
That changes when the interface is built; then unit tests become the main layer for its code.

**The real gap is plan shape, by kind of reader.** Correctness by reader is well covered
(`detail-scoping.test.ts` and others). Speed is not. Today only two tests read a plan: the
tracking-mode trigger (`movements.test.ts`) and, since this morning, a department member's read of
`batches` (`visibility-cost.test.ts`). Two more check that indexes exist, not that they are used.
Everything else about how the read paths behave at volume is checked only by the axis E harness:
manual, about 15 minutes, needs the database to itself, and run after a change rather than before
it. The short circuit is the proof: its tests counted what it removed for the reader it targeted,
everything passed, it was pushed, and only the harness showed the department readers walking the
whole organisation.

## 2. The change

**One new test file, `tests/inventory/read-path-plans.test.ts`**: a small version of the axis E
harness inside the suite. It asserts the shape of each read's plan, not its time, because a shape
is stable at small volume where a time is not.

1. **One fixture per run**, built once in a `beforeAll` transaction-scoped helper and rolled back:
   an organisation with a site, about 50 departments, one busy department (about 5% of activity)
   and one quiet one (a handful of rows); seeded copies of `stock_movements`, `stock_holdings`,
   `transfers`, `batches`, `serials`, `stock_ledger_snapshots`, `batch_locations` and
   `serial_locations` (about 5,000 rows where it matters), analysed, and swapped in under the real
   names. Everything a rename leaves behind is rebuilt on the copies, as the harness does
   (Observation 131): the `movement_effects` view, the policies, the RLS flags, the client grants.
2. **Readers**: organisation-wide, site-scoped, busy department, quiet department, and a member with
   no keys.
3. **Reads**: the six visibility-filtered functions (`list_stock_holdings`,
   `list_stock_movements`, `list_stock_movements_by_seq`, `list_transfers`,
   `list_transfer_discrepancies`, `select_batches_fefo`) in the shapes the harness uses (unfiltered,
   by item, by location, a deep page, open and overdue transfers); `reconcile_holdings` for one
   location; and client reads of `batches`, `serials` and `stock_ledger_snapshots`.
4. **Assertions, per read and reader**:
   - **No walk proportional to the organisation.** Rows removed by filter in any node stay below a
     tenth of the organisation's rows in that table. This is the signature of every volume defect
     found so far (the quiet department's 46,400-row movement walk, the 37,110-row transfer walk,
     the 29,981-row batch walk). Legitimate bounded walks, such as the busy department's movement
     page, stay well under it.
   - **The visibility test is an index condition** where the read filters by a visible set (the
     batches test's assertion, generalised).
   - **Correct rows**, against an oracle query, so a plan assertion never passes over an empty
     result; the no-keys member sees nothing.
   - Nested plans are captured with auto_explain at a 0 ms threshold, which is safe here because R1
     made the helpers run once per query; a positive control asserts each read's main statement was
     captured (the harness's C6).
5. **Negative control**: inside the same transaction, the short circuit's OR is put back on the
   copied `batches` policy, and the batches assertion must fail for the quiet department.

**Shared fixture code.** The swap logic exists once, in `scripts/measure-scoped-reads.cjs`. It is
extracted into `tests/helpers/volume-fixture.ts` for the test; the harness keeps its own copy for
now (porting it is optional and separate).

**Cost.** Seeding about 5,000 rows per table and some 60 reads over the link to Ireland: an
estimated 1–3 minutes added to a 26-minute suite. Estimated, to be measured on the first run.

## 3. Two smaller changes

- **`vitest.config.ts` excludes `.claude/**`.** A session worktree inside the repository was swept
  into test discovery this morning and its tests ran against the shared database (Observation 136).
- **A standing rule**: a change made for performance runs the axis E harness before it is pushed,
  and its test-first step asserts plan shape for every kind of reader it touches (Observation 135).
  Recorded in `HANDOFF.md`'s constraints, §9.

## 4. Deliberately not in this plan

- Unit tests for the scripts' parsing helpers: the harness and the probe already fail the whole run
  on a broken control, which is a stronger check than testing their helpers alone.
- A local in-process Postgres for faster tests: it would not reproduce Supabase's roles, the pooler
  or this database's planner statistics, which is where the defects have been. Not investigated
  further.
- Timing assertions: too noisy on the free tier (runs of the same untouched call differed by more
  than twofold today).

## 5. Order and verification

Test-first does not apply in the usual way, since the reads are meant to pass today. The negative
control (§2.5) is the proof that the assertions can fail, and it must fail before anything is
committed. Then the file alone, the structural suite, the full suite, and the probe, never at the
same time.

## 6. Decisions for the author

- **Q1. The read-path plan tests** (§2), recommended.
- **Q2. Extract the swap into a shared helper** rather than copy it into the test, recommended.
- **Q3. The `vitest.config.ts` exclusion** (§3), recommended.
- **Q4. The standing rule** (§3), recommended.

## 7. Built, 2026-10-15

- **Q3** `5d62137`: `vitest.config.ts` excludes `.claude/**`; `vitest list` finds the same 37 files
  and none under `.claude/`.
- **Q4** recorded in `HANDOFF.md`'s project record, §9.
- **Q2** `tests/helpers/volume-fixture.ts`: `swapInSeededCopies` copies each table (LIKE ...
  INCLUDING ALL), hands the copies to the caller to seed, analyses them, swaps them in, and rebuilds
  from the catalogue every view reading a swapped table (and asserts each now reads the copy), the
  RLS flags, the policies and the client SELECT grants. The earlier batches plan test in
  `visibility-cost.test.ts` now uses it too.
- **Q1** `tests/inventory/read-path-plans.test.ts`: one fixture per file (an organisation of 50
  departments, 15,000 ledger rows plus 5,000 of another tenant, 5,000 batches, 3,000 transfers,
  2,000 serials, snapshots per holding), 18 reads for each of the organisation-wide, site, busy and
  quiet readers, the no-keys member, and the negative control. 6 tests, about 135 s alone.
- **Verified**: the file 6/6; the full suite 446/446 across 38 files (1,794 s, discovered without any
  command-line exclusion, none under `.claude/`); the cross-tenant probe exit 0. Every read passes
  today, for every reader, including `list_stock_movements_by_seq`, which the harness never measured.

**Deviations, each with its reason.**

1. **Nine tables, not eight**: `transfer_discrepancies` is swapped and seeded too, because
   `list_transfer_discrepancies` reads it and a plan over the shared table's few rows says nothing.
2. **The walk assertion applies to the quiet reader only.** A busy department's page legitimately
   walks about page / share rows (the harness's Lab walked 290–1,450 rows per page at 207,840), which
   at this fixture's size can exceed a tenth of the organisation and does not grow with it. The
   quiet department's rows are fewer than a page, so any walk it makes beyond them is the
   organisation's: the signature of every volume defect so far. Every reader is still checked for
   correct rows, for a captured plan, and, on client reads, for the set test as an index condition.
3. **Client reads are unordered and compared as a subset** of the visible rows (a page of them), as
   a client's read would be, so an ORDER BY cannot steer the plan the test is checking.
4. **A trap found on the first run, and fixed**: auto_explain logs a parameterised statement only
   when its unnamed portal is dropped, at the start of the next statement. The owner's oracle query
   therefore logged its own plan into the next read's capture, and its walk was reported against the
   client's read. Each read now drops the portal with a simple `select 1` before it starts capturing.
5. The negative control asserts both checks fire on the client's own statement (the walk of the
   organisation's batches and the set test no longer an index condition), not only that something
   failed.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

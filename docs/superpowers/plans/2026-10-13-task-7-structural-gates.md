# Task 7 — structural gates that prove they can fail

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved as written** 2026-10-13 (Q2: freeze the 29 uncommented functions, do not
backfill). **Done 2026-10-13**: W3 (`229db4b`), W1 and W6 (`8f18131`), W2 (`ab957d2`), W5
(`b03a205`), W4 (`4f98d09`). Its audit found three client-callable helpers reading other
organisations' rows, fixed alone in migration `20261013140000` (`e7fe719`). Results in §9. The
split of the 29 is 14 public and 15 `steward_private`, not as written in F5 below. Facts below
were read from the live catalogue on 2026-10-13, read-only.
**Date:** 2026-10-13
**Authority:** inventory core plan, Task 7 (`docs/superpowers/plans/2026-08-20-steward-inventory-core.md`);
platform design §10.4; standing rules 4 ("a check reporting an absence must first prove it can
detect a presence") and 5 ("a waiver is only as strong as the probe behind it").

---

## 1. What Task 7 asks, and how this plan reads it

The core plan: extend the gates in `tests/structural/invariants.test.ts` so they cover every
table and function from Tasks 1–6, **enumerated from the catalogue rather than by a maintained
list**, and show that none are silently excluded.

Most gates already enumerate from the catalogue, so "extend to Tasks 1–6" largely happened as
each task shipped. What remains is the second half of the requirement: **proof that nothing is
silently excluded.** A gate that asserts "nothing found" proves nothing unless it can be shown to
find something. This project's worst recorded failure was a gate with a schema blind spot that
reported success over ground it never examined (2026-08-20). So this plan reads Task 7 as:
**every gate carries its own negative control, and every maintained list becomes checked.**

## 2. The gates today

| Gate | Catalogue-driven | Proves it can fail |
|---|---|---|
| no execute for anon / public | yes | **no** |
| authenticated executes every client function (D8) | yes | yes: coverage floor and negative control |
| nothing beyond SELECT for client roles | yes | **no** |
| resource before grant (ordering) | yes | yes: positive and negative controls, **but blind to variable keys** (§3, F2) |
| SELECT granted, or routed through a list function | yes | allowlist entries checked; **no negative control** |
| no direct read of a function-read-only table | yes | **no** |
| every list function has a page ceiling | yes | yes: negative control |
| anon holds nothing on any table | yes | **no** |
| append-only tables protected against TRUNCATE | **no, a maintained list** | **no** |
| search_path pinned on definer functions | yes | **no** |
| RLS enabled and forced | yes, public only | **no** |
| every table has org_id | yes | **no** |
| timestamptz only | yes | **no** |
| scope-violation test for every definer function | yes (exact list) | the list is exact; **the cited tests are prose, unchecked** |
| no acting-user or organisation parameter | yes (exact allowlist) | yes, in effect |
| nullable unique constraints are NULLS NOT DISTINCT | yes | **no** |

**Three of sixteen gates prove they can fail.** The rest would pass just the same if their
filter matched nothing.

## 3. Findings that shape the work

- **F1. Thirteen gates carry no control** (table above).
- **F2. The ordering gate has never examined the functions that move stock.** It recognises
  only `has_permission('literal', resource)`. Every call with a variable key is invisible to
  it, and on 2026-10-13 that is exactly these five:
  `record_movement_impl` (`v_required`, twice), `reverse_movement` (`v_original`, twice),
  `dispatch_transfer`, `receive_transfer` and `cancel_transfer` (`v_key`). They appear to
  validate the resource first. **Nothing has ever checked that they do.**
- **F3. The TRUNCATE gate is a maintained list.** Four tables carry the append-only trigger
  (`audit_log`, `stock_movements`, `transfer_discrepancies`, `unit_conversions`). The list
  named one until Task 6 added two, and `unit_conversions` is still missing. Its trigger
  exists, but no gate would notice if it went.
- **F4. The scope-violation waivers are prose.** About fifty entries, each with a comment
  naming the test that covers it. Nothing checks that those tests exist or that their titles
  still match. The `site_timezone` waiver once cited a test that exercised a different case
  and hid a live cross-tenant leak.
- **F5. 29 of our definer functions have no `comment on function`** (15 in public, 14 in
  `steward_private`; Supabase's `rls_auto_enable` excluded). Standing rule 11 puts rationale
  there because function bodies are replaced wholesale. No gate enforces it, so new functions
  can join the 29.
- **F6. The table gates look at `public` only.** `steward_private` holds one table,
  `platform_owners`. It is correct today (RLS forced, no client access), but the grant and RLS
  gates would not notice a change. It has no `org_id` by design; that gate stays public-only.

## 4. The work

No migration is expected. If a gate finds a real defect, that defect gets its own failing test
and its own migration (and if it is a security defect, it ships alone, per standing rule 10).

**W1. A negative control and a coverage floor for every catalogue gate** (F1). Each gate takes
the D8 form: one query text drives the gate, its coverage floor, and its negative control, so
the control cannot drift from what it controls. Each control creates a deliberately violating
object inside the test's rolled-back transaction and asserts that the same query flags it:

| Gate | The violating object |
|---|---|
| no execute for anon / public | a new function (PUBLIC executes it by default) |
| nothing beyond SELECT | a table with INSERT granted to `authenticated` |
| SELECT or list function | an org-scoped table with no SELECT grant and no allowlist entry |
| no direct read of a function-read-only table | SELECT granted on `transfers` inside the transaction |
| anon holds nothing | SELECT granted to `anon` on a probe table |
| search_path pinned | a definer function without `set search_path` |
| RLS enabled and forced | a table with RLS explicitly disabled (Supabase's event trigger enables it on create) |
| org_id present | a table without `org_id` |
| timestamptz only | a table with a `timestamp` column |
| NULLS NOT DISTINCT | a unique constraint over a nullable column |

Coverage floors are set from today's counts (21 tables, 58 definer functions), so a filter
that silently narrows fails.

**W2. The ordering gate sees variable keys** (F2). The call pattern accepts a literal or an
identifier as the key. Its positive control gains a variable-key violation. Then the five
functions are examined for the first time. Expected outcome: they pass. If one does not, it is
a finding, fixed test-first in its own migration before this task continues.

**W3. The TRUNCATE gate from the catalogue** (F3). Any table with a row-level
`reject_mutation` trigger must also carry a statement-level TRUNCATE trigger. The maintained
list goes. Coverage floor 4; negative control: a probe table with the row trigger only.

**W4. Waivers become checked claims** (F4). The `covered` list becomes a map from each function
to what covers it, in one of three forms:
- `test`: the exact `it(...)` title and its file;
- `not-client-callable`: the title of the test that asserts no client role can call it;
- `no-entity-id`: a one-line reason, for functions that take no identifier.

The gate reads the cited files and asserts that every title exists. Its negative control is a
bogus title, which must be flagged. Any entry with no real test behind it is a finding: either
the test is written, or the waiver is argued and recorded. The exact equality against the
catalogue stays, so a new definer function still fails the gate until it is mapped.

**W5. A comment on every definer function, frozen where it stands** (F5). New definer functions
must carry a comment. The 29 current exceptions go in a frozen list that may only shrink: the
gate fails if the list contains a function that has since gained a comment, so the list cannot
go stale. Negative control: a new uncommented definer function. Backfilling the 29 comments is
**not** in this task (§7, Q2).

**W6. Grant and RLS gates span `steward_private`** (F6).

## 5. How it is verified

The gates are the tests. Each W-item lands in this order:

1. Write the strengthened gate, with its control.
2. Show that the control fires. This happens on every run, by design.
3. Show that the gate passes against the live catalogue, or record the finding.

The structural suite runs after each item, and the full suite once at the end.

## 6. Sequence and commits

One commit per W-item, in the order W3, W1, W2, W6, W5, W4. W3 and W1 are mechanical. W2 and W4
are where findings are likeliest, and W4 is the largest (about fifty map entries). Any finding
gets a commit of its own.

## 7. Decisions for the author

- **Q1. Approve.**
- **Q2. Comments on the 29 functions:** freeze now and add each comment when its function is
  next touched (recommended), or backfill all 29 in this task. Backfilling needs each
  function's rationale written accurately: roughly a day of careful reading, and a migration
  that changes no behaviour.

## 8. Out of scope

Module-system gates (platform design §10.4: there are no modules yet); pinning the list
functions to custom plans (D2 follow-up 3); the cross-tenant fuzzer, which belongs to Task 8 and
may later be promoted into a gate.

## 9. Results, 2026-10-13

### 9.1 What was built

| Commit | Item | What |
|---|---|---|
| `229db4b` | W3 | The TRUNCATE gate derived from the catalogue: any table with a row-level `reject_mutation` trigger needs a statement-level TRUNCATE trigger. Floor 4, negative control |
| `8f18131` | W1, W6 | Ten catalogue gates, each with one query text, a coverage floor and a negative control. The grant, RLS, timestamp and uniqueness gates span `steward_private` |
| `ab957d2` | W2 | The ordering gate accepts a literal or an identifier as the key, and fails a function that hands a resource to the grant with no resource check at all |
| `b03a205` | W5 | Every definer function carries a `comment on function`; the 29 without one are frozen in a list that may only shrink |
| `e7fe719` | finding | **Security fix, alone**: three movement helpers made internal (migration `20261013140000`) |
| `4f98d09` | W4 | The 46 scope-violation waivers as checked claims, and four gap tests |

Every gate's negative control fires on every run. Structural suite 56/56 (17 gates in
`invariants.test.ts`). Full suite **390/390 across 28 files** (1,236 s), run on the W4 tree
before its commit. 57 migrations, live and folder agree.

### 9.2 What the gates found

1. **A grant to PUBLIC was invisible** (W1). Three table gates read
   `information_schema.role_table_grants` filtered on `'anon'`, `'authenticated'` or `'public'`.
   That view lists direct grants only and spells PUBLIC in capitals, so a grant to PUBLIC,
   which every client role inherits, passed. They now use `has_table_privilege`.
2. **The ordering gate had never examined the functions that move stock** (W2). It recognised
   only literal keys, so `record_movement_impl`, `reverse_movement` and the four transfer
   functions were invisible to it. Separately, a function that handed a resource to the grant
   with no resource check at all passed, because positions were compared only when a check was
   found. Both closed with probes; all six stock-moving functions pass.
3. **The TRUNCATE list had never named `unit_conversions`** (W3), though its trigger existed.
4. **The waiver audit found a live cross-tenant read** (W4). `check_batch_expiry`,
   `next_serial_state` and `validate_serial_placement` had been granted to `authenticated` since
   D7 (20260820300000) on the argument that they "reveal nothing a caller could not already
   reach". They look rows up by identifier with no organisation filter, and called directly by a
   member of another organisation holding no permissions they returned a victim batch's expiry
   date, a movement's prior serial state, and whether a serial was held at a location.
   Reproduced live against random-uuid controls, fixed by revoking client execute, shipped alone
   after a full suite (386/386) as `e7fe719`.
5. **Four waivers had no test behind them**, none hiding a leak: `issue_stock_fefo` (no
   cross-organisation test of its own), `resolve_required_permission` (no foreign-answers-like-
   absent test), `is_member_of` (never called directly by any test), and `apply_holding_delta`,
   `validate_item_attributes`, `validate_page_limit` ("not granted to any client role", with
   nothing asserting it). Each now has its test, and W4's gate reads the cited titles from the
   files.

### 9.3 Deviations, each with its reason

1. **W4 has four forms, not three.** `begin_owner_elevation`, `is_member_of`,
   `is_elevated_for` and `write_audit` rest on an argument rather than a refusal, so each
   carries the argument plus the title of the test that pins the behaviour the argument relies
   on.
2. **W4 checks two claims against the catalogue**, not only that the cited titles exist:
   `notClientCallable` must match `has_function_privilege`, and `noEntityId` must match "takes no
   uuid parameter". Both checks, and the citation check, have negative controls; the claims
   check's control asserts that two deliberate lies about `record_movement` are both caught.
3. **The W4 gate went in before the gap tests**, the reverse of the staged order, so that it
   ran red first. It failed with exactly the six citations whose tests did not yet exist, while
   finding the other forty-odd titles, which also showed that the title reader works. The gap
   tests then turned it green.
4. **Two gap tests are stronger than staged.** The `issue_stock_fefo` test substitutes the
   foreign item and the foreign location separately, each against its own absent control, and
   has a positive control (the same call on the caller's own stock succeeds). With both foreign
   at once only whichever check runs first is exercised. The `resolve_required_permission` test
   captures an error as an answer, and tries a foreign location on each side alone: a foreign id
   that raised where an absent one returned a key would itself be an oracle, and the staged
   version could not see it.
5. **The `issue_stock_fefo` test sits in "issuing by FEFO"**, not "FEFO batch selection" as
   staged, because it tests issuing.
6. **The rationale inline in the old `covered` array was carried into the map as comments**
   (the D2 pagination reasoning, the `resolve_reason_code` history, `validate_page_limit`'s two
   halves). The D7 comment claiming the movement helpers reveal nothing was false and was
   replaced with what happened.
7. **F5's split was wrong**: the 29 uncommented definer functions are 14 in public and 15 in
   `steward_private`. The gate's list was right from the start.
8. **The security fix shipped in the middle of the task**, alone (standing rule 10), rather than
   as part of W4.

### 9.4 Not done, and handed to Task 8

- The 29 comments are frozen, not backfilled (Q2).
- `select_batches_fefo`'s cross-organisation test accepts `/not found|insufficient/`, and an
  "insufficient" answer for a foreign location would itself be an oracle.
- `site_timezone` returns `'UTC'` for an absent location and raises for a foreign one, an
  existence oracle on location ids that was a deliberate choice in 20260820250000.
- Whether clients should call `write_audit` at all (recorded in the map as argued).
- `fefo.test.ts` has four pre-existing TypeScript errors (`code` read off `Error`, lines
  248–307). The repo has no `tsconfig.json` and Vitest does not type-check, so they never
  surfaced; the new tests cast as the older tests in `movement-helpers.test.ts` do.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

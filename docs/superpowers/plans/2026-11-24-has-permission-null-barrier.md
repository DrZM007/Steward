# A structural barrier against `has_permission(key, NULL)`

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-11-25** (the author: "Approve as recommended", Q1–Q6); **built** (§12),
migration `20261124090000_has_permission_null_barrier.sql`, commit `1527c75`, pushed 2026-11-25.
**Date:** 2026-11-24
**Source:** the author's "next step go" (2026-11-24, Part 7), confirmed in Part 8 as this plan ("then
once restored pickup where left off and continue"). Every fact in §2 was read from the live catalogue on
2026-11-24 after `steward-dev` was restored (93 migrations, 28 MB, structural 65/65); nothing was
changed.
**Authority:** core design §7 (access control); the project record §9 ("prefer a structural guard to a
careful function body"; "removing a dangerous parameter beats validating it"; "security fixes ship
alone"); Task 8 A5 (`docs/superpowers/plans/2026-10-13-task-8-adversarial-pass.md`); the 2026-10-24
reason-code fix (`20261024100000_reason_code_scope.sql`).
**Form:** the project's plan form (design, rules, failing tests, sequence, decisions); replacing
migrations are generated from live definitions with counted edits at build time. No literal SQL here.

---

## 1. Why this, and why now

`steward_private.has_permission(p_key, p_location_id uuid DEFAULT NULL)` reads a null location as "held
at **any** scope". Callers keep reading it as "held organisation-wide". Task 8 A5 fixed nine such checks
(a department-scoped member read the whole audit log, reconciled every location, created sites, edited
the shared catalogue). On 2026-10-24 a tenth turned up: `create_reason_code` with no location let a
member who held `configure_departments` at one site create a code that applies to the whole
organisation. Each was fixed by hand at the call site. The lesson has been written down
(`steward-security-lessons`, the A5 helper's own comment) and broken since, so a better-worded
warning will not help. The fix is a barrier that makes the dangerous call fail.

The danger has three entry points, and the barrier must close all three:

1. **The default.** A one-argument call, `has_permission('k')`, silently passes null.
2. **A literal null.** `has_permission('k', null)` says the same thing explicitly.
3. **A variable that is sometimes null.** `has_permission('k', v_x.location_id)` where the column or
   parameter is nullable. This was the reason-code shape: the call looked scoped.

## 2. What exists today (read live, 2026-11-24)

- **The function.** `language sql`, `stable`, `security definer`, `search_path = ''`. It validates a
  named location first (it must exist in the caller's organisation, the 2026-08-18 fix), then matches an
  assignment that is organisation-wide, **or whose location is anything when the argument is null**, or
  that equals the location or one of its ancestors. It is **executable by `authenticated`** and sits on
  `FROZEN_UNCOMMENTED` in the comment gate (it has no rationale comment).
- **`has_permission_org_wide(key)`** (A5, `20261014100000`): organisation-wide assignments only; revoked
  from every client role.
- **The census.** 63 calls in 40 calling functions and 1 policy (`has_permission` and
  `has_permission_org_wide` together; comment text and the two helpers' own definitions excluded). Every
  one falls into one of five classes:

| Class | Where | Scope argument | Safe today because |
|---|---|---|---|
| **A. Branch on null** (11 functions) | `assign_role` (scope half), `revoke_role_assignment`, `reactivate_member`, `create_location`, `deactivate_location`, `reactivate_location`, `reconcile_holdings`, `create_reason_code`, `update_reason_code`, `set_reason_code_active`, `reactivate_serial` | a nullable variable | each checks `is null` first and sends that case to `has_permission_org_wide` |
| **B. Never null when reached** (13 functions) | `rename_location`, `set_location_private`, `receive_transfer`, `cancel_transfer`, `write_off_transfer`, `approve_request`, `decline_request`, `cancel_request`, `dispatch_transfer`, `raise_request`, `fulfil_request`, `record_movement_impl`, `reverse_movement` | a variable or parameter | a NOT NULL column (`transfers.*_location_id`, `requests.*_location_id`, `locations.id` after a found row), an earlier not-found refusal for a null parameter, or an explicit `is not null and` guard. One to verify at build: `record_movement_impl`'s backdating check takes `coalesce(from, to)`, safe only if every movement has an endpoint; after the change, a movement with neither would raise instead of passing |
| **C. Organisation-wide only** (14 functions) | `create_role`, `update_role`, `delete_role`, `list_audit_log`, `deactivate_member`, `configure_organisation`, the seven catalogue functions, `set_unit_conversion` | — | they call `has_permission_org_wide` only |
| **D. "Anywhere", on purpose** (3 call sites) | `create_batch`, `create_serial` (`'receive_stock'`, literal null); `assign_role`'s precheck (`'manage_users'`, one argument) | null | a batch or serial is an organisation-level record made on the way to a receipt; the precheck only fails fast before `assign_role`'s scope half runs |
| **E. A policy** | `audit_log_read_own_org` on `public.audit_log`: member **and** `has_permission('export_audit_log')`, one argument | default null | **dormant**: `authenticated` holds no SELECT on `audit_log`, so no client reaches the policy; reads go through `list_audit_log`, which A5 moved to organisation-wide |

  Class E is an eleventh instance of the class, missed by A5 and by the 2026-10-24 scan, which read
  function bodies only. It is not exploitable today: the table grant is the only thing stopping it. It
  would become a leak the day a grant is added, for example for an interface that reads the audit log
  directly.

- **What depends on the function:** the one policy (`pg_depend`); no view.
- **Tests that use the one-argument form:** `tests/foundation/permissions.test.ts` lines 79, 91, 104;
  `tests/foundation/locations.test.ts` lines 361, 463. They assert the "anywhere" behaviour itself.
- **A gate that repeats the misconception:** the ordering gate in `tests/structural/invariants.test.ts`
  (around line 212) says "a null second argument is an organisation-wide check" and skips such calls.
  Its pattern also requires two arguments, so it never sees a one-argument call.

## 3. Options

1. **Refuse a null scope inside `has_permission`; add an explicit "anywhere" helper.** A null location
   (from the default, a literal, or a variable) raises an error naming the two helpers to use instead.
   The three class D call sites move to a new internal `has_permission_anywhere(key)`. Class A keeps
   its null branch (already `has_permission_org_wide`). Class B is unchanged. A future entry point 3
   fails loudly at its first test, instead of granting quietly.
2. **Remove the default as well** (drop and recreate the function, which means dropping and
   recreating the dependent policy and re-granting execute). One-argument calls then fail with
   "function does not exist" instead of the explicit error. In PL/pgSQL that still happens only when
   the call runs, so it adds little over option 1's error, and it costs a drop-and-recreate of a
   function that 42 others call.
3. **A structural gate only.** Fail the build on any one-argument or literal-null call to
   `has_permission` in a live function body or policy. It catches entry points 1 and 2 statically, but
   no text check can prove a variable non-null, so entry point 3 (the reason-code shape) stays open.
4. **Return false instead of raising** on a null scope. Fails closed, but quietly: the bug looks like
   "not permitted" and gets debugged as a missing grant.

**Recommended: option 1 plus option 3's gate.** The runtime refusal covers all three entry points,
including the variable case no text check can see. The gate catches the two textual shapes at build
time, before any test has to exercise the path. Both have positive and negative controls.

## 4. The design

- **`has_permission(key, location)`** keeps its signature and its default, so nothing that calls it
  needs dropping. On a null location it raises (SQLSTATE `22004`, null value not allowed). The message
  says: name a location, or use `has_permission_org_wide` (organisation-wide) or
  `has_permission_anywhere` (held at any scope). With a location, its answer is unchanged: the
  resource check first, then organisation-wide, then the location or an ancestor. It becomes
  `plpgsql` so that it can raise. Nothing is lost: a `security definer` function is never inlined.
  It gains its rationale comment and leaves `FROZEN_UNCOMMENTED`.
- **`has_permission_anywhere(key)`**, new and internal: the old null behaviour, named for what it
  means. It takes no identifier and answers about the caller only. Revoked from client roles, unless Q3
  needs otherwise. Its comment lists its legitimate uses and says when not to use it ("never for an
  effect that reaches the whole organisation").
- **`has_permission_org_wide(key)`**: unchanged, apart from Q3.
- **The policy** `audit_log_read_own_org`: see Q3. Recommended: membership **and**
  `has_permission_org_wide('export_audit_log')`, matching `list_audit_log`.

## 5. Each caller's change

- **Class D:** `create_batch`, `create_serial`: the literal-null call becomes `has_permission_anywhere`.
  `assign_role`: the one-argument precheck becomes `has_permission_anywhere`, or is removed if Q4 says
  so. Each is regenerated from its live definition with one counted edit.
- **Class E:** the policy is recreated per Q3.
- **Classes A, B, C:** no change. Class B is where the runtime refusal earns its place: none of those
  call sites can receive a null today, and the refusal keeps it that way as they are edited.
- **Tests:** the five one-argument test calls move to `has_permission_anywhere`, because they test that
  behaviour.
- **The ordering gate:** its comment is corrected ("a null second argument is a held-anywhere check,
  refused since this migration"). Its skip stays: after the change a null scope cannot pass, so there
  is no resource to order.

## 6. Gates and the probe

- **New gate: no null-scope call** (in `invariants.test.ts`). It reads every live function body in
  `public` and `steward_private`, and every policy expression, with comments stripped. It finds each
  `has_permission(` call, splits its arguments at the top level, and fails on: one argument; a second
  argument that is a literal null, with or without a cast. `has_permission_anywhere` and
  `has_permission_org_wide` are not matched. **Positive controls** (temporary functions the gate must
  flag): a one-argument call, `null`, `null::uuid`, a call split over lines, and a policy-shaped
  expression. **Negative controls** (it must not flag): a variable scope, the two helpers, and a
  commented-out one-argument call. **Coverage:** it must examine at least the 42 functions and 1 policy
  counted in §2 (40 callers plus the two helpers), so a broken parser cannot pass on nothing examined.
- **Scope map:** `has_permission_anywhere` added as internal (or argued, per Q3). `has_permission`'s
  entry gains the null-refusal test.
- **Audit gate:** unaffected (no new writer).
- **Probe:** `has_permission` stays client-callable. Its template must include a null-scope slot that
  expects the `22004` refusal. If the helper stays internal, the probe's internal count rises from 17
  to 18.
- **Read paths:** none changes (the one policy is dormant, and no list function or view calls
  `has_permission`), so the axis E harness is not needed. Q6 lets the author ask for it anyway.

## 7. Tests, failing first

In `tests/foundation/permissions.test.ts` unless stated otherwise:

1. `has_permission(key, NULL)` raises `22004` for a member who holds the key organisation-wide, for one
   who holds it at a single department, and for one who does not hold it. Red today (it returns
   true, true, false).
2. The one-argument form raises the same way. Red today.
3. `has_permission_anywhere` gives today's null answers: true for organisation-wide, true for a single
   department, false without the key, false for another organisation's member. Red today (it does not
   exist).
4. With a location, `has_permission`'s answers are unchanged across the existing cases (the current
   location tests, which keep passing).
5. `create_batch`, `create_serial`, `assign_role` behave exactly as before for a department-scoped
   holder, an organisation-wide holder, and a non-holder (existing tests; they must still pass after
   the switch).
6. The audit-log policy (per Q3), tested as the owner granting SELECT to `authenticated` inside the
   rolled-back transaction, then reading as each kind of member: a department-scoped
   `export_audit_log` holder sees **nothing** after the change; today it sees the whole organisation's
   log (red). This turns the dormant hole into a demonstrated one before closing it.
7. The new gate's controls (§6), red against a temporary function before the migration exists.

**Negative control for the barrier itself:** with the migration applied, temporarily replace one
class-A function's null branch with a direct `has_permission(key, v_scope)` (a variant from its live
definition). The null-refusal must make that function's organisation-level test fail with `22004`,
not pass. Then restore the saved definition and compare it byte for byte (Part 7's
`sql-run.cjs save|apply|verify` method).

## 8. What does not change

No signature changes, no table changes, no grant to any client role (unless Q3), no read path.
`has_permission_org_wide`'s meaning and every class A and B function body stay as they are.

## 9. Sequence

1. Red tests (§7.1–7.3, 7.6, 7.7) and the gate with its controls.
2. One migration, timestamp after `20261115090000`: replace `has_permission`; create
   `has_permission_anywhere`; regenerate `create_batch`, `create_serial` and `assign_role` from their
   live definitions with counted edits; recreate the policy; re-revoke client execute at the end;
   comments.
3. Apply. Then the permission, location, administration, inventory-core, reason-code and transfer
   files; structural; the §7 negative control; the probe alone.
4. The full suite alone (about 42 minutes), because `has_permission` sits under almost every
   write path.
5. One commit, shipped alone (it is a security change). Docs: this plan's status, the project record
   (§7 counts, §9 constraint), the security lesson, HANDOFF. Push only on the author's word, after the
   secrets scan with a positive control.

## 10. Decisions for the author

1. **Approach**: option 1 plus the gate (recommended); option 1 alone; option 2 on top; or the gate only.
2. **Raise or return false** on a null scope: raise with `22004` (recommended), so the mistake shows
   up as an error the first time a test reaches it.
3. **The dormant audit-log policy**: (a) organisation-wide, mirroring `list_audit_log` (recommended).
   This needs `has_permission_org_wide` executable by `authenticated`, because a policy runs with the
   querying user's privileges. It takes no identifier and answers only about the caller, the same
   argument already made for `detail_org_wide`. (b) Drop the policy and leave `list_audit_log` as the
   only read path. Forced RLS with no policy then denies every client. (c) Leave it as is and rely on
   the missing table grant (not recommended: the grant becomes the only control).
4. **`assign_role`'s precheck**: keep it, switched to `has_permission_anywhere`, to preserve today's
   error for a caller with no `manage_users` at all (recommended); or remove it, since the scope half
   refuses the same callers.
5. **The helper's name**: `has_permission_anywhere` (recommended), or `has_permission_at_any_scope`.
6. **The axis E harness**: not run, because no read path changes (recommended); or run it anyway.

## 11. Out of scope

Composite tenant keys and the other A-series work (done); a review of class B's NOT NULL columns
beyond confirming them (done above, read live); changing `has_permission_org_wide`'s meaning; any
interface work. If Q3(a) is chosen, the client SELECT grant on `audit_log` stays absent: granting it is
an interface decision, and §7.6 only simulates it inside a rolled-back transaction.

## 12. Built

Migration `20261124090000_has_permission_null_barrier.sql` (2026-11-25, 94 migrations live), as §4–§5
describe: `has_permission` raises `22004` on a null scope (now `plpgsql`, signature and default kept);
`has_permission_anywhere` created, internal; `create_batch`, `create_serial` and `assign_role`'s
fail-fast regenerated from their live definitions with one counted edit each; the audit-log policy
altered to `has_permission_org_wide`, which is now executable by `authenticated`; comments on all three
helpers. `has_permission` left `FROZEN_UNCOMMENTED`; `create_batch` and `create_serial` stay on it (their
change is an inline comment, not a function comment).

**Tests**, red first (13 failing before the migration, each for the reason intended):
`tests/foundation/permissions.test.ts` (the three "anywhere" tests moved to `has_permission_anywhere`; a
new describe of five: null refused for three kinds of member, the one-argument form refused, answers with
a location unchanged, `has_permission_anywhere` against `has_permission_org_wide` for each member, the
helper kept from client roles); `tests/foundation/audit.test.ts` (the policy with a simulated client
grant: the organisation-wide holder sees the entry, the site-scoped holder sees none; red at 1 before);
`tests/foundation/locations.test.ts` (two "anywhere" calls moved); `tests/inventory/ledger-integrity.test.ts`
(the internal list swaps `has_permission_org_wide` for `has_permission_anywhere`);
`tests/structural/invariants.test.ts` (the new gate "passes no null scope to has_permission, in any
function or policy", red on `assign_role`, `create_batch`, `create_serial` and the audit policy before
the migration; the ordering gate's comment corrected; the scope map updated).

**Deviations, each with its reason:**
1. **No null-scope slot in the probe** (§6 proposed one). The probe compares a baseline, a foreign and an
   absent identifier per uuid slot; a null is none of those, and the refusal is covered by the
   permission tests. The probe gained `has_permission_org_wide` in its no-identifier list instead.
2. **The policy was altered, not dropped and recreated**: `alter policy ... using` keeps its roles and
   command and moves the dependency in `pg_depend` to `has_permission_org_wide`.
3. **The gate's positive controls include a policy on a temporary table**, so policy scanning is proved,
   not assumed, now that no real policy calls `has_permission`.

**Negative control** (§7): `create_location` with its null branch removed (a variant generated from the
live definition) made 12 of the location tests fail, each with "has_permission needs a location ...", a
loud refusal where the eleven defects granted quietly. The saved definition was re-applied and
compared byte for byte: the same.

**Verified:** the affected files (foundation, structural, batches and serials, ledger integrity, reason
codes, transfers, movements) 300/300 across 16 files; the probe, alone: 61 client-callable definer
functions (6 take no identifier), 17 internal, 142 slots pass, 0 findings; the full suite, alone:
**557/557 across 43 files** (2,467 s, 2026-11-25): the 550 of 2026-11-15 plus the five new
permission tests, the audit-policy test and the gate.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

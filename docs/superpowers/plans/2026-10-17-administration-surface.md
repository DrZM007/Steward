# The administration surface: roles, places, settings, members, and an audit gap

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-17** (the author: "Approve the administration surface plan Q1-Q10 as
recommended. Build Phase 0 first and alone, then phases 1-4 in order, test-first, one migration and
commit per phase. Do not push."); **all five phases built** (§14), all pushed (Phase 4 on 2026-11-15).
**Date:** 2026-10-17
**Source:** the author's "continue working on steward" after the collaboration stage was pushed. The
pharmacy fit-gap still waits for the stock list. Every fact in §2 was read from the live catalogue on
2026-10-17 (function bodies, triggers, grants, policies, the audit log's actions); nothing was
changed.
**Authority:** core design §6.1 (locations), §6.9 and §7 (access control, roles, no escalation,
onboarding), §6.10 (audit), §12 (per-department configuration); the fit-gap preparation
(`docs/superpowers/specs/2026-10-16-pharmacy-fit-gap-preparation.md` §2.1).
**Form:** the project's plan form (design, rules, failing tests, sequence, decisions); replacing
migrations are generated from live definitions with counted edits at build time.

---

## 1. Why this, and why now

Steward can record stock but cannot yet be administered by an organisation. There is no client
function to create or edit a role, revoke an assignment, rename, hide or deactivate a place, change
the organisation's settings, retire a reason code, or deactivate a member. Today those are owner
inserts and updates. The fit-gap preparation met this directly: its tests had to set
`locations.is_private` as the owner, because "there is no client function for either flag yet".
Configuring the pharmacy, and any interface, needs these functions first, and they carry security
rules (escalation, lock-out, audit) that belong in the database whatever the interface looks like.

Reading the live functions for this plan also found **an audit gap** (§3): `assign_role` and
`create_location` write no audit entry. A role assignment is a privilege change; it leaves no trail.

## 2. What exists today

- **Roles and assignments**: `roles` (name, `permissions` array) and `role_assignments` (user, role,
  scope location or organisation-wide) are readable by members through org-scoped policies.
  `assign_role(user, role, scope)` exists, with both halves of the escalation rule (design 7.5):
  `manage_users` at a scope covering the grant, and every key of the role held at that scope. There
  is no create, edit, delete or revoke. `manage_roles` is checked by no function.
- **Places**: `create_location` exists. Triggers already guard the rest: `locations_block_deactivation`
  refuses deactivating a place with active children (23503), stock (55000) or an open transfer
  (55000); `locations_reparent` keeps descendant paths right on a move; `locations_no_child_of_in_transit`.
  No client function renames, hides, deactivates, reactivates or moves a place.
- **Organisation settings**: `organisations.backdating_window` (default 72 hours) and
  `transfer_ageing_threshold` (default 7 days, CHECK positive); no setter (`configure_organisation`
  was deferred at Task 6).
- **Catalogue upkeep**: `create_reason_code`, `create_item_category`, `define_item_attribute`,
  `create_unit_of_measure` exist; nothing edits or retires a reason code or edits a category.
  `protect_system_reason_codes` triggers already stop system codes being updated or deleted.
- **Members**: `memberships.is_active`; nothing deactivates or reactivates a member. Every function
  derives the organisation from an **active** membership, so deactivation removes database access at
  the member's next call.
- **Audit**: of the 28 client-callable definer functions that write, two write no audit entry and
  delegate to nothing that does: `assign_role` and `create_location`. (`record_movement` and
  `issue_stock_fefo` audit through `record_movement_impl`, `reverse_movement` through
  `public.record_movement`; the two notification
  marks are unaudited by design, collaboration plan §4.2.) The audit log on `steward-dev` holds no
  `assign_role` or `create_location` entry at all.

## 3. Phase 0 — the audit gap, shipped alone

**The finding.** Design 6.10: a separate append-only log of who did what, to which record, written in
the same transaction as the change. `assign_role` grants authority and `create_location` changes the
structure that every scope hangs from; neither is recorded. An organisation administrator could grant
themselves or a colleague a role and the log would not show it. It is an accountability defect in a
security-relevant function, so under the standing rule it ships alone, in its own migration and
commit, before anything else in this plan.

**The fix.** Both functions regenerated from their live definitions with one counted edit each: a
`write_audit` call after the insert (`assign_role`: user, role, scope, the role's keys;
`create_location`: kind, parent, name).

**And a gate, so it cannot recur** (the project's rule: a trap seen twice becomes an executable gate).
In `invariants.test.ts`: every client-callable `security definer` function in `public` that is
volatile either calls `steward_private.write_audit(` or delegates to a named function that does
(`steward_private.record_movement_impl`, which `record_movement` and `issue_stock_fefo` call, and
`public.record_movement`, which `reverse_movement` calls), or is in an argued list of exceptions
(`mark_notification_read`, `mark_all_notifications_read`: reading a notice is not an act on the
organisation's records). A coverage floor, and a negative control: a volatile definer function that
inserts without auditing must be flagged.

## 4. Phase 1 — roles and assignments

| Function | Rule |
|---|---|
| `create_role(name, permissions)` returns id | `manage_roles` organisation-wide (Q2). Roles are organisation-wide objects, so the scope is the organisation. The name is bounded and unique per organisation. Creating a role grants nothing; assigning it does, under `assign_role`'s rules. |
| `update_role(role, name, permissions)` | `manage_roles` organisation-wide. **Removing** keys needs nothing more. **Adding** keys is a grant to everyone the role is assigned to, so each added key must be held by the editor organisation-wide, and if the role has any assignment the editor must also hold `manage_users` organisation-wide (Q3). |
| `delete_role(role)` | `manage_roles` organisation-wide; only a role with no assignment (the foreign key already restricts). |
| `revoke_role_assignment(assignment)` | `manage_users` at a scope covering the assignment's: organisation-wide for an organisation-wide one (Q10), the mirror of `assign_role`. Revoking one's own is allowed, subject to the lock-out guard. |

**The lock-out guard** (Q4), in each of these functions and in member deactivation (Phase 4): a
change is refused (55000) when it would take the number of active members holding `manage_users`
organisation-wide from one or more to none, and likewise for `manage_roles`. Without it, one edit or
revocation can leave an organisation that no member can administer, and only the platform owner's
break-glass could restore it. "From one or more to none", not "always at least one", because
existing organisations may hold no `manage_roles` at all today; the guard must not block every change
there.

All four audited (before and after). Cross-organisation identifiers answer as absent ones (42704).

## 5. Phase 2 — places

| Function | Rule |
|---|---|
| `rename_location(location, name)` | `manage_locations` at the place (has_permission's subtree rule). The name stays unique under its parent (the existing index). |
| `set_location_private(location, private)` | `configure_departments` at the place (Q5): design 12 lists "what discovery visibility applies" as per-department configuration. A private place leaves the availability directory at once. |
| `deactivate_location(location)` | `manage_locations` at the place (**built at the parent**, organisation-wide for a site: §14). The trigger refuses children, stock and open transfers; the function adds only the grant and the audit. The in-transit location is refused (42501), as `create_location` refuses creating one. |
| `reactivate_location(location)` | `manage_locations` at the place (**built at the parent**, as deactivation: §14); refused while its parent is inactive (55000), so an active place never sits under an inactive one. |

**Moving a place is not in this plan** (Q6). A move silently changes who can see a subtree: every
scope above the old position loses it and every scope above the new one gains it, with no assignment
changing. When it is built it should need `manage_locations` organisation-wide and write an explicit
relocation entry (design 6.1), and it needs its own plan.

## 6. Phase 3 — organisation settings and catalogue upkeep

| Function | Rule |
|---|---|
| `configure_organisation(backdating_window, transfer_ageing_threshold)` | `configure_departments` organisation-wide (Q7). Bounds as CHECKs on the columns, so they hold on every path: backdating window 0 to 30 days; ageing threshold 1 hour to 90 days. A null argument leaves that setting unchanged. |
| `update_reason_code(code, label)` | `configure_departments` at the code's place, or organisation-wide for an organisation-level code. System codes are refused by the existing trigger (**built: refused by the function**; the trigger does not cover a label or retirement, §14). |
| `set_reason_code_active(code, active)` | The same rule. A retired code stops resolving for new movements (the resolver reads `is_active`); history keeps it. |
| `update_item_category(category, name, excluded_from_availability)` | `manage_item_catalogue` organisation-wide; categories are organisation-wide. Excluding a category removes its items from the availability directory at once. |

Retiring units and editing attribute definitions are left out: nothing has asked for them.

## 7. Phase 4 — members

| Function | Rule |
|---|---|
| `deactivate_member(user)` | `manage_users` organisation-wide (Q8): deactivation removes all of a member's access, wherever their assignments are. Subject to the lock-out guard. The member's assignments stay, so reactivation restores them as they were; the audit shows both. |
| `reactivate_member(user)` | `manage_users` organisation-wide. |

**Not here**: invitations (design 7.7) and terminating a member's sessions. Both need Supabase Auth's
administrative API with the service role key, which belongs in a server function (design 5.4), not in
a database function; they are the interface stage's (Q8). Deactivation already ends database access at
the next call, because every function and policy derives the organisation from an active membership;
a still-valid token reaches nothing.

## 8. Rules common to every function

- `security definer`, `search_path = ''`, no organisation or acting-user parameter, the resource
  validated (with `org_id = v_org_id`) before any grant, `revoke ... from public, anon`, a rationale
  comment.
- Audited, with before and after values (and the new gate checks it).
- **No client keys.** Each operation is idempotent by state: renaming to the current name, hiding a
  hidden place, deactivating an inactive member and the like change nothing and succeed. The
  key-namespace and ledger-lock gates therefore do not apply; none of these functions touches the
  ledger.
- Text arguments meet C5's classes through the columns' existing constraints.

## 9. Gates and the probe

Every new function enters the scope map with a cross-organisation test; the probe gains a template
for each and every uuid parameter becomes a slot. The new audit gate (§3) covers them all from the
start. `manage_roles` becomes checked by SQL, leaving `perform_stocktake` the only unreferenced key.

## 10. Tests, failing first

New file `tests/foundation/administration.test.ts` (and the audit gate in `invariants.test.ts`).

| Phase | Test | Today |
|---|---|---|
| 0 | `assign_role` writes an audit entry naming user, role, scope and keys | fails |
| 0 | `create_location` writes an audit entry | fails |
| 0 | The audit gate flags a planted unaudited writer and passes the real catalogue | fails (two real violations) |
| 1 | `create_role` needs `manage_roles` organisation-wide; a department-scoped holder is refused | fails |
| 1 | `update_role` may remove keys freely; may add only keys the editor holds organisation-wide; adding to an assigned role also needs `manage_users` organisation-wide | fails |
| 1 | `delete_role` refuses a role that is assigned; deletes an unassigned one | fails |
| 1 | `revoke_role_assignment` needs `manage_users` covering the assignment's scope; a department admin cannot revoke an organisation-wide assignment | fails |
| 1 | The lock-out guard: revoking, editing or deleting away the last organisation-wide `manage_users` (or `manage_roles`) is refused; with a second holder it is allowed; an organisation with no `manage_roles` holder is not blocked | fails |
| 1 | Another organisation's role or assignment answers as an absent one | fails |
| 2 | Rename, privacy, deactivate and reactivate each need their key at the place, or above it | fails |
| 2 | A private place leaves the availability directory | fails |
| 2 | Deactivation is still refused for stock, children and open transfers (the trigger), and for the in-transit location | fails |
| 2 | Reactivation under an inactive parent is refused | fails |
| 2 | Another organisation's place answers as an absent one | fails |
| 3 | Settings need `configure_departments` organisation-wide; out-of-bounds values are refused by the CHECKs (also as the owner) | fails |
| 3 | A retired reason code no longer resolves for a new movement; a system code cannot be retired | fails |
| 3 | Excluding a category removes its item from the directory | fails |
| 4 | Deactivating a member needs `manage_users` organisation-wide; the deactivated member's next call is refused (42501) and their assignments survive; reactivation restores them | fails |
| 4 | Deactivating the last organisation-wide administrator is refused | fails |
| All | Every state-idempotent repeat changes nothing and succeeds; every function audits | fails |

## 11. Sequence

0. **Phase 0 alone**: tests red, migration (two regenerated functions), the gate, green, commit.
1. Phase 1, 2, 3, 4 in order, each one migration and one commit, each test-first; the gate entries and
   probe templates for each phase's functions in the same commit, so the structural suite never goes
   red for a reason that is not a defect.
2. Then the structural suite, the full suite (background) and the probe, one at a time. No axis E
   harness: no read path changes. Docs and `HANDOFF.md`. **Push only on the author's word, after the
   secrets scan with a positive control.**

Estimated size: five migrations, about 15 functions, one new test file of roughly 50 tests.

## 12. Decisions for the author

- **Q1. Approve the plan**, with Phase 0 first and alone.
- **Q2. Roles are organisation-wide objects**: creating, renaming and deleting one needs `manage_roles`
  organisation-wide. Recommended.
- **Q3. Adding keys to a role is a grant**: each added key held by the editor organisation-wide, and
  `manage_users` organisation-wide as well when the role is assigned; removing keys needs only
  `manage_roles`. Recommended.
- **Q4. The lock-out guard**, "never from one or more to none" for organisation-wide `manage_users` and
  `manage_roles`. Recommended.
- **Q5. Privacy under `configure_departments`, the rest of place upkeep under `manage_locations`.**
  Recommended. Alternative: all under `manage_locations`.
- **Q6. Moving a place deferred** to its own plan. Recommended.
- **Q7. Organisation settings under `configure_departments` organisation-wide, with bounds** (backdating
  0–30 days, ageing 1 hour–90 days). Recommended; the bounds are a judgement and easy to change.
- **Q8. Member deactivation needs `manage_users` organisation-wide; invitations and session termination
  go to the interface stage's server function.** Recommended.
- **Q9. The audit gate** with its two argued exceptions. Recommended.
- **Q10. Revocation mirrors assignment**: `manage_users` covering the assignment's scope. Recommended.

## 13. Out of scope

Invitations and session termination (server functions, interface stage); moving a place (Q6);
retiring units and editing attribute definitions; starting roles shipped with a new organisation
(design 7.1 mentions them; worth deciding with the interface, when it is clear which roles staff
need); multiple organisations per member (`current_org_id` refuses it today); the platform owner's
tooling.

## 14. Built so far

- **Phase 0** (`c56ba33`, migration `20261017090000_audit_role_and_location.sql`, shipped alone):
  `assign_role` and `create_location` regenerated from their live definitions with one counted edit
  each, a `write_audit` call after the insert; the audit gate in `invariants.test.ts` with its
  negative control. **Deviation**: the gate also accepts `insert into public.audit_log`, because
  `begin_owner_elevation` writes its entry directly by design (the owner is not a member, and
  `write_audit` derives the organisation from membership); the first red run flagged it alongside the
  two real gaps.
- **Phase 1** (migration `20261021090000_roles_and_assignments.sql`): `create_role`, `update_role`,
  `delete_role`, `revoke_role_assignment`, and the internal `org_wide_holders` and `refuse_lockout`.
  13 tests in `tests/foundation/administration.test.ts`, red first, including a committed concurrency
  test (two administrators revoking each other at once; sentinel organisation `…ad01`). **Refinement**:
  every function that can reduce an organisation's administrators takes a per-organisation advisory
  lock (`<org>:admin`) first. Without it, two administrators revoking each other at the same moment
  would each count the other still present and both commit, leaving none; the guard as planned
  counted only within one transaction. Verified: the file 15/15, structural 65/65, the probe (50
  client-callable definer functions, 17 internal, 133 slots, 0 findings).
- **Phase 2** (migration `20261024090000_places.sql`): `rename_location`, `set_location_private`,
  `deactivate_location`, `reactivate_location`, and `create_location` regenerated from its live
  definition with one counted edit. 10 tests in `tests/foundation/administration.test.ts`, red first,
  three of them committed concurrency tests (sentinel organisation `…ad02`, administrator `…ad2a`;
  fresh places each run, which accumulate). **Deviations, each with its reason:**
  1. **Deactivation and reactivation are decided at the parent**, organisation-wide for a site, not
     "at the place" (the author, 2026-10-24, on the recommendation). `create_location` decides
     creation at the parent (and a new site organisation-wide, Task 8 A5); at the place, a keeper
     scoped to a department could deactivate that department, or reactivate one a higher scope had
     deactivated. Rename and privacy stay at the place, as planned.
  2. **Every place function refuses the in-transit location** (42501), not only deactivation: it is
     system-owned and not user-manageable (spec 6.7).
  3. **Three races closed**, because deactivation became client-reachable: `create_location` reads
     the parent `for share` (the counted edit), `deactivate_location` locks the place `for update`,
     `reactivate_location` reads the parent `for share`, so a creation or reactivation beneath a
     place and its deactivation cannot both commit; and `deactivate_location` takes the
     organisation's ledger lock before any row lock, so a movement or transfer at the place either
     commits first (the trigger sees its stock or transfer) or waits and finds the place deactivated.
     Each race is tested in both orders, and each test waits until the second call is blocked on a
     lock before the first commits. **Negative control**: with each lock removed in turn (variants
     generated from the live definitions, applied, then the saved definitions restored and compared
     byte for byte), each race test failed: a child created under a deactivated place, a receipt into
     one, a reactivation that never waited.
  4. A test bug fixed on the way: audit entries written in one transaction share `now()` and have
     random ids, so their order within a test is meaningless; the assertions compare them unordered.

  Verified: the file 25/25, structural 65/65, the probe (54 client-callable definer functions, 17
  internal, 137 slots, 0 findings). The full suite waits for Phases 3 and 4 (§11).
- **Before Phase 3, a security fix shipped alone** (`64b9cf7`, migration
  `20261024100000_reason_code_scope.sql`; the author's decision, 2026-10-24): `create_reason_code`
  with no location called `has_permission('configure_departments', NULL)`, which means "held
  anywhere", so a member holding the key at one site could create a code that resolves at every
  location (reproduced live). Task 8 A5's class, missed there. A code with no location now needs the
  key organisation-wide. A scan of every `has_permission` call found no other that can take a null
  scope unchecked. One test in `tests/inventory/reason-codes.test.ts`, red on the defect itself.
- **Phase 3** (migration `20261024110000_settings_and_catalogue.sql`): `configure_organisation`,
  `update_reason_code`, `set_reason_code_active`, `update_item_category`, and the bounds as CHECKs on
  `organisations` (the ageing threshold's bound replaces its positive check, which it contains). 8
  tests in `tests/foundation/administration.test.ts`, red first. **Deviations, each with its reason:**
  1. **System reason codes are refused by the functions** (42501), not by the trigger as §6 says:
     `protect_system_reason_codes` guards only a change of system type, a demotion and a delete
     (read live). The trigger is left alone; no client reaches `reason_codes` except through these
     functions.
  2. **`update_item_category` takes nulls as "keep"**, as `update_role` does; `update_reason_code`
     and `set_reason_code_active` refuse a null (22023), each having one field.
  3. **No lock against a movement resolving a code while it is retired**: such a movement commits
     with the code as it would have a moment earlier, and no invariant forbids a movement with a
     since-retired code (argued in the migration header).

  Verified: the file 33/33, structural 65/65, the files touching settings and reason codes
  (reason codes, ledger rules, spec conformance, transfers) 79/79, the probe (58 client-callable
  definer functions, 5 take no identifier, 17 internal, 140 slots, 0 findings). The full suite waits
  for Phase 4 (§11).
- **Phase 4** (migration `20261115090000_members.sql`): `deactivate_member` and `reactivate_member`. 7
  tests in `tests/foundation/administration.test.ts`, red first, one a committed concurrency test
  (sentinel organisation `…ad03`, administrators `…ad3a` and `…ad3b`, reset each run). **Deviations,
  each with its reason:**
  1. **Reactivation is a grant** (the author, 2026-11-15, on the recommendation): it restores the
     member's assignments as they were, so the reactivator must hold every key they carry at each
     assignment's scope, as `assign_role` requires (spec 7.5). Without it, a holder of `manage_users`
     alone could restore a full administrator.
  2. **No self-deactivation** (the author, 2026-11-15): every deactivation involves a second person,
     and the audit entry and the lock-out guard both read the caller's organisation from an active
     membership.
  3. **No reactivation of a member active in another organisation** (55000, mine): `current_org_id`
     refuses a member active in two, so it would lock them out of both.
  4. **Deactivation takes the admin lock** (Phase 1's refinement): two administrators deactivating each
     other cannot both succeed. **Negative control**: with the lock removed (a variant generated from
     the live definition, then the saved definition restored and compared byte for byte), the race
     test failed: the second call never waited.

  Verified: the file 40/40, structural 65/65 (first run under vitest 4.1.12), the probe (60
  client-callable definer functions, 17 internal, 142 slots, 0 findings), and **the full suite
  550/550 across 43 files** (2,490 s, 2026-11-15, vitest 4.1.12), closing the plan's §11.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

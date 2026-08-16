# Implementation Review — Foundation Tasks 0–3

**Date:** 2026-08-07
**Reviews:** the four migrations applied to `steward-dev` and the 33 tests covering them.
**Method:** adversarial probing of the live database, not re-reading the source.

Five defects. **One critical and live.** All are in code that shipped with passing tests —
the tests passed because they did not ask these questions.

---

## Critical

### R1. `anon` can execute every `security definer` function

**Probe result.** `has_function_privilege('anon', …, 'execute')` returns **true** for
`assign_role`, `current_org_id`, `has_permission`, `is_member_of`, and `my_permissions`.

This is the exact vulnerability that critical finding C1 of the adversarial review was
written to prevent, and the migration intended to prevent it does not work.

**Why the mitigation failed.** Migration `20260806125248_security_defaults.sql` uses:

```sql
alter default privileges in schema public revoke execute on routines from public, anon;
```

`ALTER DEFAULT PRIVILEGES` applies only to objects created **by the role that set it**.
The statement was executed by whichever role `supabase db push` connects as, while the
functions in later migrations were created in a different session. The default never
applied to them. The blanket `revoke execute on all routines` in the same migration ran
before those functions existed, so it could not cover them either.

The lesson generalises: **`ALTER DEFAULT PRIVILEGES` is not a reliable guarantee across
migrations.** It looked like a structural control and behaved like a comment.

**Exploitability today is limited but real.** `assign_role` called by `anon` raises
"caller is not an active member of any organisation", because `current_org_id()` returns
null. So there is no privilege escalation path right now. But `is_member_of` and
`has_permission` are callable by an unauthenticated holder of the public anonymous key,
and any future function that fails to derive identity correctly would be fully exposed.
The design's stated invariant is violated in the shipped schema.

**Resolution.** Explicit `revoke execute on all routines … from public, anon` re-run at the
end of every migration that creates functions, plus a structural test asserting no routine
is executable by `anon` or `PUBLIC`. Belt and braces: the revoke is the control, the test
is the proof.

---

## High

### R2. Duplicate role assignments are accepted — the null-uniqueness trap, again

**Probe result.** Inserting the identical `(org_id, user_id, role_id)` twice with
`scope_location_id` null produced **two rows**.

`role_assignments` declares `unique (org_id, user_id, role_id, scope_location_id)`, and
`scope_location_id` is nullable. Postgres treats nulls as distinct, so the constraint never
fires for organisation-wide assignments — which are the common case.

This is the same defect the second review identified for stock holdings, and the same fix
applies. We learned the lesson for the table that had not been built yet, then shipped it
in the table that had. Consistency of application, not knowledge, was the failure.

**Impact:** duplicate assignments are cosmetic today but pollute `my_permissions()`
aggregation and any future per-assignment audit or revocation flow.

**Resolution:** `unique nulls not distinct (org_id, user_id, role_id, scope_location_id)`.

### R3. A location-scoped administrator can grant organisation-wide roles

**Probe result.** An administrator holding `manage_users` scoped to a **single location**
successfully called `assign_role(target, role, null)` — creating an **organisation-wide**
assignment.

Design Section 7.5 states the rule in two halves: a user cannot grant a permission they do
not hold, **and cannot grant access to a scope they do not themselves have**. Only the first
half was implemented. `assign_role` checks `has_permission('manage_users')` with a null
location, which the current logic reads as "anywhere at all" — so a departmentally scoped
administrator passes a check meant to establish organisation-wide authority.

This is a genuine privilege escalation: a Lab-scoped administrator can grant a colleague
authority over Pharmacy.

**No test covered it.** The permission tests exercise the permission half of the rule
thoroughly and the scope half not at all.

**Resolution.** `assign_role` compares the requested scope against the caller's own scope:
organisation-wide assignment requires an organisation-wide grant; a location-scoped
assignment requires either an organisation-wide grant or one at that same location. The
subtree case arrives with the location hierarchy.

### R4. Permissions pool across organisations

**Probe result.** A user holding `receive_stock` in organisation A and `manage_users` in
organisation B received `{receive_stock, manage_users}` from `my_permissions()` — a set
they hold in **neither** organisation.

Neither `my_permissions()` nor `has_permission()` filters on organisation. Both aggregate
every `role_assignment` for the user across every organisation.

**Dormant today** — one organisation exists — but this is precisely the multi-tenant
isolation failure the whole `org_id` discipline exists to prevent, and it would arrive as a
security hole rather than a bug: hold `manage_users` at one client, exercise it at another.

**Resolution.** Both functions filter on the caller's current organisation.

### R5. `current_org_id()` picks arbitrarily when a user belongs to several organisations

**Probe result.** With active memberships in two organisations, `current_org_id()` returned
one of them, selected by `limit 1` with no ordering — so the organisation a write lands in
is whatever the planner happened to return.

Every write function derives the organisation from this. Non-deterministic tenancy is worse
than a rejection.

**Resolution.** Raise an explicit exception when a user has more than one active
membership, rather than guessing. The system is one-organisation-per-user today; stage 4
introduces explicit organisation selection, and until then failing loudly is correct.

---

## Passing

- **`search_path` is pinned on every `security definer` function.** Verified directly
  against `pg_proc.proconfig`, not assumed.
- Forced RLS is enabled on all four tables.
- Cross-organisation reads are correctly blocked by policy.
- The escalation rule for *permissions* works in both directions.

---

## Assessment

Two of the five findings (R2, R4) are failures to apply lessons already written down. R2 is
the null-uniqueness trap documented in the second review and then reproduced in a table
built afterwards. R4 is the multi-tenant isolation the design's own hard constraint exists
to enforce.

R1 is the more instructive one. The migration contained a statement that *looked* like a
structural control, and the structural test that would have caught it belongs to Task 6,
which has not been written yet. Tasks 2 and 3 shipped in the gap between the control being
written and the proof being written — which is an argument for pulling structural gates
forward rather than treating them as a later task.

**Actions:** all five fixed in one migration, each with a test written first. The Task 6
structural gates are pulled forward and run from now on rather than at the end.

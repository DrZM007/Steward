# Platform Verification Findings

**Date:** 2026-08-03
**Ran against:** `steward-dev` (`snrupoesvnotsvemlccm`), Postgres 17.0.6, eu-west-1
**Purpose:** execute Task 0 of the foundation plan — prove the Postgres behaviours the
design depends on, before building on them.

Four assumptions confirmed. **One refuted**, and it changes a claim in the design.

---

## Confirmed

### Postgres 17.0.6 — `NULLS NOT DISTINCT` available

`server_version_num` is `170006`, comfortably above the 150000 floor.

### `UNIQUE NULLS NOT DISTINCT` works, and the trap it avoids is real

Both halves were tested on this database:

| Constraint | Second insert of `(1, null)` |
|---|---|
| `unique nulls not distinct (a, b)` | **rejected** — correct |
| `unique (a, b)` | **accepted** — the defect |

This confirms finding S1 of the second review empirically rather than theoretically. A
plain unique constraint on the holdings table would have silently permitted duplicate rows
for every quantity-tracked item.

### Supabase roles present

`anon`, `authenticated`, and `service_role` all exist, as every policy assumes.

### `ltree` available

Present in `pg_available_extensions`, not yet installed. Migration 0001 installs it.

---

## Refuted — this one matters

### `FORCE ROW LEVEL SECURITY` does not constrain a `BYPASSRLS` role

**What was assumed.** Second review finding S2 concluded that table owners bypass RLS
unless `FORCE ROW LEVEL SECURITY` is set, and that setting it would make RLS a genuine
second layer beneath the `security definer` functions.

**What the database actually does.** A table was created with RLS both enabled and forced,
and **no policies at all** — under which nothing should be visible. As `postgres`, the row
was still returned:

```
rows_visible_to_postgres = 1
rls_enabled              = true
rls_forced               = true
```

The reason: `postgres` on Supabase carries the `BYPASSRLS` attribute
(`rolbypassrls = true`, and it is not a superuser). **`BYPASSRLS` takes precedence over
`FORCE ROW LEVEL SECURITY`.** Forcing RLS constrains an ordinary owner; it does not
constrain a role that is exempt from RLS entirely.

**Consequence.** `security definer` functions owned by `postgres` bypass RLS completely.
The design's claim in Section 5.3 and 7.4 — that a mistake in a function is caught by RLS,
and that both must pass — **is false as written**.

### The corrected model: two doors, not two locks

The accurate description is that RLS and function checks guard *different access paths*:

| Path | Runs as | Guarded by |
|---|---|---|
| Direct table access via the Data API | `authenticated` / `anon` | RLS policies |
| `security definer` functions | `postgres` (BYPASSRLS) | The function's own permission checks |

Both paths are guarded. Neither backstops the other. RLS remains essential — it is the only
thing standing between a public anon key and the tables, and that is the larger attack
surface. But inside a function, the function's own validation is the sole gate.

**What this changes in practice:**

1. Every rule from critical finding C3 becomes load-bearing rather than defence in depth.
   Deriving the acting user from `auth.uid()`, deriving the organisation from membership,
   and validating every location and entity parameter against the caller's scope are now
   the *only* protection on that path. There is no second net.
2. Per-function scope tests are mandatory, not optional. Each function needs an explicit
   test proving a caller from one scope cannot act on another's data by passing its
   identifiers.
3. Functions must be kept few and narrow. Every `security definer` function is an
   unguarded doorway whose only lock is the code inside it.

**Rejected alternative.** True stacking is achievable by owning the functions with a
dedicated role lacking `BYPASSRLS`, so functions are subject to policy. It was rejected:
policies would need to target that role as well as `authenticated`, every function would
need explicit table grants, and the resulting arrangement fights the platform's design
while adding failure modes of its own. The cost outweighs a second net that correct
function code does not need.

`FORCE ROW LEVEL SECURITY` is still applied. It costs nothing and does constrain any future
role that is not `BYPASSRLS`.

### Seeding is unaffected

Because `postgres` bypasses RLS, the plan's test-seeding strategy works as written. The
Task 0 check that guards this passes.

---

## Actions taken

- Design document Sections 5.3 and 7.4 corrected to describe two guarded paths rather than
  two stacked layers.
- Foundation plan Task 0 updated: the `FORCE ROW LEVEL SECURITY` check now asserts the
  observed behaviour rather than the assumed behaviour, so it does not fail spuriously.
- Task 6's structural gates extended to require a scope-violation test for every
  `security definer` function that accepts an entity identifier.

## Assessment

The verification task paid for itself immediately. The refuted assumption would not have
produced a visible failure — the system would have worked correctly while carrying one
fewer safety layer than its documentation claimed, and that gap would most likely have
surfaced during a security review or after an incident.

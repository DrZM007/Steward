# D2 — Keyset pagination, and closing the direct-read door

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** plan, awaiting approval. Nothing implemented.
**Date:** 2026-09-02
**Finding:** D2 (C2, CRITICAL for scale) from the round-two review.
**Prerequisite reading:** `docs/superpowers/SESSION-HANDOFF-2026-08-20.md` §4, §6, §8.

---

## 1. What is actually true today

Established against the live database, not read from the docs.

`authenticated` holds unbounded `SELECT` on 17 tables in `public`. Each is guarded
by an RLS policy that checks org membership and nothing else, so any member of an
organisation can read that organisation's entire ledger in one request through the
Data API. There is no keyset pagination anywhere: grepping the migration set for
`p_limit`, `p_after` or a row-comparison predicate returns nothing.

One mitigation exists and is not written down anywhere: `authenticated` carries
`statement_timeout = 8s`. That bounds a slow scan. It does not bound a large
result — a few million ledger rows serialise comfortably inside eight seconds.

**A better cursor than the one D2 proposes already exists.** `stock_movements`
carries `seq bigint generated always as identity`, indexed by
`stock_movements_org_seq_idx (org_id, seq)` and uniquely by
`stock_movements_seq_idx (seq)`. It arrived with the D1 snapshot work.

It is **insertion order, not business time**. A backdated movement takes a high
`seq` and an old `occurred_at`, so the two orderings genuinely differ and both
have consumers:

| Ordering | Cursor | For |
|---|---|---|
| `(occurred_at desc, id desc)` | time + id | anything a person reads |
| `(seq)` | seq | replay, export, reconciliation — stable total order matters more than meaning |

D2's proposed ordering is right for the first and wrong for the second. Both get
built; neither is a substitute for the other.

## 2. The decision taken

**Enforce, do not offer.** Add the keyset list functions *and* revoke
`authenticated`'s direct `SELECT` on the unbounded-growth tables, so pagination
is the only way in rather than the polite way in.

The precedent is this repo's own: the unbounded `reconcile_holdings` form was
*refused* rather than discouraged, and separating the two forms by `GRANT` was
judged stronger than a flag inside one function, on the reasoning that a control
which is merely discouraged gets called anyway. Standing rule 6 says the same
thing more generally.

Nothing consumes these tables yet — there is no frontend in this repo. This is
therefore the cheap moment. After a client exists, the same change is breaking.

**Revoked:** `stock_movements`, `stock_holdings`, `audit_log`.
**Left alone:** the reference tables — `items`, `locations`, `units_of_measure`,
`unit_conversions`, `roles`, `role_assignments`, `memberships`, `organisations`,
`reason_codes`, `item_categories`, `item_attribute_definitions`, `batches`,
`serials`. These are bounded by catalogue size rather than by history, and a
client filtering them freely is the behaviour we want.

**Open question, flagged not answered:** `stock_ledger_snapshots` also grows
without bound and still carries a direct grant. It holds watermarks rather than
events so it grows far more slowly. Recommend leaving it until it has a consumer,
rather than widening this change.

## 3. Design

### 3.1 Signatures

All in `public`, all `security definer`, `stable`, `set search_path = ''`, all
deriving the organisation from `steward_private.current_org_id()`. **None takes
an organisation or an acting user** — standing rule 1.

```
public.list_stock_movements(
  p_item_id            uuid        default null,
  p_location_id        uuid        default null,
  p_after_occurred_at  timestamptz default null,
  p_after_id           uuid        default null,
  p_limit              int         default 50
)

public.list_stock_movements_by_seq(
  p_after_seq bigint default null,
  p_limit     int    default 50
)

public.list_stock_holdings(
  p_item_id     uuid default null,
  p_location_id uuid default null,
  p_after_id    uuid default null,
  p_limit       int  default 50
)

public.list_audit_log(
  p_after_occurred_at  timestamptz default null,
  p_after_id           uuid        default null,
  p_limit              int         default 50
)
```

### 3.2 The keyset predicate

Row comparison, which is what makes the index usable as a single range scan:

```sql
order by m.occurred_at desc, m.id desc
...
and (p_after_id is null or (m.occurred_at, m.id) < (p_after_occurred_at, p_after_id))
```

Requires the index direction to match the scan, so
`stock_movements_item_time_idx (org_id, item_id, occurred_at desc)` is replaced by
`(org_id, item_id, occurred_at desc, id desc)`. The `id` tiebreaker is what makes
the order total; without it a page boundary landing inside a group of rows sharing
an `occurred_at` silently drops or repeats rows.

### 3.3 The page ceiling

`p_limit` defaults to 50 and is **refused above 200**, not silently clamped.

A client asking for ten thousand rows has a bug, and clamping hides it — the
caller believes it received everything and stops paging. This is the same
judgement as refusing the unbounded reconciliation form.

### 3.4 Filter arguments, and the oracle trap

`p_item_id` and `p_location_id` are entity identifiers, so they are validated
against the caller's organisation **before** any grant is evaluated — standing
rule 2, and the failure that has now been made four times.

The subtler half: **a foreign identifier and a nonexistent identifier must be
indistinguishable.** Raising "not found" for one and returning an empty page for
the other is an existence oracle over another tenant's catalogue, which is
precisely how `resolve_reason_code` leaked a department's vocabulary. Both cases
raise the identical error, and a test asserts the two messages are equal rather
than merely that each is an error.

### 3.5 `list_audit_log` must re-implement its own permission check

The `audit_log` RLS policy requires `export_audit_log`. A `security definer`
function runs as `postgres`, which carries `BYPASSRLS`, so **the policy will not
run for it** — the two-doors model in HANDOFF §6. Once the direct grant is
revoked, that policy protects nothing that anyone uses, and the permission check
has to live in the function body or it does not exist at all.

This is exactly the "control that cannot execute" shape, and it would be
invisible in review, so it gets a test that fails without the check.

## 4. What this breaks on purpose

**The structural gate at `tests/structural/invariants.test.ts:172` —
"grants authenticated SELECT on every org-scoped table" — will fail.** It asserts
the complement of what this change does.

It must be amended in the same commit, or the suite goes red for a reason
unrelated to the work. Amended form: every org-scoped table either grants
`authenticated` SELECT, **or** appears in a `FUNCTION_READ_ONLY` allowlist that
names its list function — and for each such table the gate asserts the named
function exists, is executable by `authenticated`, and takes a `p_limit`
argument. An entry that names a function which does not exist fails.

That keeps the original gate's value (a table unreadable by accident is still
caught) while permitting a table unreadable by decision.

## 5. New gates

1. **Every `list_*` function enforces the ceiling.** Call each with
   `p_limit => 10000` and expect refusal. Carries a positive and a negative
   control per standing rule 4 — the gate must flag a deliberately unbounded
   function and spare a correct one, every run.
2. **No client role holds SELECT on a function-read-only table.** The complement
   of the amended gate, so a future migration cannot quietly re-grant it.

## 6. Tests — `tests/inventory/pagination.test.ts`

The one that matters most is the first; the rest are boundary conditions.

- **Pages through a known set with no gap and no duplicate.** Insert a known
  number of movements, page at size 3, accumulate, assert the result equals the
  full set in the expected order. This is the actual correctness claim.
- **Ties on `occurred_at` do not break the boundary.** Several movements sharing
  a timestamp, page boundary placed inside the group.
- **A row inserted after page one does not shift page two.** Keyset's whole
  advantage over `OFFSET`, and worth proving rather than assuming.
- **Refuses `p_limit` above the ceiling; applies the default when omitted.**
- **Foreign and nonexistent `p_item_id` raise the identical error** (§3.4).
- **A caller in no organisation is refused.**
- **`list_audit_log` refuses without `export_audit_log` and permits with it.**
- **Direct `select from public.stock_movements` as `authenticated` is now
  refused** — the door is shut, asked of the database rather than assumed.

**Existing tests to review:** ~10 call sites read these three tables directly.
Most run as `postgres` under `withRollback` and are unaffected by a grant change.
A few in `tests/foundation/audit.test.ts` run inside `asUser` and will need
rewriting against the new function. Sized, not yet done.

## 7. Sequence

Per the repo's rule — failing test first, confirm it fails, then the migration.

1. Write `pagination.test.ts`. Run it. **Confirm it fails**, and fails for the
   stated reason rather than a typo.
2. Migration A — the index change and the four functions, with grants to
   `authenticated` and rationale in `comment on function` (standing rule 11).
3. Migration B — the revokes. **Separate migration**: it is the security-relevant
   half and standing rule 10 says security fixes ship alone. Also separately
   revertable if a consumer turns out to exist.
4. Amend gate 172, add the two new gates.
5. Fix the affected existing tests.
6. `npx supabase db push --db-url "$STEWARD_DB_URL"` (expect Docker noise, grep it out).
7. Full suite, output redirected to a file — **not piped through `tail`**.
8. Commit in two: functions, then revokes plus gates.

## 8. Risks

- **A consumer of the direct grant exists that I have not found.** Searched the
  repo; there is no frontend and no client library in it. Low, and mitigated by
  migration B being separately revertable.
- **Trigger and definer paths are unaffected** — internal reads run as the
  function owner, not as `authenticated`. Worth asserting rather than believing:
  the full suite passing is that assertion, since `record_movement` reads all
  three tables on every call.
- **`(occurred_at, id) < (...)` on a mixed-direction index.** If the planner
  declines the index the whole exercise is decorative. `explain (analyze,
  buffers)` on the paging query, checked for an index scan rather than a sort,
  before this is called done.

## 9. Out of scope

Deliberately not in this change: pagination over the reference tables (bounded by
catalogue size; add when a screen wants it), `stock_ledger_snapshots` (§2), a
total-count or "has more" affordance (a count defeats the point of keyset paging;
the client infers more-to-come from a full page), and cursor opacity — cursors
here are ordinary column values, not encoded tokens, which is fine while the
values are already visible in the rows returned.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

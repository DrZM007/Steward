# D3 and D4 — round trips and subtree lookups in the movement path

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** plan, awaiting approval. Nothing implemented.
**Date:** 2026-09-08
**Findings:** D3 (R1) and D4 (R2) from the round-two review.
**Prerequisite reading:** `SESSION-HANDOFF-2026-08-20.md` §6, and §0 on the D7 helpers.

---

## 1. The reason these are one plan, and the order is the other way round

The review lists D3 (collapse round trips in `record_movement`) and D4 (`site_of`
and `site_timezone` use a subtree search where equality suffices) as separate
items. They live in the same two functions, and one of them turns out to be far
cheaper and wider-reaching than the review implies.

**D4 is not confined to `record_movement`.** Asking the database which functions
call these:

| Caller | `site_of` | `site_timezone` |
|---|---|---|
| `record_movement_impl` (via `resolve_required_permission`) | ✓ ×2 | |
| `check_batch_expiry` | | ✓ |
| `public.reverse_movement` | ✓ | |
| `public.select_batches_fefo` | | ✓ |

So `site_timezone` is called on the FEFO path and inside the expiry check — a
location read the review's "five reads of `locations`" did not count, because it
is two levels down. D4 improves every one of these call paths, changes no
signature, and cannot alter behaviour. **D4 first, then D3.**

## 2. D4 — the equality rewrite, and why it is provably safe

Both functions currently find the site with a GiST subtree containment join:

```sql
from public.locations s
join public.locations l on l.id = p_location_id
where s.path operator(public.@>) l.path
  and s.kind = 'site'
```

The review asserts the site is `subpath(l.path, 0, 1)` — the first label — so
this could be an equality probe. That assertion is correct, and it is worth
recording WHY, because it rests on a constraint rather than on a convention:

```sql
constraint root_kinds_have_no_parent check (
  (kind in ('site','in_transit') and parent_id is null) or
  (kind not in ('site','in_transit') and parent_id is not null)
)
```

A site can never have a parent, so a site is always a path root, so a site
ancestor is always the first label. Nothing relies on how `create_location`
happens to build paths today; the table refuses to hold a counterexample.

**The `in_transit` case survives unchanged, and it is the case to watch.**
`in_transit` is also a root, and the same constraint forces its timezone null.
Its first label is itself, which is not a site, so the join finds nothing and
`site_timezone` returns its `'UTC'` fallback — exactly as the subtree search
does today. That fallback's narrowed meaning was the subject of the 2026-08-20
cross-tenant fix, so it must not shift, and this rewrite does not touch it.

**Rewrite:**

```sql
from public.locations l
join public.locations s
  on s.path = public.subpath(l.path, 0, 1)
 and s.org_id = v_org_id
 and s.kind = 'site'
where l.id = p_location_id
  and l.org_id = v_org_id
```

Both organisation predicates stay bound to the CALLER's derived organisation
rather than to each other — the shape the 2026-08-20 fix established, and the
one a rewrite is most likely to quietly undo.

Measured claim to verify, not to assume: the review reports 2.6 ms and 11
buffers per call. That was measured on populated data; §5 says what I can and
cannot verify here.

## 3. D3 — collapsing the location and batch reads

`record_movement_impl` currently touches `locations` through five separate
paths:

1. source existence and organisation check
2. destination existence and organisation check
3. destination `kind` (the in-transit rule)
4. `site_of(from)` and `site_of(to)`, inside `resolve_required_permission`
5. `site_timezone(...)`, inside `check_batch_expiry`

and `batches` twice: an existence check, then again inside `check_batch_expiry`.

**One fetch replaces all five location reads:**

```sql
select l.id, l.kind, l.path,
       s.id       as site_id,
       s.timezone as site_timezone
from public.locations l
left join public.locations s
  on s.path = public.subpath(l.path, 0, 1)
 and s.org_id = v_org_id
 and s.kind = 'site'
where l.id = any(array[p_from_location_id, p_to_location_id])
  and l.org_id = v_org_id
```

A `left join`, so an `in_transit` location returns a row with a null site and
the caller applies the same `'UTC'` fallback. Absent or foreign ids simply do
not come back, and the existing "source/destination not found in this
organisation" errors are raised from the missing rows — same messages, same
codes, same order.

**The helpers keep their purity and lose their lookups.** `resolve_required_permission`
and `check_batch_expiry` take the already-fetched site ids, kind and timezone
instead of looking them up. That makes them *more* pure than D7 left them — no
`security definer` lookup at all — and each stays independently testable, which
was the point of extracting them. `site_of` and `site_timezone` remain for the
other callers in §1 and are not deleted.

**This changes helper signatures that D7 established three weeks ago.** That is
the part to weigh: D7's rationale lives in `comment on function`, and those
comments must be carried across and re-stated, not dropped, since losing them
is the exact failure D7 was written to prevent.

## 4. What must not change

- Error messages, SQLSTATEs, and the ORDER in which checks fire. Resource before
  grant is enforced by a structural gate, and reordering to save a read would
  trip it — correctly.
- The single-transaction guarantee. Every helper stays inlinable and raises
  identically.
- The `'UTC'` fallback's narrowed meaning (§2).
- Behaviour, entirely. **All 319 tests must pass untouched.** If an existing
  test changes result, that is a regression, not an update — the same standard
  D7 was held to.

## 5. Verification, and what I cannot honestly claim here

- **Correctness:** the existing suite, unchanged. This is a pure refactor.
- **A direct test that the collapsed fetch and the old path agree** on site,
  timezone and kind for all four location shapes: site, department under a site,
  `in_transit` root, and a foreign location.
- **Round-trip count:** measurable without volume, by counting statements
  against `pg_stat_statements` before and after a single `record_movement`.
  This is the honest measure for D3 and it does not need populated data.
- **D4's 2.6 ms / 11 buffers:** NOT verifiable on this database as it stands.
  The dev tables are effectively empty, and the D2 work established that plan
  choice and timings there are degenerate. I will report the statement-count
  reduction, which is real and measurable, and will NOT claim a latency
  improvement I have not measured. If a latency number is wanted, it needs
  seeded volume, the way D6 was measured over 300k rows — the same open item D2
  left behind for index selection.

## 6. Sequence

1. D4 alone: rewrite both functions, run the full suite, confirm 319 unchanged.
   Commit.
2. Capture the `pg_stat_statements` baseline for one `record_movement`.
3. D3: the single location fetch, the single batch fetch, helper signatures,
   carrying every `comment on function` across.
4. Full suite. Re-measure statement count. Commit with the before/after.

Two commits, because D4 stands alone and is worth being separately revertable.

## 7. Out of scope

The remaining review items — D6 (bound `select_batches_fefo`), D8 (grant
ceremony removal), C4 (`convert_quantity` discreteness anchor) — and the index
measurement D2 left open. None is blocked by this work.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

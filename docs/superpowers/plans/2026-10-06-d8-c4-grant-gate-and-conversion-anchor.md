# D8 and C4 — the client-grant gate, and the discreteness anchor

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **done** 2026-10-06. Approved as written; the D8 deletion skipped by the author's
decision. Gate `41835f8`; C4 migration `20261006090000`. Full suite 344/344 across 27 files.
**Date:** 2026-10-06
**Findings:** D8 (F7) and C4 (W1), the last two conformance items from the round-two review
(`docs/superpowers/plans/2026-08-20-review-round-two-remediation.md`).

---

## 1. D8 — what the finding asks, and the half I recommend not doing

The review's D8 has two halves:

1. **Delete about 950 lines of grant ceremony.** Most migrations re-grant execute on every
   existing function to `authenticated` after the blanket `revoke ... from public, anon`. That
   re-grant is unnecessary, because the revoke never stripped `authenticated`. Measured
   2026-10-06: 576 grant and revoke statements across the migrations, with their
   continuation lines making up the 950.
2. **Add a gate** asserting every client-intended function is executable by `authenticated`,
   so a forgotten grant fails the build. That is the risk the ceremony was guarding against,
   ineffectively.

**Recommendation: do the gate, do not do the deletion.** The reasons:

- **The deletion edits migrations that have already run.** `steward-prod` will one day be
  built by replaying these files, so editing them changes what production becomes, not what
  development is.
- **It cannot be verified here.** Proving the edited history still produces the same grants
  needs a fresh database to replay into. There is no Docker on this machine, and no free
  Supabase project slot until the Pro upgrade. The review's argument that the deletion is a
  no-op is probably right, but "probably right by reasoning, untestable" is exactly the
  careful-body-over-structural-guard trade this project has learned not to make (standing
  rule: prefer a structural guard to a careful function body).
- **It has no runtime benefit.** The database is identical either way; only the files get
  shorter.
- **The cheaper version of the benefit is a rule going forward:** each new migration grants
  only what it creates, and always restates `revoke ... from public, anon` (which D2 showed is
  NOT optional). The gate below makes forgetting the grant fail loudly.
- **The right moment for the deletion is the Pro upgrade.** Once a second project exists, the
  migrations can be squashed into a verified baseline and replayed into it, with the gates as
  the proof. That removes the ceremony and much else besides, and it can be tested.

## 2. D8 — the gate

New test in `tests/structural/invariants.test.ts`:

**"grants authenticated execute on every client function"**

- *Client function* means every function in schema `public` that is not owned by an extension
  (`pg_depend.deptype = 'e'`, which excludes ltree's and pgcrypto's), and does not return
  `trigger` or `event_trigger`. That excludes `rls_auto_enable()`, Supabase's automatic-RLS
  event trigger, which no client calls.
- It asserts `has_function_privilege('authenticated', oid, 'execute')` for each. **Today all
  23 pass** (checked live 2026-10-06). The gate is a guard for the future, not a fix.
- **Negative control, inside the rolled-back transaction:** create a throwaway `public`
  function, revoke execute from `public, anon, authenticated`, and assert the gate's own query
  returns it. A gate that cannot fail proves nothing (standing rule 13's sibling).
- **Positive coverage check:** assert the gate examined at least 20 functions, so a broken
  filter that matches nothing cannot pass vacuously. This is the schema-blind-spot lesson from
  2026-08-20.
- It does not touch `steward_private`. The 18 helpers `authenticated` may execute there were
  argued one by one in the 2026-08-20 review, and that schema is not exposed by the Data API.
  The gate does not re-litigate them.

The gate and the existing "neither anon nor public" gate together pin both sides: clients can
reach what they should, and nothing anonymous can reach anything.

## 3. C4 — the discreteness anchor

**Spec 6.3:** "An item whose base unit is a discrete count rejects any conversion producing a
non-integer result." The rule belongs to the **item's base unit**, because every stored
quantity is in the base unit.

**Today** `convert_quantity(from, to, qty, as_of)` checks whether the *target* unit is discrete.
Units and conversions are organisation-level, not item-level, so the function cannot know which
side is any item's base. That makes it wrong in two directions:

- **It over-refuses display conversions.** Showing 6 vials (base, discrete) as boxes of 12
  gives 0.5 boxes. If "box" is marked discrete, today's check refuses it, although 0.5 boxes is
  a correct display value and nothing stored is non-integer.
- **It is right only by coincidence** on entry conversions: those happen to target the base
  unit, so checking the target and checking the base agree.

**Fix: an optional `p_item_id`, appended last** so every existing positional call keeps
working:

- When `p_item_id` is supplied, the item must belong to the caller's organisation, or the call
  raises `42704`. That is the resource check, and it runs before anything else touches the item.
  The discreteness rule then applies **only when the target unit is that item's base unit and
  that base unit is discrete**. Display conversions out of the base are never refused for being
  fractional.
- When it is absent, behaviour is unchanged (target-unit check). The limitation goes in
  `comment on function` rather than being pretended away, as the review asked.
- Implementation: `drop function public.convert_quantity(uuid, uuid, numeric, timestamptz)` then
  `create function ... (…, p_item_id uuid default null)`. A drop is needed rather than
  `create or replace`: a second overload with a defaulted parameter would make every existing
  3- or 4-argument call ambiguous (`function is not unique`). No SQL function calls
  `convert_quantity` (checked live), so the drop breaks nothing in the database. Grants are
  restated: `revoke ... from public, anon` and `grant ... to authenticated`. The function gets
  its first `comment on function`.

**Tests first, in `tests/inventory/units-of-measure.test.ts`:**

| Test | Against today | After |
|---|---|---|
| with item: 6 vials to boxes of 12 (box marked discrete) gives 0.5 | fails (42883, the 5-argument form does not exist) | passes |
| with item: entry of 0.25 box into a discrete base where the factor gives 2.5 vials is refused, 22023 | fails (42883) | passes; the assertion excludes 42883 |
| with item: non-discrete base (ml), 0.0005 L gives 0.5 ml | fails (42883) | passes |
| with a foreign item: refused, 42704, not 42883 | fails | passes |
| without item: today's behaviour unchanged | passes | passes |

All existing callers in `integrity`, `reason-codes`, `spec-conformance`, `units-of-measure` and
`invariants` must pass untouched.

## 4. What must not change

The resource-before-grant order; every existing error message and SQLSTATE in
`convert_quantity`; the explicit rounding to scale 6; versioned factors resolved by `p_as_of`;
`search_path = ''`; and no `anon` or `public` execute on anything.

## 5. Sequence

1. Gate test with its negative control (D8). It should pass at once, with the control proving
   it can fail. Commit on its own.
2. C4 tests, run to confirm they fail for the stated reasons.
3. C4 migration, `20261006090000_c4_conversion_anchored_to_item_base.sql`, then `db push`.
4. Units, integrity and structural files, then the full suite, as three foreground chunks
   (structural + foundation, inventory first half, inventory second half).
5. Commit; update HANDOFF.md (a short dated entry), the round-two plan's D8/C4 status, and
   memory.

## 6. Out of scope

The D8 deletion (§1), the D2 index-selection measurement, Task 6 (transfers). And the
database cleanup the author owes, `VACUUM FULL public.batches, public.stock_holdings`, which
this work neither needs nor makes worse.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

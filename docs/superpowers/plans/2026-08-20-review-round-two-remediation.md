# Steward — Review Round Two Remediation Plan

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-08-20
**Status:** Phases A, B, E, D1, D5 and C **implemented**. See "Implementation
record" at the end for what shipped, what each phase cost, and the three
mistakes made while fixing the mistakes.
**Origin:** the four-axis review of `57958bf..HEAD` (Standards, Spec, Security, Performance
and Architecture), run over the seven commits that fixed the *first* review.

---

## 0. The uncomfortable summary

Twenty-three findings. **Seven confirmed by reproduction against the live database**, and
**five of those seven were introduced by the remediation itself** — the work that was
supposed to close the first review's gaps opened new ones.

That pattern is the most important output of this review, and it shapes the plan below:
every fix here ships with a *structural* guard (a constraint, an index, a gate) rather than
another careful function body, because careful function bodies are precisely what has been
failing.

### Confirmed by my own reproduction

| # | Finding | Reproduction | Introduced by |
|---|---|---|---|
| **F1** | `site_of` / `site_timezone` leak across tenants | Attacker in **no organisation** read `Asia/Tokyo` from a victim's site and converted a child location id into the parent site id | Phase 1 (this remediation) |
| **F2** | `operation_id` poisoning | `issue_stock_fefo` asked for 50 units, returned success, moved nothing (holdings 101 → 101) | Phase 4 (this remediation) |
| **F3** | A serial can exist in two locations | One serial, two sites, qty 1 each | Phase 3 (this remediation) |
| **F4** | `reverse_movement` is a universal undo | User with **only** `adjust_stock` could not create a receipt, but *could reverse one* | Task 5 (pre-existing) |
| **F5** | `update_item` checks permission before resource | Foreign category returns "not permitted", not "not found" | Phase 6 (this remediation) |
| **F6** | Per-department reason codes are impossible | `unique (org_id, code)` rejects the second department's identically-named code | Phase 1 (this remediation) |
| **F7** | Repeated grant blocks are **not** required | `revoke ... from public, anon` does not strip `authenticated`; re-granting unchanged functions is a no-op | Pre-existing belief, asserted in commit messages |

### The two failures behind the failures

**A false waiver defeated a working gate.** F1 was not missed — it was *examined and
waived*. The gate demands a written argument for every exception; I wrote one claiming a
foreign location "yields the 'UTC' fallback". It yields the victim's real timezone. A gate
whose exemptions are justified by unverified prose is weaker than one with no exemptions,
because the prose creates the appearance of scrutiny. **Every existing waiver in
`invariants.test.ts` must now be re-verified empirically, not re-read.**

**Consensus substituted for evidence.** On F7, I concluded the grant blocks were forced by
the documented revoke rule; the Standards agent independently agreed. Both of us reasoned
from the rule's wording. One `has_function_privilege` call settled it in seconds. Two
reviewers agreeing is not evidence when both read the same sentence.

---

## Phase A — Security (do first, and alone)

Ships as its own migration and its own commit, reviewed in isolation. **Rationale:** the
first review's confirmed breach fix is currently one file among fourteen in a 6,534-line
diff, which is exactly how a security fix gets rubber-stamped. Not repeating that.

### A1. `site_of` and `site_timezone` — close the cross-tenant leak (F1, HIGH)

**Current:**
```sql
where s.path operator(public.@>) l.path
  and s.kind = 'site'
  and s.org_id = l.org_id      -- tautology: the location's org against itself
```
No `current_org_id()`, no membership check, granted to `authenticated`.

**Fix:** derive the caller's organisation inside each function and require the location to
belong to it.

```sql
create or replace function steward_private.site_timezone(p_location_id uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_org_id uuid; v_tz text;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;
  select s.timezone into v_tz
  from public.locations s
  join public.locations l on l.id = p_location_id
  where s.path operator(public.@>) l.path
    and s.kind = 'site'
    and l.org_id = v_org_id        -- the CALLER's org, not the row's own
    and s.org_id = v_org_id;
  return coalesce(v_tz, 'UTC');
end; $$;
```
`site_of` takes the identical shape, returning `uuid`.

**Blast radius, checked:** the only in-tree callers are `record_movement` (which has already
validated both locations against `v_org_id` before calling) and `select_batches_fefo` (same).
Neither breaks. There is no path where a legitimate caller needs the timezone of a location
outside their own organisation.

**On keeping the `UTC` fallback:** retained, but its meaning narrows to "a location in *your*
organisation with no site ancestor", which is only the `in_transit` root. A foreign location
now raises rather than falling back, because silently returning `UTC` for someone else's
location would be the same leak with a quieter voice.

### A2. Correct the false waiver, and re-verify every other one

`tests/structural/invariants.test.ts` lines ~283–300. The `site_timezone` waiver text is
factually wrong and must be replaced with the truth *and* the reason it was wrong:

> `site_timezone` / `site_of` — previously waived here on the claim that a foreign location
> yields the `UTC` fallback. **That claim was false**: a caller in no organisation at all
> retrieved a victim tenant's real timezone and pivoted a child location id to its parent
> site id. Fixed in `2026082025xxxx`; both now derive the organisation from `auth.uid()`.
> A waiver is only as good as the probe behind it — this one had none.

**Then re-verify the remaining waivers by probe, not by reading**: `apply_holding_delta`,
`begin_owner_elevation`, `is_member_of`, `is_elevated_for`, `has_permission`, `write_audit`,
`validate_item_attributes`, `define_item_attribute`. Each gets a *test*, or its name comes
out of `covered`. This closes Standards finding 8 (the gate currently reports success over
functions covered only by a comment).

**New tests:** cross-org rejection for `site_of` and `site_timezone`, including the
no-organisation caller, which is the case that actually landed.

### A3. `reverse_movement` — stop `adjust_stock` being a universal undo (F4, MEDIUM)

**Confirmed:** a user with only `adjust_stock` cannot create a receipt but can reverse one,
so stock is removable by someone denied `receive_stock`.

**Fix:** a reversal requires `adjust_stock` **and** the permission the original movement
required. `resolve_required_permission` (extracted in Phase D) is called twice: once for
`'reversal'`, once for `v_m.movement_type`, and both must hold at both locations.

**Deliberately not doing:** dropping the `adjust_stock` requirement so that "whoever may do
X may undo X". Rejected — reversal after the fact is a stronger action than the original,
because it rewrites what the record says happened. Requiring both is the honest reading of
spec 6.6's "corrections reverse, never erase".

---

## Phase B — Integrity (structural, not procedural)

### B1. One serial, one location (F3)

**Current:** `record_movement`'s presence check is guarded by
`if p_from_location_id is not null`, so a *receipt* — which has no source — never reaches it.
`stock_holdings`' uniqueness is on `(location_id, item_id, batch_id, serial_id)`, which
permits the same serial at two locations because the tuples differ.

**Fix — structural first, procedural second.** Both, because the constraint is the
guarantee and the check is the good error message.

```sql
-- The guarantee. Spec 6.4: "At any moment a serial exists in exactly one
-- location in exactly one state." Nothing enforced the "one location" half.
create unique index stock_holdings_one_location_per_serial
  on public.stock_holdings (serial_id) where serial_id is not null;
```

```sql
-- The legible error, in record_movement, now unguarded by direction:
if p_serial_id is not null then
  if p_from_location_id is not null and not exists (
    select 1 from public.stock_holdings h
    where h.serial_id = p_serial_id and h.location_id = p_from_location_id) then
    raise exception 'serial is not held at the stated source location' ...;
  end if;
  -- NEW: arriving somewhere while already held elsewhere.
  if p_to_location_id is not null and exists (
    select 1 from public.stock_holdings h
    where h.serial_id = p_serial_id and h.location_id <> p_to_location_id) then
    raise exception 'serial is already held at another location; transfer it rather than receiving it again' ...;
  end if;
end if;
```

**Pre-flight required:** the unique index will fail to build if the dev database already
contains a serial in two places (my own reproduction was rolled back, but earlier runs may
not have been). The migration therefore *queries for violators first* and reports them
rather than failing opaquely mid-deploy.

**Tests:** the exact reproduction from the review — receive a serial at A, receive it again
at B, expect rejection; plus a catalogue assertion that the index exists and is unique, so a
future migration dropping it fails loudly.

### B2. `operation_id` must not be client-settable (F2)

**Current:** `p_operation_id` is the 13th parameter of `record_movement`, which is granted
directly to `authenticated`. A client stamps any movement with a chosen uuid, then passes it
as `p_client_generated_id` to `issue_stock_fefo`; the replay check matches and returns
success having issued nothing.

**Fix:** split the function. The client-facing signature loses the parameter entirely; an
internal one keeps it.

```sql
-- Internal, NOT granted to any client role. FEFO calls this.
create function steward_private.record_movement_impl(
  ..., p_operation_id uuid default null) returns uuid ...;

-- Client-facing. Same 12 parameters as before phase 4. Delegates with
-- p_operation_id => null, which a client therefore cannot set.
create or replace function public.record_movement(...12 params...)
returns uuid language sql volatile security definer set search_path = '' as $$
  select steward_private.record_movement_impl($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,null);
$$;

drop function public.record_movement(...13-param version...);
```

**Second guard, because one is not enough here:** `issue_stock_fefo`'s replay check
additionally requires the matched movements to be `movement_type = 'issue'` and to belong to
an operation whose legs sum to the requested quantity. A poisoned row of a different type or
quantity no longer satisfies it.

**Tests:** the exact exploit — poison a movement, call FEFO with that key, assert the issue
*happens* (or is rejected) rather than silently no-opping; plus a signature test asserting
the client-facing `record_movement` has exactly 12 parameters, so re-adding it fails.

### B3. Replay with different arguments is detected (W2, MEDIUM)

Spec 8.3 guarantees replay returns the same result; it says nothing about a *different*
request reusing a key, which currently returns the original result silently.

**Fix:** store a fingerprint of the request on the operation and compare on replay:
`md5(item || location || quantity || reason)`. A match replays; a mismatch raises
`idempotency key reused with different arguments`. This is a correctness fix, not a security
one — a client that reuses keys carelessly is currently told it succeeded at something it
did not ask for.

**Applies to `record_movement`'s own `client_generated_id` short-circuit too**, which has the
same gap and is pre-existing.

---

## Phase C — Correctness and spec conformance

### C1. `update_item` — resource before grant (F5)

The fourth appearance. One-line reordering, but see Phase E: the reason it keeps recurring is
that nothing *enforces* the ordering, and this plan adds a gate that does.

### C2. Reason codes: make department scoping real, or delete it (F6)

`unique (org_id, code)` makes the documented "configurable per department" impossible — a
second department cannot register `wastage`. Confirmed.

**Decision required from you.** Two honest options, and I recommend the first:

- **(a) Make it work.** Change the constraint to
  `unique nulls not distinct (org_id, location_id, code)`, and have `record_movement` resolve
  the code by preferring a department-scoped row for a location at or beneath the movement's
  location, falling back to the organisation-wide row. This is what spec 8.5 describes.
- **(b) Delete `location_id`.** Simpler, honest, and defers per-department vocabulary to when
  a customer asks. The column is currently inert on all 77 seeded rows.

I recommend **(a)** — the spec is explicit, and the constraint change is cheaper now than
after customers have codes.

### C3. Discrete units on movement quantities (S4)

`is_discrete` is checked only in `convert_quantity`. Since every stored quantity is in base
units, `record_movement` must reject `2.5` for an item whose base unit is discrete. One
lookup, already available from the item join.

### C4. `convert_quantity` — discreteness anchored to the wrong side (W1)

> **Status 2026-10-06:** done, migration `20261006090000`, optional `p_item_id` appended last.

The check is on `p_to_unit_id`; spec 6.3 ties the rule to the *base* unit. The function has
no item and cannot know which side is base. **Fix:** take an optional `p_item_id`; when
supplied, apply the rule to that item's base unit. When absent, keep current behaviour and
document the limitation rather than pretending it is right.

### C5. Expired stock via `adjustment` (W3, LOW)

Spec 8.1 sanctions movement of expired stock "for quarantine or disposal". `adjustment` is
not sanctioned and currently works. **Fix:** include `adjustment` in the expiry block, since
`disposal` and `transfer_out` already provide the sanctioned exits. Small, and it closes an
untracked route for expired stock to leave.

### C6. Deferred deliberately — say so rather than silently skip

- **S5** attribute definitions per-category, and attributes on *movements* (spec 12). Real
  gaps, but they widen the schema and belong with the module framework that will consume
  them.
- **S6** FEFO is an unused path. Correct, and unfixable at this layer: "the system picks the
  batch" is an *interface* promise. The DB now offers the picker; routing callers to it is
  the interface stage's job. Recorded, not pretended closed.
- **S8** backdating window is DBA-only. Needs a `configure_organisation` function; trivial,
  but it is settings-management work with no consumer yet.

---

## Phase D — Performance and architecture

### D1. `reconcile_holdings` is a DoS primitive (C1, CRITICAL)

Measured: **5,084 ms at 2M movements**, full parallel seq scan of both `movement_effects`
branches with a HashAggregate spilling to disk; extrapolates to **~25–30 s at the 10M design
target**. Granted to `authenticated`; any `view_reports` holder can trigger it repeatedly.

**Two fixes, both needed:**

1. **Bound the exposure now:** require a location or item argument, so a caller reconciles a
   slice rather than an entire tenant's history. The unbounded whole-org form moves to an
   owner-tier or scheduled path.
2. **Implement the spec's own clause:** `stock_ledger_snapshots` plus a monotonic
   `seq bigint generated always as identity` on `stock_movements`, so reconciliation sums
   only movements after the last watermark. Spec section 8 already requires "periodic
   aggregate snapshots so a stock-on-hand query never scans the full ledger"; this is
   implementing a requirement, not inventing one.

### D2. Pagination (C2, CRITICAL for scale)

Zero keyset pagination anywhere, against a spec demanding it "on every list". **Fix:**
keyset list functions for movements and holdings, ordered `(org_id, item_id, occurred_at
desc, id)`, with `stock_movements_item_time_idx` extended to include `id` as tiebreaker.

### D3. Round trips in `record_movement` (R1)

~24 table round trips per movement, including **five** reads of `locations` and two of
`batches`. Collapse to one `locations` fetch (`where id in (from, to)`) and one `batches`
fetch. No behaviour change; removes five statements from the hottest write path, which
multiplies through FEFO (5 legs × 24 = 120 statements per issue).

### D4. `site_of` / `site_timezone` use equality, not subtree (R2)

Paths are rooted at the site label, so the site is `subpath(l.path, 0, 1)` — an equality
probe, not a GiST subtree search. Measured 2.6 ms and 11 buffers per call, three calls per
movement. Folded into the Phase A rewrite since those functions are being touched anyway.

### D5. Index hygiene (R4)

`stock_movements_backdated_idx`, `_from_idx`, `_batch_idx` all show `idx_scan = 0` and are
queried by nothing in the diff. On the hottest-write table in the system, each is pure write
amplification. **Ask before dropping** — `backdated_idx` will be wanted the moment a
backdating report exists, so the honest move may be to drop the other two and keep it with a
comment naming its future consumer.

### D6. Bound `select_batches_fefo` (R3)

The window function has no bound: measured 2,110 ms over 300k candidate holdings with an
external merge sort. Irrelevant at realistic batch counts, but one bad data distribution
makes it the slowest thing in the system. **Fix:** `fetch first 200 rows` inside the ordered
CTE before the window runs.

### D7. Extract `record_movement`, and stop losing the reasoning (A1–A3)

Fourteen concepts in one ~300-line function, rewritten three times by full copy-paste. The
copies dropped **no logic** — verified — but silently deleted ~60 lines of rationale,
including the in-transit permission reasoning that a maintainer would "fix" back into a bug.

**Fix:**
- Extract `validate_tracking_mode`, `check_expiry`, `resolve_required_permission`,
  `next_serial_state`, `apply_serial_transition`. All are pure functions of their arguments,
  so the single-transaction guarantee is untouched and each becomes independently testable —
  `resolve_required_permission` most of all, since A3 above depends on it.
- Keep rationale in `comment on function`, which survives independently of the body, rather
  than in inline `--` comments that die with each rewrite.

### D8. Delete ~950 lines of grant ceremony (F7)

> **Status 2026-10-06:** the gate is built (`tests/structural/invariants.test.ts`, "grants
> authenticated execute on every client function"). The deletion is deliberately NOT done, by
> the author's decision: it edits applied migrations that `steward-prod` will be built from,
> and cannot be test-replayed until the Pro upgrade allows a fresh project. See
> `docs/superpowers/plans/2026-10-06-d8-c4-grant-gate-and-conversion-anchor.md`.

Proven: the blanket revoke targets `public, anon` and does **not** strip `authenticated`.
Only *newly created* functions need an explicit grant. **Fix:** each migration grants only
what it creates. Add a gate asserting every function intended for clients is executable by
`authenticated`, so a forgotten grant fails loudly — which is the real risk the ceremony was
(ineffectively) guarding against.

---

## Phase E — Stop the recurrence

The three highest-value items in this plan, because they attack the *pattern*.

### E1. A gate that enforces check ordering

The resource-before-grant bug has now appeared four times. A convention repeated in prose
four times and broken four times is not a convention. **Fix:** a structural test parsing each
`security definer` function body and asserting that any `not exists (... where ... org_id
= v_org_id ...)` resource check appears *before* the first `has_permission` call. Imperfect —
it is a text heuristic — but it converts a rule nobody enforces into one that fails a build.

### E2. Every gate waiver carries a probe

F1 existed because a waiver was believed. **Fix:** each entry in `covered` and `allowed` must
name a test that exercises it; a name with only a comment is removed. The gate stops
reporting success over ground it never examined.

### E3. Sizing

This review unit was 6,534 insertions containing a confirmed security fix. **Going forward:
security fixes ship alone**, and feature phases ship one per commit with their own review.
The three `fix_*` migrations inside this diff are the tell — the phases were too large to get
right first time, and reviewing the fix alongside the defect it repairs is how both get
waved through.

---

## Sequencing, and what I recommend you approve

| Order | Phase | Why here | Risk if deferred |
|---|---|---|---|
| 1 | **A** (security) | Live cross-tenant leak | Foreign tenant data readable by a caller with no organisation |
| 2 | **B** (integrity) | Two confirmed data-corruption paths | Serial in two places; FEFO reporting phantom issues |
| 3 | **E1/E2** (gates) | Cheap, and stops recurrence | The fifth ordering bug is already being written |
| 4 | **C** (spec) | Correctness, not safety | Spec drift |
| 5 | **D1/D2** (scale) | Needed before real volume | Unusable at 10M; DoS available today |
| 6 | **D3–D8** (structure) | Quality, no user-visible defect | Debt |

**My recommendation:** approve **1–3 now** as three separate commits, and treat 4–6 as a
second pass. Phases A and B are live defects; E is what stops us doing this a third time.

**Decisions taken 2026-08-20:**
1. **C2 — make department scoping work.** Option (a): constraint becomes
   `unique nulls not distinct (org_id, location_id, code)` and `record_movement` resolves
   the department-scoped code in preference to the organisation-wide one.
2. **D5 — keep `backdated_idx`**, with a comment naming its future consumer (the backdating
   report). Drop `_from_idx` and `_batch_idx`, which are queried by nothing and are pure
   write amplification on the hottest-write table.
3. **Scope — A, B and E now**, as three separate commits. C and D follow as a second pass.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

---

## Implementation record

Written after the work, because a plan that records only its intentions is
worth less than one that records what the intentions cost.

### What shipped

| Commit | Phase | Findings closed |
|---|---|---|
| `5ce0d31` | A — security, alone | F1 cross-tenant leak (HIGH), F4 reversal privilege (MEDIUM) |
| `bc705cb` | B — integrity | F3 serial in two locations, F2 operation_id poisoning, W2 replay-with-different-args |
| `2629155` | E — recurrence | ordering gate with both controls, `create_location` fixed at source |
| `efe2fd7` | D1 + D5 | reconciliation denial of service, ledger `seq`, index hygiene |
| *(this)* | C | C2 department reason codes, C3 discrete quantities, C5 expiry via adjustment, C1 `update_item` ordering |

### Three mistakes made while fixing the mistakes

**1. The ordering gate was broken and passing.** Its pattern contained
`{0,400?}` — a malformed quantifier — so the regex never matched and the gate
could not fire under any circumstances. It reported a clean bill of health over
ground it never examined: the *identical* failure to the `site_timezone` waiver
that hid a live cross-tenant leak, reproduced inside the very change written to
prevent it, about ninety minutes later.

Caught only by applying this project's own rule — a check reporting an absence
must first prove it can detect a presence — and giving the gate a deliberately
broken function to catch. It caught nothing. **Both controls are now permanent
parts of the test**, so the gate must prove it can fail before its passing
means anything.

**2. A closing `UPDATE` on an append-only table.** The operation fingerprint
was first written as an update stamped after the legs were inserted, on a table
made append-only by trigger three phases earlier. It would have failed on every
call. This is the *second* time in this project that the reflex "stamp it
afterwards" has been reached for on a table that has no afterwards — the first
was `reverses_id` in 20260820170000. The tell is now recorded in the migration
so the third time is caught by reading.

**3. A guard that only blocked.** The first serial-arrival check refused
legitimate transfers, because the serial is held at the source and the source
is not the destination. Caught by the test written for exactly that case. A
guard that only ever blocks is an outage rather than a guard, and the permitted
case deserves a test as much as the refused one.

### What the gate found once it worked

`create_location` — the **original** instance of the ordering defect, from
2026-08-17. HANDOFF records it as "saved by independently re-checking the
parent's organisation", which is accurate and is the whole problem: mitigated,
never fixed, its safety resting entirely on `has_permission` being repaired
later. Four functions copied that shape afterwards, which is what happens when
the broken example stays standing.

### Tests that were passing for the wrong reason

Two, both found by changes that should not have affected them:

- **The UTC-fallback test** called `site_timezone` as `postgres`, a caller with
  no organisation, and asserted the fallback. It was not proving the location
  was absent; it was proving the function never looked at the caller — and it
  was the very test cited to waive `site_timezone` from the gate.
- **`refuses to create an item without manage_item_catalogue`** passed a bogus
  unit id, so once the resource check correctly ran first it never reached the
  permission check it claimed to assert.

### Still open

- **D2 pagination** — no keyset pagination anywhere, against a spec requiring it
  "on every list". The largest remaining scale gap.
- **D3** `record_movement` makes ~24 table round trips per movement, including
  five reads of `locations`.
- **D4** `site_of`/`site_timezone` could use `subpath` equality rather than a
  GiST subtree search.
- **D6** `select_batches_fefo`'s window function is unbounded.
- ~~**D7** extract `record_movement`'s validation into named helpers~~ — **DONE.**
  Five helpers extracted (`validate_tracking_mode`, `resolve_required_permission`,
  `check_batch_expiry`, `next_serial_state`, `validate_serial_placement`), each
  independently tested. The orchestrator went from ~350 lines of sequence-plus-policy
  to ~140 lines of sequence. Behaviour unchanged by design: every pre-existing test
  passed untouched, and the only failure was the structural gate demanding the new
  functions be registered.

  **The durable part is where the reasoning now lives.** Rationale moved into
  `comment on function`, which is stored separately from the body and survives
  `create or replace`. The in-transit permission rule had been deleted by two
  successive copy-paste rewrites and re-added by hand twice; it now has both a
  function comment a rewrite cannot reach and a direct test, where before it
  existed only as prose.
- **D8** remove ~950 lines of grant ceremony now proven unnecessary.
- **C4** `convert_quantity` anchors discreteness to the wrong side.
- **C6** attribute definitions per category, movement attributes, FEFO routing,
  configurable backdating window — all deferred with reasons in section C6.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

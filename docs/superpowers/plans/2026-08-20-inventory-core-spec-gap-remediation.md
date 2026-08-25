# Steward — Inventory Core Spec-Gap Remediation Plan

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-08-20
**Status:** **Implemented.** All six phases applied and green. See "What
implementation changed about this plan" at the end — three things were wrong or
incomplete, and two defects were found by the tests written to look for them.
**Origin:** the Spec axis of the 2026-08-20 two-axis code review, which found nine gaps
between `2026-07-31-steward-core-inventory-design.md` and inventory core Tasks 1–5, plus one
scope-creep finding.

**Not covered here:** the cross-tenant `reconcile_holdings` breach, already fixed in
`20260820180000_fix_reconcile_cross_tenant_leak.sql`.

---

## 0. What this plan is answering

Every finding below is quoted from the design spec, which is the authority. Where the spec
is silent I say so and state the decision I am making instead of implying the spec made it.

Ordering is by dependency, not severity: several fixes need tables or helpers that other
fixes introduce. Within that constraint the critical findings land as early as they can.

| Phase | Fixes | Why here |
|---|---|---|
| 1 | Reason codes (A6), backdating config (A3 part), discrete units + scale (A9c), site-timezone helper (A5 part) | Everything downstream reads these |
| 2 | Movement types (A2), two-sided transfers (B1), transfer permission (C1), backdating enforcement (A3), expiry on issue (A5) | The ledger rewrite, done once |
| 3 | Serial lifecycle (A1), reactivation (A8) | Needs phase 2's movement types |
| 4 | FEFO (A4) | Needs expiry rules from phase 2 |
| 5 | Reversal uniqueness (C3), conversion append-only (C5) | Independent integrity fixes |
| 6 | Item attributes and category exclusion (A9a, A9b) | Independent, lowest risk |

**Each phase is one migration plus its tests, applied and green before the next starts.**
Not one giant migration: a failure halfway through a 900-line migration leaves the database
in a state no file describes.

---

## Phase 1 — Foundations

### 1.1 Reason codes (finding A6)

> **Spec 8.5:** "Configurable per department, with a small set of system reason types
> underneath that reporting relies on. A department may use its own vocabulary while
> 'issued for use' versus 'discarded' versus 'returned' stays consistent for reconciliation
> across the organisation."

Today `reason_code` is `text not null check (length(trim(reason_code)) > 0)` — free prose.
Every reconciliation query in spec 8.4 depends on the system-type mapping that does not
exist.

**Build:**

```
create type public.system_reason_type as enum (
  'received', 'issued_for_use', 'discarded', 'returned',
  'transferred', 'adjusted', 'reversed'
);

create table public.reason_codes (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references public.organisations(id) on delete restrict,
  code          text not null,
  label         text not null,
  system_type   public.system_reason_type not null,
  -- Null means organisation-wide. A non-null location scopes the code to a
  -- department, which is what "configurable per department" means.
  location_id   uuid references public.locations(id) on delete restrict,
  is_system     boolean not null default false,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (org_id, code)
);
```

**Seeding.** Every organisation needs a usable set from the moment it exists, or the first
movement fails. A trigger on `organisations` insert seeds:

| code | system_type |
|---|---|
| `purchase` | received |
| `initial` | received |
| `donation` | received |
| `used` | issued_for_use |
| `discarded` | discarded |
| `expired` | discarded |
| `damaged` | discarded |
| `returned` | returned |
| `transfer` | transferred |
| `adjustment` | adjusted |
| `correction` | reversed |

All seeded with `is_system = true`. **Deliberately chosen to include every code the existing
tests already use** (`purchase`, `used`, `initial`), so the test suite does not need
rewriting to accommodate a validation rule it predates.

`is_system` codes cannot be deleted or have their `system_type` changed — enforced by
trigger, because reporting joins on that mapping and an administrator renaming
`issued_for_use` to something else silently breaks every reconciliation.

**Validation in `record_movement`:** `reason_code` must resolve to an active row for the
caller's organisation. If the code carries a `location_id`, the movement must touch that
location or one beneath it.

**Decision the spec does not make:** whether an unknown code is rejected or auto-created.
**Rejected.** Auto-creation makes the vocabulary unbounded and the system-type mapping
meaningless, which is the entire point of the feature.

### 1.2 Backdating window configuration (finding A3, part 1)

> **Spec 6.6:** "A configurable maximum backdating window applies, defaulting to something
> short; recording anything beyond it requires a specific permission and is flagged."

There is no organisation settings table. Adding one for a single value is premature, so the
column goes on `organisations`:

```
alter table public.organisations
  add column backdating_window interval not null default '72 hours';
```

**Decision: 72 hours.** The spec says "something short" without a number. 24 hours fails a
routine case — stock received on Friday afternoon and entered on Monday morning is ordinary,
not suspicious, and a default that flags it trains staff to treat the flag as noise. 72 hours
covers a weekend and stays short. Configurable per organisation, and the rationale is
recorded in the migration so a future reader does not think it arbitrary.

### 1.3 Discrete units and declared scale (finding A9c)

> **Spec 6.3:** "Base quantities are `numeric` with a declared scale. An item whose base unit
> is a discrete count rejects any conversion producing a non-integer result — a factor that
> yields half a vial is a data error, not a quantity. Rounding behaviour is defined
> explicitly rather than inherited from the database."

**Build:**
- `units_of_measure.is_discrete boolean not null default false`.
- Quantity columns become `numeric(20,6)` — `stock_movements.quantity`,
  `stock_holdings.quantity`, `unit_conversions.factor`. Scale 6 carries micrograms and
  millilitres without loss; precision 20 leaves 14 integer digits, far past the 10-million
  design target.
- `convert_quantity` rounds to 6 decimal places explicitly (`round(v, 6)`) rather than
  inheriting whatever the operands produce, and raises if the target unit `is_discrete` and
  the result is not a whole number.

**Note on altering `stock_movements` — corrected during self-review.** The first draft of
this plan said the change was safe because `ALTER TABLE ... ALTER COLUMN TYPE` is DDL and
does not fire the append-only triggers. That is true and it is the wrong obstacle. Probing
the live database produced:

```
cannot alter type of a column used by a view or rule
```

`steward_private.movement_effects` selects `quantity`, and a view pins the type of every
column it reads. The alter must therefore:

1. `drop view steward_private.movement_effects;`
2. alter the three quantity columns;
3. recreate the view **verbatim**.

Recorded because the lesson generalises past this one column: any future column-type change
on `stock_movements` or `stock_holdings` hits the same wall, and the error message names
views rather than the append-only machinery a reader of this repo would suspect first.

### 1.4 Site timezone helper (finding A5, part 1)

> **Spec 8.1:** "Expiry is evaluated against the current date in the **site's** timezone …
> Without that, a site in South Africa running against a database in Ireland would find stock
> issuable or blocked inconsistently around midnight."

```
create function steward_private.site_timezone(p_location_id uuid) returns text
```

Walks the `ltree` path to the ancestor of kind `site` and returns its timezone. Returns
`'UTC'` when there is no site ancestor — which happens for the `in_transit` location, a root
with no parent and therefore no site. Expiry is never evaluated against `in_transit` (see
2.5), so this fallback is unreachable in the expiry path; it exists so the function is total
rather than partial.

---

## Phase 2 — The ledger

One migration replacing `record_movement`. Everything in this phase touches the same
function, so splitting it would mean writing it three times.

### 2.1 Movement types (finding A2)

> **Spec 6.6:** "One append-only table expresses every stock change, distinguished by type:
> receipt, issue, transfer, adjustment, disposal, return."

Current enum: `receipt, issue, transfer_out, transfer_in, adjustment, reversal`.
Missing: `disposal`, `return`.

`transfer_out`/`transfer_in` are kept as the two halves of the spec's single "transfer",
because spec 6.7 mandates a dispatched-then-received state machine and one enum value cannot
express both legs. `reversal` is kept: spec 6.6 requires "an optional reference to a movement
it reverses", and a reversal must be distinguishable from the adjustment it is not.

```
alter type public.movement_type add value 'disposal';
alter type public.movement_type add value 'return';
```

**Postgres constraint that shapes this phase:** a value added to an enum by `ALTER TYPE`
cannot be used in the same transaction that adds it. Supabase's migration runner wraps each
migration in a transaction, so the enum additions must be **their own migration**, applied
before the migration that references them. Phase 2 is therefore two files:
`..._add_movement_types.sql` then `..._ledger_spec_fixes.sql`. This is not stylistic; getting
it wrong fails at apply time with `unsafe use of new value`.

### 2.2 Transfers must be two-sided (finding B1)

`transfer_out` and `transfer_in` currently accept a null side, so stock can leave a source
with no in-transit holding and simply vanish. Until Task 6 builds the transfer state machine,
and permanently thereafter:

```
if p_movement_type in ('transfer_out','transfer_in')
   and (p_from_location_id is null or p_to_location_id is null) then
  raise exception 'a transfer must have both a source and a destination';
end if;
```

Compatible with Task 6: both legs of a real transfer (source→in-transit, in-transit→
destination) are two-sided.

### 2.3 Transfer permission (finding C1)

`transfer_between_sites` exists in `permission_key` and is referenced by no SQL. Both
transfer types map unconditionally to `transfer_within_site`, so a user holding only
intra-site rights can move stock between sites.

**Fix:** compare the site ancestors of source and destination.

```
v_required := case
  when p_movement_type in ('transfer_out','transfer_in') then
    case when steward_private.site_of(p_from_location_id)
              is distinct from steward_private.site_of(p_to_location_id)
         then 'transfer_between_sites'
         else 'transfer_within_site'
    end
  ...
```

**The in-transit subtlety.** A transfer's legs are source→in-transit and in-transit→
destination. `in_transit` is a root with no site, so `site_of` returns null for it and a
naive comparison would call *every* transfer leg cross-site. So `site_of` returning null on
one side means "cannot determine — use the other side's own classification", and the real
cross-site decision is made by the transfer functions in Task 6, which can see both real
endpoints. For a direct two-real-location transfer the comparison is exact.

Recorded explicitly because it is the kind of thing that looks like a bug later.

### 2.4 Backdating enforcement (finding A3, part 2)

```
v_window := (select o.backdating_window from public.organisations o where o.id = v_org_id);

-- Future-dating is always rejected. The spec does not mention it because it
-- is not a policy question: an action cannot have happened after now. A small
-- tolerance absorbs clock skew between an app server and the database.
if p_occurred_at > now() + interval '5 minutes' then
  raise exception 'occurred_at is in the future';
end if;

if p_occurred_at < now() - v_window then
  if not steward_private.has_permission('backdate_movement', null) then
    raise exception 'not permitted: backdate_movement is required beyond the % window', v_window;
  end if;
  v_is_backdated := true;   -- "and is flagged"
end if;
```

Adds `stock_movements.is_backdated boolean not null default false`. The flag is what makes
the exception auditable rather than merely allowed — spec says "requires a specific
permission **and is flagged**", which is two requirements, not one.

**Stocktake note.** Spec 6.6's underlying worry is "a user could place a movement before a
completed stocktake to disguise a discrepancy". Stocktake does not exist yet (stage 1b), so
the window is the whole control today. The check is written so a stocktake floor can be added
as a second condition without changing the signature.

### 2.5 Expiry on issue (finding A5, part 2)

> **Spec 8.1:** "Expired batches cannot be issued for use, but can be moved for quarantine or
> disposal — expired stock still has to go somewhere and that journey must be recorded."

The rule is precisely: **block `issue`; permit everything else.**

```
if p_movement_type = 'issue' and p_batch_id is not null then
  v_tz := steward_private.site_timezone(coalesce(p_from_location_id, p_to_location_id));
  if (select b.expiry_date from public.batches b where b.id = p_batch_id)
     < (timezone(v_tz, now()))::date then
    raise exception 'batch expired on % and cannot be issued for use; '
                    'move it for quarantine or disposal instead', ...;
  end if;
end if;
```

The error message names the alternative, because spec 9 requires the system to carry the
complexity and a bare refusal leaves a technician stuck holding a box.

`disposal`, `transfer_out`, `transfer_in` and `adjustment` are deliberately unaffected: that
is the "must go somewhere" half of the rule.

---

## Phase 3 — Serial lifecycle (findings A1, A8)

> **Spec 6.4:** "A serial carries an explicit state: held, in transit, issued, returned, or
> disposed, with transitions enforced by the movement functions … At any moment a serial
> exists in exactly one location in exactly one state."
> **Spec 8.1:** "A serial-tracked item moves one unit at a time, and only if that serial is
> currently where the movement claims it is."

Today `record_movement` never touches `public.serials`. State is set to `held` at creation
and never changes. The enum, `serials_state_idx`, and the terminal-state trigger are all
dead — the trigger *cannot fire*, because nothing writes `state`.

### 3.1 Where the serial is

Spec requires "exactly one location". A serial in the system has exactly one
`stock_holdings` row at quantity 1, so location is already derivable. Adding a
`serials.current_location_id` column would be a second source of truth that can disagree with
holdings — the exact drift this design avoids elsewhere. **Decision: do not add it.** Location
comes from holdings; `state` covers the cases where there is no holding (issued, disposed).

### 3.2 Presence check

Spec 8.1's "only if that serial is currently where the movement claims it is":

```
if p_serial_id is not null and p_from_location_id is not null then
  if not exists (select 1 from public.stock_holdings h
                 where h.serial_id = p_serial_id
                   and h.location_id = p_from_location_id) then
    raise exception 'serial is not held at the stated source location';
  end if;
end if;
```

Already implied by `apply_holding_delta`'s negative-delta path, which fails if the row is
absent — but that produces "insufficient stock", which is the wrong diagnosis for a serial.
An explicit check gives the right error.

### 3.3 State transitions

Derived from the movement, not passed in:

| Movement | Destination | New state |
|---|---|---|
| `receipt` | a location | `held` |
| `return` | a location | `returned` |
| `issue` | null | `issued` |
| `disposal` | null | `disposed` |
| `transfer_out` | in-transit | `in_transit` |
| `transfer_in` | a location | `held` |
| `adjustment` | either | unchanged if staying; `held` if arriving; `issued` if leaving |
| `reversal` | — | **restored to the reversed movement's `serial_state_before`** |

### 3.4 Reversal and the two new columns

A reversal swaps source and destination, so deriving its state from direction gives the
wrong answer: reversing a receipt (null→location) becomes location→null, which would derive
`issued` when the truth is "this unit was never received".

**Fix:** `stock_movements` gains `serial_state_before` and `serial_state_after`
(`public.serial_state`, both nullable — null for non-serial movements). A reversal restores
`serial_state_before` from the movement it reverses. This also makes the ledger self-
describing: the state history of a serial is readable from the ledger alone, with no
replay.

### 3.5 Reactivation, and the disposed trigger (finding A8)

> **Spec 6.4:** a disposed serial "cannot be received again without an explicit audited
> reactivation, which is required for equipment returning from repair."

Only the block exists today. Two things must now legitimately move a serial off `disposed`:
an explicit reactivation, and the reversal of a mistaken disposal.

`block_disposed_serial_revival` must therefore permit those two and nothing else. Guarded by
a transaction-local setting the trigger checks:

```
if old.state = 'disposed' and new.state is distinct from old.state
   and coalesce(current_setting('steward.allow_serial_reactivation', true), 'off') <> 'on' then
  raise exception '...';
end if;
```

**Why this is not a hole.** No client role holds `UPDATE` on `public.serials` — only
`SELECT`. A client can call `set_config` freely and it buys them nothing, because they cannot
issue the UPDATE the flag would permit. The flag constrains the *owner* path, which is the
only path that exists, and is set only inside `reactivate_serial` and `reverse_movement`,
cleared immediately after.

```
create function public.reactivate_serial(p_serial_id uuid, p_reason text) returns void
```
Requires `adjust_stock`. Writes an audit entry with the reason. Moves state
`disposed → returned` (not `held`: the unit has been out of the system and come back, which
is what `returned` means).

---

## Phase 4 — FEFO (finding A4)

> **Spec §61–67:** "First-expiring-first batch selection is included in 1a, not deferred.
> Issuing a batch-tracked item requires choosing a batch from the first day the system is
> used."
> **Spec 9:** "The system picks the batch, not the user."

`record_movement` requires the caller to name `p_batch_id`, which is exactly the user
picking. Note this is a **plan-versus-spec** gap: no task in the inventory core plan assigned
FEFO, so it was never dropped, it was never scheduled.

### 4.1 Selection function

```
create function public.select_batches_fefo(
  p_item_id uuid, p_location_id uuid, p_quantity numeric
) returns table (batch_id uuid, quantity numeric, expiry_date date)
```

Orders held batches at the location by `expiry_date` ascending, then `created_at` for a
stable tie-break, allocating greedily until the requested quantity is met.

- **Excludes already-expired batches**, consistent with 2.5 — FEFO exists to issue stock
  before it expires, so proposing expired stock for issue would contradict the rule the next
  call enforces anyway.
- Raises if the location cannot satisfy the quantity, naming what is available. Partial
  allocation is not returned: a caller acting on a short allocation would issue less than
  asked and think it had succeeded.

### 4.2 Issue helper

```
create function public.issue_stock_fefo(
  p_item_id uuid, p_location_id uuid, p_quantity numeric,
  p_reason_code text, p_client_generated_id uuid
) returns setof uuid
```

Calls `select_batches_fefo`, then `record_movement` once per allocated batch, returning the
movement ids. Idempotency keys for the per-batch movements derive deterministically from the
caller's key (`uuid_generate_v5`-style derivation via `md5` of key + batch id) so that a
retry of the whole operation is still idempotent — a naive `gen_random_uuid()` per leg would
make a retry duplicate the entire issue.

**This is the single most important detail in phase 4.** An idempotent wrapper around
non-idempotent legs is not idempotent.

`record_movement` keeps accepting an explicit `p_batch_id`: FEFO is the default path the
interface will use, not a replacement. A quarantine or recall movement must be able to name
a specific batch.

---

## Phase 5 — Integrity fixes

### 5.1 Reversal uniqueness (finding C3)

`reverse_movement` guards with `select 1 from stock_movements where reverses_id = ...`, which
has no `org_id` filter and no lock. Two concurrent reversals of one movement can both pass.

```
create unique index stock_movements_one_reversal_per_movement
  on public.stock_movements (reverses_id) where reverses_id is not null;
```

Structural rather than procedural: the check-then-act guard becomes an optimisation that
produces a good error message, with the index as the actual guarantee. Tested with two
concurrent transactions, using the sentinel-organisation harness from
`tests/inventory/holdings.test.ts`.

The missing `org_id` filter is not itself exploitable (movement ids are uuids and the
enclosing function already verified the target is in the caller's organisation) but is
corrected for the same reason the index is added: a guard that reads across tenants is a
guard nobody should have to reason about.

### 5.2 Conversion factors genuinely append-only (finding C5)

> **Spec 6.3:** "Conversion factors are versioned rather than edited, so historic movements
> always resolve using the factor that applied at the time."

`unit_conversions` has no append-only trigger, no unique key on
`(org_id, from_unit_id, to_unit_id, effective_from)`, and a table comment claiming
"Versioned; never updated in place" with nothing enforcing it. By this repo's own doctrine —
a table owner keeps full rights regardless of grants — a comment is not a control.

```
create trigger unit_conversions_no_update before update on public.unit_conversions
  for each row execute function steward_private.reject_mutation();
create trigger unit_conversions_no_delete before delete on public.unit_conversions
  for each row execute function steward_private.reject_mutation();
create trigger unit_conversions_no_truncate before truncate on public.unit_conversions
  for each statement execute function steward_private.reject_mutation();

alter table public.unit_conversions
  add constraint unit_conversions_one_factor_per_moment
  unique (org_id, from_unit_id, to_unit_id, effective_from);
```

The unique constraint matters as much as the triggers: without it two factors can share an
`effective_from`, and `convert_quantity`'s `order by effective_from desc limit 1` picks
between them arbitrarily. Historic resolution would then be non-deterministic — the precise
failure the spec sentence exists to prevent.

---

## Phase 6 — Items (findings A9a, A9b)

### 6.1 Validated custom attributes

> **Spec 6.2:** an item is "code, name, description, category, base unit of measure,
> tracking mode, active flag, and a validated custom-attributes field."

```
create table public.item_attribute_definitions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations(id) on delete restrict,
  key text not null,
  label text not null,
  value_type text not null check (value_type in ('text','number','boolean','date')),
  is_required boolean not null default false,
  unique (org_id, key)
);

alter table public.items
  add column attributes jsonb not null default '{}'::jsonb
  check (jsonb_typeof(attributes) = 'object');
```

"Validated" is the load-bearing word: a bare jsonb column is an unvalidated field, which is
what the spec is distinguishing itself from. `steward_private.validate_item_attributes`
checks every key is defined for the organisation, every value matches its declared type, and
every required key is present — called from `create_item` and `update_item`.

### 6.2 Category exclusion from availability

> **Spec 6.2:** "Item categories may be excluded from cross-department availability
> visibility, so controlled or restricted stock never appears in a discovery directory. This
> is a deliberate exclusion, not something an administrator must remember to apply."

`items.category` is plain text with no flag.

```
create table public.item_categories (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations(id) on delete restrict,
  name text not null,
  excluded_from_availability boolean not null default false,
  unique (org_id, name)
);
```

`items.category_id` replaces the free-text `category`, which is what makes the exclusion a
property of the category rather than something remembered per item — the spec's explicit
requirement.

**Stated limitation, deliberately:** cross-department availability discovery is the
*collaboration* stage and does not exist yet, so nothing consumes this flag today. It is
built now because retrofitting it means revisiting every item row, and because the spec
frames the exclusion as structural. The consuming query arrives with collaboration. **This is
the one place in this plan where I am building ahead of a consumer**, and the justification
is the spec sentence, not my preference.

`category` (text) is retained alongside `category_id` for one release rather than dropped, so
existing rows and tests keep working; the drop is a follow-up once nothing reads it.

---

## Testing

Every phase ships with tests written first and failing first. Beyond per-fix cases:

- **Permission matrix**: `backdate_movement` and `transfer_between_sites` are currently
  referenced by zero tests. Both get held/not-held coverage.
- **Concurrency**: the reversal unique index tested with genuinely concurrent transactions
  via the sentinel-organisation harness.
- **Timezone**: expiry tested across a midnight boundary with a site in
  `Africa/Johannesburg` against a UTC database, which is the exact scenario spec 8.1
  describes.
- **Idempotency of `issue_stock_fefo`**: the same client key replayed must not double-issue
  across multiple batches. This is the test most likely to catch a real defect.
- **Structural gates**: every new `security definer` function registered in
  `invariants.test.ts`, with cross-scope coverage, per the gate that now spans both schemas.

---

## Self-review findings, before any code was written

Four assumptions in the first draft were checked against the live database rather than
re-read. Three needed correction, and one of the corrections changes the implementation.

| # | Assumption | Result |
|---|---|---|
| 1 | A new enum value cannot be used in the transaction that adds it, so phase 2 must split | **Confirmed — but the first probe was invalid.** It created the enum inside the same transaction, a case Postgres 12+ explicitly exempts. Retested against the real pre-existing `movement_type`: `unsafe use of new value "disposal"`. Right conclusion, worthless evidence, now real evidence. |
| 2 | `ALTER COLUMN TYPE` is safe because DDL does not fire the append-only triggers | **Wrong obstacle.** The real blocker is `cannot alter type of a column used by a view or rule` — `movement_effects` pins the type. Plan corrected in 1.3. |
| 3 | The site timezone is reachable by walking the `ltree` path | **Confirmed with real data**: resolved `Africa/Johannesburg` from a storage location two levels below its site. |
| 4 | No client role holds `UPDATE` on `serials`, so the reactivation flag is not a hole | **Confirmed**: `authenticated` holds `SELECT` only. |

The general lesson, and it is the repo's own standing rule: *a probe that cannot fail proves
nothing.* Assumption 1's first test was designed so that it passed for a reason unrelated to
the question.

## Risks I am accepting, and why

1. **Enum additions need their own migration.** Handled by splitting phase 2. Verified above.
2. **`items.category` → `category_id` touches an existing column.** Mitigated by keeping both
   for a release.
3. **Reason-code validation could break existing tests.** Mitigated by seeding exactly the
   codes those tests already use. If any test still fails, the test is wrong to use an
   unlisted code and gets updated — the validation is the point.
4. **The view must be dropped and recreated around the column-type change.** Verified above;
   the recreation is verbatim and asserted by the reconciliation tests, which read through it.
5. **FEFO changes no existing behaviour** — it adds a path. `record_movement` still accepts
   an explicit batch.

---

## What implementation changed about this plan

Written after the fact, because a plan recording only what it got right is worth
less to the next reader than one recording where it was wrong.

### Migrations, as applied

| Phase | Migration | Findings |
|---|---|---|
| 1 | `20260820190000_spec_gaps_phase1_foundations.sql` | A6, A3a, A9c, A5a |
| 1 fix | `20260820191500_fix_reason_code_check_order.sql` | ordering rule |
| 2a | `20260820200000_add_movement_types.sql` | A2 |
| 2b | `20260820201000_spec_gaps_phase2_ledger.sql` | A3b, A5b, A6b, B1, C1 |
| 5 | `20260820210000_spec_gaps_phase5_integrity.sql` | C3, C5 |
| 3 | `20260820220000_spec_gaps_phase3_serial_lifecycle.sql` | A1, A8 |
| 4 | `20260820230000_spec_gaps_phase4_fefo.sql` | A4 |
| 4 fix | `20260820231000_fix_fefo_key_derivation.sql` | invalid uuid literal |
| 4 fix | `20260820232000_fix_fefo_replay_idempotency.sql` | replay raised instead of returning |
| 6 | `20260820240000_spec_gaps_phase6_items.sql` | A9a, A9b |
| 6 fix | `20260820241000_fix_validate_attributes_org_param.sql` | org parameter removed |

Phase 5 was pulled ahead of 3 and 4: small, independent, and there was no reason
to leave two integrity holes open behind two larger pieces of work.

### Three things the plan got wrong

**1. `create_reason_code` shipped with its checks in the wrong order.** The plan
specified resource-before-grant everywhere, then the migration checked the
permission first. Its own test caught it: another organisation's location
returned "not permitted" rather than "not found". Safe only because
`has_permission` has validated its location argument since the 2026-08-17 fix —
safe by inheritance rather than construction. The third appearance of this
ordering question in the project, and the first where a wrong error message was
the only symptom. Still a real defect: it sends a user to an administrator to
fix something that is not broken.

**2. The FEFO key derivation was invalid.** `('x' || md5(...))::uuid` is the
idiom for a hexadecimal *bit string*, not a uuid literal, and failed on every
call. Notable for HOW it failed — loudly, on the first call. A version returning
a valid-but-random uuid would have passed every happy-path test and broken only
on a retry after a dropped connection, the one moment the property protects.

**3. The plan's own idempotency design was incomplete, and its test caught it.**
Section 4.2 called deterministic per-leg keys "the single most important detail
in phase 4". Necessary and insufficient. `issue_stock_fefo` runs *selection*
before any leg, and on replay the stock has already moved, so selection raised
`insufficient unexpired stock` — an error, where spec 8.3 requires success. The
md5-derived keys cannot be reversed to find prior movements, so the grouping had
to become a recorded fact: `stock_movements.operation_id`, checked before
selection. Task 6's transfers will want the same column to tie a dispatch to its
receipt.

The generalisation worth keeping: **an idempotent wrapper around idempotent legs
is still not idempotent if anything before the legs can fail on replay.**

### One thing the plan got right for the wrong reason

The enum split. The first probe created the enum *inside* the same transaction,
a case Postgres 12+ exempts, so it passed for a reason unrelated to the question
and appeared to disprove the rule. Re-probed against the real pre-existing
`movement_type`: `unsafe use of new value "disposal"`. The conclusion held; the
evidence did not.

### A test that was passing for the wrong reason

`items.test.ts > refuses to create an item without manage_item_catalogue`
passed a bogus unit id. Once `create_item` validated the resource first — the
correct order — the test began failing on "base unit not found", never reaching
the permission check. It had been asserting the permission check while never
exercising it, and would have passed on a build that had lost that check
entirely. Rewritten to use a real unit.

### Scope note

Requests, approvals and notifications stay out of scope: they are the
collaboration stage, not the inventory core. Finding A7 (flagged batches
recorded but unsurfaced) is met minimally by the flag column and the
`create_batch_conflicting_lot` audit action; the report and the alert belong
with notifications.

Finding A9b builds ahead of its consumer — nothing reads
`excluded_from_availability` until cross-department discovery exists. That is
stated in the migration too, and the justification is the spec's framing of the
exclusion as structural, not preference.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

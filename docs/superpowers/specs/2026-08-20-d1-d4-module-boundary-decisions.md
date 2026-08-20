# Steward — D1–D4 Module Boundary Decisions

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-08-20
**Status:** Decided. Supersedes section 12 of
`2026-08-17-platform-and-modularity-design.md`.
**Origin:** Open design questions D1–D4 from
`2026-08-18-full-adversarial-review.md` section, table in `HANDOFF.md` section 12.

---

## D1 — Build order

**Question:** the platform design sequenced module framework + cold chain before the
inventory core. Cold chain's excursion tracking is defined against batches and the movement
ledger (platform design section 5.2), both of which live in the inventory core. The
sequencing as written cannot be executed.

**Decision: inventory core first.** Items, batches, serials, units of measure, holdings,
movement ledger — the foundation was built to carry this, it has no module dependency, and
it puts a working system in front of the site sooner than building a framework with nothing
real to test it against.

**Consequence:** platform design section 12 corrected in place (struck through, not
deleted, per the confidentiality/history convention already used in this repo — see
HANDOFF section 2 on why "Warden" is kept visible rather than scrubbed).

---

## D2 — Is a capability the same thing as a module?

**Decision: one-to-one.** "Capability" is the vocabulary used in customer-facing and design
conversation (section 2 of the platform design); "module" is the same thing named at the
implementation layer — a schema, a registry row, a set of migrations. No entity distinction
between them. A document or a screen may say "capability" where it is explaining what a
customer buys, and "module" where it is explaining what the system does — both terms
resolve to the same row in the `modules` table.

**Consequence:** no separate capability table or capability-to-module mapping is built. The
module registry (`modules`, `module_enablements`) is the single source of truth for both
vocabularies.

---

## D3 — Module isolation enforcement

**Question:** the platform design asserts a module may not read another module's tables or
write to core tables directly (section 3.1), but "may not" is a sentence in a document, not
a mechanism, unless something makes it true.

**Decision: review-enforced by structural test, not by database role.** The rejected
alternative — owning module functions with per-module non-`BYPASSRLS` roles, each with its
own grants — was already considered and rejected once for the equivalent core-layer problem
(HANDOFF section 6c: "works against the platform's design") and the same reasoning holds
here: it needs per-module policies, per-module table grants, and a much larger permission
surface for a boundary that is, in practice, checked at build time rather than runtime.

**What actually enforces it:**
- A structural test (extending `tests/structural/invariants.test.ts`) that, for every table
  in every `module_<name>` schema, asserts no foreign key, view, or function reference
  reaches outside that schema except through the core's own `security definer` functions
  (which are the sanctioned door — see D1's note on the movement ledger: modules call
  `record_movement`, they do not touch the ledger table).
- A catalogue query (`information_schema` over `module_%` schemas) run in CI that fails the
  build the moment a module migration creates an object in `public` or reads across
  `module_*` schema boundaries in a function body via `pg_depend`.
- This is weaker than a role-level guarantee — it catches the boundary being crossed, not
  every conceivable way to cross it, and depends on the gate actually running. Accepted,
  because it is testable today and a role-level scheme is not buildable without the
  `BYPASSRLS` problem already solved once and reopening it here.

**Consequence for the module framework build:** the structural gate is written *before* the
first module (cold chain) exists, exactly as the core's structural gates were pulled
forward into continuous tests rather than left to Task 6's end (HANDOFF section 7).

---

## D4 — Enablement vs break-glass

**Question:** owner-tier module enablement (platform design section 3.3: "enablement is
controlled by the platform owner ... a module is switched on after purchase") writes into a
tenant's configuration. Owner tier elsewhere is break-glass — time-boxed, reason-tagged
elevation, not standing access (HANDOFF section 9).

**Decision: enablement is its own owner-tier action, not an elevation.** It is not
break-glass because it never touches operational data — it writes one row to
`module_enablements` (org_id, module_name, enabled_at, enabled_by, settings), a
configuration change, not a read or write of the organisation's inventory, movements, or
audit trail. Break-glass exists to gate *reaching an organisation's operational data*
(HANDOFF section 9); enablement doesn't reach it.

**What still applies:** the action is permanently audited (writes to the central
`audit_log` like every other owner action), attributable to the acting platform owner, and
visible to the organisation's own administrators — they can always see which modules are
enabled and by whom, even though they cannot enable one themselves. No time-box, because
there is nothing to expire: the row is a standing configuration fact, not an incursion.

**Rejected alternative:** requiring elevation for enablement was considered and rejected —
it would make break-glass mean two different things (data access vs configuration) and
weaken the audit signal break-glass exists to produce: today, every break-glass event on an
organisation means "the owner touched your operational data." Folding enablement into it
would bury that signal under routine commercial actions.

---

## Summary for HANDOFF

- D1: inventory core next.
- D2: capability = module, one entity.
- D3: isolation is structural-test enforced, gate written before the first module.
- D4: enablement is standing owner-tier configuration, audited, not break-glass.

All four resolved together, as HANDOFF section 12 anticipated ("between them they define
the module boundary contract").

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

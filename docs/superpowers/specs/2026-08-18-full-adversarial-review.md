# Steward — Full Adversarial Review

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-08-18
**Scope:** Everything to this point — eleven applied migrations, 110 tests, and all design
documents including the platform and modularity design.
**Method:** Live adversarial probing of the running database, plus a contradiction hunt
across the design documents.

**One critical vulnerability found and fixed. One design contradiction that makes the
current build plan impossible. Nine further design gaps.**

---

## Part 1 — Live database attack

Thirteen attacks run against `steward-dev`.

### CRITICAL — A1. `has_permission` authorised across organisations

**Probe result, verified live:**

```
org-wide holder asked about a FOREIGN organisation's location -> true
org-wide holder asked about a NONEXISTENT location            -> true
location-scoped holder asked about a foreign location         -> false
```

**Cause.** The scope predicate short-circuited on `ra.scope_location_id is null`, which
every organisation-wide assignment satisfies. Once that branch matched, `p_location_id` was
never examined — so the function answered "yes" for any identifier the caller passed,
including one belonging to another customer and including one that did not exist.

A location-scoped holder was unaffected, because their non-null scope forced evaluation on
to the equality and subtree checks, both of which compare against their own organisation.

**Severity: latent, not exploited.** No shipped function used `has_permission` as its sole
location gate. `create_location` passes `p_parent_id` but independently re-checks that the
parent belongs to the caller's organisation — that second check is what saved it.

**Why it would have become critical.** The inventory core's `record_movement(p_location_id,
…)` has an obvious implementation that calls `has_permission('issue_stock', p_location_id)`
and trusts the answer. A staff member at one customer could then have moved another
customer's stock. The flaw was one migration away from being exploitable.

**Fixed** in `20260818064002_fix_cross_tenant_permission_scope.sql`: a named location must
exist *and* belong to the caller's organisation, evaluated before any scope branch is
considered. Three regression tests added.

**The generalisable lesson, worth carrying into every module:**

> A permission check that takes a resource identifier must validate the resource before it
> evaluates the grant. Checking "do you hold this permission" before "is this resource
> yours" makes the second check unreachable on the permissive path.

**Second-order improvement.** After the fix, `create_location` refuses a foreign parent at
the permission gate rather than at the parent lookup. The old path returned "parent location
not found in this organisation", which disclosed whether the identifier corresponded to a
real location. It now returns a permission error and reveals nothing.

### Attacks blocked

| Attack | Result |
|---|---|
| Deactivated member with a live session reads data | 0 rows — deactivation is effective |
| Session with no `sub` claim reads anything | 0 rows |
| Role with an empty permission array grants anything | false |
| Probe organisation existence via `is_member_of` | identical answer for real and fake |
| Probe role existence via `assign_role` error text | identical message — no disclosure |
| Location-scoped holder reaching a foreign location | false |
| `TRUNCATE` the audit log as `authenticated` | permission denied |
| Drop the append-only triggers as `authenticated` | must be owner |
| Redefine `write_audit` as `authenticated` | no schema access |
| Erase an audit trail by deleting its organisation | foreign key `RESTRICT` |
| Forge an audit actor | no parameter exists |
| Backdate an audit entry | server-stamped |

### Confirmed behaviour worth recording

**A2. A multi-organisation member gets a hard error, not an empty result.** Reading any
table whose policy calls `has_permission` raises *"caller is an active member of more than
one organisation"*, because `current_org_id()` refuses to guess.

This is correct today — multi-organisation membership is not supported and failing loudly
beats silently acting in an arbitrary tenant. **But it becomes a live defect the moment the
SaaS stage allows a user to belong to several customers**, and it will present as "the
application is broken for this user" rather than as a permissions message. Recorded as
design gap D7.

---

## Part 2 — Design contradictions and gaps

### CRITICAL — D1. The build sequence is impossible as written

The platform design sequences work as: module framework and **cold chain** built together,
**then** the inventory core.

Cold chain cannot be built first. Its central behaviour — *"affected batches are every batch
held in that device for the excursion's duration, determined from the movement ledger"* —
requires batches and the movement ledger. **Those are the inventory core.** Excursion-to-batch
linkage, quarantine movements, and the recall query all depend on tables that would not
exist.

This is a flaw in my own specification, not a discovery about the code, and it invalidates
section 12 of the platform design.

**Three options:**

1. **Inventory core first, then framework and cold chain.** Correct dependency order, and
   it gets usable software in front of the site sooner. Cost: the module boundary is not
   proven until later, so the core may need adjusting when the first module lands.
2. **Framework first, cold chain deferred until after the core.** Proves the framework, but
   against no real consumer — which is the failure mode the "build a module alongside it"
   decision existed to avoid.
3. **Core and framework together, cold chain immediately after.** Longest single stage, but
   the boundary is designed against the core as it is written rather than retrofitted.

**Recommendation: option 1.** The dependency is real and cannot be argued away, and the
secondary benefit — working software at the site sooner — is worth more than proving the
boundary early. The module framework is a schema-and-registry problem that does not become
harder for waiting.

### HIGH — D2. "Capability" and "module" are used interchangeably but are not defined as the same thing

The design catalogues nine *capabilities* and then specifies a *module* system with a module
registry. It never states whether a capability is a module, or whether one module provides
several capabilities.

This matters commercially: enablement, pricing and the customer-facing catalogue all attach
to whichever unit is real. **Resolution needed before the framework is built.**
Recommendation: one capability equals one module, one-to-one, and "capability" becomes
documentation vocabulary rather than a separate technical concept.

### HIGH — D3. Module isolation is asserted but the enforcement mechanism is not real

The design states a module "may not read another module's tables" and that this is enforced
by structural test. A structural test can verify schema ownership and inspect function
source text. It **cannot** prevent a `security definer` function owned by `postgres` from
reading any table in the database, because such functions bypass RLS entirely — the property
established on 2026-08-03.

The honest position: module isolation is enforced by **code review plus source inspection**,
not by the database. Either state that plainly, or make it real by owning module functions
with per-module roles that hold grants only on their own schema. The latter is achievable
and worth costing.

### HIGH — D4. Module enablement contradicts the break-glass owner design

Modules are enabled by the platform owner after purchase. The owner tier holds **no standing
access** to an organisation's data — that was the point of break-glass. Enabling a module
writes to that organisation's configuration.

Unresolved: does enablement require an elevation? If yes, every enablement needs a reason and
a time box, which is defensible but heavier. If no, the owner has a standing write capability
into every tenant and the break-glass claim is weaker than stated. **Pick one and say so.**

### MEDIUM — D5. The module registry violates the tenancy structural gate

Every table in `public` must carry `org_id`. A global module catalogue has no organisation —
it is platform-level data. It must live in `steward_private`, or be an explicitly documented
exception in the gate. Currently the design implies neither.

### MEDIUM — D6. Notification delivery has no queue or worker

Notifications are generated inside the transaction that caused them, which is correct —
an alert that can be lost is not an alert. But **delivery must not be**: an SMS gateway call
inside a stock movement transaction would hold locks on a network round trip and fail the
movement if the provider is down.

Missing: a delivery queue, a worker, retry with backoff, and a dead-letter path. Without it
the engine works in-app and breaks the first time an external channel is added.

### MEDIUM — D7. Multi-organisation membership will present as a broken application

Per A2 above. When SaaS allows a user to belong to several customers, `current_org_id()`
raising inside RLS policies means every read fails with a database error. The eventual
answer is explicit organisation selection carried in the session. **Recorded now so it is a
planned migration rather than an incident.**

### MEDIUM — D8. Audit log growth and retention are undesigned at the 10-million-record target

`audit_log` grows unboundedly and its foreign key is `RESTRICT`, so an organisation holding
audit rows can never be deleted — correct for retention, but it means offboarding a customer
has no defined path. No archival, partitioning or export-then-purge process is designed.

At the stated scale this is an operational problem, not a theoretical one.

### MEDIUM — D9. Server-side PDF generation has no costed implementation

"Server-generated PDF with a verifiable reference" implies either a headless browser or a PDF
library inside a Netlify function. Both carry real constraints — cold starts, memory limits,
execution timeouts, and bundle size. A year of a busy department's movement log is a large
document.

Needs a decision: which renderer, and whether large exports run as a background job with a
download link rather than a synchronous request.

### LOW — D10. Storage device placement and room-config versioning are ambiguous

`storage_devices` is described in the platform section without stating whether it is core or
module, and it must carry `org_id` to pass the gate. Separately, room configurations are
described as "versioned rather than edited in place" and also as editable on the fly; those
need reconciling into one rule.

### LOW — D11. `is_platform_owner_safe()` is now a redundant duplicate

It was a stub returning false while `platform_owners` did not exist. It is now identical to
`is_platform_owner()`. Keeping two names for one behaviour invites divergence. Collapse into
one after confirming no caller depends on the alias.

---

## Assessment

**The implementation held up.** Twelve of thirteen attacks were blocked outright, and the one
that succeeded was latent rather than exploitable — but it was one migration away from
becoming a cross-tenant data breach, and it was invisible to reading the code. It was found
by asking the database a question the tests had not thought to ask.

**The design did not hold up as well**, and the most serious finding is mine: the build
sequence in the platform design cannot be executed, because cold chain depends on the
inventory core that was scheduled after it. Better found now, at the cost of a paragraph,
than after a fortnight of building a module against tables that do not exist.

**Nothing found undermines the architecture.** Ledger-as-truth, the two-doors security model,
forced RLS, append-only audit, and the capability model all survive. Every finding is
resolvable at the specification or migration layer.

**Recommended order of resolution:** D1 first, since it changes what gets built next. Then
D2, D3 and D4 together, since they define the module contract. The rest are recorded and can
be resolved as their areas are built.

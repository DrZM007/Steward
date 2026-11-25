# Steward

**Multi-site inventory management for regulated environments.**

Created by Dr Ziyaad Moolla.
Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

> **Proprietary software.** No licence is granted by default. Use, copying, modification
> and distribution are prohibited without written authorisation from the Author. See
> [LICENSE](LICENSE).

---

## What it is

Steward tracks what stock is held, where it is, what condition it is in, and every change
ever made to it — with a record complete enough to answer a recall, an accountability
reconciliation, or a regulatory inspection.

It is built for organisations that cannot treat inventory as a simple count: stock that
carries batch numbers and expiry dates, units identified individually, materials held
across multiple sites and departments, and movements that must be attributable to a person
and a reason.

**Steward holds no patient data.** Stock issued for use is recorded with a reason code,
timestamp, acting staff member and batch or serial — never a patient identifier. This is a
deliberate and load-bearing boundary.

---

## Principles

**The ledger is the truth.** Stock levels are not stored and edited. They are derived from
an append-only record of movements, so history is complete by construction and no quantity
can change without a traceable reason attached.

**Security is structural, not procedural.** Every security property is enforced by a test
that fails the build, never by anyone remembering. Row-level security is forced on every
table; all writes pass through database functions that validate permission and scope; the
audit log and movement ledger are append-only by trigger, which no privilege can override.

**The system carries the complexity.** Batch selection, unit conversion and expiry rules
are handled by the system so that staff can work in the units and language they actually
use.

**Multi-tenant in shape from the first migration.** Every table is organisation-scoped,
because retrofitting tenant isolation into a live system is the migration nobody wants.

---

## Status

In development; there is no user interface yet. The database is built and verified: the
foundation (organisations, permissions, locations, audit, the platform owner tier) and the
inventory core's items, batches, serials, units of measure, holdings, movement ledger, FEFO
selection, keyset pagination, and transfers (dispatch and receipt through a system in-transit
location), with structural gates that each prove they can fail, and an adversarial review of the
core whose findings are all fixed, including what a volume measurement found in the read paths.
The collaboration stage is built in the database too: a cross-department availability directory,
requests and approvals fulfilled through transfers, and in-app notifications.
Roles and their assignments can be administered by the organisation, every role change is audited,
and no change can leave an organisation without an administrator. Places can be renamed, hidden
from discovery, deactivated and reactivated; the organisation's settings set within bounds; reason
codes relabelled and retired; categories renamed and excluded from discovery; members deactivated
and reactivated; each change audited.
A permission check can no longer be asked "held anywhere?" by accident: a check with no place is
refused, and the two questions it was mistaken for each have their own named check.
There are 95 migrations and 562 tests. The interface is still to come.
A starter brand identity is in `brand/`.

"Steward" is a working name. It has not been cleared as a trade mark, and a knockout search
rates it high-risk for commercial use (see `docs/superpowers/specs/`).

Repository documentation:

| Document | Purpose |
|---|---|
| [`AUTHORSHIP.md`](AUTHORSHIP.md) | Authorship and attribution |
| [`LICENSE`](LICENSE) | Licence terms |
| [`HANDOFF.md`](HANDOFF.md) | Current state, decisions, and environment notes; read its START HERE entry first |
| [`PRODUCT.md`](PRODUCT.md) | Product record: users, positioning, constraints, brand commitments |
| [`DESIGN.md`](DESIGN.md) | Design system record for the brand |
| [`brand/README.md`](brand/README.md) | Using and replacing brand assets |
| `docs/superpowers/specs/` | Design specifications and review records |
| `docs/superpowers/plans/` | Implementation plans |

### Checks

| Command | What it checks | When |
|---|---|---|
| `npm test` | The full suite against `steward-dev` (about 25 minutes; every test rolls back) | Before every commit that changes SQL or tests |
| `npm run probe` | Cross-tenant isolation: every client-callable definer function called with another organisation's identifiers, every client-readable table read across the boundary, with planted leaks that must be caught (about 5 minutes; one transaction, rolled back). Exit 0 clean, 1 findings, 2 the probe could not prove itself | Before every push |
| `node scripts/measure-scoped-reads.cjs 400000` | The scoped read paths at volume: seeded copies of the ledger, holdings, transfers and batches swapped in inside one rolled-back transaction (about 15 minutes, with a disk guard) | After a change to a list function, a visibility helper or a ledger index; never alongside the suite or the probe |

---

## Regulatory position

Steward can be built to support the requirements of regulated environments. It is not
certified as compliant with any regulatory standard. Any organisation deploying it is
responsible for its own validation and for obtaining any required sign-off.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Unauthorised use, reproduction, or distribution is prohibited.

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

In development. The foundation — organisations, permissions, locations, audit — is being
built and verified before the inventory core.

Repository documentation:

| Document | Purpose |
|---|---|
| [`AUTHORSHIP.md`](AUTHORSHIP.md) | Authorship and attribution |
| [`LICENSE`](LICENSE) | Licence terms |
| [`HANDOFF.md`](HANDOFF.md) | Current state, decisions, and environment notes |
| `docs/superpowers/specs/` | Design specifications and review records |
| `docs/superpowers/plans/` | Implementation plans |

---

## Regulatory position

Steward can be built to support the requirements of regulated environments. It is not
certified as compliant with any regulatory standard. Any organisation deploying it is
responsible for its own validation and for obtaining any required sign-off.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Unauthorised use, reproduction, or distribution is prohibited.

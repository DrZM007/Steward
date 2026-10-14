# A3 — foreign keys that carry the organisation

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** approved 2026-10-14 ("plan and build now"), from the Task 8 review's design finding
A3 (`docs/superpowers/specs/2026-10-13-task-8-adversarial-review.md`).
**Date:** 2026-10-14

## 1. The problem

Every one of the 33 foreign keys between two `org_id` tables references the target by `id`
alone. Nothing in the schema stops a row in organisation A from referencing a row in B; only
each function's own checks do, and Task 8 found one that did not (`assign_role`'s scope
location, fixed in `20261013150000`). The project's rule is to prefer a structural guard to a
careful function body (HANDOFF §9).

## 2. The change

1. A `UNIQUE (org_id, id)` constraint on each of the nine referenced tables: `items`,
   `units_of_measure`, `item_categories`, `locations`, `roles`, `batches`, `serials`,
   `stock_movements`, `transfers`.
2. Each of the 33 foreign keys rebuilt as `(org_id, <column>) REFERENCES <target> (org_id, id)`,
   keeping its name and its actions (all `ON DELETE RESTRICT`, `ON UPDATE NO ACTION`, none
   deferrable, read from the catalogue on 2026-10-14). `MATCH SIMPLE` keeps today's behaviour for
   nullable columns: a null reference is not checked.
3. The migration is generated from `pg_constraint`, not typed by hand, and asserts the count
   (33 keys, 9 targets) before writing.

Facts checked on 2026-10-14: no existing row references a row of another organisation, so the
new keys validate without touching data.

## 3. The gate

A structural gate: every foreign key from an `org_id` table to an `org_id` table includes
`org_id` in its key. One query text drives the gate, its coverage floor (33) and its negative
control (two probe tables joined by an `id`-only key, which the query must flag exactly). It
fails first, before the migration, for all 33 keys.

## 4. Costs and risks

- One more unique index on each of the nine targets, including the ledger: an extra index write
  per movement. Small against the ledger's existing eleven indexes.
- Adding a foreign key validates every existing row and takes a SHARE ROW EXCLUSIVE lock on both
  tables for the duration; at development scale that is seconds.
- Error text for a cross-organisation reference changes from a function's message to a 23503
  naming the same constraint; every function still checks first, so clients should not see it.

## 5. Verification

The gate red, then green; the full suite; the cross-tenant probe. One migration, one commit.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

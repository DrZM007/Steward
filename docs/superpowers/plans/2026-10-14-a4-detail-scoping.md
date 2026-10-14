# A4 — stock detail scoped to the user's departments and permissions

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-14** with these answers: Q1 handling keys **or**
`view_stock_detail`; **Q2 (b): batches and serials restricted** to those that have touched a
location the user can see (not the recommended option (a); the author chose the stricter one);
Q3 catalogue organisation-wide only; Q4 the §4 table as proposed. The author's original decision
was "detail is scoped to users' departments and/or permissions".
**Date:** 2026-10-14
**Source:** the Task 8 review's design findings A4 and A5
(`docs/superpowers/specs/2026-10-13-task-8-adversarial-review.md`); spec §7.3.

## 1. Today

A member holding no permissions at all lists every holding and movement in the organisation, every
transfer, and every batch's lot and expiry; spec §7.3 says exact quantities, batches, serials,
expiry and movement history are detail, scoped to the user's own departments. `view_stock_detail`
exists and is checked nowhere. Separately (A5), `has_permission(key, NULL)` means "held at any
scope", and nine functions use it as if it meant "held organisation-wide".

## 2. The rule

A user may see stock detail **at a location L** when either:

- **by department**: they hold any stock-handling key (`receive_stock`, `issue_stock`,
  `transfer_within_site`, `transfer_between_sites`, `adjust_stock`) at a scope covering L; or
- **by permission**: they hold `view_stock_detail` at a scope covering L.

"Covering" is `has_permission`'s existing rule: organisation-wide, at L, or at an ancestor of L.
So a Lab technician sees the Lab and its fridges; a pharmacy manager given `view_stock_detail` at
the Pharmacy sees the Pharmacy without handling its stock; an auditor with `view_stock_detail`
organisation-wide sees everything. The rule is computed once per call from the caller's
assignments (the set of scope paths), not per row.

## 3. Surfaces that change

| Surface | Today | Proposed |
|---|---|---|
| `list_stock_holdings` | every holding | holdings at visible locations; a named location that is not visible is refused like an absent one |
| `list_stock_movements`, `list_stock_movements_by_seq` | every movement | movements whose source or destination is visible |
| `list_transfers`, `list_transfer_discrepancies` | every transfer | transfers whose source or destination is visible |
| `select_batches_fefo` | allocation at any location | only at a visible location (it reveals per-batch quantities) |
| `reconcile_holdings` | `view_reports` at any scope, whole organisation when no location is given | a location: `view_reports` covering it; no location: `view_reports` organisation-wide |
| `stock_ledger_snapshots` (direct SELECT) | every balance | rows at visible locations, by RLS policy |
| `batches`, `serials` (direct SELECT) | every lot, expiry, serial and state | **Q2** below |
| in-transit stock | visible with everything | visible through the transfers that carry it, to whoever sees either end |

`items`, `locations`, units, categories and reason codes stay organisation-wide: they are the
catalogue and the location tree that every member needs to work. The availability directory
(coarse bands across departments, spec §7.3's second tier) is the collaboration stage and is not
part of this plan.

## 4. A5: what `has_permission(key, NULL)` should mean, function by function

| Function | Key | Today (anywhere) | Proposed |
|---|---|---|---|
| `list_audit_log` | `export_audit_log` | any scope reads the whole log | organisation-wide only (the log is organisation-wide content) |
| `reconcile_holdings`, no location | `view_reports` | whole organisation | organisation-wide only |
| `reactivate_serial` | `adjust_stock` | any disposed serial | at the location the serial was disposed from |
| `record_movement_impl` | `backdate_movement` | backdates anywhere the user moves stock | at the movement's location |
| `create_location`, no parent | `manage_locations` | any holder creates root sites | organisation-wide only |
| catalogue functions | `manage_item_catalogue` | any scope edits the catalogue | **Q3** below |
| `create_batch`, `create_serial` | `receive_stock` | any scope | unchanged: a department receiving stock must be able to create its batch |

The mechanism: a new `steward_private.has_permission_org_wide(key)` for the "organisation-wide"
rows, and the location-specific rows pass their location to `has_permission`. `has_permission`
itself keeps its meaning, documented.

## 5. Tests, failing first

For each surface, a member with no keys sees nothing; a Lab technician sees the Lab (and its
fridge) and not the Pharmacy; a `view_stock_detail` holder at the Pharmacy sees the Pharmacy
without any handling key; an organisation-wide holder sees all. Every refusal of a named
location answers like an absent one. Each A5 row gets a test in both directions. The cross-tenant
probe and the structural gates run unchanged; the probe's templates gain the needed keys.

## 6. Decisions for the author

- **Q1. The rule in §2**: department keys **or** `view_stock_detail` (recommended), or
  `view_stock_detail` only (handling stock would no longer show you its detail without the key).
- **Q2. Batches and serials.** (a) Keep lot, expiry, serial number and state readable
  organisation-wide: they carry no quantity or location, and receiving into a department needs to
  find an existing batch (recommended for now, revisited with the availability directory); or
  (b) restrict them to those that have touched a visible location (stricter, and costlier on every
  read).
- **Q3. The catalogue**: organisation-wide `manage_item_catalogue` only (recommended: the
  catalogue is shared, and a department admin editing it changes it for everyone), or any scope as
  today.
- **Q4.** Approve §4's other rows as proposed.

## 7. Cost and order

One migration per surface group (list functions; reconciliation and snapshots; A5), each
test-first, then the volume measurements (axis E) re-run on the scoped list functions, since the
filter adds a join to every list query.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

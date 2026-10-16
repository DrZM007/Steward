# Pharmacy fit-gap: preparation before the stock list

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Date:** 2026-10-16
**Status:** preparation only. The fit-gap itself waits for the pharmacy's stock list. Nothing in
SQL, tests or configuration was changed to write this.
**Source:** the author's "keep working on steward" while the list is awaited. The configuration
surface in §2 was read from the live `steward-dev` catalogue on 2026-10-16 (tables, enums, check
constraints, column defaults, function grants and bodies, the seeded system reason codes; no row
content), and from the core inventory design (2026-07-31, §§6, 8.5, 12) and the platform and
modularity design (2026-08-17, §§2–5). The requirements in §3 are provisional: they are what a
clinical research site's pharmacy is likely to need, to be confirmed or struck against the list
and the pharmacy contact's answers.

## 1. What the fit-gap is, and what this document does

The project record (`HANDOFF.md` §10) says departmental requirements "should arrive as
configuration against the extension points (custom attributes, per-department configuration,
configurable reason codes) — not as schema changes. If a requirement cannot be absorbed that way,
that is a design signal worth surfacing." The fit-gap maps each pharmacy requirement to one of:

- **Configuration now**: possible today with existing functions and data.
- **Small addition**: needs a script or a narrow change, no design question.
- **Planned stage**: belongs to a stage or module already on the roadmap and not yet built.
- **Design signal**: the model does not absorb it and the roadmap does not cover it; needs the
  author's decision.
- **Boundary**: outside Steward by design (no patient data).

This document does the half that needs no list: an exact account of what Steward can be configured
to do today (§2), a provisional map of likely requirements (§3), the likely columns of the list and
where each would land (§4), the procedure for reading the list (§5), and questions for the pharmacy
contact (§6).

**Configurable is not usable.** There is no interface yet. "Configuration now" means the database
holds and enforces it; pharmacy staff can use it only once the interface stage is built.

## 2. The configuration surface today

### 2.1 The three designed extension points

| Extension point (design §12) | Designed | Built (live, 2026-10-16) |
|---|---|---|
| Validated custom attributes | On items **and movements**, permitted attributes defined **per item category** | On **items only**, defined **organisation-wide**: `item_attribute_definitions` (key ≤64, label ≤200, `value_type` one of text, number, boolean, date, `is_required`), values in `items.attributes` (jsonb object) checked by `validate_item_attributes`; defined with `define_item_attribute` under `manage_item_catalogue`. Per-category definitions and movement attributes are deferred (project record §13). No organisation has a definition yet. |
| Per-department configuration | Second-person confirmation, whether expiry is mandatory, which reason codes are available, discovery visibility | **Partly.** Reason codes can be scoped to a location (`reason_codes.location_id`); a location can be private (`locations.is_private`); a category can be excluded from availability discovery (`item_categories.excluded_from_availability`). **Not built**: second-person confirmation, an expiry-mandatory switch, any department settings table. Two settings exist at organisation level only: `backdating_window` (default 72 hours) and `transfer_ageing_threshold` (default 7 days). |
| Configurable reason codes | Department vocabulary over a fixed set of system types | **Built as designed.** `reason_codes`: code ≤64, label ≤200, one of seven system types (received, issued_for_use, discarded, returned, transferred, adjusted, reversed), optional location scope, active flag; created with `create_reason_code` under `configure_departments`. Each movement type accepts only codes of its own system type (the author's strict mapping, 2026-10-14). |

Eleven system reason codes are seeded in every organisation: `purchase` Purchased, `donation`
Donated, `initial` Opening stock (all received); `used` Used (issued_for_use); `damaged` Damaged,
`discarded` Discarded, `expired` Expired (all discarded); `returned` Returned; `transfer`
Transferred; `adjustment` Stock adjustment; `correction` Correction of an error (reversed).

### 2.2 Everything else a department is set up with

- **Locations**: site (with a time zone), department, storage at any depth, each with a name (≤200)
  and a private flag; `create_location` under `manage_locations`. A fridge, a cupboard, a
  controlled-drug safe and a quarantine shelf are all storage locations. Device properties (type,
  capacity, monitored) belong to the module layer (platform design §4.1) and are not built.
- **Items**: code (≤64), name (≤200), description (≤2,000), category, base unit, tracking mode
  (quantity, batch, serial, or batch and serial; immutable once a movement exists), active flag,
  attributes. `create_item`, `update_item`, `deactivate_item` under `manage_item_catalogue`.
- **Categories**: name and the availability exclusion; `create_item_category`.
- **Units**: per organisation, with `is_discrete`; conversions versioned by `effective_from`
  (`set_unit_conversion`); a discrete unit refuses a fractional quantity.
- **Batches**: lot number (≤64) and **expiry date, which is required**, with an optional
  manufacture date; a known lot arriving with a different expiry becomes a separate, flagged batch.
- **Serials**: unique per item, with a lifecycle (held, in transit, issued, returned, disposed).
- **Roles**: data, composed from eighteen permission keys and assigned with a scope (organisation,
  site or department). Five keys are not yet checked by any function, because their features are
  not built: `view_cross_department_availability`, `raise_request`, `approve_request`,
  `perform_stocktake`, `manage_roles`.

### 2.3 Behaviour available today

Receipt; issue, with first-expiring-first batch selection (`issue_stock_fefo`); return (**inbound**:
stock coming back into a location, which needs `receive_stock`); disposal; adjustment; reversal of a
recent movement; transfers within and between sites with dispatch, receipt of an actual quantity,
shortfall reasons, cancellation and write-off. Expired batches cannot be issued for use but can be
moved to quarantine or disposed. Movements older than the backdating window need
`backdate_movement` and are flagged. Recall data is kept: every location a batch or serial has
ever been at (`batch_locations`, `serial_locations`) and every movement. Integrity checks:
`reconcile_holdings`, `reconcile_in_transit` (internal).

### 2.4 Not built, by stage

- **Collaboration**: requests and approvals between departments, notifications.
- **Stage 1b**: stocktake and variance, expiry alerting and expiry reports, manual temperature
  logging with excursions, the report and export engine (movement log, stock on hand, expiry,
  accountability reconciliation).
- **Stage 2**: suppliers, purchase orders, reorder points.
- **Stage 3**: barcode scanning workflows.
- **Module framework**, with cold chain as its first module; the controlled-substances register is
  a later module.
- **The interface.**

## 3. Likely pharmacy requirements, provisionally mapped

| # | Requirement | Provisional fit | Basis, and what to confirm |
|---|---|---|---|
| 1 | Product catalogue: name, strength, dosage form, pack | Configuration now | Items, with strength and form as text attributes or in the name; units and conversions for packs. Confirm the code scheme (an internal code, a national product code such as NAPPI, or the supplier's). |
| 2 | Lot and expiry recorded on receipt | Configuration now | Batch tracking. |
| 3 | Items with a lot number but no expiry | **Design signal** | `batches.expiry_date` is required. Confirm whether any such items exist; if they do, an invented expiry would corrupt FEFO and expiry reports. |
| 4 | Shortest-dated stock issued first; expired stock blocked | Configuration now | Built (FEFO; expiry checked in the site's time zone). |
| 5 | Storage places: fridges, freezers, cupboards, a controlled-drug safe | Configuration now | Storage locations; device properties wait for the module layer. |
| 6 | Investigational product kept separate per study | Configuration now | One item per study's supply, or a `study` attribute, and separate storage locations. Confirm how the pharmacy separates stock today. |
| 7 | A study reference recorded on each issue | Planned stage | Movement attributes are designed but deferred. Today only `external_reference` (free text, ≤200) exists. See #9. |
| 8 | Dispensing recorded per participant (investigational product accountability) | **Boundary** | Steward records an issue with reason, time, staff member and batch, never a participant (design §2). The participant-level dispensing log stays in the study's own records. Confirm the pharmacy accepts that split. Participant columns in the list are never imported. |
| 9 | Free-text fields could carry participant identifiers | **Design signal** | `external_reference`, transfer cancellation and discrepancy reasons, reversal reasons and item descriptions accept free text. The no-patient-data boundary is enforced by the schema having no such field; nothing stops a participant number being typed into one of these. For the author, later: interface guidance, a format rule on `external_reference`, or both. |
| 10 | Stock returned to a sponsor, depot or supplier | **Design signal** | The `return` movement is inbound (no source location, a destination, `receive_stock`). An outbound return would have to be booked as a disposal (reported as discarded) or an issue (reported as issued for use), and both misstate accountability. Confirm whether and how often this happens. |
| 11 | Destruction witnessed by a second person | Planned stage | Disposal exists; second-person confirmation is designed as per-department configuration and the controlled register, neither built. |
| 12 | Scheduled-substance register (running balance, dual custody, sequential entries) | Planned stage | The controlled-substances register capability (platform design §2.1), not started. Interim: a category excluded from availability, a private safe location, its own reason codes. Confirm which registers are kept and in what legal form; Steward's developer cannot certify compliance (design §2). |
| 13 | Fridge temperature logs, excursions, quarantine of affected stock | Planned stage | Cold chain module; manual logging is stage 1b. Interim: a quarantine storage location, so moving affected stock there is a recorded movement. |
| 14 | Periodic stock counts | Planned stage | Stocktake is stage 1b. Interim: adjustments with a reason. |
| 15 | Reorder levels | Planned stage | Stage 2 or the consumables module. |
| 16 | Expiry report and short-dated warnings | Planned stage | Stage 1b; the data exists. |
| 17 | Accountability reconciliation per study and period | Planned stage | The report engine is stage 1b; the ledger already supports opening balance, receipts, issues, adjustments and closing balance. |
| 18 | Requests from other departments | Planned stage | Collaboration stage. |
| 19 | Loading current stock at go-live | Small addition | The seeded `initial` (Opening stock) code exists; each line becomes one receipt with its own client-generated id, so a rerun is harmless. No bulk loader exists; a script reading the reviewed list is the addition. |
| 20 | Counting tablets, issuing packs | Configuration now | Units and versioned conversions. A discrete unit refuses a fraction, so confirm whether tablets are ever split. |
| 21 | Supplier, unit cost, order numbers | Planned stage | Stage 2. Today an order or delivery-note number fits `external_reference` on the receipt. |
| 22 | Stock held at more than one site | Configuration now | Sites, and transfers between sites. |

## 4. Likely columns of the list, and where each would land

| Column (likely) | Lands in | Note |
|---|---|---|
| Product name | `items.name` | |
| Code | `items.code` or a text attribute | Depends on #1's answer |
| Strength, dosage form | Text attributes, or the name | |
| Pack size, unit | Units and a conversion | |
| Batch or lot | `batches.lot_number` | |
| Expiry | `batches.expiry_date` | A blank expiry on a lotted line is #3 |
| Quantity on hand | The opening receipt's quantity, in base units | |
| Storage place | A storage location | |
| Schedule | A category (excluded from availability) and an attribute | |
| Study or protocol | An item per study, or an attribute | Referred to by category in chat and docs |
| Storage condition | A text attribute | Cold chain later |
| Supplier, cost, reorder level | Not stored today | Stage 2; left out of the load |
| Participant, patient or prescriber | **Never imported** | Checked from the headers before any content is read |
| Staff names | Not imported | Users are memberships, not data in the list |

## 5. Procedure when the list arrives

1. The author saves it **outside the repository**, at a path the author chooses. It is never
   committed and never copied into the repository or a folder inside it.
2. **First read: structure only.** Sheet names, column headers and row count; no cell content is
   printed.
3. **Patient-data check, from the headers.** A participant-, patient- or prescriber-shaped column
   stops the work until the author decides; such a column is never read.
4. Content is then read column by column for mapping. Chat, documents and commits quote counts and
   categories, never rows; study identifiers, staff names and the organisation's name are referred
   to by category.
5. The fit-gap is written to `docs/superpowers/specs/<date>-pharmacy-fit-gap.md`, each requirement
   carrying one of the five fits in §1 and each gap a recommendation. Nothing is built from it
   without a plan the author approves.

## 6. Questions for the pharmacy contact

1. Which items carry a lot number but no expiry date? (#3)
2. How is each study's investigational product kept separate today: separate stock, shelves, or
   labels? (#6)
3. Is stock returned to sponsors, depots or suppliers, and how is that recorded now? (#10)
4. Which registers are kept (scheduled substances, destruction, temperature), on paper or
   electronically, and who signs them? (#11–13)
5. Are tablets ever split? (#20)
6. Which actions are checked by a second person? (#11, #12)
7. Which fridges, freezers and safes hold stock, and is stock held at more than one site? (#5, #22)
8. What do monitors and inspectors ask to see? (#17)

## 7. What changes now

Nothing. Three design signals are recorded for the fit-gap to confirm or dismiss: a lot without an
expiry (#3), free text as a channel for identifiers (#9), and outbound returns (#10). None is
proposed for building until the list and the answers show it is real.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

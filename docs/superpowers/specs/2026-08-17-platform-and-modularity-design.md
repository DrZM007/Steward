# Steward — Platform and Modularity Design

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see LICENSE.

**Date:** 2026-08-17
**Status:** Design, pending review. No implementation until reviewed.
**Supersedes nothing.** Extends `2026-07-31-steward-core-inventory-design.md`, which remains
the authority on the inventory core.

---

## 1. What changed, and why this document exists

The core design describes an inventory system for a clinical research organisation. The
intent has widened: Steward is to be the only inventory management system an organisation
of any size needs — multi-purpose, future-proof, and personalisable per customer.

That is a platform, not a feature set. It has to be designed before the inventory core is
built, because the core is where module boundaries are first tested and retrofitting a
module system afterwards would mean unpicking it. This is the same reasoning that put
multi-tenancy into the first migration.

**The scope is deliberately bounded.** This document covers the platform: the capability
model, the module system, the first module, storage configuration, notifications, printing,
scale, authorship marks, and the review regime. The interface and the user manuals are a
separate document, written after this one, because they depend on what modules actually do.

---

## 2. The central insight: capabilities, not verticals

The obvious way to build this is one module per industry — a Lab module, a Pharmacy module,
a Kitchen module, an IT module. That is the wrong decomposition, and it would produce a
codebase that grows linearly with every market entered.

**"Cold chain in a lab" and "cold chain in a butcher" are the same mechanics.** Monitored
storage, a temperature range, excursions, and stock that becomes unusable when the range is
breached. The vocabulary differs; the behaviour does not. The same is true of a
controlled-substance register and a firearms register: dual custody, sequential numbering,
periodic reconciliation.

So Steward ships **capabilities**, and a vertical is a *configuration* of capabilities.

| Vertical | Capabilities it enables |
|---|---|
| Clinical laboratory | Temperature control, calibration, hazardous materials, consumables |
| Pharmacy | Temperature control, controlled register, expiry, consumables |
| Kitchen / catering | Temperature control, expiry, allergen data, consumables |
| IT department | Serial and asset tracking, checkout and return, warranty |
| Maintenance / workshop | Checkout and return, spare parts, calibration, serial tracking |
| Office and stationery | Consumables only — the simplest possible configuration |
| Veterinary | Temperature control, controlled register, expiry, consumables |
| Dental | Temperature control, expiry, calibration, consumables |
| Butchery / food production | Temperature control, expiry, traceability, allergen data |
| Brewery / distillery | Temperature control, batch genealogy, excise register |
| Chemicals / industrial | Hazardous materials, expiry, consumables |
| Warehouse (dry goods) | Consumables and serial tracking only — no cold chain |
| Cleaning / janitorial | Consumables, hazardous materials |
| Vehicle fleet | Serial and asset tracking, calibration/service scheduling, checkout and return |
| Facilities / PPE | Consumables, checkout and return, expiry (PPE has shelf life) |
| Library / education resources | Checkout and return, serial tracking |
| Events / AV equipment | Checkout and return, serial tracking, calibration |
| Construction / site tools | Checkout and return, serial tracking, calibration |

*Added 2026-08-20, per the author's own suggestion pass — same capability reuse, no new
mechanics.*

**The commercial consequence is the point.** A customer with a dry warehouse never sees or
pays for cold chain. A dental practice and a veterinary clinic buy almost the same set. And
entering a new industry is usually a configuration exercise rather than a development
project.

### 2.1 The capability catalogue

Each is specified in full when it is built. Named and defined here so the module framework
is designed against the real set rather than against cold chain alone.

**Temperature-controlled storage.** Storage devices with target ranges, readings (manual
now, sensor-fed later), excursion detection, linkage from an excursion to the batches
affected, and a quarantine path. *First module — specified in full in section 5.*

**Controlled substances register.** Sequentially numbered register entries, dual-custody
confirmation on defined movements, running balance, periodic reconciliation, and a
discrepancy workflow. Applies equally to scheduled drugs, firearms, precious metals and
any high-value controlled asset.

**Calibration and service scheduling.** Instruments and equipment with calibration due
dates, service intervals, certificates, and a block on using an out-of-calibration
instrument.

**Checkout and return.** Items issued to a person and expected back — tools, IT equipment,
loan instruments. Tracks who holds what, overdue returns, and condition on return.

**Hazardous materials.** Safety data sheets attached to items, hazard classification,
incompatible-storage warnings, and disposal routes with required documentation.

**Consumables and replenishment.** Reorder points, par levels, usage-rate calculation and
suggested order quantities. The most widely applicable capability — nearly every customer
enables it.

**Serial and asset tracking.** Individually identified units with a lifecycle, assignment,
warranty and depreciation data. Already partly present in the inventory core; the module
extends it with asset-specific fields.

**Allergen and dietary data.** Allergen declarations on items, cross-contamination
warnings, and dietary classification. Kitchen, catering and food production.

**Batch genealogy.** Input batches consumed to produce output batches, giving forward and
backward traceability through a production step. Brewing, food production, compounding.

---

## 3. The module system

### 3.1 What a module is

A module is a named, versioned unit that may:

- create its own tables in its own schema
- register its own permission keys
- register its own reason codes and item attributes
- write to the **central** audit log
- raise notifications through the central engine
- add its own screens to the interface
- define configuration an organisation sets

A module **may not**:

- alter core tables or core functions
- read another module's tables directly
- bypass the permission model, the audit log, or row-level security
- write to the movement ledger except through the core movement functions
- exist without an organisation having it explicitly enabled

Those prohibitions are the boundary contract, and each is enforced by a structural test
rather than by convention.

### 3.2 Schema isolation

Each module owns a schema named `module_<name>` — `module_cold_chain`,
`module_controlled_register`. Core tables stay in `public`; internal core helpers stay in
`steward_private`.

This makes the boundary mechanical rather than aspirational: a module writing to a core
table is visible in a catalogue query, and a structural test can fail the build on it.

Every module table carries `org_id`, has RLS enabled and forced, and is subject to the same
grant rules as core — no client role holds anything beyond `SELECT`.

### 3.3 The module registry

```
modules              -- catalogue: name, display name, version, description,
                        is_private, owner_org_id (null unless private)
module_enablements   -- org_id, module_name, enabled_at, enabled_by, settings jsonb
```

**Enablement is controlled by the platform owner, not the customer.** A module is switched
on after purchase. This keeps commercial control while there is no billing system, and it
means enablement is an owner-tier action — audited, attributable, and visible to the
organisation.

**Private modules** are marked `is_private` with an `owner_org_id`, and can only be enabled
for that organisation. This is what makes bespoke development for a single customer real:
their module lives in its own schema, is invisible to every other customer, and does not
pollute the shared catalogue.

### 3.4 Extending permission keys

The core's `permission_key` is a Postgres enum, which a module cannot extend. Changing it
to text would weaken the core's guarantee that the permission surface is finite and
enumerable.

**Resolution: a second, module-scoped permission space.**

```
module_permission_keys  -- module_name, key, description
module_role_permissions -- role_id, module_name, key
```

Core permissions stay an enum, checked by `has_permission()`. Module permissions are
registered rows, checked by `has_module_permission(module, key, location)`. Both are
subject to the same scope rules and the same no-escalation rule: a user cannot grant a
module permission they do not hold.

The core surface stays finite and testable; modules extend without touching it.

### 3.5 Audit integration

**Module events write to the central `public.audit_log`.** Decided 2026-08-16 and already
built for: `entity_table` is `text` rather than an enum so a module can name its own
tables, and a nullable `module` column identifies the writer.

Rationale: modules integrate into the whole rather than sitting beside it. A fragmented
audit trail is the worse failure under inspection — an inspector asks one question and must
get one answer.

The append-only triggers apply identically to module writes. No module is exempt.

### 3.6 Versioning and upgrade

Each module carries a version. Module migrations live in `supabase/migrations/modules/<name>/`
and are applied in order, independently of core migrations.

A module declares a minimum core version it requires. Enabling a module against an older
core fails with a clear message rather than breaking at runtime.

This is what "future-proof, easy to ship new features" means concretely: a new module, or a
new version of one, is a set of migrations in its own schema plus a registry row. It does
not touch core, so it cannot break a customer who has not enabled it.

---

## 4. Storage configuration

The requirement: an authorised user sets up the areas they have bought the system for — two
fridges, a freezer, three shelves, four cupboards — names each, logs what is inside with
all relevant information and a notes field, and saves it as a room configuration that can be
updated on the fly with permission and an audit trail.

### 4.1 Storage devices are locations

A storage device is a `location` of kind `storage`, which the core already supports at
arbitrary depth. The module layer adds device properties:

```
storage_devices  -- location_id, device_type, manufacturer, model, serial,
                    capacity, capacity_unit, notes, installed_at, is_monitored
```

`device_type` is configurable data, not an enum — fridge, freezer, cold room, dry store,
cupboard, shelf, rack, cabinet, safe, tank, bay. Customers add their own.

**Contents are flat within a device.** Stock sits in the device rather than in compartments
inside it. This is the decision taken: it covers the overwhelming majority of real cases
with far less setup burden on staff, and where a customer genuinely needs shelf-level
precision, the location tree already allows a shelf to be created as a child location.
Nothing is foreclosed.

### 4.2 Room configurations

A room configuration is a named, saved set of storage devices within a department, so a
department can be set up once and reproduced — useful for a second site, or for restoring a
known-good arrangement.

Configurations are versioned rather than edited in place. Changing one creates a new
version referencing the previous, with the acting user, timestamp and reason recorded.
Editing on the fly is permitted with `manage_locations`, and every change writes to the
audit log.

### 4.3 Item information and notes

Every storage device and every stock record carries a notes field, and the core's validated
custom attributes let a department define additional fields per item category without a
schema change.

---

## 5. First module: cold chain

Built alongside the module framework, because a framework with no consumer is usually wrong
in ways only a real module reveals. Cold chain is the capability the most industries share,
and it is the one with direct operational experience behind it.

### 5.1 Tables — schema `module_cold_chain`

```
monitored_devices     -- location_id, target_min_c, target_max_c, tolerance_minutes,
                         reading_interval_minutes, is_active
readings              -- device_id, temperature_c, recorded_at, recorded_by, source,
                         notes
excursions            -- device_id, started_at, ended_at, min_c, max_c, severity,
                         status, resolution, resolved_by, resolved_at
excursion_batches     -- excursion_id, batch_id, assessment, outcome
```

`source` distinguishes a manual reading from a sensor-fed one. **Sensor integration writes
the same records a human would**, so adding hardware later requires no data-model change —
only an ingestion adapter.

### 5.2 Behaviour

**Recording a reading** outside the target range opens an excursion, or extends the open one
if within the tolerance window. Returning inside the range closes it.

**Excursion severity** derives from magnitude and duration against the device's tolerance,
so a fridge door left open for two minutes is not treated as a cold-chain failure.

**Affected batches** are every batch held in that device for the excursion's duration,
determined from the movement ledger rather than from current holdings — stock that was there
and has since moved is still affected, and that is exactly the question a recall asks.

**Assessment and outcome** are recorded per batch: still usable, quarantine, or dispose.
Quarantine moves stock to a quarantine location through a normal movement, so the ledger
stays the single source of truth.

**Notifications** fire on excursion open, on excursion unresolved beyond a threshold, and on
a device with no reading recorded within its expected interval — a silent sensor is itself a
finding.

### 5.3 Permission keys registered by the module

`record_reading`, `resolve_excursion`, `assess_affected_batch`, `configure_monitoring`.

---

## 6. Notification engine

One engine, many delivery adapters, preferences per user **and** per event type.

### 6.1 Model

```
notification_types        -- key, module (null for core), description, default_channels
notification_preferences  -- user_id, type_key, channel, is_enabled
notifications             -- org_id, recipient_user_id, type_key, subject_table,
                             subject_id, payload jsonb, created_at, read_at
notification_deliveries   -- notification_id, channel, status, attempted_at,
                             delivered_at, error
```

Separating the notification from its deliveries is what allows one event to reach a person
by several routes with independent success, retry and failure states.

### 6.2 Channels

**In-app** ships first — a notification centre with unread indicators. No external
dependency, no cost, works immediately.

**Email, SMS/WhatsApp, and mobile push** are adapters implementing the same delivery
interface. Each is added without touching the engine. The preference model accommodates all
of them from day one so nothing needs restructuring when they arrive.

An organisation sets which channels are available; a user chooses among those per event
type. A fridge excursion can go to SMS at 2am while a low-stock warning stays in-app.

### 6.3 Event types at launch

Expiry approaching, stock below reorder point, stock request raised, request approved or
declined, transfer dispatched, transfer received, transfer overdue in transit, stocktake
variance found, temperature excursion opened, excursion unresolved, device reading overdue,
integrity reconciliation mismatch, owner elevation raised against your organisation.

Modules register their own types. The catalogue is data, so a new alert is a row rather than
a deployment.

### 6.4 A deliberate constraint

Notifications are generated from database events inside the same transaction as the change.
An alert that can be lost because a separate process failed is not an alert.

---

## 7. Printing

**Both routes, for two genuinely different needs.**

**Browser print** for everyday use — a print stylesheet so an assistant who wants a shelf
list gets one immediately, with no infrastructure.

**Server-generated PDF** for anything official: consistent output regardless of machine,
a header carrying organisation, site, period, generating user and timestamp, and a content
reference plus checksum so a printed document can later be verified as one the system
produced. That last property is what makes a printout usable in an inspection.

Both carry the authorship mark described in section 9.

Every report type is printable. Any user may print what they are permitted to see — printing
adds no visibility beyond the reader's existing scope, and every generation is audited.

---

## 8. Scale

**Design target: 10 million stock records**, with movement history proportionate. That
comfortably covers a warehouse holding hundreds of thousands of distinct items across years
of trading.

Concretely this means: no unbounded queries anywhere; keyset pagination rather than `OFFSET`
on every list; covering indexes for each access pattern named in the core design; the `ltree`
GiST index for subtree rollups; partial indexes on active rows; and periodic aggregate
snapshots so a stock-on-hand query never scans the full ledger.

Partitioning of the ledger by time is **designed for but not implemented** — the table is
shaped so partitioning can be introduced without rewriting queries, and the trigger point is
recorded rather than guessed at now.

**No artificial limits** on item counts, locations, users, or movements. Where a limit
exists it is a configuration value with a sensible default, never a hard-coded constant.

---

## 9. Authorship and provenance marks

Attribution is integral to the work and protected under the licence. Four layers, so that
removing one does not remove attribution.

**Database-level marks.** Schema comments naming the author; comments on every table and
function; and a `provenance` table recording the author, copyright, licence and build
identity. These survive a schema copy — someone lifting the database design carries the
attribution with it.

**Output marks.** Every generated PDF and CSV carries a discreet authorship mark — a small
`ZM` monogram in the footer of a PDF, and a provenance comment line in a CSV header. Present
on every output, unobtrusive in normal use.

**Canary markers.** Deliberate, harmless, distinctive choices — particular constraint names,
specific error-message phrasings, a characteristic ordering — that identify the work if it
appears elsewhere. The cartographer's trap-street technique, applied to a schema. Recorded
in a document not published with the source.

**Build and runtime marks.** Authorship in the application's about screen, page metadata,
a response header, and a console banner.

All are verified by tripwire tests, extending the existing twelve. Removing or weakening any
of them is a material breach under licence section 4, and the tests are named in that clause.

**These marks are honest.** They attribute; they do not deceive a user or misrepresent what
the software does.

---

## 10. Testing and review regime

Applied to every module and every security-relevant change, without exception.

### 10.1 Three passes

**Pass 1 — design review, before any code.** Read the specification against the
requirements. Look for gaps, contradictions, and state transitions described only in their
happy path. Findings resolved into the spec.

**Pass 2 — implementation review, against the spec.** Automated tests plus a manual read of
the code against what it was supposed to do. Does the implementation match, and does the
test actually assert what its name claims?

**Pass 3 — adversarial, on the live database, with fresh eyes.** Attack the running system
as though unfamiliar with the code. Enumerate what the database actually grants rather than
what the migrations intended.

**Pass 3 is not optional and is not a formality.** The critical `TRUNCATE` vulnerability — an
ordinary staff member able to destroy every organisation's locations and roles — was
invisible in passes 1 and 2. It was in what the database granted, not in what any file said.

### 10.2 The standing rule

> For anything security-critical, ask the database what is true rather than asking the code
> what was intended.

### 10.3 Stress and error checking

- **Concurrency:** every write path tested with simultaneous callers.
- **Volume:** query plans checked against a seeded dataset at the 10-million-record design
  target, asserting index use rather than sequential scans.
- **Fault injection:** connection loss mid-transaction, replayed operations, clock skew.
- **Boundary values:** zero, negative, maximum, null and empty for every input.
- **Permission matrix:** every permission key against every role, both directions.
- **Cross-tenant:** every function and table probed for leakage between organisations.
- **Module boundary:** every module tested for the prohibitions in section 3.1.

### 10.4 Structural gates

The existing gates run on every change and extend to modules: RLS enabled and forced, no
grant beyond `SELECT`, no `anon` execute, pinned `search_path`, `org_id` present,
`timestamptz` only, `NULLS NOT DISTINCT` on nullable unique constraints, cross-scope test
coverage for every `security definer` function, and authorship marks intact.

New gates for the module system: no module table outside its own schema, no module reading
another module's tables, no module writing core tables directly, and every module permission
key registered.

---

## 11. What this document does not cover

- **Interface design and user manuals** — their own document, written next, because they
  depend on what modules do. Manuals will be written in plain, step-by-step language
  throughout, accessible to everyday staff, with deeper sections for administrators,
  auditors and IT in the same voice.
- **Billing and self-serve enablement** — deferred. The platform owner enables modules after
  purchase.
- **Sensor hardware integration** — the data model accommodates it; the ingestion adapter is
  a later stage.
- **Offline device queueing** — unchanged from the core design: the operation-log shape
  supports it, implementation deferred.

---

## 12. Sequencing

**Superseded 2026-08-20 — see
`docs/superpowers/specs/2026-08-20-d1-d4-module-boundary-decisions.md`.** The order below
(module framework and cold chain before the inventory core) was found impossible by the
2026-08-18 full adversarial review: cold chain excursion tracking is defined against
batches and the movement ledger (section 5.2, "affected batches ... determined from the
movement ledger"), and both live in the inventory core, which this sequencing scheduled
second. Retained here struck through for the record; do not build against it.

~~1. This document reviewed — pass 1, before any code.~~ done, via the 2026-08-18
adversarial review, which functioned as pass 1 and found the below.
~~2. Module framework and cold chain built together, test-first.~~ impossible as written.
~~3. Inventory core, now with module boundaries proven against a real consumer.~~

**Corrected order:**

1. **Inventory core** — items, batches, serials, units of measure, holdings, movement
   ledger. No module dependency; this is what the foundation was built to carry.
2. **Module framework and cold chain**, built together, now with a real movement ledger to
   test the boundary contract against.
3. **Interface and manuals** — their own design document first.
4. **Further capabilities**, each as a module, each cheap because the framework is settled.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

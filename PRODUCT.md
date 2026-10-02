# Product

<!-- impeccable:product-schema 1 -->

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](LICENSE) and [AUTHORSHIP.md](AUTHORSHIP.md).

## Platform

web

## Stack

Planned, not yet scaffolded: React + TypeScript frontend hosted on Netlify, over the
Postgres-on-Supabase backend in this repo. No frontend code exists yet.

## Users

Staff in lab, pharmacy and stock rooms at multi-site, multi-department organisations,
recording stock received, issued, moved, adjusted and disposed of, dozens of times a day,
often on shared workstations. Staff may have very low computer literacy. Organisation
administrators configure locations, roles, reason codes and item catalogues. The platform
owner enables modules per organisation.

First deployment is the author's own clinical research site, then the wider company, then
other organisations after field testing.

## Product Purpose

Be the only inventory system an organisation of any size needs: multi-site,
multi-department, auditable, personalisable per customer, and sellable as SaaS. Success is
a stock ledger staff trust and an inspector can question with one answer.

## Positioning

Capabilities, not verticals. Cold chain in a lab and cold chain in a butcher are the same
mechanics in different vocabulary, so an industry is a configuration of capability modules
rather than a separate product. The brand is **industry-neutral from day one** (confirmed
2026-10-01). It must not read as clinical-only, because the same identity has to serve a
lab, a pharmacy, a butcher, a brewery or a workshop without replacement.

## Operating Context

- Stock is spoken about in the units people physically handle; the system converts.
- FEFO picks the batch; expired stock can be quarantined or disposed of, not issued.
- Every movement is an append-only ledger entry with reason code, time, acting staff
  member, and batch or serial.
- Outputs include browser-printed lists and server PDFs carrying a verifiable reference.
- Sites may sit in different timezones from the database (South Africa against Ireland).

## Capabilities and Constraints

- **No patient data, ever.** No patient identifier, name, participant code or clinical
  detail anywhere, including example content, placeholder copy and imagery.
- Multi-tenant in shape from the first migration; one organisation today.
- Screens are tasks, not tables; the system carries the complexity.
- Region `eu-west-1`; no African region exists on the platform.
- Undecided: session idle timeout for shared workstations; retention periods; departmental
  requirements (arriving as configuration, not schema).

## Brand Commitments

- Name: **Steward** (renamed from Warden 2026-07-31; "warden" reads as enforcement in South
  African and British English). Do not revert. The name describes managing stores on behalf
  of others.
- **Standalone brand with a customer-logo slot** (confirmed 2026-10-01): Steward is its own
  identity, with a designed slot for each customer organisation's logo in the header and on
  PDFs.
- **Authorship is discreet** (confirmed 2026-10-01): the Steward logo carries no name. A
  separate small ZM monogram marks PDFs and an about line; every asset carries authorship
  in its metadata, all tripwire-tested. Authorship notices are integral to the work and must
  not be removed (`tests/structural/authorship.test.ts`).

## Evidence on Hand

No customers, testimonials, deployments, pricing or screenshots exist yet. None may be
invented for imagery, mockups or marketing copy.

## Product Principles

1. Prefer a structural guarantee to a careful procedure — in data and in interface alike.
2. The system carries the complexity so a low-literacy user does not have to.
3. One record, one answer: nothing fragments the audit trail.
4. Industry is configuration, never a fork.
5. Refuse rather than guess, and say what to do instead.

## Accessibility & Inclusion

Very low computer literacy is a stated design constraint. Shared clinical workstations.
No formal standard has been set yet; record one before the interface stage.

# Authorship

**Steward — Multi-Site Inventory Management System**

Created by **Dr Ziyaad Moolla**.

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

---

## Overview

Steward was created by Dr Ziyaad Moolla with the assistance of various tools.

The system's concept, requirements, architecture, security model, data model, staged
delivery plan, and every design decision recorded in this repository originate with and
were directed by the Author.

---

## Scope of authorship

The Author's authorship covers, without limitation:

- The concept and product direction, including the modular capability architecture
  intended to serve laboratories, pharmacies, stores and other regulated environments
  from a single system
- The requirements, gathered from operational practice in a clinical research setting
- The system architecture, including the decision that all trusted logic resides in
  database functions and that row-level security guards the direct data path
- The security model, including the permission and scope design, the platform owner
  break-glass tier, and the append-only audit and ledger design
- The data model, including the location hierarchy, the tracking-mode design for
  quantity, batch and serial stock, and the ledger-as-truth principle
- The regulatory posture, including the decision that no patient data is ever stored
- The usability constraints, including the requirement that the system absorb technical
  complexity rather than pushing it onto staff with basic computer literacy
- The staged delivery plan and all specification and review documents in `docs/`

---

## Attribution notices

Authorship notices appear throughout this repository: in the licence, in source and
migration headers, in test files, in configuration, and in documentation.

These notices are integral to the work and are protected under the licence and under
applicable copyright law, including moral rights of attribution.

**They must not be removed, altered, obscured, or circumvented.**

Automated tests in `tests/structural/authorship.test.ts` verify that these notices remain
present. Disabling, weakening, or deleting those tests is itself a breach of the licence.

---

## Brand assets

The Steward brand pack in `brand/` (symbol, wordmark, lockups, icons, images, and the ZM
authorship seal) was created by the Author and is covered by the same reservation of rights.
The wordmark is drawn as original paths; no typeface is embedded in any mark.

Each asset carries its authorship in four layers:

- SVG `<title>` and `<desc>` crediting the Author, and `<metadata>` carrying the copyright
- PNG `Author`, `Copyright` and `Source` text chunks
- a provenance canary, `steward-provenance:dzm-2026`, in every master and every output
- the ZM seal on official output

`tests/structural/brand.test.ts` verifies every layer, and that the built files come from the
current sources. The same protection applies to those tests as to the ones below.

---

## Licence

This software is proprietary. No licence is granted by default, and no right to use,
copy, modify, or distribute it arises from possession of or access to it.

See [LICENSE](LICENSE) for full terms.

Licensing enquiries should be directed to the Author.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 2a: the two missing movement types (finding A2).
--
-- Spec 6.6: "One append-only table expresses every stock change, distinguished
-- by type: receipt, issue, transfer, adjustment, disposal, return."
--
-- disposal and return were absent. The consequence was not cosmetic: with no
-- disposal type, discarding stock had to be recorded as an issue or an
-- adjustment, which made the 'disposed' serial state unreachable BY
-- CONSTRUCTION and made spec 8.5's reporting split — "issued for use" versus
-- "discarded" versus "returned" — impossible to compute from the ledger.
--
-- ---------------------------------------------------------------------------
-- WHY THIS IS ITS OWN MIGRATION, AND MUST STAY ITS OWN MIGRATION.
--
-- A value added to an enum by ALTER TYPE cannot be used in the same
-- transaction that adds it, and the Supabase migration runner wraps each
-- migration in one transaction. Referencing 'disposal' in the same file that
-- adds it fails at apply time with:
--
--   unsafe use of new value "disposal" of enum type movement_type
--
-- Verified against this database rather than assumed. Postgres 12+ exempts the
-- case where the enum TYPE is also created in that transaction, which is why a
-- careless probe appears to disprove the rule — the first probe written for
-- this plan did exactly that and passed for a reason unrelated to the
-- question.
--
-- So: values here, every use of them in 20260820201000.
-- ---------------------------------------------------------------------------

alter type public.movement_type add value if not exists 'disposal';
alter type public.movement_type add value if not exists 'return';

-- transfer_out and transfer_in are retained as the two halves of the spec's
-- single "transfer": spec 6.7 mandates a dispatched-then-received state
-- machine, and one enum value cannot express both legs. reversal is retained
-- because spec 6.6 requires "an optional reference to a movement it reverses",
-- and a reversal must be distinguishable from the adjustment it is not.

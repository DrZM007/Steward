-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 5: two integrity controls that were procedural
-- where they needed to be structural.
--
-- Findings C3 (reversal uniqueness) and C5 (conversion factors append-only).

-- ---------------------------------------------------------------------------
-- C3 — one reversal per movement, enforced by the database.
--
-- reverse_movement guards with `select 1 ... where reverses_id = $1`, a
-- check-then-act with no lock. Two concurrent reversals of the same movement
-- can both read "not yet reversed" and both proceed, double-reversing the
-- stock: a receipt of ten reversed twice removes twenty.
--
-- The guard stays, because it produces a comprehensible error. But the
-- guarantee moves into an index, which is the only thing that holds under
-- concurrency. This is the same shift the holdings upsert made: a check that
-- races is an optimisation, not a control.
-- ---------------------------------------------------------------------------

create unique index stock_movements_one_reversal_per_movement
  on public.stock_movements (reverses_id)
  where reverses_id is not null;

comment on index public.stock_movements_one_reversal_per_movement is
  'Steward — created by Dr Ziyaad Moolla. Makes "a movement is reversed at most once" true under concurrency; the check in reverse_movement only makes the failure legible.';

-- ---------------------------------------------------------------------------
-- C5 — conversion factors genuinely versioned.
--
-- Spec 6.3: "Conversion factors are versioned rather than edited, so historic
-- movements always resolve using the factor that applied at the time."
--
-- unit_conversions carried a table comment asserting "Versioned; never updated
-- in place" and nothing enforcing it. By this repo's own doctrine — a table
-- owner keeps full rights regardless of grants — a comment is not a control,
-- and every movement's historic correctness rests on this one.
--
-- The unique constraint matters as much as the triggers. Without it two
-- factors can share an effective_from, and convert_quantity's
-- `order by effective_from desc limit 1` then chooses between them
-- arbitrarily: the same historic question returns different answers on
-- different days. That is precisely the failure the spec sentence exists to
-- prevent, and it would be invisible until two reports disagreed.
-- ---------------------------------------------------------------------------

create trigger unit_conversions_no_update
  before update on public.unit_conversions
  for each row execute function steward_private.reject_mutation();

create trigger unit_conversions_no_delete
  before delete on public.unit_conversions
  for each row execute function steward_private.reject_mutation();

create trigger unit_conversions_no_truncate
  before truncate on public.unit_conversions
  for each statement execute function steward_private.reject_mutation();

alter table public.unit_conversions
  add constraint unit_conversions_one_factor_per_moment
  unique (org_id, from_unit_id, to_unit_id, effective_from);

comment on table public.unit_conversions is
  'Steward — created by Dr Ziyaad Moolla. Append-only by trigger, not by convention: every historic movement resolves through this table.';

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Every foreign key between two organisation-scoped tables carries org_id, so
-- no row in one organisation can reference a row in another, on any path.
--
-- WHY. Task 8 (2026-10-13) found that all 33 such keys referenced their target
-- by id alone. Only each function's own checks stopped a cross-organisation
-- reference, and assign_role's scope location did not check: an assignment in
-- one organisation could point at another's location, pinning it against
-- deletion and acting as an existence oracle (fixed in 20261013150000). The
-- project's rule is to prefer a structural guard to a careful function body.
-- The author approved this on 2026-10-14 (plan:
-- docs/superpowers/plans/2026-10-14-a3-tenant-keys.md).
--
-- WHAT. A UNIQUE (org_id, id) on each referenced table, then each key rebuilt
-- as (org_id, column) REFERENCES target (org_id, id) under its own name and
-- with its own actions. MATCH SIMPLE keeps today's behaviour for nullable
-- columns: a null reference is not checked. Generated from pg_constraint on
-- 2026-10-14; no existing row referenced another organisation's row, so every
-- key validates against the data as it stands. A structural gate now asserts
-- the rule for every future key.
-- ---------------------------------------------------------------------------

-- 1. The unique keys the composite references need.

alter table public.batches add constraint batches_org_id_id_key unique (org_id, id);
alter table public.item_categories add constraint item_categories_org_id_id_key unique (org_id, id);
alter table public.items add constraint items_org_id_id_key unique (org_id, id);
alter table public.locations add constraint locations_org_id_id_key unique (org_id, id);
alter table public.roles add constraint roles_org_id_id_key unique (org_id, id);
alter table public.serials add constraint serials_org_id_id_key unique (org_id, id);
alter table public.stock_movements add constraint stock_movements_org_id_id_key unique (org_id, id);
alter table public.transfers add constraint transfers_org_id_id_key unique (org_id, id);
alter table public.units_of_measure add constraint units_of_measure_org_id_id_key unique (org_id, id);

-- 2. Each foreign key rebuilt on (org_id, column), name and actions kept.

alter table public.batches
  drop constraint batches_item_id_fkey,
  add constraint batches_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id)
    on delete restrict on update no action;

alter table public.items
  drop constraint items_base_unit_id_fkey,
  add constraint items_base_unit_id_fkey foreign key (org_id, base_unit_id)
    references public.units_of_measure (org_id, id)
    on delete restrict on update no action;

alter table public.items
  drop constraint items_category_id_fkey,
  add constraint items_category_id_fkey foreign key (org_id, category_id)
    references public.item_categories (org_id, id)
    on delete restrict on update no action;

alter table public.locations
  drop constraint locations_parent_id_fkey,
  add constraint locations_parent_id_fkey foreign key (org_id, parent_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.reason_codes
  drop constraint reason_codes_location_id_fkey,
  add constraint reason_codes_location_id_fkey foreign key (org_id, location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.role_assignments
  drop constraint role_assignments_role_id_fkey,
  add constraint role_assignments_role_id_fkey foreign key (org_id, role_id)
    references public.roles (org_id, id)
    on delete restrict on update no action;

alter table public.role_assignments
  drop constraint role_assignments_scope_fk,
  add constraint role_assignments_scope_fk foreign key (org_id, scope_location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.serials
  drop constraint serials_batch_id_fkey,
  add constraint serials_batch_id_fkey foreign key (org_id, batch_id)
    references public.batches (org_id, id)
    on delete restrict on update no action;

alter table public.serials
  drop constraint serials_item_id_fkey,
  add constraint serials_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id)
    on delete restrict on update no action;

alter table public.stock_holdings
  drop constraint stock_holdings_batch_id_fkey,
  add constraint stock_holdings_batch_id_fkey foreign key (org_id, batch_id)
    references public.batches (org_id, id)
    on delete restrict on update no action;

alter table public.stock_holdings
  drop constraint stock_holdings_item_id_fkey,
  add constraint stock_holdings_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id)
    on delete restrict on update no action;

alter table public.stock_holdings
  drop constraint stock_holdings_location_id_fkey,
  add constraint stock_holdings_location_id_fkey foreign key (org_id, location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.stock_holdings
  drop constraint stock_holdings_serial_id_fkey,
  add constraint stock_holdings_serial_id_fkey foreign key (org_id, serial_id)
    references public.serials (org_id, id)
    on delete restrict on update no action;

alter table public.stock_ledger_snapshots
  drop constraint stock_ledger_snapshots_batch_id_fkey,
  add constraint stock_ledger_snapshots_batch_id_fkey foreign key (org_id, batch_id)
    references public.batches (org_id, id)
    on delete restrict on update no action;

alter table public.stock_ledger_snapshots
  drop constraint stock_ledger_snapshots_item_id_fkey,
  add constraint stock_ledger_snapshots_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id)
    on delete restrict on update no action;

alter table public.stock_ledger_snapshots
  drop constraint stock_ledger_snapshots_location_id_fkey,
  add constraint stock_ledger_snapshots_location_id_fkey foreign key (org_id, location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.stock_ledger_snapshots
  drop constraint stock_ledger_snapshots_serial_id_fkey,
  add constraint stock_ledger_snapshots_serial_id_fkey foreign key (org_id, serial_id)
    references public.serials (org_id, id)
    on delete restrict on update no action;

alter table public.stock_movements
  drop constraint stock_movements_batch_id_fkey,
  add constraint stock_movements_batch_id_fkey foreign key (org_id, batch_id)
    references public.batches (org_id, id)
    on delete restrict on update no action;

alter table public.stock_movements
  drop constraint stock_movements_from_location_id_fkey,
  add constraint stock_movements_from_location_id_fkey foreign key (org_id, from_location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.stock_movements
  drop constraint stock_movements_item_id_fkey,
  add constraint stock_movements_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id)
    on delete restrict on update no action;

alter table public.stock_movements
  drop constraint stock_movements_reverses_id_fkey,
  add constraint stock_movements_reverses_id_fkey foreign key (org_id, reverses_id)
    references public.stock_movements (org_id, id)
    on delete restrict on update no action;

alter table public.stock_movements
  drop constraint stock_movements_serial_id_fkey,
  add constraint stock_movements_serial_id_fkey foreign key (org_id, serial_id)
    references public.serials (org_id, id)
    on delete restrict on update no action;

alter table public.stock_movements
  drop constraint stock_movements_to_location_id_fkey,
  add constraint stock_movements_to_location_id_fkey foreign key (org_id, to_location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.transfer_discrepancies
  drop constraint transfer_discrepancies_receipt_movement_id_fkey,
  add constraint transfer_discrepancies_receipt_movement_id_fkey foreign key (org_id, receipt_movement_id)
    references public.stock_movements (org_id, id)
    on delete restrict on update no action;

alter table public.transfer_discrepancies
  drop constraint transfer_discrepancies_transfer_id_fkey,
  add constraint transfer_discrepancies_transfer_id_fkey foreign key (org_id, transfer_id)
    references public.transfers (org_id, id)
    on delete restrict on update no action;

alter table public.transfers
  drop constraint transfers_batch_id_fkey,
  add constraint transfers_batch_id_fkey foreign key (org_id, batch_id)
    references public.batches (org_id, id)
    on delete restrict on update no action;

alter table public.transfers
  drop constraint transfers_dispatch_movement_id_fkey,
  add constraint transfers_dispatch_movement_id_fkey foreign key (org_id, dispatch_movement_id)
    references public.stock_movements (org_id, id)
    on delete restrict on update no action;

alter table public.transfers
  drop constraint transfers_from_location_id_fkey,
  add constraint transfers_from_location_id_fkey foreign key (org_id, from_location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.transfers
  drop constraint transfers_item_id_fkey,
  add constraint transfers_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id)
    on delete restrict on update no action;

alter table public.transfers
  drop constraint transfers_serial_id_fkey,
  add constraint transfers_serial_id_fkey foreign key (org_id, serial_id)
    references public.serials (org_id, id)
    on delete restrict on update no action;

alter table public.transfers
  drop constraint transfers_to_location_id_fkey,
  add constraint transfers_to_location_id_fkey foreign key (org_id, to_location_id)
    references public.locations (org_id, id)
    on delete restrict on update no action;

alter table public.unit_conversions
  drop constraint unit_conversions_from_unit_id_fkey,
  add constraint unit_conversions_from_unit_id_fkey foreign key (org_id, from_unit_id)
    references public.units_of_measure (org_id, id)
    on delete restrict on update no action;

alter table public.unit_conversions
  drop constraint unit_conversions_to_unit_id_fkey,
  add constraint unit_conversions_to_unit_id_fkey foreign key (org_id, to_unit_id)
    references public.units_of_measure (org_id, id)
    on delete restrict on update no action;

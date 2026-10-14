-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- List functions planned per call, and transfers indexed for department and
-- open-transfer lists (axis E remedy R3; plan
-- docs/superpowers/plans/2026-10-14-axis-e-remedies.md, approved 2026-10-14).
--
-- THE COST. At 37,110 transfers in one organisation
-- (docs/superpowers/plans/2026-10-14-axis-e-volume.md section 8) every department
-- transfer list, and every overdue-only list, walked the whole transfer history,
-- and the plan cache had switched list_transfers to generic plans, under which
-- its catch-all filters ($1 is null or status = $1) cannot be index conditions:
-- the measurement's index on open transfers went unused.
--
-- THE CHANGE. All six list functions are planned per call
-- (plan_cache_mode = force_custom_plan; D2's section 8.7.3 proposed this as a
-- guard, and this is the evidence one of them does switch). Transfers gain an
-- index per end, newest first, and an index of open transfers only. Cost: three
-- index writes per transfer. Comments extended from the live ones.
-- ---------------------------------------------------------------------------

alter function list_audit_log(uuid,integer) set plan_cache_mode = force_custom_plan;

comment on function list_audit_log(uuid,integer) is
  'Keyset page over the audit log, newest first, for the caller''s organisation only. The cursor is the id alone, for the precision reason recorded in 20260907110000. The export_audit_log check in the body IS the control, since the matching RLS policy cannot fire on a BYPASSRLS path; a test asserts the function refuses without it. Since 20261014102000 it needs export_audit_log organisation-wide: the log is organisation-wide content (Task 8 A5). Since 20261014122000 (axis E remedy R3) it is planned per call (plan_cache_mode = force_custom_plan): under a generic plan its catch-all filters cannot use an index, and the plan cache did switch list_transfers to generic plans at volume.';

alter function list_stock_holdings(uuid,uuid,uuid,integer) set plan_cache_mode = force_custom_plan;

comment on function list_stock_holdings(uuid,uuid,uuid,integer) is
  'Keyset page over the holdings cache. Ordered by id, which carries no meaning but is total and stable, and that is all a cursor requires. Reproduces the RLS policy it replaces exactly: organisation membership, no more. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one. Since 20261014122000 (axis E remedy R3) it is planned per call (plan_cache_mode = force_custom_plan): under a generic plan its catch-all filters cannot use an index, and the plan cache did switch list_transfers to generic plans at volume.';

alter function list_stock_movements(uuid,uuid,uuid,integer) set plan_cache_mode = force_custom_plan;

comment on function list_stock_movements(uuid,uuid,uuid,integer) is
  'Keyset page over the ledger in business time, newest first, ordered (occurred_at desc, id desc). THE CURSOR IS THE ID ALONE and the timestamp is looked up here: exchanging the timestamp lost microseconds through a client that stores it as a millisecond Date, which silently ended pages early wherever rows shared a timestamp. Safe because the ledger is append-only, so the cursor row cannot vanish. Reproduces the RLS policy it replaces exactly: organisation membership, no more. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one. Since 20261014122000 (axis E remedy R3) it is planned per call (plan_cache_mode = force_custom_plan): under a generic plan its catch-all filters cannot use an index, and the plan cache did switch list_transfers to generic plans at volume.';

alter function list_stock_movements_by_seq(bigint,integer) set plan_cache_mode = force_custom_plan;

comment on function list_stock_movements_by_seq(bigint,integer) is
  'Keyset page over the ledger in insertion order, for replay, export and reconciliation. Distinct from list_stock_movements because a backdated movement takes a high seq and an old occurred_at, so business time and ledger order genuinely differ. seq is globally unique rather than per organisation, so the cursor may carry another tenant''s value; the org predicate is unconditional and the cursor only positions the scan. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one. Since 20261014122000 (axis E remedy R3) it is planned per call (plan_cache_mode = force_custom_plan): under a generic plan its catch-all filters cannot use an index, and the plan cache did switch list_transfers to generic plans at volume.';

alter function list_transfer_discrepancies(uuid,uuid,integer) set plan_cache_mode = force_custom_plan;

comment on function list_transfer_discrepancies(uuid,uuid,integer) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the discrepancy records of one of the caller''s transfers, oldest first. A foreign transfer is refused with the same message as an absent one, so this cannot probe another tenant''s transfers. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one. Since 20261014122000 (axis E remedy R3) it is planned per call (plan_cache_mode = force_custom_plan): under a generic plan its catch-all filters cannot use an index, and the plan cache did switch list_transfers to generic plans at volume.';

alter function list_transfers(transfer_status,boolean,uuid,integer) set plan_cache_mode = force_custom_plan;

comment on function list_transfers(transfer_status,boolean,uuid,integer) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the caller''s transfers, newest first, ordered (dispatched_at desc, id desc); the cursor is the id alone, for the precision reason recorded in 20260907110000. p_overdue_only is the spec 6.7 ageing report: open transfers dispatched longer ago than the organisation''s transfer_ageing_threshold. Reads by organisation membership, as the ledger list functions do. A foreign cursor is refused with the same message as an absent one. Since 20261014101000 it returns only stock detail at locations the caller may see (a stock-handling key or view_stock_detail covering them), and refuses a location they cannot see exactly as an absent one. Since 20261014122000 (axis E remedy R3) it is planned per call (plan_cache_mode = force_custom_plan): under a generic plan its catch-all filters cannot use an index, and the plan cache did switch list_transfers to generic plans at volume.';

create index transfers_from_time_idx
  on public.transfers (org_id, from_location_id, dispatched_at desc, id desc);

create index transfers_to_time_idx
  on public.transfers (org_id, to_location_id, dispatched_at desc, id desc);

create index transfers_open_idx
  on public.transfers (org_id, dispatched_at desc, id desc)
  where status in ('dispatched', 'part_received');

comment on index public.transfers_from_time_idx is
  'Steward — created by Dr Ziyaad Moolla. Axis E remedy R3 (20261014122000): transfers out of a location, newest first, for department transfer lists.';

comment on index public.transfers_to_time_idx is
  'Steward — created by Dr Ziyaad Moolla. Axis E remedy R3 (20261014122000): transfers into a location, newest first, for department transfer lists.';

comment on index public.transfers_open_idx is
  'Steward — created by Dr Ziyaad Moolla. Axis E remedy R3 (20261014122000): open transfers only, newest first, so the dispatched and overdue lists read what is open rather than the whole history. Usable only under custom plans, hence the list functions'' plan_cache_mode.';

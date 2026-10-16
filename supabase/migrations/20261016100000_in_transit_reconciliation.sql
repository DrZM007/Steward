-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- A standing in-transit reconciliation, and the ledger's duplicate reversal
-- index dropped (Follow-ups F1 and F3,
-- docs/superpowers/plans/2026-10-16-optional-follow-ups.md sections 1 and 3,
-- approved 2026-10-16).
--
-- F1, THE GAP. reconcile_holdings compares holdings with the ledger, so it
-- cannot see a transfer record that disagrees with the ledger. That is how
-- Task 8's D1 hid: a retried receipt counted 3 units as 6 on the transfer with
-- one ledger leg, or a cancellation closed a transfer with no leg, and
-- reconciliation stayed clean because the ledger was right. D1 is fixed; the
-- eight transfers its reproductions left in the concurrency organisation still
-- disagree, and nothing would notice a new one.
--
-- F1, THE CHANGE. steward_private.reconcile_in_transit(p_org_id) checks the
-- invariant Task 8 axis C checked by hand: per placement (item, batch, serial),
-- what sits at the organisation's in-transit location equals what its open
-- transfers (dispatched or part received) say is outstanding. Per placement,
-- not per transfer, because only the dispatch leg is linked to its transfer.
-- It returns only the placements that disagree. Like reconcile_holdings_full it
-- takes the organisation as a parameter and is granted to NO client role: the
-- argued exception in the organisation-parameter gate.
--
-- F3. stock_movements_reverses_idx has the same column and predicate as the
-- unique stock_movements_one_reversal_per_movement and was never scanned (D2,
-- 2026-10-12, section 8.7.4: drop it when another ledger migration is due).
-- ---------------------------------------------------------------------------

create function steward_private.reconcile_in_transit(p_org_id uuid)
returns table (item_id uuid, batch_id uuid, serial_id uuid, in_transit numeric, outstanding numeric)
language sql
stable
security definer
set search_path = ''
as $function$
  -- p_org_id is accepted here, and this is the argued exception the gate
  -- requires: the function is granted to NO client role, so the parameter is a
  -- value supplied by a trusted owner-tier caller rather than a scope asserted
  -- by an untrusted one. Granting it to authenticated would let any member read
  -- another organisation's stock in transit.
  select x.item_id, x.batch_id, x.serial_id, sum(x.held), sum(x.owed)
  from (
    -- What the ledger has put in transit, as the holdings record it.
    select h.item_id, h.batch_id, h.serial_id, h.quantity as held, 0::numeric as owed
    from public.stock_holdings h
    join public.locations l on l.id = h.location_id and l.org_id = h.org_id
    where h.org_id = p_org_id and l.kind = 'in_transit'
    union all
    -- What the open transfers say is still on its way.
    select t.item_id, t.batch_id, t.serial_id, 0::numeric,
           t.quantity - t.quantity_received - t.quantity_returned - t.quantity_written_off
    from public.transfers t
    where t.org_id = p_org_id and t.status in ('dispatched', 'part_received')
  ) x
  -- GROUP BY treats nulls as equal, so a quantity-tracked item's placement
  -- (no batch, no serial) is one group.
  group by x.item_id, x.batch_id, x.serial_id
  having sum(x.held) <> sum(x.owed);
$function$;

comment on function steward_private.reconcile_in_transit(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Whole-organisation in-transit reconciliation (Follow-up F1, 20261016100000): per placement, the holding at the organisation''s in-transit location against the outstanding total of its open transfers (quantity less received, returned and written off); returns only the placements that disagree. The check reconcile_holdings cannot make, since a transfer record can disagree with a correct ledger (Task 8 D1). NOT granted to any client role: it takes the organisation as a parameter and is reserved for scheduled and owner-tier use.';

revoke execute on function steward_private.reconcile_in_transit(uuid) from public, anon, authenticated;

drop index public.stock_movements_reverses_idx;

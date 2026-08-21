-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Inventory core, Task 4: stock holdings.
--
-- Design spec 6.5. This table is a CACHE, maintained transactionally by the
-- movement functions and reconstructible from the ledger. The ledger is the
-- source of truth; holdings exist so that "what is on this shelf right now"
-- does not require summing every movement ever recorded.
--
-- Nothing writes here except steward_private.apply_holding_delta, and that is
-- called only from the movement functions arriving in Task 5.

create table public.stock_holdings (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete restrict,
  location_id  uuid not null references public.locations(id) on delete restrict,
  item_id      uuid not null references public.items(id) on delete restrict,
  batch_id     uuid references public.batches(id) on delete restrict,
  serial_id    uuid references public.serials(id) on delete restrict,
  quantity     numeric not null check (quantity > 0),
  updated_at   timestamptz not null default now(),

  -- NULLS NOT DISTINCT is load-bearing, not stylistic.
  --
  -- Batch and serial are null for quantity-tracked items, and SQL treats
  -- nulls as distinct by default — so under a plain UNIQUE, two rows for the
  -- same item at the same location, both with null batch and null serial,
  -- would NOT violate the constraint. The failure would be silent and severe:
  -- every receipt of gloves or disposables (the highest-volume stock in the
  -- building) creates another row, ON CONFLICT never fires because there is
  -- no conflict, and stock levels come to depend on summing rows that were
  -- meant to be unique.
  --
  -- Postgres 15+ only. This project runs 17.6.
  constraint stock_holdings_unique_placement
    unique nulls not distinct (location_id, item_id, batch_id, serial_id)
);

comment on table public.stock_holdings is
  'Steward — created by Dr Ziyaad Moolla. Derived cache of the movement ledger; never written directly by clients.';

create index stock_holdings_item_idx     on public.stock_holdings (org_id, item_id);
create index stock_holdings_location_idx on public.stock_holdings (location_id, item_id);
create index stock_holdings_batch_idx    on public.stock_holdings (batch_id) where batch_id is not null;

alter table public.stock_holdings enable row level security;
alter table public.stock_holdings force row level security;

create policy stock_holdings_select on public.stock_holdings
  for select
  using (org_id = steward_private.current_org_id());

-- ---------------------------------------------------------------------------
-- The upsert.
--
-- INSERT ... ON CONFLICT DO UPDATE rather than select-then-insert-or-update,
-- because row locking protects an EXISTING row and does nothing for a row
-- that does not yet exist. Two simultaneous first receipts of the same item,
-- batch and location would both find nothing, both attempt an insert, and one
-- would fail on the uniqueness constraint. The upsert makes creation and
-- update a single atomic operation, so the second caller updates the row the
-- first just created rather than colliding with it.
--
-- Deliberately in steward_private: this is an internal mechanism of the
-- movement functions, not an operation a client may invoke. Recording a
-- movement is the only way stock levels change, because a holding altered
-- without a corresponding ledger entry is precisely the drift this design
-- exists to prevent.
-- ---------------------------------------------------------------------------

create function steward_private.apply_holding_delta(
  p_org_id uuid,
  p_location_id uuid,
  p_item_id uuid,
  p_batch_id uuid,
  p_serial_id uuid,
  p_delta numeric
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_existing  numeric;
  v_resulting numeric;
begin
  if p_delta = 0 then
    raise exception 'a holding delta of zero has no meaning' using errcode = '22023';
  end if;

  -- A serial identifies exactly one physical unit, so it can only ever be
  -- present or absent. Any other quantity describes a state that cannot
  -- exist on a shelf.
  if p_serial_id is not null and abs(p_delta) <> 1 then
    raise exception 'a serial-tracked movement must be exactly one unit, not %', p_delta
      using errcode = '22023';
  end if;

  if p_delta > 0 then
    -- The only path that can create a row, and therefore the only path where
    -- the race exists. ON CONFLICT DO UPDATE makes creation and increment one
    -- atomic operation.
    insert into public.stock_holdings
      (org_id, location_id, item_id, batch_id, serial_id, quantity, updated_at)
    values
      (p_org_id, p_location_id, p_item_id, p_batch_id, p_serial_id, p_delta, now())
    on conflict on constraint stock_holdings_unique_placement
    do update set quantity   = public.stock_holdings.quantity + excluded.quantity,
                  updated_at = now()
    returning quantity into v_resulting;

    if p_serial_id is not null and v_resulting > 1 then
      raise exception 'a serial-tracked holding cannot exceed quantity one'
        using errcode = '22023';
    end if;

    return;
  end if;

  -- Negative delta. The row must already exist, so there is nothing to
  -- create and the lock is sufficient — FOR UPDATE serialises concurrent
  -- issues against the same holding, which is what stops two callers each
  -- taking the last unit.
  select h.quantity into v_existing
  from public.stock_holdings h
  where h.location_id = p_location_id
    and h.item_id = p_item_id
    and h.batch_id is not distinct from p_batch_id
    and h.serial_id is not distinct from p_serial_id
  for update;

  if v_existing is null then
    raise exception
      'insufficient stock: nothing is held at this location for this item'
      using errcode = '22023';
  end if;

  v_resulting := v_existing + p_delta;

  if v_resulting < 0 then
    raise exception
      'insufficient stock: % held, % requested — a holding cannot go negative',
      v_existing, abs(p_delta)
      using errcode = '22023';
  end if;

  -- Zero is a real and expected outcome: the last unit left the shelf. The
  -- row is removed rather than kept at zero, so a holdings query returns what
  -- is actually held and not a list of everything ever stocked. The quantity
  -- check constraint requires this — a zero row could not be stored anyway.
  if v_resulting = 0 then
    delete from public.stock_holdings h
    where h.location_id = p_location_id
      and h.item_id = p_item_id
      and h.batch_id is not distinct from p_batch_id
      and h.serial_id is not distinct from p_serial_id;
  else
    update public.stock_holdings h
    set quantity = v_resulting, updated_at = now()
    where h.location_id = p_location_id
      and h.item_id = p_item_id
      and h.batch_id is not distinct from p_batch_id
      and h.serial_id is not distinct from p_serial_id;
  end if;
end;
$$;

-- Reconciliation — holdings summed against the ledger that produced them —
-- ships in Task 5 alongside the ledger itself. It is deliberately NOT stubbed
-- here: a reconciliation function that cannot see the ledger has nothing to
-- compare against and would return "no discrepancies" for every input, which
-- is the most dangerous possible answer from an integrity check.

grant select on public.stock_holdings to authenticated;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- apply_holding_delta is deliberately NOT granted to authenticated. It is
-- called by the movement functions, which run as the owner. A client able to
-- call it directly could move stock without writing a ledger entry.

-- Reasserted after the blanket revoke above, as every migration in this repo
-- must do.
grant execute on function steward_private.is_member_of(uuid)                          to authenticated;
grant execute on function steward_private.current_org_id()                            to authenticated;
grant execute on function steward_private.my_permissions()                            to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid)  to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                         to authenticated;
grant execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text)
  to authenticated;
grant execute on function steward_private.is_platform_owner()      to authenticated;
grant execute on function steward_private.is_platform_owner_safe() to authenticated;
grant execute on function steward_private.is_elevated_for(uuid)    to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)     to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;
grant execute on function public.create_unit_of_measure(text, text) to authenticated;
grant execute on function public.set_unit_conversion(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.convert_quantity(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.create_item(text, text, text, text, uuid, public.tracking_mode)
  to authenticated;
grant execute on function public.update_item(uuid, text, text, text, public.tracking_mode)
  to authenticated;
grant execute on function public.deactivate_item(uuid)                 to authenticated;
grant execute on function public.create_batch(uuid, text, date, date)  to authenticated;
grant execute on function public.create_serial(uuid, text, uuid)       to authenticated;

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- reconcile_holdings was a denial-of-service primitive.
--
-- Measured on synthetic volume during the 2026-08-20 performance review:
--
--   2,000,000 movements -> 5,084 ms
--     two Parallel Seq Scans (one per UNION ALL branch of movement_effects),
--     1.5M rows aggregated, HashAggregate spilling to disk
--     (Batches: 17, Disk Usage: 3360kB), external merge sort
--
-- Extrapolating linearly to the 10,000,000-record design target in the
-- platform design section 8: roughly 25-30 seconds PER CALL, and growing with
-- the ledger forever. The function is granted to authenticated, so any holder
-- of view_reports could issue it repeatedly and consume the database.
--
-- There is no predicate to index around: it is a full aggregate over an
-- organisation's entire history by construction. Indexes cannot fix a query
-- whose job is "read everything".
--
-- The platform design already anticipated this and the clause went
-- unimplemented:
--
--   "no unbounded queries anywhere ... and periodic aggregate snapshots so a
--    stock-on-hand query never scans the full ledger"
--
-- So this migration does two things: bounds what an ordinary caller can ask
-- for, and lays the watermark that makes snapshots possible.

-- ---------------------------------------------------------------------------
-- The monotonic sequence.
--
-- A snapshot is worthless without a way to say "sum only what arrived after
-- it". occurred_at cannot serve: it is client-supplied within the backdating
-- window, so a backdated movement can land BEFORE a snapshot that has already
-- been taken, and would then be counted twice or not at all. recorded_at is
-- server-stamped but not unique and not ordered under concurrency.
--
-- GENERATED ALWAYS, so a client cannot choose its own sequence and hide a
-- movement behind a snapshot watermark.
-- ---------------------------------------------------------------------------

alter table public.stock_movements
  add column seq bigint generated always as identity;

comment on column public.stock_movements.seq is
  'Monotonic insertion order, server-assigned. The watermark a ledger snapshot resumes from; occurred_at cannot serve because backdating lets it precede an existing snapshot.';

create unique index stock_movements_seq_idx on public.stock_movements (seq);
create index stock_movements_org_seq_idx on public.stock_movements (org_id, seq);

-- ---------------------------------------------------------------------------
-- Snapshots.
--
-- A snapshot records a balance per placement as at a watermark. Reconciliation
-- then sums only the movements after that watermark, which turns "scan all
-- history" into "scan since the last snapshot".
--
-- Deliberately NOT wired into a scheduler here: there is no job runner in this
-- repo yet, and inventing one to satisfy a performance fix would be building
-- infrastructure nobody asked for. The table and the refresh function exist so
-- the snapshot can be taken by whatever runs jobs when that arrives; until
-- then reconciliation is bounded by scope instead, which is the part that
-- closes the denial of service.
-- ---------------------------------------------------------------------------

create table public.stock_ledger_snapshots (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references public.organisations(id) on delete restrict,
  location_id   uuid not null references public.locations(id) on delete restrict,
  item_id       uuid not null references public.items(id) on delete restrict,
  batch_id      uuid references public.batches(id) on delete restrict,
  serial_id     uuid references public.serials(id) on delete restrict,
  balance       numeric(20,6) not null,
  -- Every movement with seq <= this is already folded into `balance`.
  through_seq   bigint not null,
  taken_at      timestamptz not null default now(),

  constraint stock_ledger_snapshots_one_per_placement
    unique nulls not distinct (org_id, location_id, item_id, batch_id, serial_id)
);

comment on table public.stock_ledger_snapshots is
  'Steward — created by Dr Ziyaad Moolla. Folded ledger balances as at a watermark, so reconciliation need not scan all history. Implements the "periodic aggregate snapshots" clause of the platform design section 8.';

create index stock_ledger_snapshots_org_idx on public.stock_ledger_snapshots (org_id, location_id);

alter table public.stock_ledger_snapshots enable row level security;
alter table public.stock_ledger_snapshots force row level security;

create policy stock_ledger_snapshots_select on public.stock_ledger_snapshots
  for select using (org_id = steward_private.current_org_id());

grant select on public.stock_ledger_snapshots to authenticated;

-- ---------------------------------------------------------------------------
-- Bounded reconciliation.
--
-- An ordinary caller must name a location or an item. The unbounded whole-
-- organisation form is not merely discouraged — it is refused, because a
-- control that is "discouraged" is one that gets called anyway.
--
-- The signature changes from () to (p_location_id, p_item_id), so callers are
-- forced to state a scope rather than defaulting into the expensive path.
-- ---------------------------------------------------------------------------

drop function if exists steward_private.reconcile_holdings();

create function steward_private.reconcile_holdings(
  p_location_id uuid default null,
  p_item_id uuid default null
)
returns table (
  location_id uuid,
  item_id uuid,
  batch_id uuid,
  serial_id uuid,
  held numeric,
  ledger numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant, per the rule the ordering gate now enforces.
  if p_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if p_item_id is not null and not exists (
    select 1 from public.items i
    where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission('view_reports', p_location_id) then
    raise exception 'not permitted: view_reports is required to reconcile holdings'
      using errcode = '42501';
  end if;

  if p_location_id is null and p_item_id is null then
    raise exception
      'reconciliation must name a location or an item: an unbounded reconciliation scans the whole ledger and is reserved for scheduled and owner-tier use'
      using errcode = '22023';
  end if;

  return query
    with ledger as (
      select e.location_id, e.item_id, e.batch_id, e.serial_id,
             sum(e.signed_quantity) as ledger_qty
      from steward_private.movement_effects e
      where e.org_id = v_org_id
        and (p_location_id is null or e.location_id = p_location_id)
        and (p_item_id is null or e.item_id = p_item_id)
      group by 1, 2, 3, 4
    ),
    held as (
      select h.location_id, h.item_id, h.batch_id, h.serial_id, h.quantity
      from public.stock_holdings h
      where h.org_id = v_org_id
        and (p_location_id is null or h.location_id = p_location_id)
        and (p_item_id is null or h.item_id = p_item_id)
    )
    select coalesce(held.location_id, ledger.location_id),
           coalesce(held.item_id,     ledger.item_id),
           coalesce(held.batch_id,    ledger.batch_id),
           coalesce(held.serial_id,   ledger.serial_id),
           coalesce(held.quantity,    0),
           coalesce(ledger.ledger_qty, 0)
    from held
    full outer join ledger
      on  ledger.location_id = held.location_id
      and ledger.item_id     = held.item_id
      and ledger.batch_id    is not distinct from held.batch_id
      and ledger.serial_id   is not distinct from held.serial_id
    where coalesce(held.quantity, 0) <> coalesce(ledger.ledger_qty, 0);
end;
$$;

-- ---------------------------------------------------------------------------
-- The unbounded form, for the owner tier and for whatever takes snapshots.
--
-- Same query with no scope requirement, deliberately NOT granted to
-- authenticated. Separating it by GRANT rather than by a flag inside one
-- function means an ordinary caller cannot reach the expensive path at all,
-- which is stronger than asking it not to.
-- ---------------------------------------------------------------------------

create function steward_private.reconcile_holdings_full(p_org_id uuid)
returns table (
  location_id uuid,
  item_id uuid,
  batch_id uuid,
  serial_id uuid,
  held numeric,
  ledger numeric
)
language sql
stable
security definer
set search_path = ''
as $$
  -- p_org_id is accepted here, and this is the argued exception the gate
  -- requires: the function is granted to NO client role, so the parameter is
  -- a value supplied by a trusted scheduled caller rather than a scope
  -- asserted by an untrusted one. Granting this to authenticated would restore
  -- both the denial of service and a cross-tenant read in one step.
  with ledger as (
    select e.location_id, e.item_id, e.batch_id, e.serial_id,
           sum(e.signed_quantity) as ledger_qty
    from steward_private.movement_effects e
    where e.org_id = p_org_id
    group by 1, 2, 3, 4
  ),
  held as (
    select h.location_id, h.item_id, h.batch_id, h.serial_id, h.quantity
    from public.stock_holdings h
    where h.org_id = p_org_id
  )
  select coalesce(held.location_id, ledger.location_id),
         coalesce(held.item_id,     ledger.item_id),
         coalesce(held.batch_id,    ledger.batch_id),
         coalesce(held.serial_id,   ledger.serial_id),
         coalesce(held.quantity,    0),
         coalesce(ledger.ledger_qty, 0)
  from held
  full outer join ledger
    on  ledger.location_id = held.location_id
    and ledger.item_id     = held.item_id
    and ledger.batch_id    is not distinct from held.batch_id
    and ledger.serial_id   is not distinct from held.serial_id
  where coalesce(held.quantity, 0) <> coalesce(ledger.ledger_qty, 0);
$$;

comment on function steward_private.reconcile_holdings_full(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Whole-organisation reconciliation. NOT granted to any client role: it scans the entire ledger and is reserved for scheduled and owner-tier use.';

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

-- Only the newly created functions need a grant; the blanket revoke does not
-- strip `authenticated` (probed 2026-08-20). reconcile_holdings_full is
-- deliberately absent.
grant execute on function steward_private.reconcile_holdings(uuid, uuid) to authenticated;

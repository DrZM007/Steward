-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Task 6 Phase 2: the transfer state machine's tables, and the functions that
-- read them.
--
-- Plan: docs/superpowers/plans/2026-10-13-task-6-transfers.md §4.2. The write
-- functions follow in the next migration, with the ledger-rule changes they
-- depend on.
--
-- WHY THE READ FUNCTIONS SHIP WITH THE TABLES. Both tables grow without bound,
-- so after D2 they are read only through keyset list functions, never by a
-- direct SELECT. The structural gate allows a table to be unreadable only if it
-- names the list function that replaces the direct read, and that function
-- must exist. Shipping the tables first would leave them unreadable by accident.
--
-- STRUCTURAL GUARDS, NOT CAREFUL BODIES (standing rule 6). The status is tied to
-- the quantities by a CHECK, so no function can leave a transfer claiming
-- 'received' with stock still outstanding, however it is written. The
-- discrepancy record is evidence and is append-only by trigger, including
-- against TRUNCATE.
-- ---------------------------------------------------------------------------

create type public.transfer_status as enum (
  'dispatched',     -- nothing yet accounted for
  'part_received',  -- some received, the rest outstanding (a discrepancy exists)
  'received',       -- all of it received
  'cancelled',      -- all of it returned to the source
  'closed'          -- fully accounted for by a mix of receipt, return and write-off
);

alter table public.organisations
  add column transfer_ageing_threshold interval not null default interval '7 days',
  add constraint organisations_transfer_ageing_threshold_positive
    check (transfer_ageing_threshold > interval '0');

comment on column public.organisations.transfer_ageing_threshold is
  'Spec 6.7: an open transfer older than this is surfaced as overdue by '
  'list_transfers(p_overdue_only => true). Default 7 days (author, 2026-10-13). No '
  'setter yet, the same as backdating_window; configure_organisation is deferred.';

create table public.transfers (
  id                    uuid primary key default gen_random_uuid(),
  org_id                uuid not null references public.organisations(id) on delete restrict,
  item_id               uuid not null references public.items(id) on delete restrict,
  batch_id              uuid references public.batches(id) on delete restrict,
  serial_id             uuid references public.serials(id) on delete restrict,
  from_location_id      uuid not null references public.locations(id) on delete restrict,
  to_location_id        uuid not null references public.locations(id) on delete restrict,
  quantity              numeric(20,6) not null check (quantity > 0),
  quantity_received     numeric(20,6) not null default 0 check (quantity_received >= 0),
  quantity_returned     numeric(20,6) not null default 0 check (quantity_returned >= 0),
  quantity_written_off  numeric(20,6) not null default 0 check (quantity_written_off >= 0),
  status                public.transfer_status not null default 'dispatched',
  reason_code           text not null check (length(trim(reason_code)) > 0),
  external_reference    text,
  dispatch_movement_id  uuid not null references public.stock_movements(id) on delete restrict,
  client_generated_id   uuid not null,
  dispatched_by         uuid,
  dispatched_at         timestamptz not null default now(),
  closed_at             timestamptz,

  constraint transfers_distinct_endpoints check (from_location_id <> to_location_id),
  constraint transfers_never_overaccounted check (
    quantity_received + quantity_returned + quantity_written_off <= quantity),
  constraint transfers_status_matches_quantities check (
    case status
      when 'dispatched' then
        quantity_received = 0 and quantity_returned = 0 and quantity_written_off = 0
      when 'part_received' then
        quantity_received > 0
        and quantity_received + quantity_returned + quantity_written_off < quantity
      when 'received' then
        quantity_received = quantity
      when 'cancelled' then
        quantity_returned = quantity
      when 'closed' then
        quantity_received + quantity_returned + quantity_written_off = quantity
        and quantity_received < quantity
        and quantity_returned < quantity
    end),
  constraint transfers_closed_at_iff_terminal check (
    (status in ('received', 'cancelled', 'closed')) = (closed_at is not null)),
  constraint transfers_idempotent unique (org_id, client_generated_id)
);

comment on table public.transfers is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7 transfer state machine. The '
  'endpoints are the TRUE source and destination, never the in-transit location. The '
  'ledger holds the legs (operation_id = transfer id); this row holds what is still '
  'outstanding, which the pooled in-transit holding cannot. Changed only by the '
  'transfer functions; read only through list_transfers.';

-- Keyset order for list_transfers, newest first.
create index transfers_org_time_idx
  on public.transfers (org_id, dispatched_at desc, id desc);

create table public.transfer_discrepancies (
  id                    uuid primary key default gen_random_uuid(),
  org_id                uuid not null references public.organisations(id) on delete restrict,
  transfer_id           uuid not null references public.transfers(id) on delete restrict,
  quantity_outstanding  numeric(20,6) not null check (quantity_outstanding > 0),
  reason                text not null check (length(trim(reason)) > 0),
  receipt_movement_id   uuid not null references public.stock_movements(id) on delete restrict,
  raised_by             uuid,
  raised_at             timestamptz not null default now()
);

comment on table public.transfer_discrepancies is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: a receipt that leaves stock '
  'outstanding records why. Evidence, so append-only by trigger. What later happened '
  'to the remainder is a ledger leg and a transfer status, never an edit here.';

create index transfer_discrepancies_transfer_idx
  on public.transfer_discrepancies (org_id, transfer_id, raised_at, id);

create trigger transfer_discrepancies_no_update
  before update on public.transfer_discrepancies
  for each row execute function steward_private.reject_mutation();
create trigger transfer_discrepancies_no_delete
  before delete on public.transfer_discrepancies
  for each row execute function steward_private.reject_mutation();
create trigger transfer_discrepancies_no_truncate
  before truncate on public.transfer_discrepancies
  for each statement execute function steward_private.reject_mutation();

-- RLS on, forced, and no policy: no client role reads these directly. Direct
-- SELECT is revoked as for the other unbounded-growth tables after D2
-- (20260907120000); the list functions below are the only way in.
alter table public.transfers enable row level security;
alter table public.transfers force row level security;
alter table public.transfer_discrepancies enable row level security;
alter table public.transfer_discrepancies force row level security;
revoke all on public.transfers from public, anon, authenticated;
revoke all on public.transfer_discrepancies from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- list_transfers — the transfer list and the ageing report.
-- ---------------------------------------------------------------------------

create function public.list_transfers(
  p_status public.transfer_status default null,
  p_overdue_only boolean default false,
  p_after_id uuid default null,
  p_limit int default 50
)
returns setof public.transfers
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id    uuid;
  v_limit     int;
  v_after_at  timestamptz;
  v_threshold interval;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if p_after_id is not null then
    select t.dispatched_at into v_after_at
    from public.transfers t
    where t.id = p_after_id and t.org_id = v_org_id;

    if v_after_at is null then
      raise exception 'transfer not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  select o.transfer_ageing_threshold into v_threshold
  from public.organisations o where o.id = v_org_id;

  return query
    select t.*
    from public.transfers t
    where t.org_id = v_org_id
      and (p_status is null or t.status = p_status)
      and (not coalesce(p_overdue_only, false)
           or (t.status in ('dispatched', 'part_received')
               and t.dispatched_at < now() - v_threshold))
      and (p_after_id is null or (t.dispatched_at, t.id) < (v_after_at, p_after_id))
    order by t.dispatched_at desc, t.id desc
    limit v_limit;
end;
$$;

comment on function public.list_transfers(public.transfer_status, boolean, uuid, int) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the caller''s transfers, '
  'newest first, ordered (dispatched_at desc, id desc); the cursor is the id alone, '
  'for the precision reason recorded in 20260907110000. p_overdue_only is the spec 6.7 '
  'ageing report: open transfers dispatched longer ago than the organisation''s '
  'transfer_ageing_threshold. Reads by organisation membership, as the ledger list '
  'functions do. A foreign cursor is refused with the same message as an absent one.';

-- ---------------------------------------------------------------------------
-- list_transfer_discrepancies — the evidence for one transfer.
-- ---------------------------------------------------------------------------

create function public.list_transfer_discrepancies(
  p_transfer_id uuid,
  p_after_id uuid default null,
  p_limit int default 50
)
returns setof public.transfer_discrepancies
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id   uuid;
  v_limit    int;
  v_after_at timestamptz;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.transfers t where t.id = p_transfer_id and t.org_id = v_org_id
  ) then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if p_after_id is not null then
    select d.raised_at into v_after_at
    from public.transfer_discrepancies d
    where d.id = p_after_id and d.org_id = v_org_id and d.transfer_id = p_transfer_id;

    if v_after_at is null then
      raise exception 'discrepancy not found for this transfer' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select d.*
    from public.transfer_discrepancies d
    where d.org_id = v_org_id
      and d.transfer_id = p_transfer_id
      and (p_after_id is null or (d.raised_at, d.id) > (v_after_at, p_after_id))
    order by d.raised_at, d.id
    limit v_limit;
end;
$$;

comment on function public.list_transfer_discrepancies(uuid, uuid, int) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the discrepancy records of '
  'one of the caller''s transfers, oldest first. A foreign transfer is refused with the '
  'same message as an absent one, so this cannot probe another tenant''s transfers.';

revoke execute on function public.list_transfers(public.transfer_status, boolean, uuid, int) from public, anon;
revoke execute on function public.list_transfer_discrepancies(uuid, uuid, int) from public, anon;
grant execute on function public.list_transfers(public.transfer_status, boolean, uuid, int) to authenticated;
grant execute on function public.list_transfer_discrepancies(uuid, uuid, int) to authenticated;

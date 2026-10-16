-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Collaboration stage, Part C, the tables: requests and their link to transfers
-- (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 5.1,
-- approved 2026-10-16).
--
-- A request is a state machine like a transfer: mutable, changed only by its
-- functions (the next migration), every transition audited there. Six states
-- (Q3): the design's requested, approved, declined, cancelled and fulfilled,
-- plus closed, for a part delivery that was then stopped, as transfers have.
-- Fulfilled means dispatched (Q4): quantity_dispatched counts what left the
-- supplier less what a cancelled transfer brought back.
--
-- Structural guards, not careful bodies: each status is tied to its fields by
-- one CHECK, so an inconsistent row cannot exist on any path, the owner's
-- included. Declined, cancelled and closed requests are kept (design 6.8:
-- repeated requests reveal demand); nothing deletes a request.
--
-- transfers.request_id says which transfers fulfil a request: several batches,
-- serials or shipments may. refuse_foreign_key_use learns the request kind, so
-- one client key cannot name a request and another operation.
-- ---------------------------------------------------------------------------

create type public.request_status as enum (
  'requested', 'approved', 'declined', 'cancelled', 'fulfilled', 'closed'
);

create table public.requests (
  id                     uuid primary key default gen_random_uuid(),
  org_id                 uuid not null references public.organisations (id) on delete restrict,
  item_id                uuid not null,
  requesting_location_id uuid not null,
  supplying_location_id  uuid not null,
  quantity_requested     numeric(20,6) not null,
  quantity_approved      numeric(20,6),
  quantity_dispatched    numeric(20,6) not null default 0,
  status                 public.request_status not null default 'requested',
  note                   text,
  decision_reason        text,
  client_generated_id    uuid not null,
  raised_by              uuid,
  raised_at              timestamptz not null default now(),
  decided_by             uuid,
  decided_at             timestamptz,
  closed_by              uuid,
  closed_at              timestamptz,
  constraint requests_org_id_id_key unique (org_id, id),
  constraint requests_idempotent unique (org_id, client_generated_id),
  constraint requests_item_id_fkey foreign key (org_id, item_id)
    references public.items (org_id, id) on delete restrict,
  constraint requests_requesting_location_id_fkey foreign key (org_id, requesting_location_id)
    references public.locations (org_id, id) on delete restrict,
  constraint requests_supplying_location_id_fkey foreign key (org_id, supplying_location_id)
    references public.locations (org_id, id) on delete restrict,
  constraint requests_distinct_endpoints check (requesting_location_id <> supplying_location_id),
  constraint requests_quantity_requested_positive check (quantity_requested > 0),
  constraint requests_quantity_requested_is_a_number check (quantity_requested <> 'NaN'::numeric),
  constraint requests_quantity_approved_positive check (quantity_approved > 0),
  constraint requests_quantity_approved_is_a_number check (quantity_approved <> 'NaN'::numeric),
  constraint requests_quantity_dispatched_not_negative check (quantity_dispatched >= 0),
  constraint requests_quantity_dispatched_is_a_number check (quantity_dispatched <> 'NaN'::numeric),
  constraint requests_approved_within_requested check (quantity_approved <= quantity_requested),
  constraint requests_dispatched_within_approved check (quantity_dispatched <= coalesce(quantity_approved, 0)),
  -- C5's Note class, the rule copied from transfer_discrepancies_reason_clean.
  constraint requests_note_bounded check (char_length(note) <= 2000),
  constraint requests_note_clean check (note !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​‪-‮⁠-⁩﻿]'),
  constraint requests_decision_reason_bounded check (char_length(decision_reason) <= 2000),
  constraint requests_decision_reason_clean check (decision_reason !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​‪-‮⁠-⁩﻿]'),
  constraint requests_decision_reason_not_blank check (length(trim(decision_reason)) > 0),
  constraint requests_status_matches_fields check (
    case status
      when 'requested' then quantity_approved is null and quantity_dispatched = 0
                        and decided_at is null and closed_at is null and decision_reason is null
      when 'approved'  then quantity_approved is not null and quantity_dispatched < quantity_approved
                        and decided_at is not null and closed_at is null and decision_reason is null
      when 'declined'  then quantity_approved is null and quantity_dispatched = 0
                        and decided_at is not null and closed_at is not null and decision_reason is not null
      when 'cancelled' then quantity_dispatched = 0
                        and closed_at is not null and decision_reason is not null
      when 'fulfilled' then quantity_approved is not null and quantity_dispatched = quantity_approved
                        and decided_at is not null and closed_at is not null
      when 'closed'    then quantity_approved is not null
                        and quantity_dispatched > 0 and quantity_dispatched < quantity_approved
                        and decided_at is not null and closed_at is not null and decision_reason is not null
    end)
);

comment on table public.requests is
  'Steward — created by Dr Ziyaad Moolla. Requests between departments (design 6.8; collaboration stage Part C, 20261016130000): raised, approved or declined, fulfilled by transfers that carry the request''s id, or cancelled, or closed after a part delivery. Each status is tied to its fields by requests_status_matches_fields. Changed only by the request functions; function-read-only through list_requests. Never deleted.';

-- list_requests reads newest first, by the organisation or by either endpoint;
-- an approver's queue is the requested rows at their supplying location.
create index requests_org_time_idx
  on public.requests (org_id, raised_at desc, id desc);
create index requests_requesting_time_idx
  on public.requests (org_id, requesting_location_id, raised_at desc, id desc);
create index requests_supplying_time_idx
  on public.requests (org_id, supplying_location_id, raised_at desc, id desc);
create index requests_awaiting_idx
  on public.requests (org_id, supplying_location_id, raised_at desc, id desc)
  where status = 'requested';

alter table public.requests enable row level security;
alter table public.requests force row level security;
revoke all on public.requests from public, anon, authenticated;

alter table public.transfers add column request_id uuid;
alter table public.transfers
  add constraint transfers_request_id_fkey foreign key (org_id, request_id)
    references public.requests (org_id, id) on delete restrict;
create index transfers_request_idx on public.transfers (org_id, request_id)
  where request_id is not null;

-- refuse_foreign_key_use, generated from its live definition with four edits,
-- each required to match exactly once: the request kind, and the requests
-- table as a fourth place a key may live.
CREATE OR REPLACE FUNCTION steward_private.refuse_foreign_key_use(p_key uuid, p_own text)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid := steward_private.current_org_id();
begin
  if p_own is null or p_own not in ('movement', 'fefo', 'transfer', 'transfer_leg', 'request') then
    raise exception 'unknown idempotency key kind: %', p_own using errcode = '22023';
  end if;

  -- A key lives in one of four places. record_movement and the transfer legs
  -- (receive, cancel, write-off) share stock_movements.client_generated_id;
  -- telling those two apart is left to their own replay checks, which compare
  -- the stored movement. FEFO keeps its key in operation_id (transfer legs
  -- carry the transfer's id there, marked 'transfer'); dispatch keeps its key
  -- on the transfer, and so does fulfil_request, whose first transfer carries
  -- the client's key itself; raise_request keeps its key on the request
  -- (collaboration stage, 20261016130000).
  if (p_own not in ('movement', 'transfer_leg') and exists (
        select 1 from public.stock_movements m
        where m.org_id = v_org_id and m.client_generated_id = p_key))
     or (p_own <> 'fefo' and exists (
        select 1 from public.stock_movements m
        where m.org_id = v_org_id and m.operation_id = p_key
          and m.operation_fingerprint is distinct from 'transfer'))
     or (p_own <> 'transfer' and exists (
        select 1 from public.transfers t
        where t.org_id = v_org_id and t.client_generated_id = p_key))
     or (p_own <> 'request' and exists (
        select 1 from public.requests r
        where r.org_id = v_org_id and r.client_generated_id = p_key)) then
    raise exception 'idempotency key already used for a different operation'
      using errcode = '22023';
  end if;
end;
$function$;

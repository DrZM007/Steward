-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Collaboration stage, Part C, the functions: raising, deciding, fulfilling
-- and listing requests (docs/superpowers/plans/2026-10-16-collaboration-stage.md
-- section 5.2-5.5, approved 2026-10-16).
--
-- Who needs what:
--   raise_request    raise_request at the requesting place
--   approve, decline approve_request at the supplying place
--   cancel           either of those two
--   fulfil           the transfer key at the source, as dispatch_transfer
--                    checks it; approval rights are not needed to dispatch
--   receive          receive_transfer, unchanged: the key at the destination
--
-- Approval and dispatch are two steps (Q11). A transfer books stock into
-- transit the moment it exists, so creating one at approval would show stock
-- on its way before anyone picked it. fulfil_request creates the transfers
-- when the stock leaves, and calls public.dispatch_transfer for each, so the
-- dispatch rules exist once and every dispatch is audited and checked as any
-- other. (The plan proposed extracting a shared dispatch_transfer_impl; calling
-- the public function keeps one implementation without rewriting it, which is
-- the smaller change to a security-critical body.)
--
-- Fulfilled means dispatched (Q4). A batch-tracked item with no batch named is
-- picked first-expiring-first at the source, one transfer per batch. The first
-- transfer of a fulfilment carries the client's key itself, so the transfer
-- namespace holds it and a replay finds it; the others carry keys derived from
-- it. cancel_transfer (regenerated below) reopens what a cancelled transfer
-- carried.
--
-- Self-approval is allowed and visible in the record (Q5). Approval does not
-- check stock; fulfilment does, through the ledger.
-- ---------------------------------------------------------------------------

create function public.raise_request(
  p_item_id                uuid,
  p_requesting_location_id uuid,
  p_supplying_location_id  uuid,
  p_quantity               numeric,
  p_note                   text,
  p_client_generated_id    uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id   uuid;
  v_existing uuid;
  v_active   boolean;
  v_discrete boolean;
  v_req      public.locations;
  v_sup      public.locations;
  v_id       uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock, so the key namespace check below is
  -- race-free (Task 8 C4): one key cannot name a request and another operation.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried request is not raised twice'
      using errcode = '22004';
  end if;

  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'request');

  -- Replay: the SAME request returns the same id; the key reused for a
  -- different one is refused rather than answered with the first.
  select r.id into v_existing
  from public.requests r
  where r.org_id = v_org_id and r.client_generated_id = p_client_generated_id
    and r.item_id = p_item_id
    and r.requesting_location_id = p_requesting_location_id
    and r.supplying_location_id = p_supplying_location_id
    and r.quantity_requested = p_quantity
    and r.note is not distinct from p_note;

  if v_existing is not null then
    return v_existing;
  end if;

  if exists (
    select 1 from public.requests r
    where r.org_id = v_org_id and r.client_generated_id = p_client_generated_id
  ) then
    raise exception 'idempotency key already used for a different operation'
      using errcode = '22023';
  end if;

  -- Resources: a foreign and an absent identifier answer alike.
  select i.is_active, u.is_discrete into v_active, v_discrete
  from public.items i
  join public.units_of_measure u on u.id = i.base_unit_id and u.org_id = i.org_id
  where i.id = p_item_id and i.org_id = v_org_id;

  if v_active is null then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;
  if not v_active then
    raise exception 'item is deactivated' using errcode = '55000';
  end if;

  select * into v_req
  from public.locations l
  where l.id = p_requesting_location_id and l.org_id = v_org_id and l.kind <> 'in_transit';
  if v_req.id is null then
    raise exception 'requesting location not found in this organisation' using errcode = '42704';
  end if;

  select * into v_sup
  from public.locations l
  where l.id = p_supplying_location_id and l.org_id = v_org_id and l.kind <> 'in_transit';
  if v_sup.id is null then
    raise exception 'supplying location not found in this organisation' using errcode = '42704';
  end if;

  if not v_req.is_active or not v_sup.is_active then
    raise exception 'location is deactivated' using errcode = '55000';
  end if;

  if v_req.path operator(public.<@) v_sup.path or v_sup.path operator(public.<@) v_req.path then
    raise exception 'a request is between two places, neither inside the other; move stock within one place with a transfer'
      using errcode = '22023';
  end if;

  if p_quantity is null or p_quantity = 'NaN'::numeric or p_quantity <= 0 then
    raise exception 'quantity must be a positive number' using errcode = '22023';
  end if;
  if v_discrete and p_quantity <> trunc(p_quantity) then
    raise exception 'quantity % is not a whole number of a discrete unit', p_quantity
      using errcode = '22023';
  end if;

  -- Grant, last.
  if not steward_private.has_permission('raise_request', p_requesting_location_id) then
    raise exception 'not permitted: raise_request is required at the requesting location'
      using errcode = '42501';
  end if;

  insert into public.requests
    (id, org_id, item_id, requesting_location_id, supplying_location_id,
     quantity_requested, note, client_generated_id, raised_by)
  values
    (v_id, v_org_id, p_item_id, p_requesting_location_id, p_supplying_location_id,
     p_quantity, p_note, p_client_generated_id, (select auth.uid()));

  perform steward_private.write_audit(
    'raise_request', 'requests', v_id, null,
    jsonb_build_object('item_id', p_item_id, 'quantity', p_quantity,
                       'requesting_location_id', p_requesting_location_id,
                       'supplying_location_id', p_supplying_location_id));

  -- Design 6.8: the holding department is told, or requests sit unseen.
  perform steward_private.notify(
    'request_raised', 'requests', v_id,
    jsonb_build_object('item_id', p_item_id, 'quantity', p_quantity,
                       'requesting_location_id', p_requesting_location_id,
                       'supplying_location_id', p_supplying_location_id),
    steward_private.users_with_key_at('approve_request', p_supplying_location_id));

  return v_id;
end;
$function$;

comment on function public.raise_request(uuid, uuid, uuid, numeric, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Raises a request for a quantity of an item, from the requesting place to the supplying place (design 6.8; collaboration stage Part C, 20261016140000). Needs raise_request at the requesting place. The two places must differ and neither may contain the other (a move inside one department is a transfer); neither may be in transit or deactivated; the quantity is positive and whole for a discrete unit. Replay of the same raise returns the same request; the key reused, or another operation''s key, is refused (22023). Foreign and absent identifiers answer alike (42704). Audited; notifies the holders of approve_request at the supplying place.';

create function public.approve_request(p_request_id uuid, p_quantity numeric)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id   uuid;
  v_r        public.requests;
  v_discrete boolean;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select * into v_r
  from public.requests r
  where r.id = p_request_id and r.org_id = v_org_id
  for update;

  if v_r.id is null then
    raise exception 'request not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission('approve_request', v_r.supplying_location_id) then
    raise exception 'not permitted: approve_request is required at the supplying location'
      using errcode = '42501';
  end if;

  if p_quantity is null or p_quantity = 'NaN'::numeric or p_quantity <= 0 then
    raise exception 'quantity must be a positive number' using errcode = '22023';
  end if;

  -- A second approval of the same quantity is a double tap, and harmless.
  if v_r.status = 'approved' then
    if v_r.quantity_approved = p_quantity then
      return;
    end if;
    raise exception 'request is already approved for %; it cannot be approved again for another quantity',
      v_r.quantity_approved
      using errcode = '22023';
  end if;

  if v_r.status <> 'requested' then
    raise exception 'request is %; only a requested one can be approved', v_r.status
      using errcode = '55000';
  end if;

  if p_quantity > v_r.quantity_requested then
    raise exception 'cannot approve more than was requested (%)', v_r.quantity_requested
      using errcode = '22023';
  end if;

  select u.is_discrete into v_discrete
  from public.items i
  join public.units_of_measure u on u.id = i.base_unit_id and u.org_id = i.org_id
  where i.id = v_r.item_id and i.org_id = v_org_id;
  if v_discrete and p_quantity <> trunc(p_quantity) then
    raise exception 'quantity % is not a whole number of a discrete unit', p_quantity
      using errcode = '22023';
  end if;

  update public.requests r
  set status = 'approved', quantity_approved = p_quantity,
      decided_by = (select auth.uid()), decided_at = now()
  where r.id = v_r.id;

  perform steward_private.write_audit(
    'approve_request', 'requests', v_r.id,
    jsonb_build_object('status', v_r.status, 'quantity_requested', v_r.quantity_requested),
    jsonb_build_object('status', 'approved', 'quantity_approved', p_quantity));

  perform steward_private.notify(
    'request_approved', 'requests', v_r.id,
    jsonb_build_object('item_id', v_r.item_id, 'quantity_approved', p_quantity),
    array[v_r.raised_by]);
end;
$function$;

comment on function public.approve_request(uuid, numeric) is
  'Steward — created by Dr Ziyaad Moolla. Approves a requested request for at most the quantity requested; a part approval is allowed (collaboration stage Part C, 20261016140000). Needs approve_request at the supplying place. Approving again for the same quantity changes nothing; for another, it is refused. Approval is a decision, not a dispatch: it checks no stock and creates no transfer (Q11). Self-approval is allowed and visible in the record (Q5). Audited; notifies the raiser.';

create function public.decline_request(p_request_id uuid, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_r      public.requests;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select * into v_r
  from public.requests r
  where r.id = p_request_id and r.org_id = v_org_id
  for update;

  if v_r.id is null then
    raise exception 'request not found in this organisation' using errcode = '42704';
  end if;

  if not steward_private.has_permission('approve_request', v_r.supplying_location_id) then
    raise exception 'not permitted: approve_request is required at the supplying location'
      using errcode = '42501';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a decline needs a reason' using errcode = '22023';
  end if;

  if v_r.status = 'declined' and v_r.decision_reason = p_reason then
    return;
  end if;
  if v_r.status <> 'requested' then
    raise exception 'request is %; only a requested one can be declined', v_r.status
      using errcode = '55000';
  end if;

  update public.requests r
  set status = 'declined', decision_reason = p_reason,
      decided_by = (select auth.uid()), decided_at = now(),
      closed_by = (select auth.uid()), closed_at = now()
  where r.id = v_r.id;

  perform steward_private.write_audit(
    'decline_request', 'requests', v_r.id,
    jsonb_build_object('status', v_r.status),
    jsonb_build_object('status', 'declined', 'reason', p_reason));

  perform steward_private.notify(
    'request_declined', 'requests', v_r.id,
    jsonb_build_object('item_id', v_r.item_id),
    array[v_r.raised_by]);
end;
$function$;

comment on function public.decline_request(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Declines a requested request with a reason, kept on the request under the Note-class bounds (collaboration stage Part C, 20261016140000). Needs approve_request at the supplying place. Declined requests are kept: repeated requests reveal demand (design 6.8). Repeating the same decline changes nothing. Audited; notifies the raiser.';

create function public.cancel_request(p_request_id uuid, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_r      public.requests;
  v_status public.request_status;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  select * into v_r
  from public.requests r
  where r.id = p_request_id and r.org_id = v_org_id
  for update;

  if v_r.id is null then
    raise exception 'request not found in this organisation' using errcode = '42704';
  end if;

  -- Either side may stop it: the requesting side, or the supplying side.
  if not (steward_private.has_permission('raise_request', v_r.requesting_location_id)
          or steward_private.has_permission('approve_request', v_r.supplying_location_id)) then
    raise exception 'not permitted: raise_request at the requesting location or approve_request at the supplying location is required'
      using errcode = '42501';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a cancellation needs a reason' using errcode = '22023';
  end if;

  if v_r.status in ('cancelled', 'closed') and v_r.decision_reason = p_reason then
    return;
  end if;
  if v_r.status not in ('requested', 'approved') then
    raise exception 'request is %; only a requested or approved one can be cancelled', v_r.status
      using errcode = '55000';
  end if;

  -- Something already dispatched makes it closed, not cancelled (Q3); what is
  -- in transit carries on to be received.
  v_status := case when v_r.quantity_dispatched > 0
                   then 'closed'::public.request_status
                   else 'cancelled'::public.request_status end;

  update public.requests r
  set status = v_status, decision_reason = p_reason,
      closed_by = (select auth.uid()), closed_at = now()
  where r.id = v_r.id;

  perform steward_private.write_audit(
    'cancel_request', 'requests', v_r.id,
    jsonb_build_object('status', v_r.status),
    jsonb_build_object('status', v_status, 'reason', p_reason,
                       'quantity_dispatched', v_r.quantity_dispatched));

  perform steward_private.notify(
    'request_cancelled', 'requests', v_r.id,
    jsonb_build_object('item_id', v_r.item_id, 'status', v_status),
    array[v_r.raised_by]
      || steward_private.users_with_key_at('approve_request', v_r.supplying_location_id));
end;
$function$;

comment on function public.cancel_request(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Stops a requested or approved request with a reason (collaboration stage Part C, 20261016140000). Either side may: raise_request at the requesting place or approve_request at the supplying place. Nothing dispatched: cancelled; something dispatched: closed (Q3), and what is in transit carries on to be received. Repeating the same cancellation changes nothing. Audited; notifies the raiser and the supplying place''s approvers, never the canceller.';

create function public.fulfil_request(
  p_request_id          uuid,
  p_source_location_id  uuid,
  p_quantity            numeric,
  p_reason_code         text,
  p_batch_id            uuid,
  p_serial_id           uuid,
  p_client_generated_id uuid)
returns uuid[]
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id     uuid;
  v_r          public.requests;
  v_src        public.ltree;
  v_sup        public.ltree;
  v_key        public.permission_key;
  v_mode       public.tracking_mode;
  v_reason     text;
  v_batch      uuid;
  v_pick       record;
  v_n          integer := 0;
  v_ids        uuid[] := '{}';
  v_first      record;
  v_total      numeric;
  v_one_source boolean;
  v_done       boolean;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock, before any row lock (20261014093000). Two
  -- fulfils of one request run one at a time, and the second sees the first.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried fulfilment cannot dispatch twice'
      using errcode = '22004';
  end if;

  -- The first transfer of a fulfilment carries the client's key itself, so it
  -- lives in the transfer namespace (Task 8 C4).
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer');

  -- Replay: the transfers this key dispatched for this request, the first
  -- carrying the key and the rest keys derived from it. The key on a transfer
  -- of anything else, or a different fulfilment under it, is refused.
  select t.id, t.request_id into v_first
  from public.transfers t
  where t.org_id = v_org_id and t.client_generated_id = p_client_generated_id;

  if v_first.id is not null then
    if v_first.request_id is distinct from p_request_id then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;

    select array_agg(t.id order by g.n), sum(t.quantity),
           bool_and(t.from_location_id = p_source_location_id)
      into v_ids, v_total, v_one_source
    from generate_series(1, (
           select count(*)::integer from public.transfers t2
           where t2.org_id = v_org_id and t2.request_id = p_request_id)) as g(n)
    join public.transfers t
      on t.org_id = v_org_id and t.request_id = p_request_id
     and t.client_generated_id = case
           when g.n = 1 then p_client_generated_id
           else md5(p_client_generated_id::text || ':fulfil:' || g.n)::uuid end;

    if v_total is distinct from p_quantity or not v_one_source then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;
    return v_ids;
  end if;

  -- Resources: the request, then the source, which must be the supplying
  -- place or beneath it (FEFO works on one location, and stock sits in storage
  -- beneath a department).
  select * into v_r
  from public.requests r
  where r.id = p_request_id and r.org_id = v_org_id
  for update;

  if v_r.id is null then
    raise exception 'request not found in this organisation' using errcode = '42704';
  end if;

  select l.path into v_src
  from public.locations l
  where l.id = p_source_location_id and l.org_id = v_org_id and l.kind <> 'in_transit';

  if v_src is null then
    raise exception 'source location not found in this organisation' using errcode = '42704';
  end if;

  select l.path into v_sup
  from public.locations l
  where l.id = v_r.supplying_location_id and l.org_id = v_org_id;

  if not (v_src operator(public.<@) v_sup) then
    raise exception 'the source must be the supplying place or a place beneath it'
      using errcode = '22023';
  end if;

  -- The grant: the transfer key at the source, which dispatch_transfer checks
  -- again for each transfer. Approval rights are not needed to dispatch.
  v_key := steward_private.resolve_required_permission(
    'transfer_out', p_source_location_id, v_r.requesting_location_id);

  if not steward_private.has_permission(v_key, p_source_location_id) then
    raise exception 'not permitted: % is required at the source location', v_key
      using errcode = '42501';
  end if;

  if v_r.status <> 'approved' then
    raise exception 'request is %; only an approved request can be fulfilled', v_r.status
      using errcode = '55000';
  end if;

  if p_quantity is null or p_quantity = 'NaN'::numeric or p_quantity <= 0 then
    raise exception 'quantity must be a positive number' using errcode = '22023';
  end if;
  if p_quantity > v_r.quantity_approved - v_r.quantity_dispatched then
    raise exception 'cannot dispatch more than the approved remainder (%)',
      v_r.quantity_approved - v_r.quantity_dispatched
      using errcode = '22023';
  end if;

  v_reason := coalesce(p_reason_code, 'transfer');

  select i.tracking_mode into v_mode
  from public.items i
  where i.id = v_r.item_id and i.org_id = v_org_id;

  if v_mode in ('serial', 'batch_and_serial') then
    if p_serial_id is null then
      raise exception 'a serial-tracked item is fulfilled one named serial at a time'
        using errcode = '22023';
    end if;
    v_batch := p_batch_id;
    if v_batch is null and v_mode = 'batch_and_serial' then
      select s.batch_id into v_batch
      from public.serials s
      where s.id = p_serial_id and s.org_id = v_org_id;
    end if;
    v_ids := array[public.dispatch_transfer(
      v_r.item_id, p_source_location_id, v_r.requesting_location_id, p_quantity, v_reason,
      v_batch, p_serial_id, p_client_generated_id, null)];
  elsif v_mode = 'batch' and p_batch_id is null then
    -- The system picks the batch (design 9): first-expiring-first at the source,
    -- one transfer per batch.
    for v_pick in
      select f.batch_id, f.quantity
      from public.select_batches_fefo(v_r.item_id, p_source_location_id, p_quantity) f
    loop
      v_n := v_n + 1;
      v_ids := v_ids || public.dispatch_transfer(
        v_r.item_id, p_source_location_id, v_r.requesting_location_id, v_pick.quantity, v_reason,
        v_pick.batch_id, null,
        case when v_n = 1 then p_client_generated_id
             else md5(p_client_generated_id::text || ':fulfil:' || v_n)::uuid end,
        null);
    end loop;
  else
    v_ids := array[public.dispatch_transfer(
      v_r.item_id, p_source_location_id, v_r.requesting_location_id, p_quantity, v_reason,
      p_batch_id, p_serial_id, p_client_generated_id, null)];
  end if;

  update public.transfers t
  set request_id = v_r.id
  where t.org_id = v_org_id and t.id = any (v_ids);

  v_done := v_r.quantity_dispatched + p_quantity = v_r.quantity_approved;

  update public.requests r
  set quantity_dispatched = r.quantity_dispatched + p_quantity,
      status = case when v_done then 'fulfilled'::public.request_status else r.status end,
      closed_by = case when v_done then (select auth.uid()) else r.closed_by end,
      closed_at = case when v_done then now() else r.closed_at end
  where r.id = v_r.id;

  perform steward_private.write_audit(
    'fulfil_request', 'requests', v_r.id,
    jsonb_build_object('status', v_r.status, 'quantity_dispatched', v_r.quantity_dispatched),
    jsonb_build_object('quantity', p_quantity, 'source_location_id', p_source_location_id,
                       'transfer_ids', to_jsonb(v_ids),
                       'status', case when v_done then 'fulfilled' else v_r.status::text end));

  if v_done then
    perform steward_private.notify(
      'request_fulfilled', 'requests', v_r.id,
      jsonb_build_object('item_id', v_r.item_id, 'quantity_dispatched', v_r.quantity_approved),
      array[v_r.raised_by]);
  end if;

  return v_ids;
end;
$function$;

comment on function public.fulfil_request(uuid, uuid, numeric, text, uuid, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Dispatches part or all of an approved request''s remainder from a source at or beneath the supplying place to the requesting place, as one or more transfers carrying the request''s id (collaboration stage Part C, 20261016140000). Needs the transfer key at the source only, as dispatch_transfer, which it calls for each transfer, checks it. A batch-tracked item with no batch named is picked first-expiring-first, one transfer per batch; a serial-tracked item needs the serial named. The reason code is a transferred code, the system transfer by default. Fulfilled when the dispatched total reaches the approved quantity (Q4); cancel_transfer reopens what a cancelled transfer carried. The first transfer carries the client key, the rest keys derived from it, so a replay returns the same transfers and the key cannot be reused. Takes the ledger lock first. Audited; notifies the raiser when fulfilled.';

create function public.list_requests(
  p_status      public.request_status,
  p_awaiting_me boolean,
  p_after_id    uuid,
  p_limit       integer)
returns table (
  id                     uuid,
  org_id                 uuid,
  item_id                uuid,
  requesting_location_id uuid,
  supplying_location_id  uuid,
  quantity_requested     numeric,
  quantity_approved      numeric,
  quantity_dispatched    numeric,
  quantity_received      numeric,
  quantity_in_transit    numeric,
  status                 public.request_status,
  note                   text,
  decision_reason        text,
  raised_by              uuid,
  raised_at              timestamptz,
  decided_by             uuid,
  decided_at             timestamptz,
  closed_by              uuid,
  closed_at              timestamptz)
language plpgsql
stable
security definer
set search_path = ''
set plan_cache_mode = force_custom_plan
as $function$
#variable_conflict use_column
declare
  v_org_id   uuid;
  v_limit    int;
  v_after_at timestamptz;
  v_all      boolean;
  v_visible  uuid[];
  v_raise    uuid[];
  v_approve  uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Visible when either end is in the caller's detail set (Task 8 A4), or the
  -- caller holds raise_request at the requesting place or approve_request at
  -- the supplying place (Q6): an approver who handles no stock must still see
  -- what they are asked to approve. The organisation-wide short circuit as in
  -- list_transfers.
  v_all := (select steward_private.detail_org_wide());
  if not v_all then
    v_visible := steward_private.visible_location_ids();
  end if;
  v_raise := steward_private.visible_locations_for_key('raise_request');
  v_approve := steward_private.visible_locations_for_key('approve_request');

  if p_after_id is not null then
    select r.raised_at into v_after_at
    from public.requests r
    where r.id = p_after_id and r.org_id = v_org_id
      and (v_all
           or r.requesting_location_id = any (v_visible) or r.supplying_location_id = any (v_visible)
           or r.requesting_location_id = any (v_raise) or r.supplying_location_id = any (v_approve));

    if v_after_at is null then
      raise exception 'request not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select r.id, r.org_id, r.item_id, r.requesting_location_id, r.supplying_location_id,
           r.quantity_requested, r.quantity_approved, r.quantity_dispatched,
           coalesce(d.received, 0), coalesce(d.moving, 0),
           r.status, r.note, r.decision_reason, r.raised_by, r.raised_at,
           r.decided_by, r.decided_at, r.closed_by, r.closed_at
    from public.requests r
    left join lateral (
      -- Delivery, from the request's transfers (5.4): what arrived, and what is
      -- still on its way.
      select sum(t.quantity_received) as received,
             sum(case when t.status in ('dispatched', 'part_received')
                      then t.quantity - t.quantity_received - t.quantity_returned - t.quantity_written_off
                      else 0 end) as moving
      from public.transfers t
      where t.org_id = r.org_id and t.request_id = r.id
    ) d on true
    where r.org_id = v_org_id
      and (p_status is null or r.status = p_status)
      and (v_all
           or r.requesting_location_id = any (v_visible) or r.supplying_location_id = any (v_visible)
           or r.requesting_location_id = any (v_raise) or r.supplying_location_id = any (v_approve))
      and (not coalesce(p_awaiting_me, false)
           or (r.status = 'requested' and r.supplying_location_id = any (v_approve)))
      and (p_after_id is null or (r.raised_at, r.id) < (v_after_at, p_after_id))
    order by r.raised_at desc, r.id desc
    limit v_limit;
end;
$function$;

comment on function public.list_requests(public.request_status, boolean, uuid, integer) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the requests the caller may see, newest first, each with the received and in-transit totals of its transfers (collaboration stage Part C, 20261016140000). Visible when either end is in the caller''s stock-detail set, or the caller holds raise_request at the requesting place or approve_request at the supplying place (Q6). p_awaiting_me narrows to requested rows the caller may approve. A foreign or invisible cursor answers as an absent one (42704). Ceiling 200; planned per call.';

revoke execute on function public.raise_request(uuid, uuid, uuid, numeric, text, uuid) from public, anon;
revoke execute on function public.approve_request(uuid, numeric) from public, anon;
revoke execute on function public.decline_request(uuid, text) from public, anon;
revoke execute on function public.cancel_request(uuid, text) from public, anon;
revoke execute on function public.fulfil_request(uuid, uuid, numeric, text, uuid, uuid, uuid) from public, anon;
revoke execute on function public.list_requests(public.request_status, boolean, uuid, integer) from public, anon;
grant execute on function public.raise_request(uuid, uuid, uuid, numeric, text, uuid) to authenticated;
grant execute on function public.approve_request(uuid, numeric) to authenticated;
grant execute on function public.decline_request(uuid, text) to authenticated;
grant execute on function public.cancel_request(uuid, text) to authenticated;
grant execute on function public.fulfil_request(uuid, uuid, numeric, text, uuid, uuid, uuid) to authenticated;
grant execute on function public.list_requests(public.request_status, boolean, uuid, integer) to authenticated;

-- cancel_transfer, generated from its live definition with one edit, required
-- to match exactly once: before its audit entry, a request's transfer coming
-- back reopens what it carried (Q4).
CREATE OR REPLACE FUNCTION public.cancel_transfer(p_transfer_id uuid, p_reason text, p_client_generated_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_t           public.transfers;
  v_prior       record;
  v_transit     uuid;
  v_key         public.permission_key;
  v_outstanding numeric;
  v_movement    uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock, before any row lock (20261014093000).
  -- Ledger writes in one organisation run one at a time, so movements commit
  -- in the order they take seq, no two writers lock holdings in opposite
  -- orders, and a FEFO selection or a replay check always sees the previous
  -- writer's committed state. Re-entrant: nested ledger writes in one
  -- transaction take it again at no cost.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried cancellation cannot return stock twice'
      using errcode = '22004';
  end if;

  -- Lock the transfer BEFORE looking for a replay (20261013172000). A retry
  -- with the same key that arrives while the first call is in flight waits
  -- here until that call commits, and the lookup below then sees its leg.
  -- Looking first let the retry pass the lookup, wait on the lock further
  -- down, and book the transfer a second time.
  perform 1 from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer_leg');

  -- Replay: this key's leg, if it was this transfer's return to its source.
  select m.id, m.operation_id, m.movement_type, m.to_location_id into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'transfer_in'
       or not exists (select 1 from public.transfers t
                      where t.id = p_transfer_id and t.org_id = v_org_id
                        and t.from_location_id = v_prior.to_location_id) then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;
    return v_prior.id;
  end if;

  select * into v_t
  from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  if v_t.id is null then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if v_t.status not in ('dispatched', 'part_received') then
    raise exception 'transfer is % and cannot be cancelled', v_t.status
      using errcode = '22023';
  end if;

  v_key := steward_private.resolve_required_permission(
    'transfer_out', v_t.from_location_id, v_t.to_location_id);

  if not steward_private.has_permission(v_key, v_t.from_location_id) then
    raise exception 'not permitted: % is required at the source location', v_key
      using errcode = '42501';
  end if;

  -- The reason is kept on the transfer, where the note-class constraints on
  -- transfers.cancellation_reason bound it (Follow-up F2, 20261016090000); a
  -- blank one is still refused here, with its own message.
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a cancellation needs a reason' using errcode = '22023';
  end if;

  v_outstanding := v_t.quantity - v_t.quantity_received
                   - v_t.quantity_returned - v_t.quantity_written_off;

  select l.id into v_transit
  from public.locations l
  where l.org_id = v_org_id and l.kind = 'in_transit';

  v_movement := steward_private.record_movement_impl(
    v_t.item_id, v_transit, v_t.from_location_id, v_outstanding, 'transfer_in',
    v_t.reason_code, v_t.batch_id, v_t.serial_id, p_client_generated_id,
    v_t.external_reference, now(), null, null, null, v_t.id);

  update public.transfers t
  set quantity_returned = v_outstanding,
      cancellation_reason = p_reason,
      status = case when v_t.quantity_received = 0
                    then 'cancelled'::public.transfer_status
                    else 'closed'::public.transfer_status end,
      closed_at = now()
  where t.id = v_t.id;

  -- A request's transfer coming back reopens what it carried (collaboration
  -- stage Q4, 20261016140000): the stock is at the supplier again, so the
  -- request has that much left to dispatch. A fulfilled request returns to
  -- approved; a closed one with nothing left dispatched becomes cancelled.
  if v_t.request_id is not null then
    update public.requests r
    set quantity_dispatched = r.quantity_dispatched - v_outstanding,
        status = case
          when r.status = 'fulfilled' then 'approved'::public.request_status
          when r.status = 'closed' and r.quantity_dispatched - v_outstanding = 0
            then 'cancelled'::public.request_status
          else r.status end,
        closed_by = case when r.status = 'fulfilled' then null else r.closed_by end,
        closed_at = case when r.status = 'fulfilled' then null else r.closed_at end
    where r.id = v_t.request_id and r.org_id = v_org_id;
  end if;

  perform steward_private.write_audit(
    'cancel_transfer', 'transfers', v_t.id, null,
    jsonb_build_object('quantity_returned', v_outstanding, 'reason', p_reason,
                       'return_movement_id', v_movement));

  return v_movement;
end;
$function$;

comment on function public.cancel_transfer(uuid, text, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: returns everything outstanding to the source as a recorded leg (in transit -> source, transfer_in), never an erasure. Allowed while dispatched or part received; status becomes cancelled if nothing was received, otherwise closed. Not a reversal of the dispatch leg: a cancellation is a business event, a reversal would demand adjust_stock, and after a part receipt it would return the wrong quantity. Key from the true endpoints, at the SOURCE. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a key another kind of operation already used is refused (one namespace for keys, Task 8 C4). Since 20261016090000 the reason is kept in transfers.cancellation_reason, bounded and character-checked as a note (Follow-up F2), as well as in the audit entry. Since 20261016140000 a request''s transfer coming back reduces the request''s dispatched total by what returned: a fulfilled request reopens as approved, and a closed one with nothing left dispatched becomes cancelled (collaboration stage Q4).';

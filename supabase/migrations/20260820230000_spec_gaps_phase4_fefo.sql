-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Spec-gap remediation, phase 4: first-expiring-first-out (finding A4).
--
-- Spec, staged plan: "First-expiring-first batch selection is included in 1a,
-- not deferred. Issuing a batch-tracked item requires choosing a batch from
-- the first day the system is used."
-- Spec 9: "The system picks the batch, not the user."
--
-- record_movement requires the caller to name p_batch_id, which is precisely
-- the user picking. This is a PLAN-versus-spec gap rather than a dropped
-- requirement: no task in the inventory core plan assigned FEFO, so it was
-- never scheduled rather than never wanted.

-- ---------------------------------------------------------------------------
-- Selection.
--
-- Allocates greedily in expiry order. Ties break on the batch's creation time
-- so the result is stable: without a deterministic tie-break the same request
-- can return different allocations on different runs, which makes an issue
-- unreproducible and a bug report unanswerable.
-- ---------------------------------------------------------------------------

create function public.select_batches_fefo(
  p_item_id uuid,
  p_location_id uuid,
  p_quantity numeric
)
returns table (
  batch_id uuid,
  quantity numeric,
  expiry_date date
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id    uuid;
  v_available numeric;
  v_today     date;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant, as everywhere else.
  if not exists (
    select 1 from public.items i
    where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if not exists (
    select 1 from public.locations l
    where l.id = p_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if p_quantity is null or p_quantity <= 0 then
    raise exception 'quantity must be positive, not %', p_quantity
      using errcode = '22023';
  end if;

  -- Expiry in the site's local date, the same rule record_movement applies on
  -- issue. Proposing a batch that the next call will refuse would make the
  -- two disagree about the same stock.
  v_today := (timezone(steward_private.site_timezone(p_location_id), now()))::date;

  select coalesce(sum(h.quantity), 0) into v_available
  from public.stock_holdings h
  join public.batches b on b.id = h.batch_id
  where h.location_id = p_location_id
    and h.item_id = p_item_id
    and h.org_id = v_org_id
    and b.expiry_date >= v_today;

  if v_available < p_quantity then
    raise exception
      'insufficient unexpired stock: % requested, only % available at this location',
      p_quantity, v_available
      using errcode = '22023';
  end if;

  return query
    with ordered as (
      select h.batch_id as bid,
             h.quantity as held,
             b.expiry_date as exp,
             sum(h.quantity) over (
               order by b.expiry_date, b.created_at, h.batch_id
               rows between unbounded preceding and current row
             ) as running
      from public.stock_holdings h
      join public.batches b on b.id = h.batch_id
      where h.location_id = p_location_id
        and h.item_id = p_item_id
        and h.org_id = v_org_id
        and b.expiry_date >= v_today
    )
    select o.bid,
           -- The final batch contributes only the remainder.
           least(o.held, p_quantity - (o.running - o.held)),
           o.exp
    from ordered o
    where o.running - o.held < p_quantity
    order by o.exp, o.bid;
end;
$$;

-- ---------------------------------------------------------------------------
-- Issuing by FEFO.
--
-- THE IDEMPOTENCY DETAIL, and the most important line in this migration.
--
-- This function issues across several batches, which means several calls to
-- record_movement, each needing its own client_generated_id. Generating those
-- with gen_random_uuid() would make the WRAPPER non-idempotent even though
-- every leg is: a retry after a dropped connection would allocate fresh keys,
-- find no prior movement for any of them, and issue the whole quantity a
-- second time.
--
-- So each leg's key is DERIVED deterministically from the caller's key and the
-- batch id. A retry produces the same keys, every leg short-circuits on the
-- idempotency check inside record_movement, and the operation as a whole
-- applies once.
--
-- An idempotent wrapper around non-idempotent legs is not idempotent.
-- ---------------------------------------------------------------------------

create function public.issue_stock_fefo(
  p_item_id uuid,
  p_location_id uuid,
  p_quantity numeric,
  p_reason_code text,
  p_client_generated_id uuid,
  p_external_reference text default null
)
returns setof uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_alloc record;
  v_key   uuid;
begin
  for v_alloc in
    select * from public.select_batches_fefo(p_item_id, p_location_id, p_quantity)
  loop
    -- Deterministic per-leg key: same caller key plus same batch gives the
    -- same uuid on every attempt. md5 returns 32 hex characters, which
    -- Postgres casts to uuid directly.
    v_key := md5(p_client_generated_id::text || ':' || v_alloc.batch_id::text)::uuid;

    return next public.record_movement(
      p_item_id,
      p_location_id,
      null,
      v_alloc.quantity,
      'issue',
      p_reason_code,
      v_alloc.batch_id,
      null,
      v_key,
      p_external_reference
    );
  end loop;
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.select_batches_fefo(uuid, uuid, numeric) to authenticated;
grant execute on function public.issue_stock_fefo(uuid, uuid, numeric, text, uuid, text)
  to authenticated;
grant execute on function public.reactivate_serial(uuid, text) to authenticated;
grant execute on function steward_private.site_of(uuid) to authenticated;
grant execute on function steward_private.site_timezone(uuid) to authenticated;
grant execute on function public.create_reason_code(text, text, public.system_reason_type, uuid)
  to authenticated;
grant execute on function public.create_unit_of_measure(text, text, boolean) to authenticated;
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
grant execute on function steward_private.reconcile_holdings()     to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)     to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;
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
grant execute on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid)
  to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;

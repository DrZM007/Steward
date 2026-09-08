-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The business-time cursor could not survive a round trip through a client.
--
-- 20260907100000 took the cursor as (p_after_occurred_at timestamptz,
-- p_after_id uuid) — the two sort keys, handed back as the caller received
-- them. Caught by test on the first run, before this reached a passing suite.
--
-- WHAT HAPPENED. A page of six movements sharing one occurred_at returned its
-- first two rows and then an empty page. timestamptz carries MICROSECOND
-- precision; a JavaScript Date carries milliseconds. Reading the cursor and
-- sending it back truncates it to a value fractionally EARLIER than the row it
-- came from, and the predicate
--
--   (occurred_at, id) < (p_after_occurred_at, p_after_id)
--
-- then excludes every remaining row sharing that timestamp. The rows are not
-- reported missing; the page simply ends early, and the client believes it has
-- reached the end of the list.
--
-- WHY IT LOOKED FINE. Movements minutes apart are unaffected — a sub-millisecond
-- shift cannot reorder them — so the seven-row walk passed. The failure needs
-- rows sharing a timestamp, which is precisely the case the id tiebreaker was
-- added for, and precisely what a FEFO issue produces: one leg per batch, all
-- in one transaction, all on the same now().
--
-- THE FIX IS TO STOP EXCHANGING THE TIMESTAMP. The cursor becomes the id
-- alone, and the function looks the timestamp up itself. A uuid is exact in
-- every client, so the round trip cannot lose anything.
--
-- Rejected: documenting that clients must send the timestamp as a string with
-- full precision. That is a correct instruction and a bad control — it holds
-- only while every current and future caller remembers it, and when it is
-- forgotten the symptom is silently short pages rather than an error. Prefer a
-- structural guard to a careful caller, the same reasoning as preferring a
-- constraint to a careful function body.
--
-- Three further things fall out, none of them the reason for the change:
--   - one argument instead of two, so the half-given cursor case that needed
--     its own check no longer exists
--   - the cursor is validated as the caller's own row, closing a probe where a
--     foreign timestamp could be supplied and its effect observed
--   - callers hand back exactly what they were given, with no field to pick
--
-- SAFE BECAUSE THE TABLES ARE APPEND-ONLY. Both stock_movements and audit_log
-- are append-only by trigger, so a cursor row cannot be deleted mid-walk and
-- the lookup cannot come up empty for a row the caller has already seen. This
-- migration would be wrong on a mutable table.
-- ---------------------------------------------------------------------------

drop function if exists public.list_stock_movements(uuid, uuid, timestamptz, uuid, int);
drop function if exists public.list_audit_log(timestamptz, uuid, int);

create function public.list_stock_movements(
  p_item_id uuid default null,
  p_location_id uuid default null,
  p_after_id uuid default null,
  p_limit int default 50
)
returns setof public.stock_movements
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id      uuid;
  v_limit       int;
  v_after_at    timestamptz;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant. Every branch raises the SAME message for a foreign
  -- identifier as for one that exists nowhere: distinguishing them would make
  -- this an existence oracle over another tenant's catalogue, the defect found
  -- in resolve_reason_code in 20260820291000.
  if p_item_id is not null and not exists (
    select 1 from public.items i where i.id = p_item_id and i.org_id = v_org_id
  ) then
    raise exception 'item not found in this organisation' using errcode = '42704';
  end if;

  if p_location_id is not null and not exists (
    select 1 from public.locations l where l.id = p_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  if p_after_id is not null then
    select m.occurred_at into v_after_at
    from public.stock_movements m
    where m.id = p_after_id and m.org_id = v_org_id;

    if v_after_at is null then
      raise exception 'movement not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select m.*
    from public.stock_movements m
    where m.org_id = v_org_id
      and (p_item_id is null or m.item_id = p_item_id)
      and (
        p_location_id is null
        or m.from_location_id = p_location_id
        or m.to_location_id = p_location_id
      )
      and (p_after_id is null or (m.occurred_at, m.id) < (v_after_at, p_after_id))
    order by m.occurred_at desc, m.id desc
    limit v_limit;
end;
$$;

comment on function public.list_stock_movements(uuid, uuid, uuid, int) is
  'Keyset page over the ledger in business time, newest first, ordered '
  '(occurred_at desc, id desc). THE CURSOR IS THE ID ALONE and the timestamp is '
  'looked up here: exchanging the timestamp lost microseconds through a client '
  'that stores it as a millisecond Date, which silently ended pages early '
  'wherever rows shared a timestamp. Safe because the ledger is append-only, so '
  'the cursor row cannot vanish. Reproduces the RLS policy it replaces exactly: '
  'organisation membership, no more.';

create function public.list_audit_log(
  p_after_id uuid default null,
  p_limit int default 50
)
returns setof public.audit_log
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

  -- This check IS the control. The matching RLS policy cannot fire here: a
  -- security definer function runs as postgres, which carries BYPASSRLS, and
  -- that beats FORCE ROW LEVEL SECURITY. With the direct SELECT grant revoked,
  -- removing this line removes the permission requirement altogether.
  if not steward_private.has_permission('export_audit_log') then
    raise exception 'not permitted: export_audit_log is required to read the audit log'
      using errcode = '42501';
  end if;

  if p_after_id is not null then
    select a.occurred_at into v_after_at
    from public.audit_log a
    where a.id = p_after_id and a.org_id = v_org_id;

    if v_after_at is null then
      raise exception 'audit entry not found in this organisation' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select a.*
    from public.audit_log a
    where a.org_id = v_org_id
      and (p_after_id is null or (a.occurred_at, a.id) < (v_after_at, p_after_id))
    order by a.occurred_at desc, a.id desc
    limit v_limit;
end;
$$;

comment on function public.list_audit_log(uuid, int) is
  'Keyset page over the audit log, newest first, for the caller''s organisation '
  'only. The cursor is the id alone, for the precision reason recorded in '
  '20260907110000. The export_audit_log check in the body IS the control, since '
  'the matching RLS policy cannot fire on a BYPASSRLS path; a test asserts the '
  'function refuses without it.';

grant execute on function public.list_stock_movements(uuid, uuid, uuid, int) to authenticated;
grant execute on function public.list_audit_log(uuid, int) to authenticated;

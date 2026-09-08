-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D2 — keyset pagination for the unbounded-growth tables.
--
-- Finding D2 of the round-two review: zero keyset pagination existed anywhere,
-- against a spec asking for it "on every list", while `authenticated` held
-- unbounded SELECT on the ledger, the holdings cache and the audit log.
--
-- This migration adds the list functions. The revokes that make them the ONLY
-- read path ship separately, in the migration immediately after this one:
-- that half is the security-relevant change and security fixes ship alone.
--
-- TWO ORDERINGS, DELIBERATELY, because they are not the same question.
--
--   (occurred_at desc, id desc)  business time — what a person reads
--   (seq)                        insertion order — replay, export, reconciliation
--
-- A backdated movement takes a HIGH seq and an OLD occurred_at, so neither
-- ordering can be derived from the other and neither is a substitute. The
-- round-two finding proposed only the first; building only that would have
-- left export and replay walking an order that shifts under backdating.
--
-- WHY A TIEBREAKER IS NOT OPTIONAL. `occurred_at` alone is not a total order:
-- movements recorded in the same second are common (a FEFO issue writes one
-- leg per batch). A page boundary landing inside such a group silently drops
-- or repeats rows, and the client cannot tell — it receives a full page either
-- way. `id` makes the order total, and the indexes below carry it so the
-- keyset predicate stays a range scan rather than a sort.
--
-- WHAT THESE FUNCTIONS DELIBERATELY DO NOT CHANGE. Each reproduces exactly the
-- RLS policy it replaces, and nothing more:
--
--   stock_movements, stock_holdings — membership in the organisation
--   audit_log                       — membership AND export_audit_log
--
-- Widening or narrowing who may read stock is a real product decision and it
-- is NOT this change. `view_stock_detail` and
-- `view_cross_department_availability` remain defined and referenced by no
-- SQL. They gate a feature that does not exist yet, and wiring one of them in
-- here would have quietly changed who can see stock under cover of a
-- performance fix.
--
-- THE AUDIT PERMISSION CHECK IS LOAD-BEARING, NOT DEFENCE IN DEPTH. The
-- audit_log policy requiring export_audit_log does not run on this path:
-- a security definer function executes as its owner, postgres carries
-- BYPASSRLS, and BYPASSRLS beats FORCE ROW LEVEL SECURITY. Once the direct
-- grant is revoked, that policy guards nothing anybody uses. The check exists
-- if and only if the function body performs it — which is why it has a test
-- that fails when it is removed rather than a comment saying it is important.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Indexes to match the scan the list functions perform.
-- ---------------------------------------------------------------------------

-- Replaces (org_id, item_id, occurred_at desc). The added `id desc` is the
-- tiebreaker; without it the row-comparison predicate below cannot be resolved
-- by an index range scan and the planner falls back to sorting the tenant's
-- whole history to return fifty rows.
drop index if exists public.stock_movements_item_time_idx;
create index stock_movements_item_time_idx
  on public.stock_movements (org_id, item_id, occurred_at desc, id desc);

-- The unfiltered list (no item named) orders across items, which the index
-- above cannot serve because item_id sits between the org and the sort keys.
create index stock_movements_org_time_idx
  on public.stock_movements (org_id, occurred_at desc, id desc);

-- Same tiebreaker for the audit log.
drop index if exists public.audit_log_org_time_idx;
create index audit_log_org_time_idx
  on public.audit_log (org_id, occurred_at desc, id desc);

-- Holdings page by id. The order carries no meaning — it only has to be
-- total and stable, which is all a cursor requires.
create index stock_holdings_keyset_idx
  on public.stock_holdings (org_id, id);

-- ---------------------------------------------------------------------------
-- The page ceiling.
-- ---------------------------------------------------------------------------

-- Refuses rather than clamps. A caller asking for ten thousand rows has a bug,
-- and silently returning two hundred hides it: the client believes it received
-- everything and stops paging, so the bug surfaces later as missing data
-- rather than immediately as an error.
--
-- A null limit is refused explicitly. `limit null` in Postgres means NO LIMIT,
-- so accepting null would turn the one argument that bounds the query into the
-- one that removes the bound — the opposite of what every caller would assume.
create function steward_private.validate_page_limit(p_limit int)
returns int
language plpgsql
immutable
security definer
set search_path = ''
as $$
begin
  if p_limit is null then
    raise exception 'page limit must be given: a null limit means no limit'
      using errcode = '22023';
  end if;
  if p_limit < 1 then
    raise exception 'page limit must be at least 1' using errcode = '22023';
  end if;
  if p_limit > 200 then
    raise exception 'page limit % exceeds the maximum of 200', p_limit
      using errcode = '22023';
  end if;
  return p_limit;
end;
$$;

comment on function steward_private.validate_page_limit(int) is
  'Bounds a page size for the list functions. Refuses rather than clamps, so a '
  'client bug surfaces as an error instead of as silently truncated data. '
  'Refuses null explicitly because "limit null" is unbounded in Postgres. '
  'Pure function of its argument: no lookup, no caller state, nothing to leak.';

-- ---------------------------------------------------------------------------
-- Stock movements, in business time.
-- ---------------------------------------------------------------------------

create function public.list_stock_movements(
  p_item_id uuid default null,
  p_location_id uuid default null,
  p_after_occurred_at timestamptz default null,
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
  v_org_id uuid;
  v_limit  int;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource before grant, per the rule the ordering gate enforces. Both
  -- branches raise the SAME message for a foreign identifier as for one that
  -- does not exist anywhere: distinguishing them would make this function an
  -- existence oracle over another tenant's catalogue, which is exactly what
  -- resolve_reason_code turned out to be in 20260820291000.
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

  v_limit := steward_private.validate_page_limit(p_limit);

  -- Half a cursor is refused. Silently treating it as "start from the
  -- beginning" would make a client bug look like a working first page
  -- forever, which is the same class of concealment as clamping the limit.
  if (p_after_occurred_at is null) <> (p_after_id is null) then
    raise exception 'a cursor needs both p_after_occurred_at and p_after_id'
      using errcode = '22023';
  end if;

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
      and (
        p_after_id is null
        or (m.occurred_at, m.id) < (p_after_occurred_at, p_after_id)
      )
    order by m.occurred_at desc, m.id desc
    limit v_limit;
end;
$$;

comment on function public.list_stock_movements(uuid, uuid, timestamptz, uuid, int) is
  'Keyset page over the ledger in business time, newest first. Ordered '
  '(occurred_at desc, id desc); the id is a tiebreaker without which a page '
  'boundary inside a group of equal timestamps drops or repeats rows. Reproduces '
  'the RLS policy it replaces exactly: organisation membership, no more. A '
  'foreign item or location is refused with the same message as an absent one, '
  'so this cannot be used to enumerate another tenant''s catalogue.';

-- ---------------------------------------------------------------------------
-- Stock movements, in ledger order.
-- ---------------------------------------------------------------------------

create function public.list_stock_movements_by_seq(
  p_after_seq bigint default null,
  p_limit int default 50
)
returns setof public.stock_movements
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_limit  int;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  -- seq is globally unique, not per organisation, so p_after_seq may well be a
  -- value harvested from another tenant's movement. That is harmless only
  -- because the org predicate below is unconditional: the cursor positions the
  -- scan, it never widens it. Do not "optimise" by driving the scan from seq
  -- alone.
  return query
    select m.*
    from public.stock_movements m
    where m.org_id = v_org_id
      and (p_after_seq is null or m.seq > p_after_seq)
    order by m.seq
    limit v_limit;
end;
$$;

comment on function public.list_stock_movements_by_seq(bigint, int) is
  'Keyset page over the ledger in insertion order, for replay, export and '
  'reconciliation. Distinct from list_stock_movements because a backdated '
  'movement takes a high seq and an old occurred_at, so business time and '
  'ledger order genuinely differ. seq is globally unique rather than per '
  'organisation, so the cursor may carry another tenant''s value; the org '
  'predicate is unconditional and the cursor only positions the scan.';

-- ---------------------------------------------------------------------------
-- Stock holdings.
-- ---------------------------------------------------------------------------

create function public.list_stock_holdings(
  p_item_id uuid default null,
  p_location_id uuid default null,
  p_after_id uuid default null,
  p_limit int default 50
)
returns setof public.stock_holdings
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_limit  int;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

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

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select h.*
    from public.stock_holdings h
    where h.org_id = v_org_id
      and (p_item_id is null or h.item_id = p_item_id)
      and (p_location_id is null or h.location_id = p_location_id)
      and (p_after_id is null or h.id > p_after_id)
    order by h.id
    limit v_limit;
end;
$$;

comment on function public.list_stock_holdings(uuid, uuid, uuid, int) is
  'Keyset page over the holdings cache. Ordered by id, which carries no meaning '
  'but is total and stable, and that is all a cursor requires. Reproduces the '
  'RLS policy it replaces exactly: organisation membership, no more.';

-- ---------------------------------------------------------------------------
-- Audit log.
-- ---------------------------------------------------------------------------

create function public.list_audit_log(
  p_after_occurred_at timestamptz default null,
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
  v_org_id uuid;
  v_limit  int;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The audit_log RLS policy requires this permission and does NOT run here:
  -- this function executes as postgres, which carries BYPASSRLS, and that
  -- beats FORCE ROW LEVEL SECURITY. Once the direct SELECT grant is revoked
  -- the policy protects nothing anyone uses, so this line is the whole
  -- control rather than a second copy of one.
  if not steward_private.has_permission('export_audit_log') then
    raise exception 'not permitted: export_audit_log is required to read the audit log'
      using errcode = '42501';
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  if (p_after_occurred_at is null) <> (p_after_id is null) then
    raise exception 'a cursor needs both p_after_occurred_at and p_after_id'
      using errcode = '22023';
  end if;

  return query
    select a.*
    from public.audit_log a
    where a.org_id = v_org_id
      and (
        p_after_id is null
        or (a.occurred_at, a.id) < (p_after_occurred_at, p_after_id)
      )
    order by a.occurred_at desc, a.id desc
    limit v_limit;
end;
$$;

comment on function public.list_audit_log(timestamptz, uuid, int) is
  'Keyset page over the audit log, newest first, for the caller''s organisation '
  'only. The export_audit_log check in the body IS the control: the matching RLS '
  'policy cannot fire on this path because a security definer function runs as '
  'postgres and BYPASSRLS beats FORCE ROW LEVEL SECURITY. Removing that check '
  'removes the permission requirement entirely; a test asserts it fails without it.';

-- ---------------------------------------------------------------------------
-- Grants.
--
-- validate_page_limit is intentionally NOT granted to any client role. It is
-- reachable only from the list functions, which have already established the
-- caller's organisation.
-- ---------------------------------------------------------------------------

grant execute on function public.list_stock_movements(uuid, uuid, timestamptz, uuid, int) to authenticated;
grant execute on function public.list_stock_movements_by_seq(bigint, int) to authenticated;
grant execute on function public.list_stock_holdings(uuid, uuid, uuid, int) to authenticated;
grant execute on function public.list_audit_log(timestamptz, uuid, int) to authenticated;

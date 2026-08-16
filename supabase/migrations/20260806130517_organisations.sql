-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Organisations and membership: the tenancy root.
--
-- Single-tenant in behaviour, multi-tenant in shape. Every table from here on
-- carries org_id and every policy scopes on it, even though there is only one
-- organisation today. Retrofitting tenant isolation into a live system with
-- real data is the migration to avoid.

create table public.organisations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(trim(name)) > 0),
  created_at  timestamptz not null default now()
);

create table public.memberships (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete restrict,
  -- References auth.users(id), but deliberately without a foreign key: the
  -- auth schema is managed by Supabase, and a hard dependency on it would
  -- couple this schema to their migration timing. Users are deactivated
  -- rather than deleted, so dangling references are not a practical concern.
  user_id     uuid not null,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (org_id, user_id)
);

-- Partial index: every permission check filters on active memberships, so the
-- inactive rows are dead weight in the index.
create index memberships_user_active_idx
  on public.memberships (user_id) where is_active;

-- ---------------------------------------------------------------------------
-- Helper functions.
--
-- These are called from RLS policies on every row of every query, so they are
-- marked stable to let the planner cache the result within a statement.
--
-- search_path is pinned to '' and every reference is schema-qualified. An
-- unqualified reference inside a security definer function can be shadowed by
-- an object the caller creates earlier in their search_path, and would then
-- execute with this function's privileges.
-- ---------------------------------------------------------------------------

create function steward_private.is_member_of(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org_id
      and m.user_id = (select auth.uid())
      and m.is_active
  );
$$;

create function steward_private.current_org_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.org_id from public.memberships m
  where m.user_id = (select auth.uid())
    and m.is_active
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security.
--
-- Forced, so an ordinary owner is subject to policy. Note that this does not
-- constrain a BYPASSRLS role such as postgres — verified on 2026-08-03 — so
-- RLS guards the direct Data API path, while security definer functions are
-- guarded by their own checks. Two doors, one lock each.
-- ---------------------------------------------------------------------------

alter table public.organisations enable row level security;
alter table public.organisations force  row level security;
alter table public.memberships   enable row level security;
alter table public.memberships   force  row level security;

create policy organisations_read_own
  on public.organisations for select
  to authenticated
  using (steward_private.is_member_of(id));

create policy memberships_read_own_org
  on public.memberships for select
  to authenticated
  using (steward_private.is_member_of(org_id));

-- No insert, update, or delete policies anywhere. Every write goes through a
-- security definer function, so the absence is deliberate rather than an
-- oversight to be corrected later.

grant select on public.organisations to authenticated;
grant select on public.memberships   to authenticated;

-- Usage on the private schema is granted narrowly: the schema's default
-- privileges already revoke EXECUTE from authenticated, so each function must
-- be granted individually.
grant usage on schema steward_private to authenticated;
grant execute on function steward_private.is_member_of(uuid) to authenticated;
grant execute on function steward_private.current_org_id()   to authenticated;

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The audit log.
--
-- Append-only, organisation-scoped, and written in the same transaction as
-- the change it records, so an action and its audit entry are inseparable.
-- This is the record an inspector relies on: it must not be forgeable,
-- erasable, or readable by the wrong person.

create table public.audit_log (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organisations(id) on delete restrict,
  -- Null only where an action genuinely has no actor, such as a scheduled
  -- system job. Never null for a user-initiated change.
  actor_user_id    uuid,
  action           text not null check (length(trim(action)) > 0),
  -- Deliberately text rather than an enum: capability modules name their own
  -- tables, and a module must not require a core migration to record an
  -- event. See HANDOFF.md section 11.
  entity_table     text not null check (length(trim(entity_table)) > 0),
  entity_id        uuid,
  before           jsonb,
  after            jsonb,
  -- Null for core events; the module identifier for module events. Module
  -- events share this central log rather than keeping their own, because a
  -- fragmented trail is the worse failure under inspection.
  module           text,
  is_owner_action  boolean not null default false,
  occurred_at      timestamptz not null default now()
);

create index audit_log_org_time_idx on public.audit_log (org_id, occurred_at desc);
create index audit_log_entity_idx   on public.audit_log (entity_table, entity_id);
create index audit_log_actor_idx    on public.audit_log (actor_user_id, occurred_at desc);
create index audit_log_module_idx   on public.audit_log (module) where module is not null;

-- ---------------------------------------------------------------------------
-- Append-only enforcement.
--
-- Revoking UPDATE and DELETE is insufficient: a table owner keeps full rights
-- regardless of grants and can restore anything revoked. Only a trigger
-- constrains every role including the owner.
--
-- Two triggers are required. A row-level trigger does NOT fire on TRUNCATE,
-- so without a statement-level trigger the entire trail could be erased in
-- one statement while every row-level protection appeared intact.
-- ---------------------------------------------------------------------------

create function steward_private.reject_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only: % is not permitted',
    tg_table_name, tg_op
    using errcode = '42501';
end;
$$;

create trigger audit_log_no_update
  before update on public.audit_log
  for each row execute function steward_private.reject_mutation();

create trigger audit_log_no_delete
  before delete on public.audit_log
  for each row execute function steward_private.reject_mutation();

create trigger audit_log_no_truncate
  before truncate on public.audit_log
  for each statement execute function steward_private.reject_mutation();

-- ---------------------------------------------------------------------------
-- Writing.
--
-- The acting user and the organisation are derived inside the function and
-- are never parameters. There is deliberately no way to attribute an action
-- to another person: security definer functions bypass RLS, so this function
-- is the only gate on what lands in the log.
--
-- occurred_at is stamped by the database default rather than accepted from
-- the caller, so an audit entry cannot be backdated.
-- ---------------------------------------------------------------------------

create function steward_private.write_audit(
  p_action text,
  p_entity_table text,
  p_entity_id uuid default null,
  p_before jsonb default null,
  p_after jsonb default null,
  p_module text default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_id     uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'cannot record an audit entry outside an organisation'
      using errcode = '42501';
  end if;

  insert into public.audit_log
    (org_id, actor_user_id, action, entity_table, entity_id, before, after, module,
     is_owner_action)
  values
    (v_org_id, (select auth.uid()), p_action, p_entity_table, p_entity_id,
     p_before, p_after, p_module,
     coalesce(steward_private.is_platform_owner_safe(), false))
  returning id into v_id;

  return v_id;
end;
$$;

-- The owner tier arrives in a later migration. Until then this resolves to
-- false rather than failing, so audit writing does not depend on migration
-- order. Replaced once platform_owners exists.
create function steward_private.is_platform_owner_safe()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return false;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security.
--
-- Reading the audit log is a privileged act, separate from generating
-- entries: a member creates entries by working, but only a holder of
-- export_audit_log may read them.
-- ---------------------------------------------------------------------------

alter table public.audit_log enable row level security;
alter table public.audit_log force  row level security;

create policy audit_log_read_own_org
  on public.audit_log for select to authenticated
  using (
    steward_private.is_member_of(org_id)
    and steward_private.has_permission('export_audit_log')
  );

-- Select only. Inserts happen through write_audit, never directly, so a
-- forged actor_user_id has no path into the table.
grant select on public.audit_log to authenticated;

-- ---------------------------------------------------------------------------
-- Execution grants. ALTER DEFAULT PRIVILEGES does not apply to objects
-- created by the migration runner, so every migration creating functions
-- must revoke explicitly and re-grant.
-- ---------------------------------------------------------------------------

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function steward_private.is_member_of(uuid)                        to authenticated;
grant execute on function steward_private.current_org_id()                          to authenticated;
grant execute on function steward_private.my_permissions()                          to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid) to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                       to authenticated;
grant execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text)
  to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)                      to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;

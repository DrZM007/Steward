-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Collaboration stage, Part B: in-app notifications
-- (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 4,
-- approved 2026-10-16).
--
-- Design 6.11: a record scoped to organisation and recipient, with a type, a
-- reference to its subject and a read state. Platform design 6.4: written in
-- the same transaction as the event, "an alert that can be lost because a
-- separate process failed is not an alert", so the writer is an internal
-- helper the event's own function calls.
--
-- Decided with the plan:
-- * Types are an enum (Q7), finite and enumerable like permission_key; module
--   types will get their own registry with the module framework.
-- * One row per recipient (design 6.11), so each person has their own read
--   state. A recipient chosen by role keeps a notification raised before they
--   lost the role: right for an alert already sent.
-- * Preferences and deliveries are deferred (Q8): in-app is the only channel.
-- * Function-read-only, like every table that grows without bound (D2);
--   realtime is the interface stage's decision (Q10).
-- * Not audited: a notification is derived from an audited event, and marking
--   one read is not an act on the organisation's records.
-- ---------------------------------------------------------------------------

create type public.notification_type as enum (
  'request_raised',
  'request_approved',
  'request_declined',
  'request_cancelled',
  'request_fulfilled',
  'transfer_dispatched',
  'transfer_received'
);

create table public.notifications (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references public.organisations (id) on delete restrict,
  recipient_user_id uuid not null,
  type              public.notification_type not null,
  subject_table     text not null,
  subject_id        uuid not null,
  payload           jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  read_at           timestamptz,
  constraint notifications_org_id_id_key unique (org_id, id),
  -- The recipient is a member of the organisation the row belongs to, on every
  -- path (Task 8 A3: tenant keys carry org_id).
  constraint notifications_recipient_fkey foreign key (org_id, recipient_user_id)
    references public.memberships (org_id, user_id) on delete restrict,
  -- Built by the server from identifiers and quantities only, never from free
  -- text (plan section 4.1).
  constraint notifications_payload_is_object check (jsonb_typeof(payload) = 'object'),
  constraint notifications_read_after_created check (read_at is null or read_at >= created_at),
  -- C5's system class: a table name, 64 characters.
  constraint notifications_subject_table_bounded check (char_length(subject_table) <= 64),
  constraint notifications_subject_table_clean check (subject_table !~ '[\u0001-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]' and subject_table = btrim(subject_table))
);

comment on table public.notifications is
  'Steward — created by Dr Ziyaad Moolla. In-app notifications, one row per recipient (design 6.11; collaboration stage Part B, 20261016120000). Written only by steward_private.notify inside the transaction of the event it reports. Function-read-only: a user reaches their own through list_notifications, count_unread_notifications and the two mark functions.';

-- The two reads: a user's list, newest first, and the unread badge.
create index notifications_recipient_idx
  on public.notifications (org_id, recipient_user_id, created_at desc, id desc);
create index notifications_unread_idx
  on public.notifications (org_id, recipient_user_id, created_at desc, id desc)
  where read_at is null;

alter table public.notifications enable row level security;
alter table public.notifications force row level security;
revoke all on public.notifications from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Writing.
-- ---------------------------------------------------------------------------

create function steward_private.users_with_key_at(p_key public.permission_key, p_location_id uuid)
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_path   public.ltree;
  v_users  uuid[];
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The resource first: the location must be the caller's organisation's.
  select l.path into v_path
  from public.locations l
  where l.id = p_location_id and l.org_id = v_org_id;

  if v_path is null then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  -- Active members holding the key at the location, at an ancestor of it, or
  -- organisation-wide: has_permission's rule, answered for everyone at once.
  select coalesce(array_agg(distinct ra.user_id), '{}') into v_users
  from public.role_assignments ra
  join public.roles r on r.id = ra.role_id
  join public.memberships m on m.org_id = ra.org_id and m.user_id = ra.user_id and m.is_active
  left join public.locations scope on scope.id = ra.scope_location_id and scope.org_id = ra.org_id
  where ra.org_id = v_org_id
    and p_key = any (r.permissions)
    and (ra.scope_location_id is null or v_path operator(public.<@) scope.path);

  return v_users;
end;
$function$;

comment on function steward_private.users_with_key_at(public.permission_key, uuid) is
  'Steward — created by Dr Ziyaad Moolla. The active members of the caller''s organisation who hold a key at a location, at an ancestor of it, or organisation-wide: the recipients of a notification addressed by role (collaboration stage Part B, 20261016120000). Validates the location against the caller''s organisation first; a foreign and an absent location answer alike (42704). INTERNAL: granted to no client role, because it lists who holds what.';

revoke execute on function steward_private.users_with_key_at(public.permission_key, uuid)
  from public, anon, authenticated;

create function steward_private.notify(
  p_type          public.notification_type,
  p_subject_table text,
  p_subject_id    uuid,
  p_payload       jsonb,
  p_recipients    uuid[])
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_count  integer;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- One row per distinct recipient; never the actor, who knows what they did;
  -- never anyone who is not an active member of the organisation.
  insert into public.notifications (org_id, recipient_user_id, type, subject_table, subject_id, payload)
  select v_org_id, u.user_id, p_type, p_subject_table, p_subject_id, coalesce(p_payload, '{}'::jsonb)
  from (select distinct x.user_id from unnest(p_recipients) as x(user_id)) u
  where u.user_id is not null
    and u.user_id is distinct from (select auth.uid())
    and exists (
      select 1 from public.memberships m
      where m.org_id = v_org_id and m.user_id = u.user_id and m.is_active);

  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

comment on function steward_private.notify(public.notification_type, text, uuid, jsonb, uuid[]) is
  'Steward — created by Dr Ziyaad Moolla. Writes one in-app notification per distinct recipient in the caller''s organisation, dropping the actor and anyone not an active member; returns how many were written (collaboration stage Part B, 20261016120000). Called inside the transaction of the event it reports (platform design 6.4), by functions that have already validated the subject. INTERNAL: granted to no client role, or a member could write notifications mimicking system events.';

revoke execute on function steward_private.notify(public.notification_type, text, uuid, jsonb, uuid[])
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Reading.
-- ---------------------------------------------------------------------------

create function public.list_notifications(p_unread_only boolean, p_after_id uuid, p_limit integer)
returns setof public.notifications
language plpgsql
stable
security definer
set search_path = ''
set plan_cache_mode = force_custom_plan
as $function$
declare
  v_org_id   uuid;
  v_me       uuid;
  v_limit    int;
  v_after_at timestamptz;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;
  v_me := (select auth.uid());

  -- A cursor must be one of the caller's own: another user's answers exactly
  -- as an absent one.
  if p_after_id is not null then
    select n.created_at into v_after_at
    from public.notifications n
    where n.id = p_after_id and n.org_id = v_org_id and n.recipient_user_id = v_me;

    if v_after_at is null then
      raise exception 'notification not found' using errcode = '42704';
    end if;
  end if;

  v_limit := steward_private.validate_page_limit(p_limit);

  return query
    select n.*
    from public.notifications n
    where n.org_id = v_org_id and n.recipient_user_id = v_me
      and (not coalesce(p_unread_only, false) or n.read_at is null)
      and (p_after_id is null or (n.created_at, n.id) < (v_after_at, p_after_id))
    order by n.created_at desc, n.id desc
    limit v_limit;
end;
$function$;

comment on function public.list_notifications(boolean, uuid, integer) is
  'Steward — created by Dr Ziyaad Moolla. Keyset page over the caller''s own notifications in their organisation, newest first, optionally unread only (collaboration stage Part B, 20261016120000). A cursor that is not the caller''s answers exactly as an absent one (42704). Ceiling 200; planned per call.';

create function public.count_unread_notifications()
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  return (
    select count(*)::integer
    from public.notifications n
    where n.org_id = v_org_id and n.recipient_user_id = (select auth.uid())
      and n.read_at is null);
end;
$function$;

comment on function public.count_unread_notifications() is
  'Steward — created by Dr Ziyaad Moolla. The caller''s unread notification count in their organisation: the badge (collaboration stage Part B, 20261016120000). Takes no identifier.';

create function public.mark_notification_read(p_notification_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Marking an already-read notification keeps its first read time, so a
  -- double tap is harmless without a client key.
  update public.notifications n
  set read_at = coalesce(n.read_at, now())
  where n.id = p_notification_id and n.org_id = v_org_id
    and n.recipient_user_id = (select auth.uid());

  if not found then
    raise exception 'notification not found' using errcode = '42704';
  end if;
end;
$function$;

comment on function public.mark_notification_read(uuid) is
  'Steward — created by Dr Ziyaad Moolla. Marks one of the caller''s own notifications read, keeping the first read time on a repeat (collaboration stage Part B, 20261016120000). Another user''s notification answers exactly as an absent one (42704). Not audited: reading a notice is not an act on the organisation''s records.';

create function public.mark_all_notifications_read()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_count  integer;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  update public.notifications n
  set read_at = now()
  where n.org_id = v_org_id and n.recipient_user_id = (select auth.uid())
    and n.read_at is null;

  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

comment on function public.mark_all_notifications_read() is
  'Steward — created by Dr Ziyaad Moolla. Marks every unread notification of the caller''s in their organisation read; returns how many (collaboration stage Part B, 20261016120000). Takes no identifier.';

revoke execute on function public.list_notifications(boolean, uuid, integer) from public, anon;
revoke execute on function public.count_unread_notifications() from public, anon;
revoke execute on function public.mark_notification_read(uuid) from public, anon;
revoke execute on function public.mark_all_notifications_read() from public, anon;
grant execute on function public.list_notifications(boolean, uuid, integer) to authenticated;
grant execute on function public.count_unread_notifications() to authenticated;
grant execute on function public.mark_notification_read(uuid) to authenticated;
grant execute on function public.mark_all_notifications_read() to authenticated;

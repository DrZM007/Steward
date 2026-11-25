-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- An in-database heartbeat for the free tier's idle pause
-- (docs/superpowers/plans/2026-11-25-keepalive.md, option A, chosen by the
-- author on 2026-11-25; daily at 03:00 UTC as recommended).
--
-- WHY. Supabase pauses a free project after a week without "sufficient user
-- database activity". The laptop keepalive (scripts/keepalive.cjs, a read
-- every three days) did not count: a read succeeded on 2026-11-09 and the
-- project was paused by 11-12, and again 11-18 then 11-24. And the laptop is
-- not always awake (no run on 10-28, 10-31, 11-21). A pg_cron job runs inside
-- the project and writes, so it depends on neither.
--
-- WHAT. pg_cron (Supabase installs it into pg_catalog, creating the cron
-- schema); steward_private.heartbeat, one row, a timestamp, no client grant,
-- RLS enabled and forced; one job, steward-heartbeat, that updates the
-- timestamp daily. The job runs as postgres, which bypasses RLS, and touches
-- nothing else. A structural gate ("runs no scheduled database job beyond the
-- reviewed ones") names it with its exact schedule and command.
--
-- PROVED BY OBSERVATION, not assumed: what Supabase counts is not published.
-- The keepalive logs the heartbeat's age from now on; two weeks with no pause
-- and every age under 25 hours is the test. A WORKAROUND: delete this job,
-- the table and the keepalive on the day of the Pro upgrade.
-- ---------------------------------------------------------------------------

create extension if not exists pg_cron with schema pg_catalog;

create table steward_private.heartbeat (
  id      smallint primary key constraint heartbeat_single_row check (id = 1),
  beat_at timestamptz not null default now()
);

alter table steward_private.heartbeat enable row level security;
alter table steward_private.heartbeat force row level security;

revoke all on table steward_private.heartbeat from public, anon, authenticated;

insert into steward_private.heartbeat (id, beat_at) values (1, now());

comment on table steward_private.heartbeat is
  'Steward — created by Dr Ziyaad Moolla. One row written daily by the pg_cron job steward-heartbeat, so the free tier sees database activity and does not pause steward-dev (docs/superpowers/plans/2026-11-25-keepalive.md). No client access. A workaround: delete with the job and scripts/keepalive.cjs at the Pro upgrade.';

select cron.schedule(
  'steward-heartbeat',
  '0 3 * * *',
  $$update steward_private.heartbeat set beat_at = now() where id = 1$$
);

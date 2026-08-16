-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- CRITICAL FIX: authenticated held TRUNCATE, TRIGGER and REFERENCES on every
-- table.
--
-- Verified against the live database on 2026-08-16: an ordinary authenticated
-- user could run `truncate table public.locations` and `truncate table
-- public.roles`, destroying all data across every organisation. Only
-- audit_log resisted, and then only because of its own TRUNCATE trigger.
--
-- Why row-level security did not help: **RLS does not apply to TRUNCATE.**
-- It is a table-level operation, so every policy in this schema was
-- irrelevant to it. The protection had to come from privileges, and the
-- privileges were wrong.
--
-- Where the grants came from: Supabase's platform defaults grant a broad set
-- to `authenticated` on tables in `public`. The default-deny migration
-- addressed `anon` and assumed `authenticated` held only what was explicitly
-- granted. It did not.
--
-- Two further privileges were also present and are also removed:
--   TRIGGER    - allows attaching a trigger to a table, which is a route to
--                executing chosen code inside another user's transaction.
--   REFERENCES - allows creating foreign keys against a table, which can be
--                used to infer the existence of rows the reader cannot see.

-- ---------------------------------------------------------------------------
-- Revoke everything from client roles, then re-grant only SELECT.
-- ---------------------------------------------------------------------------

revoke all on all tables in schema public from authenticated, anon;
revoke all on all sequences in schema public from authenticated, anon;

-- Re-grant the single privilege each table is meant to expose. Reads remain
-- constrained by row-level security; writes go through security definer
-- functions and have no table grant at all.
grant select on public.organisations    to authenticated;
grant select on public.memberships      to authenticated;
grant select on public.roles            to authenticated;
grant select on public.role_assignments to authenticated;
grant select on public.locations        to authenticated;
grant select on public.audit_log        to authenticated;

-- ---------------------------------------------------------------------------
-- Close the hole for tables created in future migrations.
--
-- ALTER DEFAULT PRIVILEGES applies only to objects created by the role that
-- sets it, so this is not a complete guarantee — the structural test in
-- tests/structural/invariants.test.ts is the actual control, and every
-- migration creating a table must re-run the revoke above.
-- ---------------------------------------------------------------------------

alter default privileges in schema public
  revoke all on tables from authenticated, anon;

alter default privileges in schema public
  revoke all on sequences from authenticated, anon;

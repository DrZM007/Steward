-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Default-deny posture, applied before any table exists so nothing is ever
-- exposed by omission between migrations.
--
-- Some of these revokes are no-ops against current Supabase defaults. They
-- are stated explicitly anyway: a default is something the platform may
-- change, whereas an explicit revoke is something this project asserts and
-- the structural tests verify.

-- ---------------------------------------------------------------------------
-- The anonymous role reaches nothing. Steward has no public surface: every
-- caller is an authenticated member of an organisation.
-- ---------------------------------------------------------------------------

revoke all on schema public from anon;
revoke all on all tables    in schema public from anon;
revoke all on all routines  in schema public from anon;
revoke all on all sequences in schema public from anon;

revoke all on schema steward_private            from anon, authenticated;
revoke all on all tables   in schema steward_private from anon, authenticated;
revoke all on all routines in schema steward_private from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Authenticated users may reference the public schema but never create in it.
--
-- Object creation in public is the search_path hijack vector: a caller who
-- can create a table or function there can shadow an unqualified reference
-- inside a security definer function and have their object executed with the
-- function owner's privileges.
-- ---------------------------------------------------------------------------

grant usage on schema public to authenticated;
revoke create on schema public from authenticated, anon, public;

-- ---------------------------------------------------------------------------
-- Execution is default-deny.
--
-- Postgres grants EXECUTE on new functions to PUBLIC. Because the Supabase
-- anonymous key is public by design, an unrevoked function is callable by an
-- unauthenticated caller — and a security definer function runs with its
-- owner's privileges, bypassing RLS entirely. Without this block the
-- architecture's safety mechanism becomes its largest hole.
--
-- ALTER DEFAULT PRIVILEGES applies to objects created later by the same role,
-- so functions added in future migrations inherit the denial rather than
-- depending on anyone remembering to revoke.
-- ---------------------------------------------------------------------------

revoke execute on all routines in schema public from public, anon;

alter default privileges in schema public
  revoke execute on routines from public, anon;

alter default privileges in schema steward_private
  revoke execute on routines from public, anon, authenticated;

-- New tables are not readable by anon either.
alter default privileges in schema public
  revoke all on tables from anon;

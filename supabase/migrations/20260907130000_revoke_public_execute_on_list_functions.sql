-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- The five D2 functions shipped with EXECUTE granted to PUBLIC.
--
-- Not an oversight peculiar to this change: Postgres grants EXECUTE on every
-- new function to PUBLIC, so a `create function` that says nothing about
-- grants has already given it away. This is trap (a) of the three recorded in
-- HANDOFF.md section 6 — the Postgres defaults that defeat the trust boundary —
-- and it is why the default-deny migration and the structural gate exist.
--
-- CAUGHT BY THE GATE, before this reached a passing suite: "grants execute to
-- neither anon nor public on any routine" named all five. The value of that
-- gate is that it does not care why the grant is there. Writing an explicit
-- `grant execute ... to authenticated` reads, in the migration file, exactly
-- like a considered decision about who may call the function, and says nothing
-- at all about who else already can.
--
-- The revoke of the direct table SELECT in 20260907120000 would have been
-- close to pointless without this: an anonymous caller could not read
-- stock_movements, but could call list_stock_movements, which reads it as
-- postgres. The bound would have held and the boundary would not.
--
-- Note what is NOT needed here. Finding D8 established that
-- `revoke ... from public, anon` does not strip `authenticated`, so the
-- explicit grants in 20260907100000 and 20260907110000 survive this and are
-- not re-issued. That was settled by a has_function_privilege call rather than
-- by reading the grant rules, after two reviewers agreed on the wrong answer
-- from the same sentence.
-- ---------------------------------------------------------------------------

revoke execute on function public.list_stock_movements(uuid, uuid, uuid, int) from public, anon;
revoke execute on function public.list_stock_movements_by_seq(bigint, int) from public, anon;
revoke execute on function public.list_stock_holdings(uuid, uuid, uuid, int) from public, anon;
revoke execute on function public.list_audit_log(uuid, int) from public, anon;
revoke execute on function steward_private.validate_page_limit(int) from public, anon;

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- MISSING SELECT GRANTS on the inventory core's first three tables.
--
-- units_of_measure, unit_conversions and items each shipped with RLS enabled,
-- forced, and a correct org-scoped SELECT policy — but no SELECT grant to
-- `authenticated`. A policy decides WHICH rows a role may see; the grant
-- decides whether it may look at all. With the grant missing, every client
-- read failed outright with "permission denied for table items".
--
-- Not a security hole — it fails closed, which is the right direction to fail
-- — but it makes the tables unreadable by the application, and it went
-- unnoticed for two tasks because the tests exercised the writing functions
-- (which are security definer and run as the owner) rather than reading the
-- tables as a client would.
--
-- The lesson is the standing one: ask the database what is true rather than
-- asking the code what was intended. A policy being present reads, in a
-- migration file, exactly like a table being readable. Only a query as
-- `authenticated` distinguishes them. A structural gate now asserts that
-- every org-scoped table in public is actually selectable by authenticated,
-- so this cannot recur silently.

grant select on public.units_of_measure to authenticated;
grant select on public.unit_conversions to authenticated;
grant select on public.items            to authenticated;

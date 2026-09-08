-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- D2, second half: make pagination the only way in.
--
-- Ships alone, in its own migration and commit, because it is the security
-- half of the change and security fixes ship alone. It is also the half worth
-- reverting on its own if a consumer of the direct grant turns up.
--
-- WHY REVOKING IS THE POINT, not an extra. Until now `authenticated` held
-- unbounded SELECT on these three tables, guarded by RLS policies that check
-- organisation membership and nothing else. Any member could read an entire
-- tenant's ledger in one request through the Data API. Adding paginated
-- functions beside that door leaves the door open: pagination becomes a
-- convention that polite clients follow, which is not a control.
--
-- The precedent is this repo's own. reconcile_holdings' unbounded form was
-- REFUSED rather than discouraged, and the two forms were separated by GRANT
-- rather than by a flag inside one function, on the reasoning that a control
-- which is merely discouraged gets called anyway.
--
-- ONE MITIGATION EXISTED AND WAS NOT WRITTEN DOWN: `authenticated` carries
-- statement_timeout = 8s. That bounds a slow scan. It does not bound a large
-- result — a few million ledger rows serialise comfortably inside eight
-- seconds — so it was never the control it might have looked like.
--
-- WHAT IS REVOKED, AND WHAT DELIBERATELY IS NOT.
--
--   Revoked:  stock_movements, stock_holdings, audit_log
--             — unbounded growth; every row is history that only accumulates
--
--   Kept:     items, locations, units_of_measure, unit_conversions, roles,
--             role_assignments, memberships, organisations, reason_codes,
--             item_categories, item_attribute_definitions, batches, serials
--             — bounded by catalogue size, and a client filtering them freely
--               is the behaviour we want
--
--   Flagged, not touched: stock_ledger_snapshots also grows without bound and
--             still carries a direct grant. It holds watermarks rather than
--             events, so it grows far more slowly, and widening this change to
--             a table with no consumer would have been scope creep. It is
--             named here so the next person does not have to rediscover it.
--
-- WHY NOW. Nothing consumes these tables: there is no frontend in this repo
-- and no client library. This is the cheap moment. After a client exists the
-- same change is breaking, which is the same reasoning that put org_id on
-- every table from the first migration.
--
-- THE POLICIES STAY. Each table keeps its RLS policy even though no client
-- role can now reach it. They cost nothing, and they constrain any future
-- grant — including one added by accident.
-- ---------------------------------------------------------------------------

revoke select on public.stock_movements from authenticated;
revoke select on public.stock_holdings  from authenticated;
revoke select on public.audit_log       from authenticated;

comment on table public.stock_movements is
  'Append-only movement ledger. NOT directly readable by any client role: read '
  'it through public.list_stock_movements (business time) or '
  'public.list_stock_movements_by_seq (ledger order), both of which page by '
  'keyset. The SELECT grant was revoked in 20260907120000 so that pagination is '
  'the only way in rather than the polite way in; re-granting it reopens an '
  'unbounded read of a tenant''s entire history.';

comment on table public.stock_holdings is
  'Derived holdings cache. NOT directly readable by any client role: read it '
  'through public.list_stock_holdings, which pages by keyset. Written only by '
  'steward_private.apply_holding_delta.';

comment on table public.audit_log is
  'Append-only audit trail. NOT directly readable by any client role: read it '
  'through public.list_audit_log, which pages by keyset AND performs the '
  'export_audit_log check itself. The RLS policy requiring that permission '
  'cannot fire on the function path, because a security definer function runs '
  'as postgres and BYPASSRLS beats FORCE ROW LEVEL SECURITY.';

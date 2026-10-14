-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- SECURITY. write_audit is internal: no client role may execute it.
--
-- THE GAP, found by Task 8's permission review on 2026-10-13 and recorded in
-- the Task 7 W4 map as "argued, for the Task 8 pass". write_audit derives the
-- organisation and the actor itself, so an entry could only land in the
-- caller's own organisation, attributed to the caller. But any member could
-- still write entries with any action, entity, before and after values and
-- module ("record_movement" on stock_movements, module "cold_chain"),
-- mimicking system events in the trail an inspector reads. Every legitimate
-- caller (sixteen security definer functions, and the modules to come, which
-- will be definer functions too) runs as the owner, so no client needs it.
--
-- THE FIX revokes client execute; the author's decision on 2026-10-14. Module
-- functions keep calling it as the owner, so the module boundary contract
-- (platform design: modules write to the central log) is unchanged. Tests
-- that wrote entries as a member now write them through asDefinerFor, the
-- owner's role with the member's identity, which is what a definer caller
-- gives it.
-- ---------------------------------------------------------------------------

revoke execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text)
  from public, anon, authenticated;

comment on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text) is
  'Steward — created by Dr Ziyaad Moolla. The single writer of the central audit log, for core and module events alike (platform design: one trail, so an inspector asks one question and gets one answer). It derives the organisation and the actor itself and takes neither as a parameter, so an entry can never be attributed to someone else; an owner''s writes are flagged as owner actions. INTERNAL since 20261014091000: only security definer functions call it, as the owner, because a client able to call it could write entries mimicking system events in its own name.';

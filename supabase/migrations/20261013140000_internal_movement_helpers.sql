-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- SECURITY. Three movement helpers are internal: no client role may execute
-- them.
--
-- THE DEFECT, reproduced 2026-10-13 in a rolled-back transaction, found by
-- Task 7's audit of the scope-violation waivers. check_batch_expiry,
-- next_serial_state and validate_serial_placement look rows up by the
-- identifier they are handed, with no organisation filter: their caller,
-- record_movement_impl, validates every identifier against the caller's
-- organisation before calling them. Since D7 (20260820300000) they were
-- granted to authenticated, on the argument that they "reveal nothing a caller
-- could not already reach". Called DIRECTLY by a member of another
-- organisation holding no permissions, with a victim's identifiers:
--   check_batch_expiry        returned the victim batch's expiry date, in its
--                              error message, where a random id returned nothing;
--   next_serial_state          returned a victim movement's prior serial state
--                              ('issued', against 'held' for a random id);
--   validate_serial_placement  answered whether a victim serial was held at a
--                              given location, and whether it was held anywhere.
-- Exploiting each needs the victim's uuid, so the exposure is narrow, but it
-- breaks the rule that every definer function scopes every identifier.
--
-- THE FIX removes the door rather than guarding it (standing rule: removing a
-- dangerous parameter beats validating it). Clients have no need to call these
-- helpers; record_movement_impl calls them as the owner, so revoking client
-- execute changes nothing on the real path. Tests exercise them with the
-- owner's role and the caller's identity, the context the definer gives them.
--
-- Shipped alone (standing rule 10).
-- ---------------------------------------------------------------------------

revoke execute on function steward_private.check_batch_expiry(uuid, public.movement_type, uuid, uuid) from public, anon, authenticated;
revoke execute on function steward_private.next_serial_state(public.movement_type, uuid, uuid, public.serial_state) from public, anon, authenticated;
revoke execute on function steward_private.validate_serial_placement(uuid, uuid, uuid) from public, anon, authenticated;

comment on function steward_private.check_batch_expiry(uuid, public.movement_type, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 8.1: expired batches cannot be issued for use, but CAN be moved for quarantine or disposal — expired stock still has to go somewhere and that journey must be recorded. Evaluated in the site''s local date, not the database''s. The error names the alternative, because spec 9 requires the system to carry the complexity rather than stranding a technician holding a box. INTERNAL ONLY since 20261013140000: it looks rows up by the identifier it is handed, with no organisation filter, trusting its caller (record_movement_impl) to have validated every identifier first. Called directly by a client with another organisation''s identifiers it read that organisation''s data, so no client role may execute it.';

comment on function steward_private.next_serial_state(public.movement_type, uuid, uuid, public.serial_state) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.4: a serial exists in exactly one state, and transitions are enforced by the movement functions. A REVERSAL restores serial_state_before from the movement it reverses rather than deriving from direction — the only rule correct for every movement type rather than for most of them. INTERNAL ONLY since 20261013140000: it looks rows up by the identifier it is handed, with no organisation filter, trusting its caller (record_movement_impl) to have validated every identifier first. Called directly by a client with another organisation''s identifiers it read that organisation''s data, so no client role may execute it.';

comment on function steward_private.validate_serial_placement(uuid, uuid, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Both halves of spec 6.4''s "exactly one location": a serial must be where the movement claims, and must not arrive somewhere while held elsewhere. The source is excluded from the arriving check because it is being vacated in the same call — omitting that exclusion blocks every legitimate transfer. The structural guarantee is the unique index stock_holdings_one_location_per_serial; this only makes the failure legible. INTERNAL ONLY since 20261013140000: it looks rows up by the identifier it is handed, with no organisation filter, trusting its caller (record_movement_impl) to have validated every identifier first. Called directly by a client with another organisation''s identifiers it read that organisation''s data, so no client role may execute it.';

-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- An organisation-level reason code needs configure_departments
-- organisation-wide. A security fix, shipped alone (the standing rule), before
-- administration Phase 3; the author's decision, 2026-10-24.
--
-- THE GAP. create_reason_code checked has_permission('configure_departments',
-- p_location_id). With no location, has_permission(key, NULL) means "held at
-- any scope", so a member holding the key at one site or department could
-- create a code with no location, and such a code resolves at every location
-- of the organisation: department configuration reaching the whole
-- organisation. Reproduced live on 2026-10-24 (a member without the key was
-- refused; one holding it at a single site created the code). Task 8 A5
-- (20261014102000) moved nine organisation-level checks off has_permission(key,
-- NULL); this one was missed. A scan of every has_permission call on
-- 2026-10-24 found no other that can receive a null scope unchecked.
--
-- THE CHANGE. A code with no location needs configure_departments
-- organisation-wide; a located code needs it at the location or above, as
-- before. Generated from the live definition with one counted edit. The
-- function gains its rationale comment, so it leaves the structural gate's
-- frozen list of uncommented definer functions.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_reason_code(p_code text, p_label text, p_system_type system_reason_type, p_location_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id uuid;
  v_id     uuid := gen_random_uuid();
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- Resource first.
  if p_location_id is not null and not exists (
    select 1 from public.locations l
    where l.id = p_location_id and l.org_id = v_org_id
  ) then
    raise exception 'location not found in this organisation' using errcode = '42704';
  end if;

  -- Grant second. A code with no location applies at every location of the
  -- organisation, so it needs configure_departments organisation-wide;
  -- has_permission(key, NULL) means "held anywhere", and let a member holding
  -- the key at one site create one (Task 8 A5's class, missed here;
  -- 20261024100000). A located code needs the key at the location or above.
  if not (case when p_location_id is null
               then steward_private.has_permission_org_wide('configure_departments')
               else steward_private.has_permission('configure_departments', p_location_id) end) then
    raise exception 'not permitted: configure_departments is required'
      using errcode = '42501';
  end if;

  insert into public.reason_codes (id, org_id, code, label, system_type, location_id, is_system)
  values (v_id, v_org_id, p_code, p_label, p_system_type, p_location_id, false);

  perform steward_private.write_audit(
    'create_reason_code', 'reason_codes', v_id,
    null, jsonb_build_object('code', p_code, 'system_type', p_system_type)
  );

  return v_id;
end;
$function$;

comment on function public.create_reason_code(text, text, public.system_reason_type, uuid) is
  'Steward — created by Dr Ziyaad Moolla. Creates a reason code, department vocabulary over one of the fixed system types (spec 8.5), scoped to a location or, with no location, to the whole organisation. The location is validated as the caller''s before the grant (resource before grant). A located code needs configure_departments at the location or above; a code with no location resolves at every location, so since 20261024100000 it needs configure_departments organisation-wide (has_permission(key, NULL) meant "held anywhere", Task 8 A5''s class). Never a system code (is_system false). Audited.';

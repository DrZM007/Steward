-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- create_reason_code evaluated the permission BEFORE validating the location.
--
-- Shipped in 20260820190000, minutes earlier, and caught by its own test:
-- passing another organisation's location returned "not permitted:
-- configure_departments" rather than "location not found".
--
-- The outcome was safe — has_permission has validated its location argument
-- since the 2026-08-17 fix, so the foreign location was rejected — but it was
-- safe by inheritance rather than by construction. The repo's standing rule
-- exists precisely so a function does not depend on another function's
-- guarantee holding forever:
--
--   A permission check that takes a resource identifier must validate the
--   resource before it evaluates the grant. Checking "do you hold this
--   permission" before "is this resource yours" makes the second check
--   unreachable on the permissive path.
--
-- Worth recording that this is the third appearance of the same ordering
-- question in this project, and the first where the error message was the only
-- symptom. A wrong error message is a real defect here: it tells the caller
-- they lack a permission they may well hold, sending them to an administrator
-- to fix something that is not broken.

create or replace function public.create_reason_code(
  p_code text,
  p_label text,
  p_system_type public.system_reason_type,
  p_location_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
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

  -- Grant second.
  if not steward_private.has_permission('configure_departments', p_location_id) then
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
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function public.create_reason_code(text, text, public.system_reason_type, uuid)
  to authenticated;
grant execute on function steward_private.site_timezone(uuid) to authenticated;
grant execute on function public.create_unit_of_measure(text, text, boolean) to authenticated;
grant execute on function steward_private.is_member_of(uuid)                          to authenticated;
grant execute on function steward_private.current_org_id()                            to authenticated;
grant execute on function steward_private.my_permissions()                            to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid)  to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                         to authenticated;
grant execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb, text)
  to authenticated;
grant execute on function steward_private.is_platform_owner()      to authenticated;
grant execute on function steward_private.is_platform_owner_safe() to authenticated;
grant execute on function steward_private.is_elevated_for(uuid)    to authenticated;
grant execute on function steward_private.reconcile_holdings()     to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)     to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;
grant execute on function public.set_unit_conversion(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.convert_quantity(uuid, uuid, numeric, timestamptz)
  to authenticated;
grant execute on function public.create_item(text, text, text, text, uuid, public.tracking_mode)
  to authenticated;
grant execute on function public.update_item(uuid, text, text, text, public.tracking_mode)
  to authenticated;
grant execute on function public.deactivate_item(uuid)                 to authenticated;
grant execute on function public.create_batch(uuid, text, date, date)  to authenticated;
grant execute on function public.create_serial(uuid, text, uuid)       to authenticated;
grant execute on function public.record_movement(
  uuid, uuid, uuid, numeric, public.movement_type, text, uuid, uuid, uuid, text,
  timestamptz, uuid)
  to authenticated;
grant execute on function public.reverse_movement(uuid, text) to authenticated;

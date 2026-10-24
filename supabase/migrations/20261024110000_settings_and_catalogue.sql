-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Administration plan, Phase 3: organisation settings and catalogue upkeep
-- (docs/superpowers/plans/2026-10-17-administration-surface.md section 6,
-- approved 2026-10-17 with every recommendation, Q1-Q10).
--
-- Who needs what:
--   configure_organisation     configure_departments organisation-wide (Q7)
--   update_reason_code,        configure_departments at the code's place, or
--   set_reason_code_active     organisation-wide for a code with no place
--                              (which resolves at every location)
--   update_item_category       manage_item_catalogue organisation-wide:
--                              categories are organisation-wide objects
--
-- BOUNDS AS CHECKS (Q7), so they hold on every path, the owner's included:
-- the backdating window 0 to 30 days, the transfer ageing threshold 1 hour to
-- 90 days. The ageing threshold's bound replaces its "positive" check, which
-- it contains. Every organisation on steward-dev held the defaults (72 hours,
-- 7 days) when this was written.
--
-- SYSTEM REASON CODES ARE REFUSED BY THE FUNCTIONS (42501). The plan said the
-- protect_system_reason_codes trigger refuses them; it refuses only a change
-- of system type, a demotion and a delete, not a new label or retirement
-- (read live 2026-10-24). The trigger is left as it is, since its delete
-- message points the owner at deactivation; no client reaches reason_codes
-- except through these functions, and they refuse system codes outright.
--
-- A retired code stops resolving for new movements (resolve_reason_code reads
-- is_active); history keeps it. A movement already resolving a code when it is
-- retired may still commit with it, as it would have a moment earlier: no
-- invariant forbids a movement with a since-retired code, so no lock is taken.
--
-- Every function audits, validates its record against the caller's
-- organisation before any grant (a foreign one answers as an absent one,
-- 42704), and is idempotent by state: a call that changes nothing records
-- nothing.
-- ---------------------------------------------------------------------------

alter table public.organisations
  drop constraint organisations_transfer_ageing_threshold_positive,
  add constraint organisations_backdating_window_bounded
    check (backdating_window >= interval '0' and backdating_window <= interval '30 days'),
  add constraint organisations_transfer_ageing_threshold_bounded
    check (transfer_ageing_threshold >= interval '1 hour'
           and transfer_ageing_threshold <= interval '90 days');

comment on constraint organisations_backdating_window_bounded on public.organisations is
  'Steward — created by Dr Ziyaad Moolla. Administration plan Phase 3 (Q7, 20261024110000): the backdating window lies between 0 and 30 days, on every path.';
comment on constraint organisations_transfer_ageing_threshold_bounded on public.organisations is
  'Steward — created by Dr Ziyaad Moolla. Administration plan Phase 3 (Q7, 20261024110000): the transfer ageing threshold lies between 1 hour and 90 days, on every path. Replaces the positive check of 20261013120000.';

-- ---------------------------------------------------------------------------
-- Organisation settings.
-- ---------------------------------------------------------------------------

create function public.configure_organisation(
  p_backdating_window         interval,
  p_transfer_ageing_threshold interval)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id    uuid;
  v_o         public.organisations;
  v_backdate  interval;
  v_ageing    interval;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission_org_wide('configure_departments') then
    raise exception 'not permitted: configure_departments is required organisation-wide'
      using errcode = '42501';
  end if;

  select * into v_o
  from public.organisations o
  where o.id = v_org_id
  for update;

  -- A null argument leaves that setting as it is.
  v_backdate := coalesce(p_backdating_window, v_o.backdating_window);
  v_ageing   := coalesce(p_transfer_ageing_threshold, v_o.transfer_ageing_threshold);

  if v_backdate = v_o.backdating_window and v_ageing = v_o.transfer_ageing_threshold then
    return;
  end if;

  -- The bounds are the columns' CHECKs (23514), which hold on every path.
  update public.organisations o
  set backdating_window = v_backdate, transfer_ageing_threshold = v_ageing
  where o.id = v_org_id;

  perform steward_private.write_audit(
    'configure_organisation', 'organisations', v_org_id,
    jsonb_build_object('backdating_window', v_o.backdating_window,
                       'transfer_ageing_threshold', v_o.transfer_ageing_threshold),
    jsonb_build_object('backdating_window', v_backdate,
                       'transfer_ageing_threshold', v_ageing));
end;
$function$;

comment on function public.configure_organisation(interval, interval) is
  'Steward — created by Dr Ziyaad Moolla. Sets the caller''s organisation''s backdating window and transfer ageing threshold; a null argument keeps that setting (administration plan Phase 3, 20261024110000). Needs configure_departments organisation-wide (Q7). The bounds, 0 to 30 days and 1 hour to 90 days, are CHECKs on the columns (23514), so they hold on every path. Takes no identifier: the organisation is derived. A call that changes nothing records nothing. Audited, before and after.';

-- ---------------------------------------------------------------------------
-- Reason codes: decided at the code's place, organisation-wide for a code with
-- no place; system codes never.
-- ---------------------------------------------------------------------------

create function public.update_reason_code(p_reason_code_id uuid, p_label text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_rc     public.reason_codes;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the code must be the caller's organisation's.
  select * into v_rc
  from public.reason_codes rc
  where rc.id = p_reason_code_id and rc.org_id = v_org_id
  for update;

  if v_rc.id is null then
    raise exception 'reason code not found in this organisation' using errcode = '42704';
  end if;

  if v_rc.is_system then
    raise exception 'reason code % is a system reason code: its label and state are fixed', v_rc.code
      using errcode = '42501';
  end if;

  -- GRANT SECOND. A code with no place resolves at every location, so it
  -- needs the key organisation-wide; has_permission(key, NULL) would mean
  -- "held anywhere".
  if not (case when v_rc.location_id is null
               then steward_private.has_permission_org_wide('configure_departments')
               else steward_private.has_permission('configure_departments', v_rc.location_id) end) then
    raise exception 'not permitted: configure_departments is required where the code applies'
      using errcode = '42501';
  end if;

  if p_label is null then
    raise exception 'a reason code needs a label' using errcode = '22023';
  end if;

  if p_label = v_rc.label then
    return;
  end if;

  -- The label's length and characters are the column's own constraints.
  update public.reason_codes rc set label = p_label where rc.id = v_rc.id;

  perform steward_private.write_audit(
    'update_reason_code', 'reason_codes', v_rc.id,
    jsonb_build_object('label', v_rc.label),
    jsonb_build_object('label', p_label));
end;
$function$;

comment on function public.update_reason_code(uuid, text) is
  'Steward — created by Dr Ziyaad Moolla. Relabels a custom reason code; its code and system type stay as they are (administration plan Phase 3, 20261024110000). Needs configure_departments at the code''s place or above, or organisation-wide for a code with no place, which resolves at every location. A system code is refused (42501): the protect_system_reason_codes trigger guards only its type, demotion and deletion. A relabel to the current label changes and records nothing. A foreign code answers as an absent one (42704). Audited, before and after.';

create function public.set_reason_code_active(p_reason_code_id uuid, p_active boolean)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id uuid;
  v_rc     public.reason_codes;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the code must be the caller's organisation's.
  select * into v_rc
  from public.reason_codes rc
  where rc.id = p_reason_code_id and rc.org_id = v_org_id
  for update;

  if v_rc.id is null then
    raise exception 'reason code not found in this organisation' using errcode = '42704';
  end if;

  if v_rc.is_system then
    raise exception 'reason code % is a system reason code: its label and state are fixed', v_rc.code
      using errcode = '42501';
  end if;

  -- GRANT SECOND, as for a relabel.
  if not (case when v_rc.location_id is null
               then steward_private.has_permission_org_wide('configure_departments')
               else steward_private.has_permission('configure_departments', v_rc.location_id) end) then
    raise exception 'not permitted: configure_departments is required where the code applies'
      using errcode = '42501';
  end if;

  if p_active is null then
    raise exception 'a reason code is active or not: true or false' using errcode = '22023';
  end if;

  if p_active = v_rc.is_active then
    return;
  end if;

  -- A retired code stops resolving for new movements; history keeps it.
  update public.reason_codes rc set is_active = p_active where rc.id = v_rc.id;

  perform steward_private.write_audit(
    'set_reason_code_active', 'reason_codes', v_rc.id,
    jsonb_build_object('is_active', v_rc.is_active),
    jsonb_build_object('is_active', p_active));
end;
$function$;

comment on function public.set_reason_code_active(uuid, boolean) is
  'Steward — created by Dr Ziyaad Moolla. Retires or restores a custom reason code (administration plan Phase 3, 20261024110000). A retired code stops resolving for new movements (resolve_reason_code reads is_active), and a department code retired lets the organisation-level code of the same name resolve there again; history keeps it. Needs configure_departments at the code''s place or above, or organisation-wide for a code with no place. A system code is refused (42501). Setting what is already set changes and records nothing. A foreign code answers as an absent one (42704). Audited, before and after.';

-- ---------------------------------------------------------------------------
-- Item categories: organisation-wide objects.
-- ---------------------------------------------------------------------------

create function public.update_item_category(
  p_category_id                uuid,
  p_name                       text,
  p_excluded_from_availability boolean)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_org_id   uuid;
  v_c        public.item_categories;
  v_name     text;
  v_excluded boolean;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- RESOURCE FIRST: the category must be the caller's organisation's.
  select * into v_c
  from public.item_categories c
  where c.id = p_category_id and c.org_id = v_org_id
  for update;

  if v_c.id is null then
    raise exception 'item category not found in this organisation' using errcode = '42704';
  end if;

  -- GRANT SECOND: categories are organisation-wide objects.
  if not steward_private.has_permission_org_wide('manage_item_catalogue') then
    raise exception 'not permitted: manage_item_catalogue is required organisation-wide'
      using errcode = '42501';
  end if;

  -- A null argument leaves that field as it is.
  v_name     := coalesce(p_name, v_c.name);
  v_excluded := coalesce(p_excluded_from_availability, v_c.excluded_from_availability);

  if v_name = v_c.name and v_excluded = v_c.excluded_from_availability then
    return;
  end if;

  -- The name's length, characters and uniqueness in the organisation are the
  -- columns' own constraints (23514, 23505).
  update public.item_categories c
  set name = v_name, excluded_from_availability = v_excluded
  where c.id = v_c.id;

  perform steward_private.write_audit(
    'update_item_category', 'item_categories', v_c.id,
    jsonb_build_object('name', v_c.name, 'excluded_from_availability', v_c.excluded_from_availability),
    jsonb_build_object('name', v_name, 'excluded_from_availability', v_excluded));
end;
$function$;

comment on function public.update_item_category(uuid, text, boolean) is
  'Steward — created by Dr Ziyaad Moolla. Renames an item category or changes whether it is excluded from the availability directory; a null argument keeps that field (administration plan Phase 3, 20261024110000). Needs manage_item_catalogue organisation-wide: categories are organisation-wide objects. Excluding a category removes its items from the directory at once; such an item answers there exactly as an absent one. The name stays unique in the organisation (23505). A call that changes nothing records nothing. A foreign category answers as an absent one (42704). Audited, before and after.';

revoke execute on function public.configure_organisation(interval, interval) from public, anon;
revoke execute on function public.update_reason_code(uuid, text) from public, anon;
revoke execute on function public.set_reason_code_active(uuid, boolean) from public, anon;
revoke execute on function public.update_item_category(uuid, text, boolean) from public, anon;
grant execute on function public.configure_organisation(interval, interval) to authenticated;
grant execute on function public.update_reason_code(uuid, text) to authenticated;
grant execute on function public.set_reason_code_active(uuid, boolean) to authenticated;
grant execute on function public.update_item_category(uuid, text, boolean) to authenticated;

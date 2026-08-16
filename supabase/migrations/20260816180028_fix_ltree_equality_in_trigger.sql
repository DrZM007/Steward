-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Fix: ltree equality is also unresolvable under search_path = ''.
--
-- `new.path is distinct from old.path` uses the type's equality operator,
-- which cannot be found when there is no search path. Comparing the text
-- representations sidesteps operator resolution entirely and is exact for
-- ltree, whose text form is canonical.
--
-- Third instance of the same root cause in this migration series. Pinning
-- search_path protects against operator hijacking, and the price is that
-- every extension operator must be schema-qualified or avoided. Worth
-- remembering when the inventory core adds more ltree work.

create or replace function steward_private.reparent_descendants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.path::text is distinct from old.path::text then
    update public.locations l
    set path = new.path operator(public.||)
               public.subpath(l.path, public.nlevel(old.path))
    where l.path operator(public.<@) old.path
      and l.id <> new.id;
  end if;
  return new;
end;
$$;

revoke execute on all routines in schema public          from public, anon;
revoke execute on all routines in schema steward_private from public, anon;

grant execute on function steward_private.is_member_of(uuid)                        to authenticated;
grant execute on function steward_private.current_org_id()                          to authenticated;
grant execute on function steward_private.my_permissions()                          to authenticated;
grant execute on function steward_private.has_permission(public.permission_key, uuid) to authenticated;
grant execute on function steward_private.uuid_to_label(uuid)                       to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid)                      to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;

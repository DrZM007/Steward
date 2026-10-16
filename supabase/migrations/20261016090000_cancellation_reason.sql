-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- A cancellation's reason is bounded and kept on the transfer (Follow-up F2,
-- docs/superpowers/plans/2026-10-16-optional-follow-ups.md section 2, option (a),
-- approved 2026-10-16).
--
-- THE GAP. cancel_transfer checked only that its reason was not blank, then
-- wrote it into the audit entry's JSON. Task 8 C5 bounded and character-checked
-- every text COLUMN; this reason never reached one, so any length and any
-- character (a right-to-left override, a control character) went into the
-- append-only audit log.
--
-- THE CHANGE. transfers.cancellation_reason, null until a cancellation, under
-- C5's note class as C5 named its constraints: <table>_<column>_bounded (2,000
-- characters) and <table>_<column>_clean (no control characters except tab and
-- newline, no direction overrides or isolates, no zero-width space, word joiner
-- or byte-order mark), so the 23514 a client receives names the field. The rule
-- is copied from transfer_discrepancies_reason_clean and was checked against it
-- by the generator. cancel_transfer writes it; the audit entry keeps it too.
-- C5's gate already requires both constraints of every text column. The
-- function body is generated from the live definition with two anchored edits.
-- ---------------------------------------------------------------------------

alter table public.transfers
  add column cancellation_reason text,
  add constraint transfers_cancellation_reason_bounded check (char_length(cancellation_reason) <= 2000),
  add constraint transfers_cancellation_reason_clean check (cancellation_reason !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2060-\u2069\uFEFF]');

comment on column public.transfers.cancellation_reason is
  'Steward — created by Dr Ziyaad Moolla. Why the transfer was cancelled, as the caller of cancel_transfer gave it; null until then. Note class (C5): at most 2,000 characters, tab and newline allowed, control, direction-override and isolate characters refused (Follow-up F2, 20261016090000).';

CREATE OR REPLACE FUNCTION public.cancel_transfer(p_transfer_id uuid, p_reason text, p_client_generated_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org_id      uuid;
  v_t           public.transfers;
  v_prior       record;
  v_transit     uuid;
  v_key         public.permission_key;
  v_outstanding numeric;
  v_movement    uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  -- The organisation's ledger lock, before any row lock (20261014093000).
  -- Ledger writes in one organisation run one at a time, so movements commit
  -- in the order they take seq, no two writers lock holdings in opposite
  -- orders, and a FEFO selection or a replay check always sees the previous
  -- writer's committed state. Re-entrant: nested ledger writes in one
  -- transaction take it again at no cost.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));

  if p_client_generated_id is null then
    raise exception 'a client-generated id is required, so a retried cancellation cannot return stock twice'
      using errcode = '22004';
  end if;

  -- Lock the transfer BEFORE looking for a replay (20261013172000). A retry
  -- with the same key that arrives while the first call is in flight waits
  -- here until that call commits, and the lookup below then sees its leg.
  -- Looking first let the retry pass the lookup, wait on the lock further
  -- down, and book the transfer a second time.
  perform 1 from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  -- One namespace for keys (Task 8 C4, 20261014113000), under the ledger lock.
  perform steward_private.refuse_foreign_key_use(p_client_generated_id, 'transfer_leg');

  -- Replay: this key's leg, if it was this transfer's return to its source.
  select m.id, m.operation_id, m.movement_type, m.to_location_id into v_prior
  from public.stock_movements m
  where m.org_id = v_org_id and m.client_generated_id = p_client_generated_id;

  if v_prior.id is not null then
    if v_prior.operation_id is distinct from p_transfer_id
       or v_prior.movement_type <> 'transfer_in'
       or not exists (select 1 from public.transfers t
                      where t.id = p_transfer_id and t.org_id = v_org_id
                        and t.from_location_id = v_prior.to_location_id) then
      raise exception 'idempotency key already used for a different operation'
        using errcode = '22023';
    end if;
    return v_prior.id;
  end if;

  select * into v_t
  from public.transfers t
  where t.id = p_transfer_id and t.org_id = v_org_id
  for update;

  if v_t.id is null then
    raise exception 'transfer not found in this organisation' using errcode = '42704';
  end if;

  if v_t.status not in ('dispatched', 'part_received') then
    raise exception 'transfer is % and cannot be cancelled', v_t.status
      using errcode = '22023';
  end if;

  v_key := steward_private.resolve_required_permission(
    'transfer_out', v_t.from_location_id, v_t.to_location_id);

  if not steward_private.has_permission(v_key, v_t.from_location_id) then
    raise exception 'not permitted: % is required at the source location', v_key
      using errcode = '42501';
  end if;

  -- The reason is kept on the transfer, where the note-class constraints on
  -- transfers.cancellation_reason bound it (Follow-up F2, 20261016090000); a
  -- blank one is still refused here, with its own message.
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a cancellation needs a reason' using errcode = '22023';
  end if;

  v_outstanding := v_t.quantity - v_t.quantity_received
                   - v_t.quantity_returned - v_t.quantity_written_off;

  select l.id into v_transit
  from public.locations l
  where l.org_id = v_org_id and l.kind = 'in_transit';

  v_movement := steward_private.record_movement_impl(
    v_t.item_id, v_transit, v_t.from_location_id, v_outstanding, 'transfer_in',
    v_t.reason_code, v_t.batch_id, v_t.serial_id, p_client_generated_id,
    v_t.external_reference, now(), null, null, null, v_t.id);

  update public.transfers t
  set quantity_returned = v_outstanding,
      cancellation_reason = p_reason,
      status = case when v_t.quantity_received = 0
                    then 'cancelled'::public.transfer_status
                    else 'closed'::public.transfer_status end,
      closed_at = now()
  where t.id = v_t.id;

  perform steward_private.write_audit(
    'cancel_transfer', 'transfers', v_t.id, null,
    jsonb_build_object('quantity_returned', v_outstanding, 'reason', p_reason,
                       'return_movement_id', v_movement));

  return v_movement;
end;
$function$;

comment on function public.cancel_transfer(uuid,text,uuid) is
  'Steward — created by Dr Ziyaad Moolla. Spec 6.7: returns everything outstanding to the source as a recorded leg (in transit -> source, transfer_in), never an erasure. Allowed while dispatched or part received; status becomes cancelled if nothing was received, otherwise closed. Not a reversal of the dispatch leg: a cancellation is a business event, a reversal would demand adjust_stock, and after a part receipt it would return the wrong quantity. Key from the true endpoints, at the SOURCE. Since 20261013172000 the transfer row is locked before the replay lookup, so a retry with the same key racing its first call is applied once: as that call''s replay, or refused as a different operation. Since 20261014093000 it takes the organisation''s ledger lock before any row lock, so ledger writes in one organisation commit one at a time, in seq order. Since 20261014113000 a key another kind of operation already used is refused (one namespace for keys, Task 8 C4). Since 20261016090000 the reason is kept in transfers.cancellation_reason, bounded and character-checked as a note (Follow-up F2), as well as in the audit entry.';

revoke execute on function public.cancel_transfer(uuid,text,uuid) from public, anon;
grant execute on function public.cancel_transfer(uuid,text,uuid) to authenticated;

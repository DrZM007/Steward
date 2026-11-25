/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Task 8, axis A: the cross-tenant probe. A tenancy-isolation check of
 * steward-dev, run inside ONE transaction that always rolls back.
 *
 * It builds two organisations, A and B, each holding one of every entity kind,
 * then calls every client-callable security definer function as A's fully
 * privileged member. Each function has a call template whose identifier
 * arguments are slots. For each slot in turn the probe makes three calls:
 *
 *   baseline  every slot filled with A's own entities (the positive control:
 *             it shows the slot is reached, not refused upstream);
 *   foreign   this one slot filled with B's entity;
 *   absent    this one slot filled with an identifier that exists nowhere.
 *
 * A slot passes when the foreign call's outcome equals the absent call's
 * (same result, or same error code and message) and B's rows are unchanged.
 * A difference is an existence oracle or a leak; a change to B is a write
 * across the boundary. Before comparing, the substituted value is replaced by
 * ARG in both outcomes, B's identifiers by B, and identifiers minted during
 * the call by NEW, so an echoed argument or a fresh id is not mistaken for a
 * difference. Every call runs in its own savepoint, so each sees the same
 * seeded state.
 *
 * Then every table a client may read is read directly as A, and none of B's
 * rows may appear. Internal definer functions must refuse A outright (42501).
 *
 * The probe proves it can fail before its passes count: three deliberately
 * leaky functions (a read, an oracle, a write) and a deliberately permissive
 * policy are created inside the transaction, and each must be caught. Every
 * client-callable definer function in the catalogue must have a template, and
 * every uuid parameter must be a slot in at least one, or the probe fails.
 *
 * Usage:  node scripts/probe-cross-tenant.cjs [--verbose]
 * Exit:   0 controls fired and no findings; 1 findings, or a slot the probe
 *         could not exercise; 2 a control or the coverage check failed, so the
 *         run proves nothing.
 *
 * Nothing persists: the script never commits, and always rolls back.
 */

'use strict';

require('dotenv').config({ quiet: true });
const { Client } = require('pg');
const { randomUUID } = require('node:crypto');

const VERBOSE = process.argv.includes('--verbose');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A slot: an identifier of this kind, substituted by the probe. */
const E = (kind) => ({ slot: kind });
const isSlot = (a) => a !== null && typeof a === 'object' && 'slot' in a;

// Slot kinds that are values rather than identifiers: filled from A, never
// substituted.
const VALUE_KINDS = new Set(['now']);
// Text parameters that name an entity, probed like uuids.
const TEXT_KINDS = new Set(['rcReceived', 'rcIssued', 'rcDiscarded', 'rcTransferred']);

// Call templates, keyed by schema-qualified name. Each is a list of argument
// vectors, or { args, refusedForAll } where every call is refused before any
// identifier is examined, for a reason recorded here. Arguments after the
// last given take their defaults.
const TEMPLATES = {
  'public.assign_role': [[E('member'), E('role'), E('site')]],
  'public.begin_owner_elevation': [
    {
      args: [E('org'), 'probe', 30],
      refusedForAll:
        'the probe member is not a platform owner, so every call is refused before the '
        + 'organisation is examined; the owner path is argued in the Task 7 W4 map',
    },
  ],
  'public.cancel_transfer': [[E('transfer'), 'probe cancel', E('cgid')]],
  'public.convert_quantity': [[E('unit'), E('unit2'), 10, E('now'), E('itemQty')]],
  'public.create_batch': [[E('itemBatch'), 'LOT-PROBE', '2099-06-30']],
  'public.create_item': [['PROBE-NEW', 'Probe', null, null, E('unit'), 'quantity', '{}', E('category')]],
  'public.create_location': [[E('site'), 'department', 'Probe dept']],
  'public.create_reason_code': [['PROBE-RC', 'Probe', 'adjusted', E('site')]],
  'public.create_serial': [
    [E('itemSerial'), 'SN-PROBE-NEW'],
    [E('itemBS'), 'SN-PROBE-BS', E('batchBS')],
  ],
  'public.deactivate_item': [[E('itemQty')]],
  'public.dispatch_transfer': [
    [E('itemQty'), E('site'), E('site2'), 1, E('rcTransferred'), null, null, E('cgid')],
    [E('itemBatch'), E('site'), E('site2'), 1, 'transfer', E('batch'), null, E('cgid')],
    [E('itemSerial'), E('site'), E('site2'), 1, 'transfer', null, E('serial'), E('cgid')],
  ],
  'steward_private.has_permission': [['issue_stock', E('site')]],
  'steward_private.is_elevated_for': [[E('org')]],
  'steward_private.is_member_of': [[E('org')]],
  'public.issue_stock_fefo': [[E('itemBatch'), E('site'), 1, E('rcIssued'), E('cgid')]],
  'public.list_audit_log': [[E('audit'), 50]],
  'public.list_stock_holdings': [[E('itemQty'), E('site'), E('holding'), 50]],
  'public.list_stock_movements': [[E('itemQty'), E('site'), E('movement'), 50]],
  'public.list_stock_movements_by_seq': [[E('seq'), 50]],
  'public.list_transfer_discrepancies': [[E('transferShort'), E('discrepancy'), 50]],
  'public.list_transfers': [[null, false, E('transfer'), 50]],
  'public.reactivate_serial': [[E('serialDisposed'), 'probe']],
  'public.receive_transfer': [[E('transfer'), 3, E('cgid')]],
  'steward_private.reconcile_holdings': [[E('site'), E('itemQty')]],
  'public.record_movement': [
    [E('itemQty'), null, E('site'), 1, 'receipt', E('rcReceived'), null, null, E('cgid')],
    [E('itemQty'), E('site'), null, 1, 'issue', 'used', null, null, E('cgid')],
    [E('itemBatch'), null, E('site'), 1, 'receipt', 'purchase', E('batch'), null, E('cgid')],
    [E('itemSerial'), null, E('site'), 1, 'receipt', 'purchase', null, E('serialNew'), E('cgid')],
    [E('itemQty'), E('site2'), null, 5, 'reversal', 'correction', null, null, E('cgid'), null, E('now'), E('movementRev')],
  ],
  'steward_private.resolve_reason_code': [[E('rcReceived'), E('site')]],
  'steward_private.resolve_required_permission': [['transfer_out', E('site'), E('site2')]],
  'public.reverse_movement': [[E('movementRev'), 'correction']],
  'public.select_batches_fefo': [[E('itemBatch'), E('site'), 1]],
  'public.set_unit_conversion': [[E('unit'), E('unit2'), 2]],
  'steward_private.site_of': [[E('dept')]],
  'steward_private.site_timezone': [[E('dept')]],
  'public.update_item': [[E('itemQty'), 'Renamed', null, null, 'quantity', null, E('category')]],
  'public.write_off_transfer': [[E('transfer'), E('rcDiscarded'), E('cgid')]],
  // Collaboration stage (20261016110000-20261016150000).
  'public.list_item_availability': [[E('itemQty'), E('dept'), 50]],
  'public.list_notifications': [[false, E('notification'), 50]],
  'public.mark_notification_read': [[E('notification')]],
  'public.raise_request': [[E('itemQty'), E('dept'), E('site2'), 1, null, E('cgid')]],
  'public.approve_request': [[E('request'), 1]],
  'public.decline_request': [[E('request'), 'probe']],
  'public.cancel_request': [[E('request'), 'probe']],
  'public.fulfil_request': [
    [E('requestApproved'), E('site2'), 1, null, null, null, E('cgid')],
    [E('requestBatch'), E('site'), 1, null, E('batch'), null, E('cgid')],
    [E('requestSerial'), E('site'), 1, null, null, E('serial'), E('cgid')],
  ],
  'public.list_requests': [[null, false, E('request'), 50]],
  // Administration surface, Phase 1 (20261021090000).
  'public.update_role': [[E('role'), 'Probe renamed', null]],
  'public.delete_role': [[E('roleSpare')]],
  'public.revoke_role_assignment': [[E('assignment')]],
  // Administration surface, Phase 2 (20261024090000).
  'public.rename_location': [[E('dept'), 'Probe renamed']],
  'public.set_location_private': [[E('dept'), true]],
  'public.deactivate_location': [[E('dept')]],
  'public.reactivate_location': [[E('placeInactive')]],
  // Administration surface, Phase 3 (20261024110000).
  'public.update_reason_code': [[E('reasonCode'), 'Probe relabel']],
  'public.set_reason_code_active': [[E('reasonCode'), false]],
  'public.update_item_category': [[E('category'), 'Probe renamed', true]],
  // Administration surface, Phase 4 (20261115090000).
  'public.deactivate_member': [[E('member')]],
  'public.reactivate_member': [[E('memberInactive')]],
  // The positive controls, created inside the transaction (CONTROLS below).
  'public.t8_probe_leaky_read': [[E('itemQty')]],
  'public.t8_probe_leaky_oracle': [[E('itemQty')]],
  'public.t8_probe_leaky_write': [[E('itemQty')]],
};

// Client-callable definer functions that take no identifier at all. The
// catalogue must confirm it (no uuid parameter), or the probe fails.
const NO_IDENTIFIER = [
  'public.configure_organisation',
  'public.create_item_category',
  'public.create_role',
  'public.create_unit_of_measure',
  'public.define_item_attribute',
  // Client-callable since 20261124090000 (the audit_log policy calls it):
  // a permission key only, answering about the caller alone.
  'steward_private.has_permission_org_wide',
];

const CONTROLS = `
  create function public.t8_probe_leaky_read(p_item_id uuid) returns text
    language sql security definer set search_path = ''
    as $$ select i.code from public.items i where i.id = p_item_id $$;
  create function public.t8_probe_leaky_oracle(p_item_id uuid) returns void
    language plpgsql security definer set search_path = ''
    as $$ begin
      if exists (select 1 from public.items i where i.id = p_item_id) then
        raise exception 'item belongs to someone';
      end if;
      raise exception 'item not found';
    end $$;
  create function public.t8_probe_leaky_write(p_item_id uuid) returns void
    language sql security definer set search_path = ''
    as $$ update public.items set description = 'touched by probe' where id = p_item_id $$;
  grant execute on function public.t8_probe_leaky_read(uuid),
                            public.t8_probe_leaky_oracle(uuid),
                            public.t8_probe_leaky_write(uuid) to authenticated;
`;
const EXPECTED_CONTROL_VERDICTS = {
  'public.t8_probe_leaky_read': 'differs',
  'public.t8_probe_leaky_oracle': 'differs',
  'public.t8_probe_leaky_write': 'wrote to B',
};

async function main() {
  const client = new Client({ connectionString: process.env.STEWARD_DB_URL });
  client.on('error', (e) => console.error('pg client error:', e.message));
  await client.connect();
  try {
    await client.query('begin');
    process.exitCode = await probe(client);
  } finally {
    await client.query('rollback').catch(() => {});
    await client.end();
  }
}

async function probe(client) {
  const q = (sql, params) => client.query(sql, params);
  const asOwner = () => q('set local role postgres');
  const asUser = async (userId) => {
    await q('set local role authenticated');
    await q(`select set_config('request.jwt.claims', $1, true)`,
      [JSON.stringify({ sub: userId, role: 'authenticated' })]);
  };

  // ---- Positive controls first, so the catalogue read includes them --------
  await asOwner();
  await q(CONTROLS);
  const now = (await q(`select now()::text as t`)).rows[0].t;

  // ---- Catalogue -------------------------------------------------------
  const { rows: fnRows } = await q(`
    select n.nspname || '.' || p.proname as name, p.prosecdef as definer,
           has_function_privilege('authenticated', p.oid, 'execute') as client,
           p.pronargs,
           array(select format_type(t.x, null)
                   from unnest(p.proargtypes) with ordinality t(x, i) order by t.i) as types,
           coalesce(p.proargnames, '{}') as allnames,
           coalesce(p.proargmodes::text[], '{}') as modes
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'steward_private') and p.pronargs > 0
  `);
  const fns = new Map(fnRows.map((r) => {
    const names = r.modes.length === 0
      ? r.allnames.slice(0, r.pronargs)
      : r.allnames.filter((_, i) => ['i', 'b', 'v'].includes(r.modes[i]));
    return [r.name, { ...r, names }];
  }));
  const { rows: tableRows } = await q(`
    select c.relname as t,
           has_table_privilege('authenticated', c.oid, 'select') as client_select,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid
                     and a.attname = 'org_id' and not a.attisdropped) as has_org,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid
                     and a.attname = 'id' and not a.attisdropped) as has_id
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
    order by 1
  `);
  const orgTables = tableRows.filter((r) => r.has_org).map((r) => r.t);

  // ---- Coverage: every client-callable definer function is probed --------
  const problems = [];
  const clientDefiners = [...fns.values()].filter((f) => f.definer && f.client).map((f) => f.name);
  for (const name of clientDefiners) {
    if (!TEMPLATES[name] && !NO_IDENTIFIER.includes(name)) problems.push(`UNPROBED: ${name} has no template`);
  }
  for (const name of [...Object.keys(TEMPLATES), ...NO_IDENTIFIER]) {
    const f = fns.get(name);
    if (!f) problems.push(`STALE: ${name} is not in the catalogue`);
    else if (!f.definer || !f.client) problems.push(`STALE: ${name} is not a client-callable definer function`);
  }
  for (const name of NO_IDENTIFIER) {
    const f = fns.get(name);
    if (f && f.types.includes('uuid')) problems.push(`FALSE CLAIM: ${name} takes a uuid`);
  }
  for (const [name, templates] of Object.entries(TEMPLATES)) {
    const f = fns.get(name);
    if (!f) continue;
    f.types.forEach((type, i) => {
      if (type !== 'uuid') return;
      if (!templates.some((t) => isSlot((t.args || t)[i]))) {
        problems.push(`UNSUBSTITUTED: ${name}.${f.names[i]} is never a slot`);
      }
    });
  }
  const invokers = [...fns.values()]
    .filter((f) => !f.definer && f.client && f.types.includes('uuid')).map((f) => f.name);
  if (problems.length > 0) {
    for (const p of problems) console.log(`PROBLEM  ${p}`);
    return 2;
  }

  // ---- Two organisations, one of every entity kind -------------------------
  const A = await seedOrg(q, asOwner, asUser, 'A');
  const B = await seedOrg(q, asOwner, asUser, 'B');
  await asOwner();
  const idsOf = async (org) => {
    const parts = tableRows.filter((r) => r.has_org && r.has_id)
      .map((r) => `select id::text as id from public.${r.t} where org_id = $1`);
    const { rows } = await q(parts.join(' union all '), [org.org]);
    return new Set(rows.map((r) => r.id).concat(org.org, org.user, org.member, org.memberInactive));
  };
  const aIds = await idsOf(A);
  const bIds = await idsOf(B);
  const checksumSql = 'select md5(coalesce(string_agg(x, \'|\' order by x), \'\')) as h from ('
    + orgTables.map((t) => `select '${t}:' || t::text as x from public.${t} t where t.org_id = $1`)
      .concat(['select \'organisations:\' || o::text from public.organisations o where o.id = $1'])
      .join(' union all ')
    + ') s';
  const checksumB = async () => (await q(checksumSql, [B.org])).rows[0].h;

  // ---- The probe ------------------------------------------------------------
  const valueOf = (org, kind) => {
    if (kind === 'now') return now;
    if (kind === 'cgid') return org === B ? B.cgid : randomUUID();
    if (!(kind in org)) throw new Error(`seed has no entity of kind ${kind}`);
    return org[kind];
  };
  // The absent identifier is the foreign one with its last hex digit changed:
  // a function that looks it up finds nothing, as with any random id, and a
  // function that only uses it as a keyset position (list_stock_holdings'
  // `h.id > p_after_id`) sees the same position. A random id there would sort
  // elsewhere and return different rows for a reason that reveals nothing
  // about B, which the first run reported as a difference.
  const absentOf = (kind, foreignValue) => {
    if (TEXT_KINDS.has(kind)) return `PR-Z-${kind}`;
    if (kind === 'seq') return '9000000000000000';
    if (kind === 'cgid') return randomUUID();
    const last = foreignValue.slice(-1);
    return foreignValue.slice(0, -1) + (last === '0' ? '1' : '0');
  };
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const normalise = (text, arg) => {
    let s = text;
    if (arg !== undefined && arg !== null) {
      s = s.replace(new RegExp(`(?<![0-9A-Za-z-])${escape(String(arg))}(?![0-9A-Za-z-])`, 'g'), 'ARG');
    }
    return s.replace(UUID, (u) => {
      const id = u.toLowerCase();
      if (bIds.has(id)) return 'B';
      if (aIds.has(id)) return id;
      return 'NEW';
    });
  };
  const call = async (name, args, arg, watchB) => {
    const f = fns.get(name);
    const sql = `select * from ${name}(${args.map((_, i) => `$${i + 1}::${f.types[i]}`).join(', ')})`;
    await q('savepoint probe_call');
    try {
      await asUser(A.user);
      let rows;
      try {
        ({ rows } = await q(sql, args));
      } catch (e) {
        return { outcome: `error ${e.code}: ${normalise(e.message, arg)}`, wroteB: false };
      }
      let wroteB = false;
      if (watchB) {
        await asOwner();
        wroteB = (await checksumB()) !== watchB;
      }
      return { outcome: `ok ${normalise(JSON.stringify(rows), arg)}`, wroteB };
    } finally {
      await q('rollback to savepoint probe_call');
    }
  };

  const bBefore = await checksumB();
  const results = [];
  for (const [name, templates] of Object.entries(TEMPLATES)) {
    for (const t of templates) {
      const shape = t.args || t;
      const fill = (slotIndex, override) => shape.map((a, i) => {
        if (!isSlot(a)) return a;
        return i === slotIndex ? override : valueOf(A, a.slot);
      });
      const baseline = await call(name, fill(-1));
      for (let i = 0; i < shape.length; i += 1) {
        if (!isSlot(shape[i]) || VALUE_KINDS.has(shape[i].slot)) continue;
        const kind = shape[i].slot;
        const foreignValue = valueOf(B, kind);
        const absentValue = absentOf(kind, foreignValue);
        const foreign = await call(name, fill(i, foreignValue), foreignValue, bBefore);
        const absent = await call(name, fill(i, absentValue), absentValue);
        let verdict;
        if (foreign.wroteB) verdict = 'wrote to B';
        else if (foreign.outcome !== absent.outcome) verdict = 'differs';
        else if (baseline.outcome.startsWith('error') && baseline.outcome === absent.outcome) {
          verdict = t.refusedForAll ? 'refused for all (argued)' : 'not exercised';
        } else verdict = 'pass';
        results.push({
          name, param: fns.get(name).names[i], kind, verdict,
          baseline: baseline.outcome, foreign: foreign.outcome, absent: absent.outcome,
        });
      }
    }
  }

  // ---- Internal definer functions refuse A outright -------------------------
  const internal = [...fns.values()].filter((f) => f.definer && !f.client);
  for (const f of internal) {
    const { outcome } = await call(f.name, f.types.map(() => null));
    results.push({
      name: f.name, param: '(execute)', kind: 'internal',
      verdict: outcome.startsWith('error 42501') ? 'pass' : 'callable', baseline: outcome,
    });
  }

  // ---- Direct reads: none of B's rows, with a control ---------------------
  const readB = async (t, userId) => {
    await q('savepoint probe_read');
    try {
      await asUser(userId);
      const col = t === 'organisations' ? 'id' : 'org_id';
      return (await q(`select count(*)::int as n from public.${t} where ${col} = $1`, [B.org])).rows[0].n;
    } catch (e) {
      return `error ${e.code}`;
    } finally {
      await q('rollback to savepoint probe_read');
    }
  };
  const readable = tableRows.filter((r) => r.client_select && (r.has_org || r.t === 'organisations'));
  const directFindings = [];
  const bOwnsNone = [];
  for (const { t } of readable) {
    const seen = await readB(t, A.user);
    if (seen !== 0) directFindings.push(`${t}: A sees ${seen} of B's rows`);
    const own = await readB(t, B.user);
    if (!(typeof own === 'number' && own > 0)) bOwnsNone.push(t);
  }
  // Control: a deliberately permissive policy must let A see B's units.
  await q('savepoint probe_policy');
  await asOwner();
  await q('create policy t8_probe_leak on public.units_of_measure for select to authenticated using (true)');
  await asUser(A.user);
  const leakedUnits = (await q(
    'select count(*)::int as n from public.units_of_measure where org_id = $1', [B.org])).rows[0].n;
  await q('rollback to savepoint probe_policy');
  await asOwner();

  // ---- Report ---------------------------------------------------------------
  const isControl = (r) => r.name in EXPECTED_CONTROL_VERDICTS;
  const real = results.filter((r) => !isControl(r));
  const missedControls = Object.entries(EXPECTED_CONTROL_VERDICTS)
    .filter(([name, v]) => !results.some((r) => r.name === name && r.verdict === v)).map(([n]) => n);
  if (missedControls.length > 0) problems.push(`CONTROL: not caught: ${missedControls.join(', ')}`);
  if (!(leakedUnits > 0)) problems.push('CONTROL: the permissive policy did not expose B to the direct-read check');
  if ((await checksumB()) !== bBefore) problems.push('CONTROL: B changed during the run outside any savepoint');

  const findings = real.filter((r) => ['differs', 'wrote to B', 'callable'].includes(r.verdict));
  const unexercised = real.filter((r) => r.verdict === 'not exercised');
  const count = (v) => real.filter((r) => r.verdict === v).length;

  console.log(`Cross-tenant probe, ${new Date().toISOString()}`);
  console.log(`  catalogue: ${clientDefiners.length - Object.keys(EXPECTED_CONTROL_VERDICTS).length} client-callable `
    + `definer functions (${NO_IDENTIFIER.length} take no identifier), ${internal.length} internal`);
  console.log(`  slots: ${count('pass')} pass, ${findings.length} findings, ${unexercised.length} not exercised, `
    + `${count('refused for all (argued)')} refused for all (argued)`);
  console.log(`  direct reads: ${readable.length} client-readable tables, ${directFindings.length} findings; `
    + `B owns no rows in: ${bOwnsNone.join(', ') || 'none'}`);
  console.log(`  controls: leaky functions ${missedControls.length ? 'MISSED' : 'all caught'}; `
    + `permissive policy exposed ${leakedUnits} of B's units`);
  if (invokers.length) console.log(`  client-callable invoker functions taking a uuid (RLS-bound, not probed): ${invokers.join(', ')}`);
  for (const p of problems) console.log(`PROBLEM  ${p}`);
  const show = (label, r) => {
    console.log(`${label}  ${r.name}(${r.param}) [${r.verdict}]`);
    console.log(`    baseline: ${r.baseline}`);
    if (r.foreign !== undefined) console.log(`    foreign:  ${r.foreign}`);
    if (r.absent !== undefined) console.log(`    absent:   ${r.absent}`);
  };
  for (const r of findings) show('FINDING', r);
  for (const d of directFindings) console.log(`FINDING  direct read: ${d}`);
  for (const r of unexercised) show('UNEXERCISED', r);
  if (VERBOSE) {
    for (const r of results.filter((x) => !findings.includes(x) && !unexercised.includes(x))) show('ok', r);
  }

  if (problems.length > 0) return 2;
  if (findings.length > 0 || directFindings.length > 0 || unexercised.length > 0) return 1;
  return 0;
}

/** Seeds one organisation holding one of every entity kind. */
async function seedOrg(q, asOwner, asUser, tag) {
  const o = { org: randomUUID(), user: randomUUID(), member: randomUUID(), memberInactive: randomUUID() };
  await asOwner();
  await q('insert into public.organisations (id, name) values ($1, $2)', [o.org, `Probe ${tag}`]);
  // A deactivated member as well, so a reactivation reaches its real path
  // (administration surface, Phase 4).
  await q(`insert into public.memberships (org_id, user_id, is_active)
           values ($1, $2, true), ($1, $3, true), ($1, $4, false)`,
    [o.org, o.user, o.member, o.memberInactive]);
  const everything = await q(
    `insert into public.roles (org_id, name, permissions)
     values ($1, 'Everything', enum_range(null::public.permission_key)) returning id`, [o.org]);
  await q('insert into public.role_assignments (org_id, user_id, role_id) values ($1, $2, $3)',
    [o.org, o.user, everything.rows[0].id]);
  o.role = (await q(
    `insert into public.roles (org_id, name, permissions)
     values ($1, 'Probe', '{view_reports}'::public.permission_key[]) returning id`, [o.org])).rows[0].id;

  await asUser(o.user);
  const one = async (sql, params) => (await q(sql, params)).rows[0].id;
  o.unit = await one(`select public.create_unit_of_measure($1, 'Unit') as id`, [`PR-${tag}-U1`]);
  o.unit2 = await one(`select public.create_unit_of_measure($1, 'Box') as id`, [`PR-${tag}-U2`]);
  await q('select public.set_unit_conversion($1, $2, 10)', [o.unit, o.unit2]);
  o.category = await one('select public.create_item_category($1) as id', [`PR-${tag} Category`]);
  await q(`select public.define_item_attribute($1, 'Probe attribute', 'text')`, [`pr_${tag.toLowerCase()}_attr`]);
  const item = (code, mode) => one(
    `select public.create_item($1, 'Probe item', null, null, $2, $3, '{}', $4) as id`,
    [code, o.unit, mode, o.category]);
  o.itemQty = await item(`PR-${tag}-QTY`, 'quantity');
  o.itemBatch = await item(`PR-${tag}-BAT`, 'batch');
  o.itemSerial = await item(`PR-${tag}-SER`, 'serial');
  o.itemBS = await item(`PR-${tag}-BS`, 'batch_and_serial');
  const site = (name) => one(
    `select public.create_location(null, 'site', $1, 'Africa/Johannesburg') as id`, [name]);
  o.site = await site(`PR-${tag} Site 1`);
  o.site2 = await site(`PR-${tag} Site 2`);
  o.dept = await one(`select public.create_location($1, 'department', $2) as id`, [o.site, `PR-${tag} Dept`]);
  // An inactive place beneath the department, so a reactivation reaches its
  // real path (administration surface, Phase 2).
  o.placeInactive = await one(
    `select public.create_location($1, 'storage', $2) as id`, [o.dept, `PR-${tag} Shelf`]);
  await q('select public.deactivate_location($1)', [o.placeInactive]);
  const code = async (suffix, type) => {
    await q(`select public.create_reason_code($1, 'Probe', $2)`, [`PR-${tag}-${suffix}`, type]);
    return `PR-${tag}-${suffix}`;
  };
  o.rcReceived = await code('RCV', 'received');
  o.rcIssued = await code('ISS', 'issued_for_use');
  o.rcDiscarded = await code('DIS', 'discarded');
  o.rcTransferred = await code('TRN', 'transferred');
  // A custom code by its id, for the reason-code upkeep functions (Phase 3).
  o.reasonCode = await one(
    `select public.create_reason_code($1, 'Probe', 'adjusted', $2) as id`, [`PR-${tag}-ADJ`, o.site]);
  o.batch = await one(`select public.create_batch($1, $2, '2099-01-31') as id`, [o.itemBatch, `LOT-${tag}`]);
  o.batchBS = await one(`select public.create_batch($1, $2, '2099-01-31') as id`, [o.itemBS, `LOT-${tag}-BS`]);
  const serial = (s) => one('select public.create_serial($1, $2) as id', [o.itemSerial, s]);
  o.serial = await serial(`SN-${tag}-1`);
  o.serialNew = await serial(`SN-${tag}-2`);
  o.serialDisposed = await serial(`SN-${tag}-3`);

  const move = (args) => one(
    'select public.record_movement($1, $2, $3, $4, $5, $6, $7, $8, $9) as id', args);
  o.cgid = randomUUID();
  o.movement = await move([o.itemQty, null, o.site, 20, 'receipt', 'purchase', null, null, o.cgid]);
  // A movement whose effect stays intact, so a reversal of it can succeed.
  o.movementRev = await move([o.itemQty, null, o.site2, 5, 'receipt', 'purchase', null, null, randomUUID()]);
  await move([o.itemBatch, null, o.site, 10, 'receipt', 'purchase', o.batch, null, randomUUID()]);
  await move([o.itemSerial, null, o.site, 1, 'receipt', 'purchase', null, o.serial, randomUUID()]);
  await move([o.itemSerial, null, o.site, 1, 'receipt', 'purchase', null, o.serialDisposed, randomUUID()]);
  await move([o.itemSerial, o.site, null, 1, 'disposal', 'discarded', null, o.serialDisposed, randomUUID()]);
  const dispatch = () => one(
    `select public.dispatch_transfer($1, $2, $3, 3, 'transfer', null, null, $4) as id`,
    [o.itemQty, o.site, o.site2, randomUUID()]);
  o.transfer = await dispatch();
  o.transferShort = await dispatch();
  await q(`select public.receive_transfer($1, 2, $2, 'probe shortfall')`, [o.transferShort, randomUUID()]);

  // Requests (collaboration stage): one still requested, and three approved to
  // be fulfilled, by quantity, by named batch and by named serial. Neither end
  // may contain the other, so a request supplied by a site goes to the other.
  const raise = (item, requesting, supplying) => one(
    'select public.raise_request($1, $2, $3, 1, null, $4) as id', [item, requesting, supplying, randomUUID()]);
  const approved = async (item, requesting, supplying) => {
    const id = await raise(item, requesting, supplying);
    await q('select public.approve_request($1, 1)', [id]);
    return id;
  };
  // Roles (administration surface): an assignment of the probe role to the
  // second member, for revocation, and an unassigned role, for deletion.
  o.assignment = await one('select public.assign_role($1, $2, $3) as id', [o.member, o.role, o.site]);
  o.roleSpare = await one(`select public.create_role($1, '{view_reports}') as id`, [`PR-${tag} Spare`]);

  o.request = await raise(o.itemQty, o.dept, o.site2);
  o.requestApproved = await approved(o.itemQty, o.dept, o.site2);
  o.requestBatch = await approved(o.itemBatch, o.site2, o.site);
  o.requestSerial = await approved(o.itemSerial, o.site2, o.site);

  await asOwner();
  const pick = async (sql, params, what) => {
    const { rows } = await q(sql, params);
    if (rows.length === 0) throw new Error(`seed for ${tag} produced no ${what}`);
    return rows[0].v;
  };
  o.discrepancy = await pick(
    'select id as v from public.transfer_discrepancies where transfer_id = $1', [o.transferShort], 'discrepancy');
  o.holding = await pick(
    'select id as v from public.stock_holdings where location_id = $1 and item_id = $2',
    [o.site, o.itemQty], 'holding');
  o.audit = await pick(
    'select id as v from public.audit_log where org_id = $1 order by id limit 1', [o.org], 'audit entry');
  o.seq = String(await pick('select seq as v from public.stock_movements where id = $1', [o.movement], 'seq'));
  // Rows no client function creates, so that the direct-read check has
  // something of B's to find in every client-readable table.
  await q(`insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
           values ($1, $2, 'probe', now() + interval '1 hour')`, [o.org, randomUUID()]);
  await q(`insert into public.stock_ledger_snapshots (org_id, location_id, item_id, balance, through_seq)
           values ($1, $2, $3, 20, $4)`, [o.org, o.site, o.itemQty, o.seq]);
  // A notification for the probing member: they raised every request above, so
  // notify dropped them as the actor and none was written to them.
  o.notification = (await q(
    `insert into public.notifications (org_id, recipient_user_id, type, subject_table, subject_id)
     values ($1, $2, 'request_raised', 'requests', $3) returning id`, [o.org, o.user, o.request])).rows[0].id;
  return o;
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exitCode = 2;
});

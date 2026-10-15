/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Seeded copies swapped in under the real table names, for tests that read
 * plans at a volume the shared database does not hold. The method of
 * scripts/measure-scoped-reads.cjs (axis E), extracted for the suite
 * (docs/superpowers/plans/2026-10-15-read-path-plan-tests.md, Q2).
 *
 * Inside a transaction that always rolls back: each table gets a LIKE ...
 * INCLUDING ALL copy, the caller seeds the copies, they are analysed, and each
 * is renamed into the real name while the real table steps aside. A rolled-back
 * CREATE TABLE deletes its files, so nothing persists.
 *
 * A rename changes which table a NAME resolves to, not what is already bound to
 * the old table by OID (Observation 131). So, from the catalogue, before
 * anything moves: every view reading a swapped table is redefined from its own
 * definition, and each table's row-level security flags, policies and client
 * SELECT grants are recreated on its copy. Without that the reconciliation view
 * would keep reading the real ledger, and a client read of a copy would run
 * with no policy at all; neither raises an error.
 */

import type { PoolClient } from 'pg';

export type SwapTable = { schema: 'public' | 'steward_private'; table: string };

type Policy = {
  policyname: string;
  cmd: string;
  roles: string[];
  qual: string | null;
  with_check: string | null;
  permissive: string;
};

type Bound = {
  t: SwapTable;
  rls: boolean;
  force: boolean;
  policies: Policy[];
  grants: { authenticated: boolean; anon: boolean };
};

const SUFFIX = '_vf';
const qualified = (t: SwapTable, name = t.table) => `${t.schema}.${name}`;

/** The name a table's copy has until the swap; seed into this. */
export const copyOf = (t: SwapTable) => qualified(t, t.table + SUFFIX);

/**
 * Creates the copies, hands them to `seed`, analyses them and swaps them in.
 * Returns the row count of each swapped table as the caller will now see it
 * (read as the owner), so the caller can assert the swap took.
 */
export async function swapInSeededCopies(
  client: PoolClient,
  tables: SwapTable[],
  seed: () => Promise<void>,
): Promise<Record<string, number>> {
  // --- Read everything bound to the originals, before anything moves. ---------
  const bound: Bound[] = [];
  for (const t of tables) {
    const flags = (await client.query(
      `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = $1::regclass`,
      [qualified(t)])).rows[0];
    const policies = (await client.query(
      `select policyname, cmd, roles::text[] as roles, qual, with_check, permissive
         from pg_policies where schemaname = $1 and tablename = $2 order by policyname`,
      [t.schema, t.table])).rows as Policy[];
    const grants = (await client.query(
      `select has_table_privilege('authenticated', $1, 'select') as authenticated,
              has_table_privilege('anon', $1, 'select') as anon`, [qualified(t)])).rows[0];
    bound.push({ t, rls: flags.rls, force: flags.force, policies, grants });
  }

  // Views reading any swapped table, with definitions deparsed under an empty
  // search_path so every name comes back schema-qualified.
  const { rows: views } = await client.query(
    `select distinct n.nspname as schema, v.relname as name, v.oid
       from pg_depend d
       join pg_rewrite r on r.oid = d.objid and d.classid = 'pg_rewrite'::regclass
       join pg_class v on v.oid = r.ev_class and v.relkind = 'v'
       join pg_namespace n on n.oid = v.relnamespace
      where d.refclassid = 'pg_class'::regclass
        and d.refobjid = any ($1::regclass[])
        and r.ev_class <> d.refobjid`,
    [tables.map((t) => qualified(t))]);
  const searchPath = (await client.query(`select current_setting('search_path') as p`)).rows[0].p;
  await client.query(`set local search_path = ''`);
  const viewDefs: Array<{ name: string; def: string }> = [];
  for (const v of views) {
    const def = (await client.query(`select pg_get_viewdef($1::oid, true) as d`, [v.oid])).rows[0].d;
    viewDefs.push({ name: `${v.schema}.${v.name}`, def });
  }
  await client.query(`select set_config('search_path', $1, true)`, [searchPath]);

  // --- Copies, seeded by the caller, analysed. ----------------------------------
  for (const t of tables) {
    await client.query(`create table ${copyOf(t)} (like ${qualified(t)} including all)`);
  }
  await seed();
  for (const t of tables) await client.query(`analyze ${copyOf(t)}`);

  // --- The swap, then everything a rename leaves behind. -------------------------
  for (const t of tables) {
    await client.query(`alter table ${qualified(t)} rename to ${t.table}${SUFFIX}_real`);
    await client.query(`alter table ${copyOf(t)} rename to ${t.table}`);
  }
  for (const v of viewDefs) {
    await client.query(`create or replace view ${v.name} as ${v.def}`);
  }
  for (const b of bound) {
    const name = qualified(b.t);
    if (b.rls) await client.query(`alter table ${name} enable row level security`);
    if (b.force) await client.query(`alter table ${name} force row level security`);
    for (const p of b.policies) {
      const to = p.roles.map((r) => (r === 'public' ? 'public' : `"${r}"`)).join(', ');
      await client.query(
        `create policy ${p.policyname} on ${name} as ${p.permissive.toLowerCase()}` +
        ` for ${p.cmd.toLowerCase()} to ${to}` +
        `${p.qual ? ` using (${p.qual})` : ''}${p.with_check ? ` with check (${p.with_check})` : ''}`);
    }
    if (b.grants.authenticated) await client.query(`grant select on ${name} to authenticated`);
    if (b.grants.anon) await client.query(`grant select on ${name} to anon`);
  }

  // The views must now read the copies: each depends on swapped tables by the
  // copies' OIDs, never on a table left under its _real name.
  for (const v of viewDefs) {
    const { rows } = await client.query(
      `select distinct d.refobjid::regclass::text as rel
         from pg_rewrite r join pg_depend d on d.objid = r.oid and d.classid = 'pg_rewrite'::regclass
        where r.ev_class = $1::regclass and d.refclassid = 'pg_class'::regclass and d.refobjid <> r.ev_class`,
      [v.name]);
    const stale = rows.map((r) => r.rel as string).filter((rel) => rel.endsWith(`${SUFFIX}_real`));
    if (stale.length) throw new Error(`view ${v.name} still reads ${stale.join(', ')} after the swap`);
  }

  const counts: Record<string, number> = {};
  for (const t of tables) {
    counts[qualified(t)] = (await client.query(`select count(*)::int as n from ${qualified(t)}`)).rows[0].n;
  }
  return counts;
}

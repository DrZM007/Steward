/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

// ---------------------------------------------------------------------------
// Ledger order under concurrency (Task 8 D3–D6, plan
// docs/superpowers/plans/2026-10-14-d3-ledger-order.md). These races need two
// genuinely concurrent transactions that each see the other's committed
// effect, so they commit, in one fixed organisation that is never deleted
// (the ledger is append-only and pins everything it references). Every run
// makes fresh items and locations.
// ---------------------------------------------------------------------------

const ORG_ID = '00000000-0000-4000-8000-0000000071fc';
const USER_ID = '00000000-0000-4000-8000-0000000071fd';
const ALL = [
  'view_reports', 'view_stock_detail', 'manage_item_catalogue', 'manage_locations', 'receive_stock',
  'issue_stock', 'transfer_within_site', 'transfer_between_sites', 'adjust_stock',
];
const CLAIMS = JSON.stringify({ sub: USER_ID, role: 'authenticated' });
type Code = { code?: string };

async function asCaller(cx: PoolClient) {
  await cx.query('begin');
  await cx.query('set local role authenticated');
  await cx.query(`select set_config('request.jwt.claims',$1,true)`, [CLAIMS]);
}

/** Idempotent harness, then fresh fixtures for one test, committed. */
async function fixtures(tag: string) {
  const setup = await pool.connect();
  try {
    await setup.query(
      `insert into public.organisations (id,name) values ($1,'Ledger order harness')
       on conflict (id) do nothing`, [ORG_ID]);
    await setup.query(
      `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
       on conflict do nothing`, [ORG_ID, USER_ID]);
    let role = await setup.query(`select id from public.roles where org_id = $1 and name = 'Seeded'`, [ORG_ID]);
    if (role.rowCount === 0) {
      role = await setup.query(
        `insert into public.roles (org_id,name,permissions)
         values ($1,'Seeded',$2::public.permission_key[]) returning id`, [ORG_ID, ALL]);
    }
    await setup.query(
      `insert into public.role_assignments (org_id,user_id,role_id)
       select $1,$2,$3
       where not exists (select 1 from public.role_assignments
                         where org_id = $1 and user_id = $2 and role_id = $3)`,
      [ORG_ID, USER_ID, role.rows[0].id]);
    await asCaller(setup);
    const one = async (sql: string, params: unknown[] = []) => (await setup.query(sql, params)).rows[0].id as string;
    const run = `${tag}-${randomUUID().slice(0, 8)}`;
    const unit = await one(`select public.create_unit_of_measure($1,'Unit') as id`, [`U-${run}`]);
    const qty = await one(`select public.create_item($1,'Item',null,null,$2,'quantity') as id`, [`Q-${run}`, unit]);
    const bat = await one(`select public.create_item($1,'Item',null,null,$2,'batch') as id`, [`B-${run}`, unit]);
    const site = await one(`select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`, [`S-${run}`]);
    const a = await one(`select public.create_location($1,'department',$2) as id`, [site, `A-${run}`]);
    const b = await one(`select public.create_location($1,'department',$2) as id`, [site, `B-${run}`]);
    await setup.query('commit');
    return { qty, bat, site, a, b };
  } finally {
    await setup.query('rollback').catch(() => {});
    setup.release();
  }
}

/** Runs sql as the harness user in its own committed transaction. */
async function committed(sql: string, params: unknown[] = []) {
  const cx = await pool.connect();
  try {
    await asCaller(cx);
    const r = await cx.query(sql, params);
    await cx.query('commit');
    return r.rows;
  } finally {
    await cx.query('rollback').catch(() => {});
    cx.release();
  }
}

/**
 * A runs `first` and holds its transaction; B starts `second`. A commits once
 * B is waiting on a lock, or once B has finished on its own (up to 3 s); then
 * B commits or rolls back. Returns B's outcome.
 */
async function race(first: [string, unknown[]], second: [string, unknown[]], between?: () => Promise<void>) {
  const a = await pool.connect();
  const b = await pool.connect();
  const watch = await pool.connect();
  try {
    await asCaller(a);
    await asCaller(b);
    const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid as number;
    await a.query(first[0], first[1]);
    let settled = false;
    const outcome = b.query(second[0], second[1]).then(
      (r) => ({ ok: true, rows: r.rows, error: '' }),
      (e: Error) => ({ ok: false, rows: [] as unknown[], error: `${(e as Error & Code).code} ${e.message}` }),
    ).finally(() => { settled = true; });
    let waited = false;
    for (let i = 0; i < 30 && !settled && !waited; i += 1) {
      const w = await watch.query(`select wait_event_type from pg_stat_activity where pid = $1`, [bPid]);
      waited = w.rows[0]?.wait_event_type === 'Lock';
      if (!waited) await new Promise((r) => setTimeout(r, 100));
    }
    if (between) await between();
    await a.query('commit');
    const result = await outcome;
    await b.query(result.ok ? 'commit' : 'rollback');
    return { ...result, waited };
  } finally {
    a.release();
    b.release();
    watch.release();
  }
}

describe('ledger order under concurrency', () => {
  it('never lets a reader paging by seq skip a movement that commits late (D3)', async () => {
    // A movement takes seq n and holds its transaction; another takes n+1 and
    // commits first. A reader paging "after the last seq seen" used to move
    // past n+1 before n committed and never see n.
    const f = await fixtures('D3');
    const receipt = (to: string) =>
      [`select public.record_movement($1,null,$2,1,'receipt','purchase',null,null,$3) as id`,
        [f.qty, to, randomUUID()]] as [string, unknown[]];
    // The reader starts at the organisation's newest movement, read as the owner.
    const start = await pool.query(
      `select coalesce(max(seq), 0)::text as s from public.stock_movements where org_id = $1`, [ORG_ID]);
    const seen = new Set<string>();
    let cursor: string = start.rows[0].s;
    const page = async () => {
      for (;;) {
        const rows = await committed(
          `select id, seq::text as seq from public.list_stock_movements_by_seq($1, 200) order by seq`, [cursor]);
        for (const r of rows as Array<{ id: string; seq: string }>) {
          seen.add(r.id);
          cursor = r.seq;
        }
        if (rows.length < 200) return;
      }
    };
    const firstId: string[] = [];
    const a = await pool.connect();
    const b = await pool.connect();
    const watch = await pool.connect();
    try {
      await asCaller(a);
      await asCaller(b);
      const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid as number;
      const [sqlA, argsA] = receipt(f.a);
      firstId.push((await a.query(sqlA, argsA)).rows[0].id);
      let settled = false;
      const [sqlB, argsB] = receipt(f.b);
      const bDone = b.query(sqlB, argsB).finally(() => { settled = true; });
      for (let i = 0; i < 30 && !settled; i += 1) {
        const w = await watch.query(`select wait_event_type from pg_stat_activity where pid = $1`, [bPid]);
        if (w.rows[0]?.wait_event_type === 'Lock') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (settled) {
        // B did not wait: it commits before A, and the reader pages past it.
        firstId.push((await bDone).rows[0].id);
        await b.query('commit');
        await page();
        await a.query('commit');
      } else {
        // B waits for A: the reader pages while both are in flight.
        await page();
        await a.query('commit');
        firstId.push((await bDone).rows[0].id);
        await b.query('commit');
      }
      await page();
    } finally {
      await a.query('rollback').catch(() => {});
      await b.query('rollback').catch(() => {});
      a.release();
      b.release();
      watch.release();
    }
    expect(firstId).toHaveLength(2);
    expect(firstId.filter((id) => !seen.has(id))).toEqual([]);
  });

  it('lets a FEFO issue racing another succeed while enough stock remains (D5)', async () => {
    // Batches of 6, 10 and 10; issues of 10 and 5 race. The loser used to fail
    // "insufficient stock" with 11 left, having read holdings before the
    // winner committed.
    const f = await fixtures('D5');
    for (const [lot, days, n] of [['L0', 10, 6], ['L1', 20, 10], ['L2', 30, 10]] as Array<[string, number, number]>) {
      await committed(
        `select public.record_movement($1,null,$2,$3,'receipt','purchase',
           public.create_batch($1,$4,(now() + make_interval(days => $5))::date),null,$6)`,
        [f.bat, f.a, n, lot, days, randomUUID()]);
    }
    const fefo = (n: number) =>
      [`select * from public.issue_stock_fefo($1,$2,$3,'used',$4)`, [f.bat, f.a, n, randomUUID()]] as [string, unknown[]];
    const second = await race(fefo(10), fefo(5));
    expect(second.error).toBe('');
    const left = await committed(
      `select coalesce(sum(quantity), 0)::int as n from public.list_stock_holdings($1, $2)`, [f.bat, f.a]);
    expect(left[0].n).toBe(11);
  });

  it('answers a simultaneous retry of the same movement with the first movement (D6)', async () => {
    // Two calls with one key: the second used to fail 23505 on the
    // idempotency index instead of replaying.
    const f = await fixtures('D6');
    const key = randomUUID();
    const call = [`select public.record_movement($1,null,$2,4,'receipt','purchase',null,null,$3) as id`,
      [f.qty, f.a, key]] as [string, unknown[]];
    const second = await race(call, call);
    expect(second.error).toBe('');
    const rows = await committed(
      `select count(*)::int as n from public.list_stock_movements($1, $2)`, [f.qty, f.a]);
    expect(rows[0].n).toBe(1);
  });

  it('does not deadlock a dispatch out of a location against a receipt into it (D4)', async () => {
    // A dispatch locks its source holding and then the in-transit holding; a
    // receipt into that source locks them the other way round. Fired
    // together they used to deadlock (40P01) in up to 18 of 25 pairs. The
    // structural gate on the ledger lock is the deterministic guard; this
    // checks the behaviour.
    const f = await fixtures('D4');
    await committed(`select public.record_movement($1,null,$2,200,'receipt','purchase',null,null,$3)`,
      [f.qty, f.a, randomUUID()]);
    await committed(`select public.record_movement($1,null,$2,200,'receipt','purchase',null,null,$3)`,
      [f.qty, f.b, randomUUID()]);
    let deadlocks = 0;
    for (let i = 0; i < 15; i += 1) {
      const t = (await committed(
        `select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4) as id`,
        [f.qty, f.b, f.a, randomUUID()]))[0].id as string;
      const cx = [await pool.connect(), await pool.connect()];
      try {
        for (const c of cx) await asCaller(c);
        // Each side commits as soon as its own call returns, as a client
        // would. Awaiting both calls before committing either would deadlock
        // the TEST once the second waits for the first to commit.
        const settle = (c: PoolClient, sql: string, params: unknown[]) =>
          c.query(sql, params).then(
            () => c.query('commit'),
            async (e: Error) => { await c.query('rollback'); throw e; },
          );
        const results = await Promise.allSettled([
          settle(cx[0], `select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4)`, [f.qty, f.a, f.b, randomUUID()]),
          settle(cx[1], `select public.receive_transfer($1,1,$2)`, [t, randomUUID()]),
        ]);
        for (const r of results) {
          if (r.status === 'rejected' && (r.reason as Error & Code).code === '40P01') deadlocks += 1;
        }
      } finally {
        for (const c of cx) {
          await c.query('rollback').catch(() => {});
          c.release();
        }
      }
    }
    expect(deadlocks).toBe(0);
  }, 180_000);
});

/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Task 8 C4 (2026-10-14): one namespace for idempotency keys. A key lived in
 * stock_movements.client_generated_id (record_movement, and the transfer legs
 * of receive, cancel and write-off), in stock_movements.operation_id (FEFO) or
 * in transfers.client_generated_id (dispatch), and each function looked only
 * in its own place, so one key could record two different operations.
 *
 * Found while planning C4, the class of C2: dispatch_transfer and
 * receive_transfer answered a reused key with the first result without
 * comparing the request, and write_off_transfer ignored a changed reason code.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'adjust_stock',
];

async function seedWorld(client: PoolClient, tag: string) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions)
     values ($1,'Seeded',$2::public.permission_key[]) returning id`,
    [orgId, ALL],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id],
  );
  const w = await asUser(client, userId, async () => {
    const unit = (await client.query(`select public.create_unit_of_measure($1,'Unit') as id`, [`U-${tag}`])).rows[0].id;
    const item = (await client.query(
      `select public.create_item($1,'Item',null,null,$2,'quantity') as id`, [`${tag}-Q`, unit])).rows[0].id;
    const reagent = (await client.query(
      `select public.create_item($1,'Reagent',null,null,$2,'batch') as id`, [`${tag}-B`, unit])).rows[0].id;
    const site = (await client.query(
      `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`, [`Site ${tag}`])).rows[0].id;
    const lab = (await client.query(
      `select public.create_location($1,'department',$2) as id`, [site, `Lab ${tag}`])).rows[0].id;
    const batch = (await client.query(
      `select public.create_batch($1,'LOT-1','2099-12-31',null) as id`, [reagent])).rows[0].id;
    await client.query(`select public.record_movement($1,null,$2,100,'receipt','purchase',null,null,$3)`,
      [item, site, randomUUID()]);
    await client.query(`select public.record_movement($1,null,$2,100,'receipt','purchase',$3,null,$4)`,
      [reagent, site, batch, randomUUID()]);
    return { item, reagent, site, lab, batch };
  });
  const run = {
    receipt: (key: string, n = 1) => client.query(
      `select public.record_movement($1,null,$2,$3,'receipt','purchase',null,null,$4) as id`, [w.item, w.site, n, key]),
    fefo: (key: string, n = 1) => client.query(
      `select array_agg(id order by id) as ids from public.issue_stock_fefo($1,$2,$3,'used',$4) id`,
      [w.reagent, w.site, n, key]),
    dispatch: (key: string, n = 1, to = w.lab) => client.query(
      `select public.dispatch_transfer($1,$2,$3,$4,'transfer',null,null,$5) as id`, [w.item, w.site, to, n, key]),
    receive: (transfer: string, key: string, n = 1, reason: string | null = 'short') => client.query(
      `select public.receive_transfer($1,$2,$3,$4) as id`, [transfer, n, key, reason]),
    writeOff: (transfer: string, key: string, code = 'discarded') => client.query(
      `select public.write_off_transfer($1,$2,$3) as id`, [transfer, code, key]),
  };
  return { userId, ...w, run };
}

const refusedAsReused = (error: Error) =>
  expect(`${(error as Error & { code?: string }).code} ${error.message}`)
    .toMatch(/^22023 idempotency key already used for a different (operation|movement)/);

describe('one namespace for idempotency keys', () => {
  it('refuses a key that another kind of operation has already used', async () => {
    await withRollback(async (client) => {
      const w = await seedWorld(client, 'C4-1');
      await asUser(client, w.userId, async () => {
        const open = (await w.run.dispatch(randomUUID(), 5)).rows[0].id as string;
        const cases: Array<[string, (k: string) => Promise<unknown>, string]> = [
          ['record_movement then FEFO', (k) => w.run.receipt(k), 'fefo'],
          ['FEFO then record_movement', (k) => w.run.fefo(k), 'receipt'],
          ['record_movement then dispatch', (k) => w.run.receipt(k), 'dispatch'],
          ['dispatch then record_movement', (k) => w.run.dispatch(k), 'receipt'],
          ['FEFO then receive', (k) => w.run.fefo(k), 'receive'],
          ['dispatch then receive', (k) => w.run.dispatch(k), 'receive'],
        ];
        for (const [label, first, second] of cases) {
          const key = randomUUID();
          await first(key);
          const sql = {
            fefo: [`select public.issue_stock_fefo($1,$2,1,'used',$3)`, [w.reagent, w.site, key]],
            receipt: [`select public.record_movement($1,null,$2,1,'receipt','purchase',null,null,$3)`,
              [w.item, w.site, key]],
            dispatch: [`select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4)`,
              [w.item, w.site, w.lab, key]],
            receive: [`select public.receive_transfer($1,1,$2,'short')`, [open, key]],
          }[second] as [string, unknown[]];
          const error = await expectRejection(client, sql[0], sql[1]);
          expect(`${label}: ${(error as Error & { code?: string }).code}`).toBe(`${label}: 22023`);
          refusedAsReused(error);
        }
      });
    });
  });

  it('refuses a replayed transfer call that asks for something different', async () => {
    await withRollback(async (client) => {
      const w = await seedWorld(client, 'C4-2');
      await asUser(client, w.userId, async () => {
        const other = (await client.query(
          `select public.create_location($1,'department','Ward C4-2') as id`, [w.site])).rows[0].id as string;

        const dKey = randomUUID();
        const transfer = (await w.run.dispatch(dKey, 4)).rows[0].id as string;
        for (const [label, sql, params] of [
          ['dispatch, another quantity', `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4)`,
            [w.item, w.site, w.lab, dKey]],
          ['dispatch, another destination', `select public.dispatch_transfer($1,$2,$3,4,'transfer',null,null,$4)`,
            [w.item, w.site, other, dKey]],
        ] as Array<[string, string, unknown[]]>) {
          const error = await expectRejection(client, sql, params);
          expect(`${label}: ${(error as Error & { code?: string }).code}`).toBe(`${label}: 22023`);
          refusedAsReused(error);
        }

        const rKey = randomUUID();
        await w.run.receive(transfer, rKey, 1);
        const receiveMore = await expectRejection(
          client, `select public.receive_transfer($1,2,$2,'short')`, [transfer, rKey]);
        refusedAsReused(receiveMore);

        const wKey = randomUUID();
        await w.run.writeOff(transfer, wKey, 'discarded');
        const writeOffOther = await expectRejection(
          client, `select public.write_off_transfer($1,'damaged',$2)`, [transfer, wKey]);
        refusedAsReused(writeOffOther);
      });
    });
  });

  it('still replays the same call, for every key-taking function', async () => {
    await withRollback(async (client) => {
      const w = await seedWorld(client, 'C4-3');
      await asUser(client, w.userId, async () => {
        const same = async (call: () => Promise<{ rows: Array<Record<string, unknown>> }>) => {
          const a = await call();
          const b = await call();
          expect(b.rows).toEqual(a.rows);
          return a.rows[0];
        };
        const k = () => randomUUID();
        const kr = k(); await same(() => w.run.receipt(kr, 2));
        const kf = k(); await same(() => w.run.fefo(kf, 2));
        const kd = k(); const t = (await same(() => w.run.dispatch(kd, 3))).id as string;
        const kv = k(); await same(() => w.run.receive(t, kv, 1));
        const kw = k(); await same(() => w.run.writeOff(t, kw));
        const t2 = (await w.run.dispatch(k(), 1)).rows[0].id as string;
        const kc = k();
        await same(() => client.query(`select public.cancel_transfer($1,'changed plan',$2) as id`, [t2, kc]));
      });
      const legs = await asOwner(client, async () => (await client.query(
        `select count(*)::int as n from public.stock_movements m join public.items i on i.id = m.item_id
          where i.code in ('C4-3-Q','C4-3-B')`)).rows[0].n);
      // Two set-up receipts, receipt, FEFO leg, dispatch leg, receipt leg,
      // write-off leg, second dispatch leg, cancellation leg: each once.
      expect(legs).toBe(9);
    });
  });
});

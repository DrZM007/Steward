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
import { pool, withRollback, asUser, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'view_reports', 'manage_item_catalogue', 'manage_locations',
  'receive_stock', 'issue_stock', 'transfer_within_site', 'adjust_stock',
];

async function seedWith(client: PoolClient, permissions: string[]) {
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
    [orgId, permissions],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id],
  );
  return { orgId, userId };
}

/**
 * Shared sentinel organisation for tests that must COMMIT.
 *
 * Same reasoning as tests/inventory/holdings.test.ts: the audit log is
 * append-only and references organisations with ON DELETE RESTRICT, so an
 * organisation that has been audited can never be fully removed. One fixed
 * organisation, swept clean BEFORE use, keeps that cost at exactly one row
 * instead of one per run — and survives a test killed mid-run, which is
 * precisely when cleanup does not happen.
 */
const CONCURRENCY_ORG_ID = '00000000-0000-4000-8000-00000000cafe';

async function sweep(client: PoolClient) {
  for (const table of [
    'stock_holdings', 'stock_movements', 'serials', 'batches', 'items',
    'unit_conversions', 'units_of_measure', 'reason_codes', 'locations',
    'role_assignments', 'roles', 'memberships',
  ]) {
    // stock_movements is append-only by trigger, so it cannot be swept. The
    // sentinel organisation deliberately accumulates ledger rows; they are
    // inert and belong to no real customer.
    if (table === 'stock_movements') continue;
    await client.query(`delete from public.${table} where org_id = $1`, [
      CONCURRENCY_ORG_ID,
    ]);
  }
}

describe('reversal uniqueness under concurrency', () => {
  it('lets only one of two simultaneous reversals succeed', async () => {
    // The guard in reverse_movement is a check-then-act with no lock: both
    // callers can read "not yet reversed" and both proceed, removing the stock
    // twice. The unique index is what actually holds.
    const setup = await pool.connect();
    const orgId = CONCURRENCY_ORG_ID;
    const userId = randomUUID();
    let movementId = '';

    try {
      await sweep(setup);
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Integrity harness')
         on conflict (id) do nothing`,
        [orgId],
      );
      await setup.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, userId],
      );
      const role = await setup.query(
        `insert into public.roles (org_id,name,permissions)
         values ($1,'Seeded',$2::public.permission_key[]) returning id`,
        [orgId, ALL],
      );
      await setup.query(
        `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
        [orgId, userId, role.rows[0].id],
      );

      await setup.query('begin');
      await setup.query('set local role authenticated');
      await setup.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: userId, role: 'authenticated' }),
      ]);
      const unit = await setup.query(
        `select public.create_unit_of_measure('U-INT','Unit') as id`,
      );
      const item = await setup.query(
        `select public.create_item('INT','Item',null,null,$1,'quantity') as id`,
        [unit.rows[0].id],
      );
      const site = await setup.query(
        `select public.create_location(null,'site','Integrity Site','Africa/Johannesburg') as id`,
      );
      const m = await setup.query(
        `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
        [item.rows[0].id, site.rows[0].id, randomUUID()],
      );
      movementId = m.rows[0].id;
      await setup.query('commit');

      const a = await pool.connect();
      const b = await pool.connect();
      const claims = JSON.stringify({ sub: userId, role: 'authenticated' });
      let succeeded = 0;
      let failed = 0;
      try {
        for (const cx of [a, b]) {
          await cx.query('begin');
          await cx.query('set local role authenticated');
          await cx.query(`select set_config('request.jwt.claims',$1,true)`, [claims]);
        }

        // A reverses and holds its transaction open; B attempts the same and
        // must block on the unique index, then fail once A commits.
        await a.query(`select public.reverse_movement($1,'correction')`, [movementId]);
        const bAttempt = b
          .query(`select public.reverse_movement($1,'correction')`, [movementId])
          .then(() => 'ok')
          .catch(() => 'rejected');

        await a.query('commit');
        const bResult = await bAttempt;
        if (bResult === 'ok') {
          await b.query('commit');
          succeeded = 2;
        } else {
          await b.query('rollback');
          succeeded = 1;
          failed = 1;
        }
      } finally {
        a.release();
        b.release();
      }

      expect(succeeded).toBe(1);
      expect(failed).toBe(1);

      // And the stock is back to zero, not minus ten.
      const { rows } = await setup.query(
        `select coalesce(sum(quantity),0)::int as q from public.stock_holdings
         where org_id = $1`,
        [orgId],
      );
      expect(rows[0].q).toBe(0);
    } finally {
      await sweep(setup).catch(() => {});
      setup.release();
    }
  });

  it('declares the reversal index as unique in the catalogue', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select i.indisunique
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        where c.relname = 'stock_movements_one_reversal_per_movement'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].indisunique).toBe(true);
    });
  });
});

describe('conversion factors are append-only', () => {
  it('rejects an update to a conversion, even as the table owner', async () => {
    // Spec 6.3 makes historic resolution depend on this table. A comment
    // claiming "never updated in place" is not a control; the repo's own
    // doctrine is that a table owner keeps full rights regardless of grants.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      let conversionId = '';
      await asUser(client, userId, async () => {
        const a = await client.query(
          `select public.create_unit_of_measure('BOX','Box') as id`,
        );
        const b = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const conv = await client.query(
          `select public.set_unit_conversion($1,$2,10,now() - interval '1 hour') as id`,
          [a.rows[0].id, b.rows[0].id],
        );
        conversionId = conv.rows[0].id;
      });

      const update = await expectRejection(
        client,
        `update public.unit_conversions set factor = 999 where id = $1`,
        [conversionId],
      );
      expect(update.message).toMatch(/append-only/i);

      const del = await expectRejection(
        client,
        `delete from public.unit_conversions where id = $1`,
        [conversionId],
      );
      expect(del.message).toMatch(/append-only/i);

      const truncate = await expectRejection(
        client,
        `truncate public.unit_conversions`,
      );
      expect(truncate.message).toMatch(/append-only/i);
    });
  });

  it('refuses two factors sharing one effective_from', async () => {
    // Without this, convert_quantity's `order by effective_from desc limit 1`
    // picks arbitrarily between them and the same historic question returns
    // different answers on different days.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const a = await client.query(
          `select public.create_unit_of_measure('BOX','Box') as id`,
        );
        const b = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const at = new Date(Date.now() - 3_600_000).toISOString();
        await client.query(
          `select public.set_unit_conversion($1,$2,10,$3)`,
          [a.rows[0].id, b.rows[0].id, at],
        );
        const error = await expectRejection(
          client,
          `select public.set_unit_conversion($1,$2,12,$3)`,
          [a.rows[0].id, b.rows[0].id, at],
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('still allows a new factor at a later moment', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_item_catalogue']);
      await asUser(client, userId, async () => {
        const a = await client.query(
          `select public.create_unit_of_measure('BOX','Box') as id`,
        );
        const b = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        await client.query(
          `select public.set_unit_conversion($1,$2,10,now() - interval '2 hours')`,
          [a.rows[0].id, b.rows[0].id],
        );
        const { rows } = await client.query(
          `select public.set_unit_conversion($1,$2,12,now() - interval '1 hour') as id`,
          [a.rows[0].id, b.rows[0].id],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

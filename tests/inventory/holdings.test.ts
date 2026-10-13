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

/** Organisation with one member holding `permissions` organisation-wide. */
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
  return { orgId, userId, roleId: rows[0].id as string };
}

async function seedItem(
  client: PoolClient,
  code: string,
  mode: 'quantity' | 'batch' | 'serial' | 'batch_and_serial',
) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
  );
  const { rows } = await client.query(
    `select public.create_item($1,'Item',null,null,$2,$3) as id`,
    [code, unit.rows[0].id, mode],
  );
  return rows[0].id as string;
}

async function seedSite(client: PoolClient) {
  const { rows } = await client.query(
    `select public.create_location(null,'site','Main','Africa/Johannesburg') as id`,
  );
  return rows[0].id as string;
}

describe('stock holdings', () => {
  it('creates a holding on first apply and adds to it on the second', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      let locationId = '';
      let itemId = '';
      await asUser(client, userId, async () => {
        itemId = await seedItem(client, 'Q-01', 'quantity');
        locationId = await seedSite(client);
      });

      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,null,null,10)`,
        [orgId, locationId, itemId],
      );
      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,null,null,5)`,
        [orgId, locationId, itemId],
      );

      const { rows } = await client.query(
        `select quantity::int as q, count(*) over () ::int as rows_held
         from public.stock_holdings
         where location_id = $1 and item_id = $2`,
        [locationId, itemId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].q).toBe(15);
    });
  });

  it('keeps a null batch and null serial as ONE row, not many', async () => {
    // The NULLS NOT DISTINCT assertion, and the reason this table exists in
    // the shape it does. Under a plain UNIQUE, null <> null, so every receipt
    // of a quantity-tracked item would create another row and the ON CONFLICT
    // upsert would never fire. Gloves and disposables — the highest-volume
    // stock in the building — would silently accumulate duplicate rows and
    // stock levels would depend on summing rows meant to be unique.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      let locationId = '';
      let itemId = '';
      await asUser(client, userId, async () => {
        itemId = await seedItem(client, 'Q-02', 'quantity');
        locationId = await seedSite(client);
      });

      for (let i = 0; i < 5; i += 1) {
        await client.query(
          `select steward_private.apply_holding_delta($1,$2,$3,null,null,1)`,
          [orgId, locationId, itemId],
        );
      }

      const { rows } = await client.query(
        `select count(*)::int as n, coalesce(sum(quantity),0)::int as total
         from public.stock_holdings
         where location_id = $1 and item_id = $2`,
        [locationId, itemId],
      );
      expect(rows[0].n).toBe(1);
      expect(rows[0].total).toBe(5);
    });
  });

  it('declares the holdings constraint as NULLS NOT DISTINCT in the catalogue', async () => {
    // Asserted against the catalogue as well as against behaviour, so that a
    // future migration dropping the clause fails loudly here rather than
    // silently degrading into duplicate rows nobody notices until a count is
    // wrong.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select con.conname, i.indnullsnotdistinct
        from pg_constraint con
        join pg_class t on t.oid = con.conrelid
        join pg_namespace n on n.oid = t.relnamespace
        join pg_index i on i.indexrelid = con.conindid
        where n.nspname = 'public'
          and t.relname = 'stock_holdings'
          and con.contype = 'u'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].indnullsnotdistinct).toBe(true);
    });
  });

  it('separates holdings by batch', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      let locationId = '';
      let itemId = '';
      let batchA = '';
      let batchB = '';
      await asUser(client, userId, async () => {
        itemId = await seedItem(client, 'B-01', 'batch');
        locationId = await seedSite(client);
        const a = await client.query(
          `select public.create_batch($1,'LOT-A','2027-01-31',null) as id`,
          [itemId],
        );
        const b = await client.query(
          `select public.create_batch($1,'LOT-B','2028-01-31',null) as id`,
          [itemId],
        );
        batchA = a.rows[0].id;
        batchB = b.rows[0].id;
      });

      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,$4,null,10)`,
        [orgId, locationId, itemId, batchA],
      );
      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,$4,null,7)`,
        [orgId, locationId, itemId, batchB],
      );

      const { rows } = await client.query(
        `select count(*)::int as n, sum(quantity)::int as total
         from public.stock_holdings where location_id = $1`,
        [locationId],
      );
      expect(rows[0].n).toBe(2);
      expect(rows[0].total).toBe(17);
    });
  });

  it('refuses to drive a holding negative', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      let locationId = '';
      let itemId = '';
      await asUser(client, userId, async () => {
        itemId = await seedItem(client, 'Q-03', 'quantity');
        locationId = await seedSite(client);
      });

      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,null,null,3)`,
        [orgId, locationId, itemId],
      );
      const error = await expectRejection(
        client,
        `select steward_private.apply_holding_delta($1,$2,$3,null,null,-5)`,
        [orgId, locationId, itemId],
      );
      expect(error.message).toMatch(/negative|insufficient/i);
    });
  });

  it('removes the row when a holding reaches exactly zero', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      let locationId = '';
      let itemId = '';
      await asUser(client, userId, async () => {
        itemId = await seedItem(client, 'Q-04', 'quantity');
        locationId = await seedSite(client);
      });

      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,null,null,4)`,
        [orgId, locationId, itemId],
      );
      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,null,null,-4)`,
        [orgId, locationId, itemId],
      );

      const { rows } = await client.query(
        `select count(*)::int as n from public.stock_holdings
         where location_id = $1 and item_id = $2`,
        [locationId, itemId],
      );
      expect(rows[0].n).toBe(0);
    });
  });

  it('holds a serial-tracked row at quantity one', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue',
        'manage_locations',
        'receive_stock',
      ]);
      let locationId = '';
      let itemId = '';
      let serialId = '';
      await asUser(client, userId, async () => {
        itemId = await seedItem(client, 'S-01', 'serial');
        locationId = await seedSite(client);
        const s = await client.query(
          `select public.create_serial($1,'SN-0001',null) as id`,
          [itemId],
        );
        serialId = s.rows[0].id;
      });

      await client.query(
        `select steward_private.apply_holding_delta($1,$2,$3,null,$4,1)`,
        [orgId, locationId, itemId, serialId],
      );
      const error = await expectRejection(
        client,
        `select steward_private.apply_holding_delta($1,$2,$3,null,$4,1)`,
        [orgId, locationId, itemId, serialId],
      );
      expect(error.message).toMatch(/serial|quantity one|exactly one/i);
    });
  });
});

/**
 * A fixed organisation for tests that must commit.
 *
 * Committed test data can never be fully removed: the audit log is
 * append-only by trigger, and organisations are referenced from it with ON
 * DELETE RESTRICT, so an organisation that has ever been audited outlives the
 * test that created it. That is the correct trade — the audit trail must
 * outlive convenience — but it means a fresh random organisation per run
 * would accumulate one permanent row every time the suite runs.
 *
 * So concurrency tests share ONE well-known organisation, swept clean before
 * use rather than after. Sweeping first is what makes the test robust against
 * its own previous failure: a run killed mid-test (a timeout, a crashed
 * worker) never reaches its own cleanup, and a suite that only tidied up
 * afterwards would then fail on the next run for reasons unrelated to the
 * code under test.
 */
const CONCURRENCY_ORG_ID = '00000000-0000-4000-8000-00000000c0de';

/** Removes everything the concurrency tests create, in FK-safe order. */
async function sweepConcurrencyOrg(client: PoolClient) {
  for (const table of [
    'stock_holdings',
    'serials',
    'batches',
    'items',
    'unit_conversions',
    'units_of_measure',
    'locations',
    'role_assignments',
    'roles',
    'memberships',
  ]) {
    // The organisation's system in-transit location (Task 6 Phase 1) is created
    // once, by trigger, when the organisation row is first inserted. The row is
    // reused, never re-inserted, so deleting the location would leave the
    // organisation without one for good.
    const keep = table === 'locations' ? ` and kind <> 'in_transit'` : '';
    await client.query(`delete from public.${table} where org_id = $1${keep}`, [
      CONCURRENCY_ORG_ID,
    ]);
  }
  // The organisation row itself deliberately survives: audit_log references
  // it and is append-only. Left in place and reused.
}

describe('stock holdings under concurrency', () => {
  // These cannot use withRollback: two transactions must be genuinely
  // concurrent and each must see the other's committed effect, which is
  // impossible inside a single rolled-back transaction. So they commit real
  // rows against the shared sentinel organisation above.
  it('sums two simultaneous first receipts instead of losing one', async () => {
    // The race the design spec calls out by name: row locking protects an
    // existing holding row but does nothing for a row that does not yet
    // exist, so two simultaneous first receipts of the same item, batch and
    // location both attempt an INSERT and one would fail on the uniqueness
    // constraint. INSERT ... ON CONFLICT DO UPDATE makes creation and update
    // a single atomic operation, which is why the upsert is mandatory rather
    // than stylistic.
    const setup = await pool.connect();
    const orgId = CONCURRENCY_ORG_ID;
    const userId = randomUUID();
    let locationId = '';
    let itemId = '';

    try {
      await sweepConcurrencyOrg(setup);
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Concurrency harness')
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
        [orgId, ['manage_item_catalogue', 'manage_locations', 'receive_stock']],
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
        `select public.create_unit_of_measure('U-RACE','Unit') as id`,
      );
      const item = await setup.query(
        `select public.create_item('RACE','Item',null,null,$1,'quantity') as id`,
        [unit.rows[0].id],
      );
      const site = await setup.query(
        `select public.create_location(null,'site','Main','Africa/Johannesburg') as id`,
      );
      itemId = item.rows[0].id;
      locationId = site.rows[0].id;
      await setup.query('commit');

      // The interleaving must be exact. Awaiting both inserts together
      // deadlocks the TEST rather than exercising the code: B blocks on A's
      // uncommitted row, and A cannot commit while the test is still waiting
      // on B. So A inserts, B starts its insert and blocks, A commits, and
      // only then does B's insert resolve — through the DO UPDATE branch,
      // which is precisely the path under test.
      const a = await pool.connect();
      const b = await pool.connect();
      try {
        await a.query('begin');
        await b.query('begin');

        await a.query(`select steward_private.apply_holding_delta($1,$2,$3,null,null,10)`, [
          orgId,
          locationId,
          itemId,
        ]);

        const bInsert = b.query(
          `select steward_private.apply_holding_delta($1,$2,$3,null,null,10)`,
          [orgId, locationId, itemId],
        );

        await a.query('commit');
        await bInsert;
        await b.query('commit');
      } finally {
        a.release();
        b.release();
      }

      const { rows } = await setup.query(
        `select count(*)::int as n, sum(quantity)::int as total
         from public.stock_holdings where location_id = $1 and item_id = $2`,
        [locationId, itemId],
      );
      expect(rows[0].n).toBe(1);
      expect(rows[0].total).toBe(20);
    } finally {
      // Best-effort tidy. The sweep at the START of the next run is what
      // actually guarantees a clean slate, so a failure here cannot break the
      // suite — which matters precisely when this test has already failed.
      await sweepConcurrencyOrg(setup).catch(() => {});
      setup.release();
    }
  });
});

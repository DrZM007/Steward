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
const CONCURRENCY_USER_ID = '00000000-0000-4000-8000-00000000beef';

/**
 * Clears only what can be cleared, which is holdings.
 *
 * A first attempt swept the catalogue too and failed:
 *
 *   update or delete on table "items" violates foreign key constraint
 *   "stock_movements_item_id_fkey"
 *
 * The ledger is append-only by trigger, so its rows cannot be removed, and
 * everything they reference — items, locations, units — is therefore pinned in
 * place for as long as the movement exists. That is the design working, not an
 * obstacle: a ledger whose referents could be deleted would be a ledger that
 * stops meaning anything.
 *
 * So this test does not sweep. Its fixtures are created once under fixed ids
 * and reused, and each run appends a couple of ledger rows to a throwaway
 * organisation. Idempotent setup replaces cleanup.
 */
async function clearHoldings(client: PoolClient) {
  await client.query(`delete from public.stock_holdings where org_id = $1`, [
    CONCURRENCY_ORG_ID,
  ]);
}

describe('reversal uniqueness under concurrency', () => {
  it('lets only one of two simultaneous reversals succeed', async () => {
    // The guard in reverse_movement is a check-then-act with no lock: both
    // callers can read "not yet reversed" and both proceed, removing the stock
    // twice. The unique index is what actually holds.
    const setup = await pool.connect();
    const orgId = CONCURRENCY_ORG_ID;
    const userId = CONCURRENCY_USER_ID;
    let movementId = '';

    try {
      await clearHoldings(setup);
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Integrity harness')
         on conflict (id) do nothing`,
        [orgId],
      );
      await setup.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
         on conflict do nothing`,
        [orgId, userId],
      );
      // Idempotent in every branch, not just the create branch. A previous
      // failed run can leave a role with no assignment, or with a stale
      // permission set, and a setup that only fills gaps it expects will fail
      // for reasons unrelated to the test.
      let role = await setup.query(
        `select id from public.roles where org_id = $1 and name = 'Seeded'`,
        [orgId],
      );
      if (role.rowCount === 0) {
        role = await setup.query(
          `insert into public.roles (org_id,name,permissions)
           values ($1,'Seeded',$2::public.permission_key[]) returning id`,
          [orgId, ALL],
        );
      } else {
        await setup.query(
          `update public.roles set permissions = $2::public.permission_key[]
           where id = $1`,
          [role.rows[0].id, ALL],
        );
      }
      await setup.query(
        `insert into public.role_assignments (org_id,user_id,role_id)
         select $1,$2,$3
         where not exists (
           select 1 from public.role_assignments
           where org_id = $1 and user_id = $2 and role_id = $3
         )`,
        [orgId, userId, role.rows[0].id],
      );

      await setup.query('begin');
      await setup.query('set local role authenticated');
      await setup.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: userId, role: 'authenticated' }),
      ]);

      // Fixtures are reused across runs, because the ledger pins them.
      let item = await setup.query(
        `select id from public.items where org_id = $1 and code = 'INT'`,
        [orgId],
      );
      let site = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Integrity Site'`,
        [orgId],
      );
      if (item.rowCount === 0) {
        const unit = await setup.query(
          `select public.create_unit_of_measure('U-INT','Unit') as id`,
        );
        item = await setup.query(
          `select public.create_item('INT','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        site = await setup.query(
          `select public.create_location(null,'site','Integrity Site','Africa/Johannesburg') as id`,
        );
      }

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
      await clearHoldings(setup).catch(() => {});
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

  it('keeps one index on reverses_id, the unique one', async () => {
    // Follow-up F3 (docs/superpowers/plans/2026-10-16-optional-follow-ups.md
    // §3). stock_movements_reverses_idx had the same column and predicate as
    // the unique index above and was never scanned (D2, 2026-10-12, §8.7.4).
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname as name, i.indisunique as uniq
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        where i.indrelid = 'public.stock_movements'::regclass
          and pg_get_indexdef(i.indexrelid) like '%(reverses_id)%'
        order by 1
      `);
      expect(rows).toEqual([{ name: 'stock_movements_one_reversal_per_movement', uniq: true }]);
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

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
import { pool, withRollback, asUser, asOwner, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'view_reports', 'manage_item_catalogue', 'manage_locations',
  'receive_stock', 'issue_stock', 'adjust_stock',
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

async function seedStock(client: PoolClient, code: string) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`, [`U-${code}`],
  );
  const item = await client.query(
    `select public.create_item($1,'Item',null,null,$2,'quantity') as id`,
    [code, unit.rows[0].id],
  );
  const site = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [`Site ${code}`],
  );
  return { itemId: item.rows[0].id as string, siteId: site.rows[0].id as string };
}

describe('reconciliation is bounded', () => {
  it('reconciles a single location without scanning the organisation', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const a = await seedStock(client, 'RC-A');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [a.itemId, a.siteId, randomUUID()],
        );
        const { rows } = await client.query(
          `select count(*)::int as n from steward_private.reconcile_holdings($1)`,
          [a.siteId],
        );
        expect(rows[0].n).toBe(0);
      });
    });
  });

  it('reports a discrepancy confined to the requested location', async () => {
    // Proves the bounded form still detects, rather than returning "clean"
    // because it looked at nothing — the failure mode that makes an integrity
    // check worse than none.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      let siteA = '';
      let siteB = '';
      await asUser(client, userId, async () => {
        const a = await seedStock(client, 'RC-B');
        const b = await seedStock(client, 'RC-C');
        siteA = a.siteId;
        siteB = b.siteId;
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [a.itemId, a.siteId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [b.itemId, b.siteId, randomUUID()],
        );
      });
      // Tamper with A only.
      await client.query(
        `update public.stock_holdings set quantity = 99 where location_id = $1`,
        [siteA],
      );
      await asUser(client, userId, async () => {
        const at = await client.query(
          `select count(*)::int as n from steward_private.reconcile_holdings($1)`,
          [siteA],
        );
        expect(at[0]?.n ?? at.rows[0].n).toBe(1);

        const elsewhere = await client.query(
          `select count(*)::int as n from steward_private.reconcile_holdings($1)`,
          [siteB],
        );
        expect(elsewhere.rows[0].n).toBe(0);
      });
    });
  });

  it('still requires view_reports', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ['manage_locations']);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select * from steward_private.reconcile_holdings(null)`,
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('refuses an unbounded whole-organisation reconciliation to an ordinary user', async () => {
    // Measured 5,084 ms at 2M movements and extrapolating to ~25-30s at the
    // 10M design target, this is a denial-of-service primitive available to
    // anyone holding view_reports. The unbounded form now needs the owner
    // tier; ordinary reporting is per-location or per-item.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select * from steward_private.reconcile_holdings(null)`,
        );
        expect(error.message).toMatch(/location or an item|unbounded/i);
      });
    });
  });

  it('will not reconcile another organisation\'s location', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let foreignSite = '';
      await asUser(client, b.userId, async () => {
        const ctx = await seedStock(client, 'RC-D');
        foreignSite = ctx.siteId;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select * from steward_private.reconcile_holdings($1)`,
          [foreignSite],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });
});

describe('the unbounded form is out of client reach', () => {
  it('reconcile_holdings_full is not callable by any client role', async () => {
    // The waiver in invariants.test.ts rests on this, and asserts it HERE
    // rather than in a comment — the whole reason this review round exists is
    // that a waiver justified by prose alone hid a live cross-tenant leak.
    //
    // Granting this would restore both the denial of service (a full-ledger
    // scan measured at ~5s per 2M movements, extrapolating to ~25-30s at the
    // 10M design target) and a cross-tenant read, since it takes the
    // organisation as a parameter.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname = 'reconcile_holdings_full'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].authed).toBe(false);
      expect(rows[0].anon).toBe(false);
    });
  });
});

describe('the ledger carries a monotonic sequence', () => {
  it('assigns an increasing seq to every movement', async () => {
    // The watermark a snapshot needs. Without a monotonic column there is no
    // way to say "sum only what arrived after the last snapshot", and
    // reconciliation is condemned to scan all history forever.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedStock(client, 'SEQ-01');
        const first = await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3) as id`,
          [ctx.itemId, ctx.siteId, randomUUID()],
        );
        const second = await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3) as id`,
          [ctx.itemId, ctx.siteId, randomUUID()],
        );
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select id, seq from public.stock_movements where id in ($1,$2) order by seq`,
            [first.rows[0].id, second.rows[0].id],
          );
          return r;
        });
        expect(rows).toHaveLength(2);
        expect(rows[0].id).toBe(first.rows[0].id);
        expect(Number(rows[1].seq)).toBeGreaterThan(Number(rows[0].seq));
      });
    });
  });

  it('refuses a client-supplied seq', async () => {
    // GENERATED ALWAYS, so the watermark cannot be forged. A movement that
    // could choose its own sequence could hide behind a snapshot.
    await withRollback(async (client) => {
      const error = await expectRejection(
        client,
        `insert into public.stock_movements
           (org_id,item_id,quantity,movement_type,reason_code,client_generated_id,
            to_location_id,seq)
         values (gen_random_uuid(),gen_random_uuid(),1,'receipt','purchase',
                 gen_random_uuid(),gen_random_uuid(),1)`,
      );
      expect(error.message).toMatch(/generated always|cannot insert/i);
    });
  });
});

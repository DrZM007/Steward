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
  'receive_stock', 'issue_stock', 'transfer_within_site',
  'transfer_between_sites', 'adjust_stock',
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

async function seedSerialContext(client: PoolClient, code: string) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`, [`U-${code}`],
  );
  const item = await client.query(
    `select public.create_item($1,'Instrument',null,null,$2,'serial') as id`,
    [code, unit.rows[0].id],
  );
  const a = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [`Site A ${code}`],
  );
  const b = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [`Site B ${code}`],
  );
  const serial = await client.query(
    `select public.create_serial($1,$2,null) as id`, [item.rows[0].id, `SN-${code}`],
  );
  return {
    itemId: item.rows[0].id as string,
    siteA: a.rows[0].id as string,
    siteB: b.rows[0].id as string,
    serialId: serial.rows[0].id as string,
  };
}

describe('a serial exists in exactly one location', () => {
  it('refuses to receive a serial that is already held elsewhere', async () => {
    // REGRESSION, 2026-08-20. Spec 6.4: "At any moment a serial exists in
    // exactly one location in exactly one state." Nothing enforced the
    // location half.
    //
    // The presence check was guarded by `if p_from_location_id is not null`,
    // so a RECEIPT — which has no source — skipped it entirely. And the
    // holdings constraint keys on (location, item, batch, serial), so two
    // rows for one serial at two locations are distinct tuples and do not
    // collide. Confirmed live: one serial, two sites, quantity 1 at each.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedSerialContext(client, 'DUP-01');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [ctx.itemId, ctx.siteA, ctx.serialId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [ctx.itemId, ctx.siteB, ctx.serialId, randomUUID()],
        );
        expect(error.message).toMatch(/already held|another location/i);

        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select count(*)::int as n from public.stock_holdings where serial_id = $1`,
            [ctx.serialId],
          );
          return r;
        });
        expect(rows[0].n).toBe(1);
      });
    });
  });

  it('declares a unique index on serial_id in the catalogue', async () => {
    // The constraint is the guarantee; the check in record_movement only
    // makes the failure legible. Asserted structurally so a future migration
    // dropping it fails loudly rather than silently permitting duplicates.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select i.indisunique
        from pg_index i join pg_class c on c.oid = i.indexrelid
        where c.relname = 'stock_holdings_one_location_per_serial'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].indisunique).toBe(true);
    });
  });

  it('still allows a serial to move between locations', async () => {
    // The fix must not break legitimate movement: leaving A and arriving at B
    // is exactly one holdings row throughout.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedSerialContext(client, 'MOV-01');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [ctx.itemId, ctx.siteA, ctx.serialId, randomUUID()],
        );
        // Through the transfer state machine since Task 6: record_movement no
        // longer writes transfers.
        const t = await client.query(
          `select public.dispatch_transfer($1,$2,$3,1,'transfer',null,$4,$5) as id`,
          [ctx.itemId, ctx.siteA, ctx.siteB, ctx.serialId, randomUUID()],
        );
        // In transit, the serial is still in exactly one place.
        const inTransit = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select count(*)::int as n from public.stock_holdings where serial_id = $1`,
            [ctx.serialId],
          );
          return r[0].n as number;
        });
        expect(inTransit).toBe(1);
        await client.query(`select public.receive_transfer($1,1,$2)`, [
          t.rows[0].id,
          randomUUID(),
        ]);
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select location_id, count(*) over ()::int as n
             from public.stock_holdings where serial_id = $1`,
            [ctx.serialId],
          );
          return r;
        });
        expect(rows).toHaveLength(1);
        expect(rows[0].location_id).toBe(ctx.siteB);
      });
    });
  });

  it('allows re-receipt after the serial has left the system', async () => {
    // Issued, then returned: no holding exists in between, so receiving it
    // again is legitimate and must still work.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedSerialContext(client, 'RET-01');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [ctx.itemId, ctx.siteA, ctx.serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,1,'issue','used',null,$3,$4)`,
          [ctx.itemId, ctx.siteA, ctx.serialId, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,1,'return','returned',null,$3,$4) as id`,
          [ctx.itemId, ctx.siteB, ctx.serialId, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

describe('operation_id cannot be set by a client', () => {
  async function seedBatchStock(client: PoolClient, code: string) {
    const unit = await client.query(
      `select public.create_unit_of_measure($1,'Unit') as id`, [`U-${code}`],
    );
    const item = await client.query(
      `select public.create_item($1,'Reagent',null,null,$2,'batch') as id`,
      [code, unit.rows[0].id],
    );
    const site = await client.query(
      `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
      [`Site ${code}`],
    );
    const batch = await client.query(
      `select public.create_batch($1,'LOT','2099-01-31',null) as id`, [item.rows[0].id],
    );
    await client.query(
      `select public.record_movement($1,null,$2,100,'receipt','purchase',$3,null,$4)`,
      [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
    );
    return {
      itemId: item.rows[0].id as string,
      siteId: site.rows[0].id as string,
      batchId: batch.rows[0].id as string,
    };
  }

  it('exposes exactly twelve parameters on the client-facing record_movement', async () => {
    // REGRESSION, 2026-08-20. The FEFO replay fix added p_operation_id as a
    // thirteenth parameter of a function granted directly to authenticated.
    // A client could stamp any movement with a chosen uuid, then pass it to
    // issue_stock_fefo as the client key; the replay check matched and the
    // call returned SUCCESS having issued nothing. Confirmed live: asked for
    // 50 units, holdings unchanged at 101.
    //
    // Asserted on the signature so that re-adding the parameter fails here
    // rather than in production.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.pronargs
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'record_movement'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].pronargs).toBe(12);
    });
  });

  it('record_movement_impl is not callable by any client role', async () => {
    // The waiver in invariants.test.ts claims this function is unreachable by
    // clients. That claim is asserted HERE rather than in a comment, because
    // the whole reason this review round exists is that a waiver justified by
    // prose alone hid a live cross-tenant leak for a full phase.
    //
    // Granting this would restore the operation_id hole exactly: the client
    // could once again choose the grouping key.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname = 'record_movement_impl'
      `);
      expect(rows).toHaveLength(1);
      expect(rows[0].authed).toBe(false);
      expect(rows[0].anon).toBe(false);
    });
  });

  it('keeps the movement helpers that read rows by id away from every client role', async () => {
    // 2026-10-13, found by Task 7's audit of the scope-violation waivers.
    // check_batch_expiry, next_serial_state and validate_serial_placement look
    // rows up by the identifier they are handed, with no organisation filter:
    // their caller, record_movement_impl, has already validated every
    // identifier. Since D7 they were granted to authenticated, on the argument
    // that they "reveal nothing a caller could not already reach". They did.
    // Called directly with another organisation's identifiers, one returned
    // that organisation's batch expiry date, one a movement's prior serial
    // state, one whether a serial was held at a location. Reproduced live,
    // with controls, before the fix (20261013140000).
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname,
               has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private'
          and p.proname in ('check_batch_expiry', 'next_serial_state', 'validate_serial_placement')
        order by 1
      `);
      expect(rows.map((r) => r.proname)).toEqual([
        'check_batch_expiry',
        'next_serial_state',
        'validate_serial_placement',
      ]);
      expect(rows.filter((r) => r.authed || r.anon).map((r) => r.proname)).toEqual([]);
    });
  });

  it('keeps the other internal helpers away from every client role', async () => {
    // Task 7 (W4). These waivers said "not granted to any client role" with no
    // test behind the claim. apply_holding_delta takes p_org_id and must never
    // be client-callable; validate_item_attributes and validate_page_limit are
    // reachable only from functions that have already derived the organisation.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname,
               has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private'
          and p.proname in ('apply_holding_delta', 'has_permission_anywhere', 'refuse_foreign_key_use',
                            'validate_item_attributes', 'validate_page_limit')
        order by 1
      `);
      // has_permission_org_wide left this list on 2026-11-24: the audit_log
      // policy calls it, and a policy runs with the querying user's
      // privileges. It takes no identifier and answers only about the caller.
      // has_permission_anywhere took its place.
      expect(rows.map((r) => r.proname)).toEqual([
        'apply_holding_delta',
        'has_permission_anywhere',
        'refuse_foreign_key_use',
        'validate_item_attributes',
        'validate_page_limit',
      ]);
      expect(rows.filter((r) => r.authed || r.anon).map((r) => r.proname)).toEqual([]);
    });
  });

  it('cannot read another organisation batch expiry through check_batch_expiry', async () => {
    // The leak itself, as a regression: the attacker holds no permissions and
    // knows only the victim batch's id.
    await withRollback(async (client) => {
      const victim = await seedWith(client, ALL);
      const attacker = await seedWith(client, []);
      let batch = '';
      await asUser(client, victim.userId, async () => {
        const unit = await client.query(`select public.create_unit_of_measure('U-LEAK','Unit') as id`);
        const item = await client.query(
          `select public.create_item('LEAK','Item',null,null,$1,'batch') as id`, [unit.rows[0].id]);
        const b = await client.query(
          `select public.create_batch($1,'LOT-SECRET','2021-03-14',null) as id`, [item.rows[0].id]);
        batch = b.rows[0].id;
      });
      await asUser(client, attacker.userId, async () => {
        const error = await expectRejection(
          client,
          `select steward_private.check_batch_expiry($1,'issue',null,null)`,
          [batch],
        );
        expect((error as Error & { code?: string }).code).toBe('42501');
        expect(error.message).not.toMatch(/2021-03-14|expired/);
      });
    });
  });

  it('does not let a poisoned operation_id turn a real issue into a no-op', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedBatchStock(client, 'POI-01');
        const poison = randomUUID();

        // A client can no longer stamp operation_id at all; the attempt to
        // pass a thirteenth argument must fail.
        const rejected = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,1,'receipt','purchase',$3,null,$4,null,now(),null,$5)`,
          [ctx.itemId, ctx.siteId, ctx.batchId, randomUUID(), poison],
        );
        expect(rejected.message).toMatch(/does not exist|function/i);

        // And a FEFO issue using that uuid behaves normally: stock moves.
        const before = await asOwner(client, () => client.query(
          `select sum(quantity)::int as q from public.stock_holdings where location_id = $1`,
          [ctx.siteId],
        ));
        await client.query(
          `select public.issue_stock_fefo($1,$2,50,'used',$3)`,
          [ctx.itemId, ctx.siteId, poison],
        );
        const after = await asOwner(client, () => client.query(
          `select sum(quantity)::int as q from public.stock_holdings where location_id = $1`,
          [ctx.siteId],
        ));
        expect(before.rows[0].q - after.rows[0].q).toBe(50);
      });
    });
  });

  it('still replays a genuine FEFO retry without double-issuing', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedBatchStock(client, 'POI-02');
        const key = randomUUID();
        const first = await client.query(
          `select public.issue_stock_fefo($1,$2,30,'used',$3) as id`,
          [ctx.itemId, ctx.siteId, key],
        );
        const second = await client.query(
          `select public.issue_stock_fefo($1,$2,30,'used',$3) as id`,
          [ctx.itemId, ctx.siteId, key],
        );
        expect(second.rows.map((r) => r.id).sort()).toEqual(
          first.rows.map((r) => r.id).sort(),
        );
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select sum(quantity)::int as q from public.stock_holdings where location_id = $1`,
            [ctx.siteId],
          );
          return r;
        });
        expect(rows[0].q).toBe(70);
      });
    });
  });

  it('refuses a replay whose arguments differ from the original', async () => {
    // Spec 8.3 guarantees a replay returns the same result. It says nothing
    // about a DIFFERENT request reusing a key, which previously returned the
    // original result silently — telling the caller it had succeeded at
    // something it never asked for.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const ctx = await seedBatchStock(client, 'POI-03');
        const key = randomUUID();
        await client.query(
          `select public.issue_stock_fefo($1,$2,10,'used',$3)`,
          [ctx.itemId, ctx.siteId, key],
        );
        const error = await expectRejection(
          client,
          `select public.issue_stock_fefo($1,$2,25,'used',$3)`,
          [ctx.itemId, ctx.siteId, key],
        );
        expect(error.message).toMatch(/different arguments|reused/i);
      });
    });
  });
});

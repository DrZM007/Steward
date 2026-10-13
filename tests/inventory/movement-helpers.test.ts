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
import { pool, withRollback, asUser, asDefinerFor, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

/**
 * D7 — the extracted movement helpers.
 *
 * record_movement carried fifteen concepts in one ~350-line body and was
 * rewritten by FULL COPY-PASTE five times in one session. No logic was ever
 * lost in a copy, but roughly sixty lines of rationale were — including the
 * in-transit permission reasoning, which had to be re-added by hand each time.
 * Re-adding a comment by hand on every rewrite is not a system.
 *
 * These tests exist because the extraction's whole justification is that each
 * piece becomes independently testable. An extraction that only moved code
 * around, without producing anything newly testable, would be relocating
 * complexity rather than reducing it — and would not be worth the risk of
 * touching the hottest function in the system.
 */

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

describe('resolve_required_permission', () => {
  // The helper whose correctness the tests most needed to pin: it decides
  // which key gates a movement, and it is where transfer_between_sites was
  // unreachable for an entire phase.
  it('maps each movement type to its permission', async () => {
    await withRollback(async (client) => {
      const cases: Array<[string, string]> = [
        ['receipt', 'receive_stock'],
        ['issue', 'issue_stock'],
        ['return', 'receive_stock'],
        ['disposal', 'adjust_stock'],
        ['adjustment', 'adjust_stock'],
        ['reversal', 'adjust_stock'],
      ];
      for (const [type, expected] of cases) {
        const { rows } = await client.query(
          `select steward_private.resolve_required_permission($1::public.movement_type,null,null) as k`,
          [type],
        );
        expect(rows[0].k).toBe(expected);
      }
    });
  });

  it('requires transfer_between_sites when the sites differ', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const a = await client.query(
          `select public.create_location(null,'site','A','Africa/Johannesburg') as id`,
        );
        const b = await client.query(
          `select public.create_location(null,'site','B','Africa/Johannesburg') as id`,
        );
        const { rows } = await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [a.rows[0].id, b.rows[0].id],
        );
        expect(rows[0].k).toBe('transfer_between_sites');
      });
    });
  });

  it('requires only transfer_within_site inside one site', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`, [site.rows[0].id],
        );
        const { rows } = await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [site.rows[0].id, lab.rows[0].id],
        );
        expect(rows[0].k).toBe('transfer_within_site');
      });
    });
  });

  it('falls back to the intra-site key when one side is in-transit', async () => {
    // THE IN-TRANSIT SUBTLETY, now directly testable for the first time.
    //
    // site_of returns null for the in_transit location, a root with no site.
    // A naive `is distinct from` would read EVERY transfer leg as cross-site,
    // because one end of each leg is always in-transit. This behaviour was
    // explained only in a comment that two successive copy-paste rewrites
    // deleted, and had to be re-added by hand each time. Now it is pinned by
    // a test, which is the durable form of the same knowledge.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let siteId = '';
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        siteId = site.rows[0].id;
      });
      // The organisation's system in-transit location: a root with no parent and
      // no timezone, created with the organisation (Task 6 Phase 1).
      const transit = await client.query(
        `select id from public.locations where org_id = $1 and kind = 'in_transit'`,
        [orgId],
      );
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [siteId, transit.rows[0].id],
        );
        expect(rows[0].k).toBe('transfer_within_site');
      });
    });
  });

  it('answers a foreign location exactly as an absent one', async () => {
    // Task 7 (W4). Client-callable: it resolves sites through site_of, which
    // derives the caller's organisation, so another organisation's locations
    // must yield what absent ones do and reveal nothing about its sites. Each
    // answer is a key or an error, captured either way: a foreign id that
    // raised where an absent one returned a key would itself be an oracle.
    // Foreign ids are tried on both sides together and on each side alone.
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let siteA = '';
      let siteB1 = '';
      let deptB1 = '';
      await asUser(client, b.userId, async () => {
        siteB1 = (await client.query(
          `select public.create_location(null,'site','B1','Africa/Johannesburg') as id`)).rows[0].id;
        deptB1 = (await client.query(
          `select public.create_location($1,'department','B1 lab') as id`, [siteB1])).rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        siteA = (await client.query(
          `select public.create_location(null,'site','A1','Africa/Johannesburg') as id`)).rows[0].id;
      });
      const answer = async (from: string, to: string) => {
        await client.query('savepoint rrp');
        try {
          const { rows } = await client.query(
            `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
            [from, to],
          );
          await client.query('release savepoint rrp');
          return `key: ${rows[0].k}`;
        } catch (error) {
          await client.query('rollback to savepoint rrp');
          return `error: ${(error as Error).message}`;
        }
      };
      await asUser(client, a.userId, async () => {
        expect(await answer(siteB1, deptB1)).toBe(await answer(randomUUID(), randomUUID()));
        expect(await answer(siteA, siteB1)).toBe(await answer(siteA, randomUUID()));
        expect(await answer(siteB1, siteA)).toBe(await answer(randomUUID(), siteA));
      });
      // Positive control: asked by their own organisation, the site and its
      // department ARE one site, an answer the caller could only give by
      // seeing them, so the equalities above are not vacuous.
      await asUser(client, b.userId, async () => {
        expect(await answer(siteB1, deptB1)).toBe('key: transfer_within_site');
      });
    });
  });

  it('treats a transfer endpoint with no site as another site unless it is the in-transit location', async () => {
    // Task 8 (2026-10-13). A missing site used to mean "in transit" whatever
    // the location was, so any location outside every site (a child of the
    // in-transit location was one a client could create) turned a cross-site
    // transfer into two within-site ones. Only the organisation's in-transit
    // location itself earns the fallback now; any other endpoint without a
    // site needs transfer_between_sites, failing closed.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let siteId = '';
      await asUser(client, userId, async () => {
        siteId = (await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`)).rows[0].id;
      });
      const transit = (await client.query(
        `select id from public.locations where org_id = $1 and kind = 'in_transit'`, [orgId],
      )).rows[0].id;
      await asUser(client, userId, async () => {
        const key = async (from: string, to: string) => (await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [from, to])).rows[0].k;
        // The fallback the in-transit location needs is kept.
        expect(await key(siteId, transit)).toBe('transfer_within_site');
        expect(await key(transit, siteId)).toBe('transfer_within_site');
        expect(await key(siteId, randomUUID())).toBe('transfer_between_sites');
        expect(await key(randomUUID(), siteId)).toBe('transfer_between_sites');
      });
    });
  });
});

describe('next_serial_state', () => {
  it('derives the state a movement leaves a serial in', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const cases: Array<[string, string | null, string]> = [
          ['receipt', site.rows[0].id, 'held'],
          ['return', site.rows[0].id, 'returned'],
          ['issue', null, 'issued'],
          ['disposal', null, 'disposed'],
        ];
        for (const [type, dest, expected] of cases) {
          // Internal since 20261013140000: called as record_movement_impl calls
          // it, with the owner's privileges and the caller's identity.
          const { rows } = await asDefinerFor(client, userId, () => client.query(
            `select steward_private.next_serial_state($1::public.movement_type,$2,null,'held') as s`,
            [type, dest],
          ));
          expect(rows[0].s).toBe(expected);
        }
      });
    });
  });

  it('puts a serial in transit when it arrives at the in-transit location', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const transit = await client.query(
        `select id from public.locations where org_id = $1 and kind = 'in_transit'`,
        [orgId],
      );
      await asUser(client, userId, async () => {
        const { rows } = await asDefinerFor(client, userId, () => client.query(
          `select steward_private.next_serial_state('transfer_out',$1,null,'held') as s`,
          [transit.rows[0].id],
        ));
        expect(rows[0].s).toBe('in_transit');
      });
    });
  });

  it('restores the prior state for a reversal', async () => {
    // A reversal swaps source and destination, so deriving from direction
    // would read a reversed receipt (location -> null) as 'issued' when the
    // truth is that the unit was never received. Restoring the prior state is
    // the only rule correct for every movement type rather than most of them.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Instrument',null,null,$1,'serial') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const serial = await client.query(
          `select public.create_serial($1,'SN-1',null) as id`, [item.rows[0].id],
        );
        const receipt = await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4) as id`,
          [item.rows[0].id, site.rows[0].id, serial.rows[0].id, randomUUID()],
        );
        const { rows } = await asDefinerFor(client, userId, () => client.query(
          `select steward_private.next_serial_state('reversal',null,$1,'held') as s`,
          [receipt.rows[0].id],
        ));
        // The receipt moved the serial from null to 'held', so reversing it
        // restores null-before, which the helper reports as 'held' rather than
        // inventing 'issued'.
        expect(rows[0].s).toBe('held');
      });
    });
  });
});

describe('check_batch_expiry', () => {
  it('refuses an expired batch for an issue', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('R','Reagent',null,null,$1,'batch') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const batch = await client.query(
          `select public.create_batch($1,'LOT','2020-01-31',null) as id`, [item.rows[0].id],
        );
        const error = await asDefinerFor(client, userId, () => expectRejection(
          client,
          `select steward_private.check_batch_expiry($1,'issue',$2,null)`,
          [batch.rows[0].id, site.rows[0].id],
        ));
        expect(error.message).toMatch(/expired/i);
      });
    });
  });

  it('permits an expired batch for a disposal', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('R','Reagent',null,null,$1,'batch') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const batch = await client.query(
          `select public.create_batch($1,'LOT','2020-01-31',null) as id`, [item.rows[0].id],
        );
        // Returns void; the assertion is that it does not raise.
        await asDefinerFor(client, userId, () => client.query(
          `select steward_private.check_batch_expiry($1,'disposal',$2,null)`,
          [batch.rows[0].id, site.rows[0].id],
        ));
        expect(true).toBe(true);
      });
    });
  });
});

describe('validate_tracking_mode', () => {
  it('requires a batch for a batch-tracked item', async () => {
    await withRollback(async (client) => {
      const error = await expectRejection(
        client,
        `select steward_private.validate_tracking_mode('batch',null,null,5)`,
      );
      expect(error.message).toMatch(/batch is required/i);
    });
  });

  it('requires a serial at quantity one for a serial-tracked item', async () => {
    await withRollback(async (client) => {
      const missing = await expectRejection(
        client,
        `select steward_private.validate_tracking_mode('serial',null,null,1)`,
      );
      expect(missing.message).toMatch(/serial is required/i);

      const wrongQty = await expectRejection(
        client,
        `select steward_private.validate_tracking_mode('serial',null,gen_random_uuid(),2)`,
      );
      expect(wrongQty.message).toMatch(/exactly one unit/i);
    });
  });

  it('refuses a batch or serial on a quantity-tracked item', async () => {
    await withRollback(async (client) => {
      const error = await expectRejection(
        client,
        `select steward_private.validate_tracking_mode('quantity',gen_random_uuid(),null,5)`,
      );
      expect(error.message).toMatch(/neither batch nor serial/i);
    });
  });

  it('accepts a valid combination', async () => {
    await withRollback(async (client) => {
      await client.query(
        `select steward_private.validate_tracking_mode('quantity',null,null,5)`,
      );
      await client.query(
        `select steward_private.validate_tracking_mode('batch',gen_random_uuid(),null,5)`,
      );
      await client.query(
        `select steward_private.validate_tracking_mode('serial',null,gen_random_uuid(),1)`,
      );
      expect(true).toBe(true);
    });
  });
});

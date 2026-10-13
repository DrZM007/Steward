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
  'view_reports',
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'transfer_between_sites',
  'adjust_stock',
  'backdate_movement',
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

async function seedItem(
  client: PoolClient,
  code: string,
  mode: 'quantity' | 'batch' | 'serial' | 'batch_and_serial' = 'quantity',
) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
  );
  const item = await client.query(
    `select public.create_item($1,'Item',null,null,$2,$3) as id`,
    [code, unit.rows[0].id, mode],
  );
  return item.rows[0].id as string;
}

async function seedSite(client: PoolClient, name: string, tz = 'Africa/Johannesburg') {
  const { rows } = await client.query(
    `select public.create_location(null,'site',$1,$2) as id`,
    [name, tz],
  );
  return rows[0].id as string;
}

describe('reason code validation', () => {
  it('accepts a seeded system reason code', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'RC-01');
        const site = await seedSite(client, 'Site RC-01');
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3) as id`,
          [item, site, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('rejects a reason code that is not in the organisation vocabulary', async () => {
    // Spec 8.5 makes the vocabulary a controlled set. Free prose would leave
    // the system_type mapping reporting depends on undefined.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'RC-02');
        const site = await seedSite(client, 'Site RC-02');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','not_a_real_code',null,null,$3)`,
          [item, site, randomUUID()],
        );
        expect(error.message).toMatch(/reason code/i);
      });
    });
  });

  it('rejects an inactive reason code', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await client.query(
        `update public.reason_codes set is_active = false
         where org_id = $1 and code = 'donation'`,
        [orgId],
      );
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'RC-03');
        const site = await seedSite(client, 'Site RC-03');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','donation',null,null,$3)`,
          [item, site, randomUUID()],
        );
        expect(error.message).toMatch(/reason code/i);
      });
    });
  });
});

describe('backdating', () => {
  it('accepts a movement inside the window without the permission', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
      ]);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'BD-01');
        const site = await seedSite(client, 'Site BD-01');
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3,
                                         null, now() - interval '2 hours') as id`,
          [item, site, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
        const flag = await asOwner(client, async () => {
          const { rows: f } = await client.query(
            `select is_backdated from public.stock_movements where id = $1`,
            [rows[0].id],
          );
          return f;
        });
        expect(flag[0].is_backdated).toBe(false);
      });
    });
  });

  it('refuses a movement beyond the window without backdate_movement', async () => {
    // Spec 6.6: "unbounded backdating would let a user place a movement before
    // a completed stocktake to disguise a discrepancy."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
      ]);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'BD-02');
        const site = await seedSite(client, 'Site BD-02');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3,
                                         null, now() - interval '30 days')`,
          [item, site, randomUUID()],
        );
        expect(error.message).toMatch(/backdate_movement/i);
      });
    });
  });

  it('permits and FLAGS a movement beyond the window with the permission', async () => {
    // Spec 6.6: "requires a specific permission and is flagged" — two
    // requirements, not one. Permitting without flagging satisfies half.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'BD-03');
        const site = await seedSite(client, 'Site BD-03');
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3,
                                         null, now() - interval '30 days') as id`,
          [item, site, randomUUID()],
        );
        const flag = await asOwner(client, async () => {
          const { rows: f } = await client.query(
            `select is_backdated from public.stock_movements where id = $1`,
            [rows[0].id],
          );
          return f;
        });
        expect(flag[0].is_backdated).toBe(true);
      });
    });
  });

  it('honours a per-organisation window', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
      ]);
      await client.query(
        `update public.organisations set backdating_window = interval '30 days'
         where id = $1`,
        [orgId],
      );
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'BD-04');
        const site = await seedSite(client, 'Site BD-04');
        // Ten days would be refused under the 72-hour default.
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3,
                                         null, now() - interval '10 days') as id`,
          [item, site, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('rejects a future-dated movement outright', async () => {
    // Not a spec policy question: an action cannot have happened after now.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'BD-05');
        const site = await seedSite(client, 'Site BD-05');
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,5,'receipt','purchase',null,null,$3,
                                         null, now() + interval '3 days')`,
          [item, site, randomUUID()],
        );
        expect(error.message).toMatch(/future/i);
      });
    });
  });
});

describe('expiry on issue', () => {
  it('refuses to issue an expired batch', async () => {
    // Spec 8.1: "Expired batches cannot be issued for use."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'EX-01', 'batch');
        const site = await seedSite(client, 'Site EX-01');
        const batch = await client.query(
          `select public.create_batch($1,'LOT-OLD','2020-01-31',null) as id`,
          [item],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,1,'issue','used',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        expect(error.message).toMatch(/expired/i);
        // The message must name the alternative, per spec 9: the system
        // carries the complexity, and a bare refusal strands a technician
        // holding a box they cannot put anywhere.
        expect(error.message).toMatch(/quarantine|disposal/i);
      });
    });
  });

  it('permits disposal of an expired batch', async () => {
    // Spec 8.1: "but can be moved for quarantine or disposal — expired stock
    // still has to go somewhere and that journey must be recorded."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'EX-02', 'batch');
        const site = await seedSite(client, 'Site EX-02');
        const batch = await client.query(
          `select public.create_batch($1,'LOT-OLD','2020-01-31',null) as id`,
          [item],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.record_movement($1,$2,null,10,'disposal','expired',$3,null,$4) as id`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('permits quarantine transfer of an expired batch', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'EX-03', 'batch');
        const site = await seedSite(client, 'Site EX-03');
        const quarantine = await client.query(
          `select public.create_location($1,'storage','Quarantine',null) as id`,
          [site],
        );
        const batch = await client.query(
          `select public.create_batch($1,'LOT-OLD','2020-01-31',null) as id`,
          [item],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        // Through the transfer state machine since Task 6.
        const t = await client.query(
          `select public.dispatch_transfer($1,$2,$3,10,'transfer',$4,null,$5) as id`,
          [item, site, quarantine.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.receive_transfer($1,10,$2) as id`,
          [t.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('issues a batch that is still in date', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'EX-04', 'batch');
        const site = await seedSite(client, 'Site EX-04');
        const batch = await client.query(
          `select public.create_batch($1,'LOT-NEW','2099-01-31',null) as id`,
          [item],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.record_movement($1,$2,null,4,'issue','used',$3,null,$4) as id`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('evaluates expiry in the site timezone, not the database timezone', async () => {
    // Spec 8.1: "a site in South Africa running against a database in Ireland
    // would find stock issuable or blocked inconsistently around midnight."
    //
    // Africa/Johannesburg is UTC+2, so there is a two-hour window each day in
    // which the local date is already tomorrow while UTC is still today. A
    // batch expiring "yesterday local" must be refused even if UTC still
    // reads yesterday as today.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'EX-05', 'batch');
        const site = await seedSite(client, 'Site EX-05', 'Africa/Johannesburg');
        const { rows: today } = await client.query(
          `select (timezone('Africa/Johannesburg', now()))::date as d`,
        );
        // Expired as of the site's own local yesterday.
        const yesterday = new Date(today[0].d);
        yesterday.setDate(yesterday.getDate() - 1);
        const iso = yesterday.toISOString().slice(0, 10);

        const batch = await client.query(
          `select public.create_batch($1,'LOT-TZ',$2,null) as id`,
          [item, iso],
        );
        await client.query(
          `select public.record_movement($1,null,$2,5,'receipt','purchase',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,1,'issue','used',$3,null,$4)`,
          [item, site, batch.rows[0].id, randomUUID()],
        );
        expect(error.message).toMatch(/expired/i);
      });
    });
  });
});

/** The organisation's system in-transit location, created with it (Task 6 Phase 1). */
async function systemTransit(client: PoolClient, orgId: string) {
  const { rows } = await client.query(
    `select id from public.locations where org_id = $1 and kind = 'in_transit'`,
    [orgId],
  );
  expect(rows).toHaveLength(1);
  return rows[0].id as string;
}

describe('in-transit is reachable only through a transfer', () => {
  it('refuses a receipt into, or an issue out of, an in-transit location', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const transit = await systemTransit(client, orgId);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'IT-01');
        for (const [from, to, type] of [
          [null, transit, 'receipt'],
          [transit, null, 'issue'],
        ] as const) {
          const error = await expectRejection(
            client,
            `select public.record_movement($1,$2,$3,5,$4::public.movement_type,'purchase',null,null,$5)`,
            [item, from, to, type, randomUUID()],
          );
          expect((error as Error & { code?: string }).code).toBe('42501');
          expect(error.message).toMatch(/in-transit/);
        }
      });
    });
  });

  it('cannot route a cross-site move through in-transit without transfer_between_sites', async () => {
    // The escalation reproduced on 2026-10-13 (Task 6 plan §3): stock moved site A -> a
    // home-made in-transit location -> site B by a caller holding only transfer_within_site.
    // Both routes must now be closed: making the waypoint, and using one that exists.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, [
        'manage_locations',
        'manage_item_catalogue',
        'receive_stock',
        'transfer_within_site',
      ]);
      const transit = await systemTransit(client, orgId);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'IT-02');
        const siteA = await seedSite(client, 'Site A IT-02');
        const siteB = await seedSite(client, 'Site B IT-02');
        const deptA = (await client.query(
          `select public.create_location($1,'department','Dept A') as id`, [siteA])).rows[0].id;
        const deptB = (await client.query(
          `select public.create_location($1,'department','Dept B') as id`, [siteB])).rows[0].id;
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item, deptA, randomUUID()],
        );

        // Control: the legitimate cross-site route is refused for want of the key.
        const direct = await expectRejection(
          client,
          `select public.dispatch_transfer($1,$2,$3,10,'transfer',null,null,$4)`,
          [item, deptA, deptB, randomUUID()],
        );
        expect(direct.message).toMatch(/transfer_between_sites/);

        const made = await expectRejection(
          client,
          `select public.create_location(null,'in_transit','Home-made transit')`,
        );
        expect((made as Error & { code?: string }).code).toBe('42501');

        const viaTransit = await expectRejection(
          client,
          `select public.record_movement($1,$2,$3,10,'transfer_out','transfer',null,null,$4)`,
          [item, deptA, transit, randomUUID()],
        );
        // Since Task 6 the transfer-type rule refuses this before the in-transit
        // rule is reached; either way the route is closed.
        expect((viaTransit as Error & { code?: string }).code).toBe('42501');
      });
      const { rows } = await client.query(
        `select coalesce(sum(quantity), 0)::int as held from public.stock_holdings
          where item_id = (select id from public.items where org_id = $1 and code = 'IT-02')
            and location_id <> (select l.id from public.locations l
                                 where l.org_id = $1 and l.name = 'Dept A')`,
        [orgId],
      );
      expect(rows[0].held).toBe(0);
    });
  });
});

describe('transfers', () => {
  it('refuses a transfer written through record_movement, one-sided or not', async () => {
    // Shipped reachable in Task 5 before the transfer state machine existed,
    // so stock could leave a source with no in-transit holding and vanish.
    // Since Task 6 no transfer is written through record_movement at all: the
    // one-sided case is refused by the same rule, before the shape check.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'TR-01');
        const site = await seedSite(client, 'Site TR-01');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item, site, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,5,'transfer_out','transfer',null,null,$3)`,
          [item, site, randomUUID()],
        );
        expect((error as Error & { code?: string }).code).toBe('42501');
        expect(error.message).toMatch(/dispatch_transfer/);
      });
    });
  });

  it('requires transfer_between_sites to move stock across sites', async () => {
    // transfer_between_sites existed in the permission enum and was referenced
    // by zero SQL: both transfer types mapped unconditionally to
    // transfer_within_site, so intra-site rights moved stock between sites.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
        'transfer_within_site',
      ]);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'TR-02');
        const siteA = await seedSite(client, 'Site A TR-02');
        const siteB = await seedSite(client, 'Site B TR-02');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item, siteA, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4)`,
          [item, siteA, siteB, randomUUID()],
        );
        expect((error as Error & { code?: string }).code).toBe('42501');
        expect(error.message).toMatch(/transfer_between_sites/i);
      });
    });
  });

  it('permits a cross-site transfer with transfer_between_sites', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'TR-03');
        const siteA = await seedSite(client, 'Site A TR-03');
        const siteB = await seedSite(client, 'Site B TR-03');
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item, siteA, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4) as id`,
          [item, siteA, siteB, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('permits an intra-site transfer with only transfer_within_site', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
        'transfer_within_site',
      ]);
      await asUser(client, userId, async () => {
        const item = await seedItem(client, 'TR-04');
        const site = await seedSite(client, 'Site TR-04');
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [site],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item, site, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4) as id`,
          [item, site, lab.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

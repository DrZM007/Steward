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

/** The page ceiling the list functions enforce. Asserted, not assumed. */
const MAX_PAGE = 200;
const DEFAULT_PAGE = 50;

/**
 * Fails if the rejection was Postgres saying the function is not there.
 *
 * Both assertions in this file that compare a rejection MESSAGE passed on the
 * first run, before a single list function existed: "...(p_item_id => unknown,
 * p_limit => unknown) does not exist" contains the substring "limit", and two
 * calls to a missing function raise byte-identical errors, so an oracle test
 * comparing them agreed. Each was passing for a reason unrelated to its name.
 *
 * 42883 is undefined_function. Asserting against it is what makes these tests
 * unable to pass until the thing they describe actually exists.
 */
function assertRejectedOnPurpose(error: Error) {
  expect((error as { code?: string }).code).not.toBe('42883');
}

const ALL = [
  'view_reports',
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'adjust_stock',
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

/** Item + site, the minimum needed to move anything. Caller must be asUser. */
async function seedStockContext(client: PoolClient, code: string) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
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

/**
 * Records `count` receipts, one per minute going back from `minutesAgo`.
 *
 * Timestamps stay inside the 72-hour backdating window on purpose, so these
 * fixtures need no backdating permission and the test stays about paging.
 */
async function seedMovements(
  client: PoolClient,
  itemId: string,
  siteId: string,
  count: number,
  minutesAgo = 60,
) {
  for (let i = 0; i < count; i += 1) {
    await client.query(
      `select public.record_movement(
         $1, null, $2, 1, 'receipt', 'purchase', null, null, $3,
         null, now() - make_interval(mins => $4::int)
       )`,
      [itemId, siteId, randomUUID(), minutesAgo - i],
    );
  }
}

/**
 * Walks every page of a keyset list, returning the ids in the order seen.
 *
 * Deliberately follows the cursor the same way a client would, rather than
 * asking the table directly — a paging bug that drops or repeats a row is
 * invisible to any check that reads the table in one go.
 */
async function pageThroughMovements(
  client: PoolClient,
  itemId: string,
  pageSize: number,
): Promise<string[]> {
  const seen: string[] = [];
  let afterId: string | null = null;

  for (;;) {
    const { rows } = await client.query(
      `select id from public.list_stock_movements(
         p_item_id => $1,
         p_after_id => $2,
         p_limit => $3
       )`,
      [itemId, afterId, pageSize],
    );
    if (rows.length === 0) break;
    for (const row of rows) seen.push(row.id as string);
    afterId = rows[rows.length - 1].id;
    if (rows.length < pageSize) break;
  }
  return seen;
}

describe('keyset pagination', () => {
  describe('stock movements, in business-time order', () => {
    it('pages through every row with no gap and no duplicate', async () => {
      // The actual correctness claim. Everything else here is a boundary
      // condition on top of this one.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        let itemId = '';
        let paged: string[] = [];
        await asUser(client, userId, async () => {
          const ctx = await seedStockContext(client, 'PG-01');
          itemId = ctx.itemId;
          await seedMovements(client, itemId, ctx.siteId, 7);
          paged = await pageThroughMovements(client, itemId, 3);
        });

        // Read the expected order as postgres, outside asUser: authenticated
        // can no longer select the ledger directly, which is the point of the
        // change and would otherwise make this comparison impossible to state.
        const { rows: expected } = await client.query(
          `select id from public.stock_movements
           where item_id = $1
           order by occurred_at desc, id desc`,
          [itemId],
        );

        expect(paged).toEqual(expected.map((r) => r.id));
        expect(new Set(paged).size).toBe(paged.length);
        expect(paged).toHaveLength(7);
      });
    });

    it('does not lose or repeat a row when several share an occurred_at', async () => {
      // Without `id` as a tiebreaker the order is not total, so a page
      // boundary landing inside a group of equal timestamps silently drops
      // or repeats whatever the planner happened to return second.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const { itemId, siteId } = await seedStockContext(client, 'PG-02');
          for (let i = 0; i < 6; i += 1) {
            await client.query(
              `select public.record_movement(
                 $1, null, $2, 1, 'receipt', 'purchase', null, null, $3,
                 null, now() - make_interval(mins => 30)
               )`,
              [itemId, siteId, randomUUID()],
            );
          }

          const paged = await pageThroughMovements(client, itemId, 2);

          expect(paged).toHaveLength(6);
          expect(new Set(paged).size).toBe(6);
        });
      });
    });

    it('does not shift page two when a row is inserted after page one', async () => {
      // Keyset's whole advantage over OFFSET, and the reason the spec asks
      // for it by name. A new row arriving mid-walk must not push an unseen
      // row past the cursor.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const { itemId, siteId } = await seedStockContext(client, 'PG-03');
          await seedMovements(client, itemId, siteId, 6);

          const first = await client.query(
            `select id from public.list_stock_movements(
               p_item_id => $1, p_limit => 3
             )`,
            [itemId],
          );
          expect(first.rows).toHaveLength(3);

          // Newest possible row: it sorts to the very front, ahead of the
          // cursor, which is exactly the row an OFFSET pager would duplicate.
          await client.query(
            `select public.record_movement(
               $1, null, $2, 1, 'receipt', 'purchase', null, null, $3, null, now()
             )`,
            [itemId, siteId, randomUUID()],
          );

          const second = await client.query(
            `select id from public.list_stock_movements(
               p_item_id => $1,
               p_after_id => $2,
               p_limit => 3
             )`,
            [itemId, first.rows[2].id],
          );

          const firstIds = first.rows.map((r) => r.id as string);
          const secondIds = second.rows.map((r) => r.id as string);
          expect(secondIds).toHaveLength(3);
          expect(secondIds.some((id) => firstIds.includes(id))).toBe(false);
        });
      });
    });
  });

  describe('stock movements, in ledger order', () => {
    it('pages by seq without gap or duplicate', async () => {
      // seq is insertion order, not business time: a backdated movement takes
      // a high seq and an old occurred_at. Replay and export need the stable
      // total order, so this is a second list rather than a second argument.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const { itemId, siteId } = await seedStockContext(client, 'PG-04');
          await seedMovements(client, itemId, siteId, 5);

          const seen: string[] = [];
          let afterSeq: string | null = null;
          for (;;) {
            const { rows } = await client.query(
              `select id, seq from public.list_stock_movements_by_seq(
                 p_after_seq => $1, p_limit => 2
               )`,
              [afterSeq],
            );
            if (rows.length === 0) break;
            for (const row of rows) seen.push(row.id as string);
            afterSeq = rows[rows.length - 1].seq;
            if (rows.length < 2) break;
          }

          expect(seen).toHaveLength(5);
          expect(new Set(seen).size).toBe(5);
        });
      });
    });
  });

  describe('the page ceiling', () => {
    it('refuses a limit above the ceiling rather than clamping it', async () => {
      // Clamping hides a client bug: the caller believes it received
      // everything and stops paging. Same judgement as refusing the
      // unbounded reconciliation form rather than discouraging it.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const { itemId } = await seedStockContext(client, 'PG-05');
          const error = await expectRejection(
            client,
            `select * from public.list_stock_movements(p_item_id => $1, p_limit => $2)`,
            [itemId, MAX_PAGE + 1],
          );
          assertRejectedOnPurpose(error);
          expect(error.message).toMatch(/limit|page/i);
        });
      });
    });

    it('accepts a limit at the ceiling', async () => {
      // A guard that only ever blocks is an outage. The permitted case gets
      // tested as carefully as the refused one.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const { itemId } = await seedStockContext(client, 'PG-06');
          const { rows } = await client.query(
            `select * from public.list_stock_movements(p_item_id => $1, p_limit => $2)`,
            [itemId, MAX_PAGE],
          );
          expect(rows).toHaveLength(0);
        });
      });
    });

    it('applies the default page size when no limit is given', async () => {
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const { itemId, siteId } = await seedStockContext(client, 'PG-07');
          await seedMovements(client, itemId, siteId, DEFAULT_PAGE + 5, 3000);
          const { rows } = await client.query(
            `select id from public.list_stock_movements(p_item_id => $1)`,
            [itemId],
          );
          expect(rows).toHaveLength(DEFAULT_PAGE);
        });
      });
    });
  });

  describe('scope, and the existence oracle', () => {
    it('answers identically for a foreign item and an item that does not exist', async () => {
      // The trap that caught resolve_reason_code. Raising "not found" for one
      // and returning an empty page for the other is a clean oracle over
      // another tenant's catalogue. The two must be indistinguishable, so the
      // messages are compared rather than each merely being an error.
      await withRollback(async (client) => {
        const victim = await seedWith(client, ALL);
        let foreignItemId = '';
        await asUser(client, victim.userId, async () => {
          const ctx = await seedStockContext(client, 'PG-08-V');
          foreignItemId = ctx.itemId;
        });

        const attacker = await seedWith(client, ALL);
        await asUser(client, attacker.userId, async () => {
          const foreign = await expectRejection(
            client,
            `select * from public.list_stock_movements(p_item_id => $1)`,
            [foreignItemId],
          );
          const absent = await expectRejection(
            client,
            `select * from public.list_stock_movements(p_item_id => $1)`,
            [randomUUID()],
          );
          assertRejectedOnPurpose(foreign);
          assertRejectedOnPurpose(absent);
          expect(foreign.message).toBe(absent.message);
          expect(foreign.message).toMatch(/not found/i);
        });
      });
    });

    it('refuses a caller belonging to no organisation', async () => {
      await withRollback(async (client) => {
        await asUser(client, randomUUID(), async () => {
          const error = await expectRejection(
            client,
            `select * from public.list_stock_movements()`,
          );
          assertRejectedOnPurpose(error);
          expect(error.message).toMatch(/organisation|member/i);
        });
      });
    });
  });

  describe('stock holdings', () => {
    it('pages through holdings with no gap and no duplicate', async () => {
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          const site = await client.query(
            `select public.create_location(null,'site','Site PG-09','Africa/Johannesburg') as id`,
          );
          const siteId = site.rows[0].id as string;
          const unit = await client.query(
            `select public.create_unit_of_measure('U-PG-09','Unit') as id`,
          );

          for (let i = 0; i < 5; i += 1) {
            const item = await client.query(
              `select public.create_item($1,'Item',null,null,$2,'quantity') as id`,
              [`PG-09-${i}`, unit.rows[0].id],
            );
            await client.query(
              `select public.record_movement(
                 $1, null, $2, 1, 'receipt', 'purchase', null, null, $3
               )`,
              [item.rows[0].id, siteId, randomUUID()],
            );
          }

          const seen: string[] = [];
          let afterId: string | null = null;
          for (;;) {
            const { rows } = await client.query(
              `select id from public.list_stock_holdings(
                 p_location_id => $1, p_after_id => $2, p_limit => 2
               )`,
              [siteId, afterId],
            );
            if (rows.length === 0) break;
            for (const row of rows) seen.push(row.id as string);
            afterId = rows[rows.length - 1].id;
            if (rows.length < 2) break;
          }

          expect(seen).toHaveLength(5);
          expect(new Set(seen).size).toBe(5);
        });
      });
    });
  });

  describe('the audit log list', () => {
    it('refuses a caller without export_audit_log', async () => {
      // The RLS policy on audit_log requires this permission, but a security
      // definer function runs as postgres and BYPASSRLS beats FORCE RLS, so
      // the policy never fires on this path. Once the direct grant is gone
      // the check exists only if the function body performs it — and a
      // control that cannot execute looks identical to one that works.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL); // ALL excludes export_audit_log
        await asUser(client, userId, async () => {
          const error = await expectRejection(
            client,
            `select * from public.list_audit_log()`,
          );
          assertRejectedOnPurpose(error);
          expect(error.message).toMatch(/permission|not permitted|export_audit_log/i);
        });
      });
    });

    it('permits a caller holding export_audit_log', async () => {
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, [...ALL, 'export_audit_log']);
        await asUser(client, userId, async () => {
          const { rows } = await client.query(
            `select id from public.list_audit_log(p_limit => 5)`,
          );
          expect(Array.isArray(rows)).toBe(true);
        });
      });
    });
  });

  describe('cross-organisation scope', () => {
    it('refuses a foreign location to list_stock_holdings, indistinguishably from an absent one', async () => {
      await withRollback(async (client) => {
        const victim = await seedWith(client, ALL);
        let foreignSiteId = '';
        await asUser(client, victim.userId, async () => {
          const ctx = await seedStockContext(client, 'PG-10-V');
          foreignSiteId = ctx.siteId;
        });

        const attacker = await seedWith(client, ALL);
        await asUser(client, attacker.userId, async () => {
          const foreign = await expectRejection(
            client,
            `select * from public.list_stock_holdings(p_location_id => $1)`,
            [foreignSiteId],
          );
          const absent = await expectRejection(
            client,
            `select * from public.list_stock_holdings(p_location_id => $1)`,
            [randomUUID()],
          );
          assertRejectedOnPurpose(foreign);
          assertRejectedOnPurpose(absent);
          expect(foreign.message).toBe(absent.message);
          expect(foreign.message).toMatch(/not found/i);
        });
      });
    });

    it('does not leak another organisation via a seq cursor harvested from it', async () => {
      // seq is globally unique across tenants, not per organisation, so a
      // cursor value taken from a victim's movement is meaningful input here
      // in a way a per-org counter would not be. The cursor must position the
      // scan without ever widening it.
      await withRollback(async (client) => {
        const victim = await seedWith(client, ALL);
        let victimMovementIds: string[] = [];
        let victimSeq = '';
        await asUser(client, victim.userId, async () => {
          const ctx = await seedStockContext(client, 'PG-11-V');
          await seedMovements(client, ctx.itemId, ctx.siteId, 3);
        });
        const victimRows = await client.query(
          `select id, seq from public.stock_movements where org_id = $1 order by seq`,
          [victim.orgId],
        );
        victimMovementIds = victimRows.rows.map((r) => r.id as string);
        victimSeq = victimRows.rows[0].seq;

        const attacker = await seedWith(client, ALL);
        await asUser(client, attacker.userId, async () => {
          const ctx = await seedStockContext(client, 'PG-11-A');
          await seedMovements(client, ctx.itemId, ctx.siteId, 2);

          const { rows } = await client.query(
            `select id from public.list_stock_movements_by_seq(
               p_after_seq => $1, p_limit => 100
             )`,
            [victimSeq],
          );
          const returned = rows.map((r) => r.id as string);
          expect(returned.some((id) => victimMovementIds.includes(id))).toBe(false);
          expect(returned).toHaveLength(2);
        });
      });
    });

    it('shows list_audit_log only the caller organisation rows', async () => {
      // list_audit_log takes no entity identifier, so its cross-scope risk is
      // not a foreign argument but a missing predicate: the function runs as
      // postgres and BYPASSRLS, so nothing outside its own body limits what it
      // returns.
      await withRollback(async (client) => {
        const victim = await seedWith(client, ALL);
        await asUser(client, victim.userId, async () => {
          await seedStockContext(client, 'PG-12-V');
        });
        const victimAudit = await client.query(
          `select id from public.audit_log where org_id = $1`,
          [victim.orgId],
        );
        const victimAuditIds = victimAudit.rows.map((r) => r.id as string);
        expect(victimAuditIds.length).toBeGreaterThan(0);

        const attacker = await seedWith(client, [...ALL, 'export_audit_log']);
        await asUser(client, attacker.userId, async () => {
          await seedStockContext(client, 'PG-12-A');
          const { rows } = await client.query(
            `select id from public.list_audit_log(p_limit => $1)`,
            [MAX_PAGE],
          );
          const returned = rows.map((r) => r.id as string);
          expect(returned.some((id) => victimAuditIds.includes(id))).toBe(false);
        });
      });
    });
  });

  describe('the direct-read door', () => {
    it('refuses authenticated a direct select on the growth tables', async () => {
      // Pagination is only a control if it is the only way in. Asked of the
      // database rather than assumed, because a grant and a policy look
      // identical in a migration file.
      await withRollback(async (client) => {
        const { userId } = await seedWith(client, ALL);
        await asUser(client, userId, async () => {
          for (const table of ['stock_movements', 'stock_holdings', 'audit_log']) {
            const error = await expectRejection(
              client,
              `select id from public.${table} limit 1`,
            );
            expect(error.message).toMatch(/permission denied/i);
          }
        });
      });
    });
  });
});

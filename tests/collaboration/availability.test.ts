/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Collaboration stage, Part A: the availability directory
 * (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 3; design
 * section 7.3).
 *
 * "Enough to know who to ask; not enough to inventory another department's
 * holdings": one row per department with a band, never a quantity, batch or
 * expiry. Two bands until reorder points exist (Q2). Private places and
 * excluded categories stay out of it entirely; expired stock and stock in
 * transit are not available, so they do not count.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, expectRejection } from '../helpers/db';
import {
  codeOf,
  newOrg,
  addMember,
  seedItem,
  seedBatch,
  seedTwoSites,
  receive,
} from '../helpers/collaboration';

afterAll(async () => {
  await pool.end();
});

type Row = { location_id: string; location_name: string; band: string };

async function availability(client: PoolClient, itemId: string, after: string | null = null, limit = 200) {
  const { rows } = await client.query(`select * from public.list_item_availability($1,$2,$3)`, [
    itemId,
    after,
    limit,
  ]);
  return rows as Row[];
}

const bands = (rows: Row[]) =>
  Object.fromEntries(rows.map((r) => [r.location_name, r.band])) as Record<string, string>;

describe('the availability directory', () => {
  it('shows a holder of the key which departments hold the item, in bands only', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        const p = await seedTwoSites(client, 'AV1');
        const item = await seedItem(client, 'AV1');
        await receive(client, item, p.lab, 5);
        const rows = await availability(client, item);
        expect(bands(rows)).toEqual({ Lab: 'in_stock', Pharmacy: 'none', Clinic: 'none', Ward: 'none' });
        // Nothing but the band leaves the function: no quantity, batch or expiry.
        expect(Object.keys(rows[0]).sort()).toEqual(['band', 'location_id', 'location_name']);
      });
    });
  });

  it('counts stock held beneath a department for the department', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        const p = await seedTwoSites(client, 'AV2');
        const item = await seedItem(client, 'AV2');
        await receive(client, item, p.fridge, 3);
        const rows = await availability(client, item);
        expect(bands(rows).Pharmacy).toBe('in_stock');
        // The fridge is storage, not a department: it is counted, never listed.
        expect(rows.map((r) => r.location_id)).not.toContain(p.fridge);
      });
    });
  });

  it('does not count expired batches', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        const p = await seedTwoSites(client, 'AV3');
        const item = await seedItem(client, 'AV3', 'batch');
        const old = await seedBatch(client, item, 'OLD', '2020-01-01');
        const good = await seedBatch(client, item, 'GOOD', '2099-01-01');
        await receive(client, item, p.lab, 4, old);
        await receive(client, item, p.clinic, 2, good);
        const b = bands(await availability(client, item));
        expect(b.Lab).toBe('none');
        expect(b.Clinic).toBe('in_stock');
      });
    });
  });

  it('does not count stock in transit', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        const p = await seedTwoSites(client, 'AV4');
        const item = await seedItem(client, 'AV4');
        await receive(client, item, p.lab, 5);
        await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4,null)`,
          [item, p.lab, p.pharmacy, randomUUID()],
        );
        const b = bands(await availability(client, item));
        expect(b.Lab).toBe('none');
        expect(b.Pharmacy).toBe('none');
      });
    });
  });

  it('leaves out private and deactivated departments, and stock in a private place', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      let p = { lab: '', pharmacy: '', fridge: '', clinic: '', ward: '', s1: '', s2: '' };
      let item = '';
      await asUser(client, userId, async () => {
        p = await seedTwoSites(client, 'AV5');
        item = await seedItem(client, 'AV5');
        await receive(client, item, p.fridge, 3);
        await receive(client, item, p.clinic, 3);
      });
      // As the owner: there is no client function for either flag yet.
      await client.query(`update public.locations set is_private = true where id in ($1,$2)`, [
        p.clinic,
        p.fridge,
      ]);
      await client.query(`update public.locations set is_active = false where id = $1`, [p.lab]);
      await asUser(client, userId, async () => {
        const b = bands(await availability(client, item));
        expect(b).toEqual({ Pharmacy: 'none', Ward: 'none' });
      });
    });
  });

  it('answers an item in an excluded category exactly as an unknown one', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        await seedTwoSites(client, 'AV6');
        const { rows } = await client.query(
          `select public.create_item_category('Controlled', true) as id`,
        );
        const hidden = await seedItem(client, 'AV6', 'quantity', { categoryId: rows[0].id });
        const excluded = await expectRejection(
          client,
          `select * from public.list_item_availability($1,null,50)`,
          [hidden],
        );
        const absent = await expectRejection(
          client,
          `select * from public.list_item_availability($1,null,50)`,
          [randomUUID()],
        );
        expect(codeOf(excluded)).not.toBe('42883');
        expect(codeOf(excluded)).toBe('42704');
        expect(excluded.message).toBe(absent.message);
      });
    });
  });

  it("shows a site-scoped holder only that site's departments", async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await newOrg(client);
      let p = { lab: '', pharmacy: '', fridge: '', clinic: '', ward: '', s1: '', s2: '' };
      let item = '';
      await asUser(client, userId, async () => {
        p = await seedTwoSites(client, 'AV7');
        item = await seedItem(client, 'AV7');
        await receive(client, item, p.ward, 1);
      });
      const scoped = await addMember(client, orgId, ['view_cross_department_availability'], p.s1);
      await asUser(client, scoped, async () => {
        expect(Object.keys(bands(await availability(client, item))).sort()).toEqual([
          'Clinic',
          'Lab',
          'Pharmacy',
        ]);
      });
    });
  });

  it('shows a caller without the key nothing, and refuses them nothing', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await newOrg(client);
      let item = '';
      let lab = '';
      await asUser(client, userId, async () => {
        const p = await seedTwoSites(client, 'AV8');
        item = await seedItem(client, 'AV8');
        lab = p.lab;
        await receive(client, item, p.lab, 1);
      });
      const handler = await addMember(client, orgId, ['issue_stock'], lab);
      await asUser(client, handler, async () => {
        expect(await availability(client, item)).toEqual([]);
      });
    });
  });

  it("refuses another organisation's item or cursor exactly as absent ones", async () => {
    await withRollback(async (client) => {
      const victim = await newOrg(client);
      let theirItem = '';
      let theirDept = '';
      await asUser(client, victim.userId, async () => {
        const p = await seedTwoSites(client, 'AV9V');
        theirItem = await seedItem(client, 'AV9V');
        theirDept = p.lab;
      });
      const attacker = await newOrg(client);
      await asUser(client, attacker.userId, async () => {
        await seedTwoSites(client, 'AV9A');
        const mine = await seedItem(client, 'AV9A');
        const foreignItem = await expectRejection(
          client, `select * from public.list_item_availability($1,null,50)`, [theirItem]);
        const absentItem = await expectRejection(
          client, `select * from public.list_item_availability($1,null,50)`, [randomUUID()]);
        expect(codeOf(foreignItem)).toBe('42704');
        expect(foreignItem.message).toBe(absentItem.message);

        const foreignCursor = await expectRejection(
          client, `select * from public.list_item_availability($1,$2,50)`, [mine, theirDept]);
        const absentCursor = await expectRejection(
          client, `select * from public.list_item_availability($1,$2,50)`, [mine, randomUUID()]);
        expect(codeOf(foreignCursor)).toBe('42704');
        expect(foreignCursor.message).toBe(absentCursor.message);
      });
    });
  });

  it('pages through departments by keyset, and refuses a page above 200', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        await seedTwoSites(client, 'AV10');
        const item = await seedItem(client, 'AV10');
        const all = await availability(client, item);
        expect(all).toHaveLength(4);
        const first = await availability(client, item, null, 2);
        const rest = await availability(client, item, first[1].location_id, 2);
        expect([...first, ...rest].map((r) => r.location_id)).toEqual(all.map((r) => r.location_id));

        const tooMany = await expectRejection(
          client, `select * from public.list_item_availability($1,null,201)`, [item]);
        expect(codeOf(tooMany)).toBe('22023');
      });
    });
  });

  it('keeps visible_locations_for_key away from every client role', async () => {
    // The helper answers for the caller's own grants, but it is reached only
    // from functions that have already derived the organisation; nothing is
    // gained by letting a client call it, so none may.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname = 'visible_locations_for_key'`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({ authed: false, anon: false });
    });
  });
});

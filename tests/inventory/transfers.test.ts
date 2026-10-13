/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Task 6: transfers (docs/superpowers/plans/2026-10-13-task-6-transfers.md).
 *
 * Spec 6.7: a transfer is a state machine, dispatched then received. Stock
 * leaves the source at once into the organisation's system in-transit location
 * and lands at the destination only on confirmation. A shortfall needs a reason
 * and stays in transit; receiving more than was dispatched is refused outright.
 *
 * In-transit stock is POOLED: one holding per item, batch and serial at the
 * in-transit location, shared by every open transfer. What belongs to which
 * transfer lives on the transfer row, so the tests that move stock assert the
 * invariant tying the two together after their last step.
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
];

type Code = { code?: string };
const codeOf = (e: Error) => (e as Error & Code).code;

async function seedWith(client: PoolClient, permissions: string[]) {
  const orgId = randomUUID();
  const userId = await addMember(client, orgId, permissions, null, true);
  return { orgId, userId };
}

/** A member of `orgId` holding `permissions`, organisation-wide or scoped to one location. */
async function addMember(
  client: PoolClient,
  orgId: string,
  permissions: string[],
  scopeLocationId: string | null,
  createOrg = false,
) {
  if (createOrg) {
    await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  }
  const userId = randomUUID();
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions)
     values ($1,$2,$3::public.permission_key[]) returning id`,
    [orgId, `Role ${userId.slice(0, 8)}`, permissions],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
     values ($1,$2,$3,$4)`,
    [orgId, userId, rows[0].id, scopeLocationId],
  );
  return userId;
}

async function seedItem(
  client: PoolClient,
  code: string,
  mode: 'quantity' | 'batch' | 'serial' | 'batch_and_serial' = 'quantity',
) {
  const unit = await client.query(`select public.create_unit_of_measure($1,'Unit') as id`, [
    `U-${code}`,
  ]);
  const item = await client.query(
    `select public.create_item($1,'Item',null,null,$2,$3) as id`,
    [code, unit.rows[0].id, mode],
  );
  return item.rows[0].id as string;
}

async function seedLocation(client: PoolClient, parent: string | null, name: string) {
  const { rows } = parent
    ? await client.query(`select public.create_location($1,'department',$2) as id`, [parent, name])
    : await client.query(
        `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
        [name],
      );
  return rows[0].id as string;
}

async function transitOf(client: PoolClient, orgId: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select id from public.locations where org_id = $1 and kind = 'in_transit'`,
      [orgId],
    );
    expect(rows).toHaveLength(1);
    return rows[0].id as string;
  });
}

/** Quantity held at a location, read as the owner: a fact about data, not access. */
async function held(client: PoolClient, locationId: string, itemId: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select coalesce(sum(quantity), 0)::float8 as q from public.stock_holdings
        where location_id = $1 and item_id = $2`,
      [locationId, itemId],
    );
    return Number(rows[0].q);
  });
}

async function transferRow(client: PoolClient, id: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(`select * from public.transfers where id = $1`, [id]);
    return rows[0];
  });
}

/**
 * A transfer row inserted directly as the owner, for testing the table's own
 * guards and the list functions before any write function is involved. The
 * dispatch_movement_id must reference a real movement; a receipt serves, since
 * these tests are about the transfer row, not its legs.
 */
async function ownerTransfer(
  client: PoolClient,
  orgId: string,
  userId: string,
  code: string,
  fields: Record<string, unknown> = {},
) {
  let ids = { item: '', from: '', to: '', movement: '' };
  await asUser(client, userId, async () => {
    const item = await seedItem(client, code);
    const site = await seedLocation(client, null, `Site ${code}`);
    const dept = await seedLocation(client, site, `Dept ${code}`);
    const m = await client.query(
      `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
      [item, site, randomUUID()],
    );
    ids = { item, from: site, to: dept, movement: m.rows[0].id };
  });
  const row = {
    org_id: orgId,
    item_id: ids.item,
    from_location_id: ids.from,
    to_location_id: ids.to,
    quantity: 10,
    reason_code: 'transfer',
    dispatch_movement_id: ids.movement,
    client_generated_id: randomUUID(),
    ...fields,
  };
  const cols = Object.keys(row);
  const { rows } = await client.query(
    `insert into public.transfers (${cols.join(',')})
     values (${cols.map((_, i) => `$${i + 1}`).join(',')}) returning id`,
    Object.values(row),
  );
  return { id: rows[0].id as string, ...ids };
}

describe('transfer records', () => {
  it('accepts a consistent transfer row', async () => {
    // The permitted twin of every refusal below: a guard that only blocks is an outage.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const t = await ownerTransfer(client, orgId, userId, 'TR-R1');
      expect((await transferRow(client, t.id)).status).toBe('dispatched');
    });
  });

  it('refuses a status that contradicts the quantities', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const t = await ownerTransfer(client, orgId, userId, 'TR-R2');
      // As the owner, past every function: only the CHECK can stop this.
      const error = await expectRejection(
        client,
        `update public.transfers set status = 'received', closed_at = now() where id = $1`,
        [t.id],
      );
      expect(codeOf(error)).toBe('23514');
      expect(error.message).toMatch(/transfers_status_matches_quantities/);
    });
  });

  it('refuses accounting for more than was dispatched', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const t = await ownerTransfer(client, orgId, userId, 'TR-R3');
      const error = await expectRejection(
        client,
        `update public.transfers
            set quantity_received = 8, quantity_written_off = 4, status = 'closed', closed_at = now()
          where id = $1`,
        [t.id],
      );
      expect(codeOf(error)).toBe('23514');
    });
  });

  it('keeps discrepancy records append-only, against TRUNCATE too', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const t = await ownerTransfer(client, orgId, userId, 'TR-R4', {
        quantity_received: 6,
        status: 'part_received',
      });
      const { rows } = await client.query(
        `insert into public.transfer_discrepancies
           (org_id, transfer_id, quantity_outstanding, reason, receipt_movement_id)
         values ($1,$2,4,'Box missing',$3) returning id`,
        [orgId, t.id, t.movement],
      );
      for (const sql of [
        `update public.transfer_discrepancies set reason = 'edited' where id = '${rows[0].id}'`,
        `delete from public.transfer_discrepancies where id = '${rows[0].id}'`,
        `truncate public.transfer_discrepancies`,
      ]) {
        const error = await expectRejection(client, sql);
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/append-only/);
      }
    });
  });
});

describe('listing transfers', () => {
  it('refuses a page limit above the ceiling, and accepts one at it', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const error = await expectRejection(
          client,
          `select * from public.list_transfers(null, false, null, 201)`,
        );
        expect(codeOf(error)).toBe('22023');
        await client.query(`select * from public.list_transfers(null, false, null, 200)`);
      });
    });
  });

  it('shows list_transfers only the caller organisation transfers', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      const mine = await ownerTransfer(client, a.orgId, a.userId, 'TR-L1');
      const theirs = await ownerTransfer(client, b.orgId, b.userId, 'TR-L2');
      await asUser(client, a.userId, async () => {
        const { rows } = await client.query(`select id from public.list_transfers()`);
        const ids = rows.map((r) => r.id);
        expect(ids).toContain(mine.id); // positive control
        expect(ids).not.toContain(theirs.id);
      });
    });
  });

  it('refuses a cursor from another organisation exactly as it refuses an absent one', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      const theirs = await ownerTransfer(client, b.orgId, b.userId, 'TR-L3');
      await asUser(client, a.userId, async () => {
        const foreign = await expectRejection(
          client,
          `select * from public.list_transfers(null, false, $1)`,
          [theirs.id],
        );
        const absent = await expectRejection(
          client,
          `select * from public.list_transfers(null, false, $1)`,
          [randomUUID()],
        );
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
    });
  });

  it('surfaces an open transfer past the ageing threshold, and not one within it', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const old = await ownerTransfer(client, orgId, userId, 'TR-L4', {
        dispatched_at: new Date(Date.now() - 8 * 86400_000),
      });
      const recent = await ownerTransfer(client, orgId, userId, 'TR-L5', {
        dispatched_at: new Date(Date.now() - 1 * 86400_000),
      });
      const oldButClosed = await ownerTransfer(client, orgId, userId, 'TR-L6', {
        dispatched_at: new Date(Date.now() - 30 * 86400_000),
        quantity_received: 10,
        status: 'received',
        closed_at: new Date(),
      });
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select id from public.list_transfers(null, true)`,
        );
        const ids = rows.map((r) => r.id);
        expect(ids).toEqual([old.id]);
        expect(ids).not.toContain(recent.id);
        expect(ids).not.toContain(oldButClosed.id);
      });
    });
  });

  it('refuses another organisation transfer to list_transfer_discrepancies, indistinguishably from an absent one', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      const theirs = await ownerTransfer(client, b.orgId, b.userId, 'TR-L7');
      await asUser(client, a.userId, async () => {
        const foreign = await expectRejection(
          client,
          `select * from public.list_transfer_discrepancies($1)`,
          [theirs.id],
        );
        const absent = await expectRejection(
          client,
          `select * from public.list_transfer_discrepancies($1)`,
          [randomUUID()],
        );
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
    });
  });
});

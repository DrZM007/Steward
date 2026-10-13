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

// ---------------------------------------------------------------------------
// The transfer functions (Task 6 Phase 3).
// ---------------------------------------------------------------------------

/** Item and two departments under one site (or two sites), with stock received at A. */
async function stocked(
  client: PoolClient,
  code: string,
  quantity: number,
  opts: { crossSite?: boolean; mode?: 'quantity' | 'batch' | 'serial'; batchExpiry?: string } = {},
) {
  const item = await seedItem(client, code, opts.mode ?? 'quantity');
  const siteA = await seedLocation(client, null, `Site A ${code}`);
  const siteB = opts.crossSite ? await seedLocation(client, null, `Site B ${code}`) : siteA;
  const deptA = await seedLocation(client, siteA, `Dept A ${code}`);
  const deptB = await seedLocation(client, siteB, `Dept B ${code}`);
  let batch: string | null = null;
  let serial: string | null = null;
  if (opts.mode === 'batch') {
    const b = await client.query(`select public.create_batch($1,$2,$3,null) as id`, [
      item,
      `LOT-${code}`,
      opts.batchExpiry ?? '2099-12-31',
    ]);
    batch = b.rows[0].id;
  }
  if (opts.mode === 'serial') {
    const s = await client.query(`select public.create_serial($1,$2,null) as id`, [
      item,
      `SN-${code}`,
    ]);
    serial = s.rows[0].id;
  }
  await client.query(
    `select public.record_movement($1,null,$2,$3,'receipt','purchase',$4,$5,$6)`,
    [item, deptA, quantity, batch, serial, randomUUID()],
  );
  return { item, siteA, siteB, deptA, deptB, batch, serial };
}

async function dispatch(
  client: PoolClient,
  s: { item: string; deptA: string; deptB: string; batch?: string | null; serial?: string | null },
  quantity: number,
  key = randomUUID(),
) {
  const { rows } = await client.query(
    `select public.dispatch_transfer($1,$2,$3,$4,'transfer',$5,$6,$7) as id`,
    [s.item, s.deptA, s.deptB, quantity, s.batch ?? null, s.serial ?? null, key],
  );
  return rows[0].id as string;
}

/** The pooled in-transit holding equals what is outstanding on open transfers. */
async function expectPoolInvariant(client: PoolClient, orgId: string, itemId: string) {
  const transit = await transitOf(client, orgId);
  const outstanding = await asOwner(client, async () => {
    const { rows } = await client.query(
      `select coalesce(sum(quantity - quantity_received - quantity_returned
                           - quantity_written_off), 0)::float8 as q
         from public.transfers
        where org_id = $1 and item_id = $2 and status in ('dispatched','part_received')`,
      [orgId, itemId],
    );
    return Number(rows[0].q);
  });
  expect(await held(client, transit, itemId)).toBe(outstanding);
}

describe('record_movement no longer writes transfers', () => {
  it('refuses a direct two-sided transfer and names the transfer functions', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-00', 10);
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,$3,5,'transfer_out','transfer',null,null,$4)`,
          [s.item, s.deptA, s.deptB, randomUUID()],
        );
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/dispatch_transfer/);
      });
    });
  });
});

describe('dispatch', () => {
  it('moves stock out of the source into transit at once, under a dispatched transfer', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-01', 10);
        const id = await dispatch(client, s, 4);
        const t = await transferRow(client, id);
        expect(t.status).toBe('dispatched');
        expect(Number(t.quantity)).toBe(4);
        expect(await held(client, s.deptA, s.item)).toBe(6);
        expect(await held(client, s.deptB, s.item)).toBe(0);
        expect(await held(client, await transitOf(client, orgId), s.item)).toBe(4);
        // The leg carries the transfer id, the use operation_id was built for.
        const leg = await asOwner(client, async () =>
          (await client.query(
            `select movement_type, operation_id, operation_fingerprint
               from public.stock_movements where id = $1`, [t.dispatch_movement_id])).rows[0]);
        expect(leg.movement_type).toBe('transfer_out');
        expect(leg.operation_id).toBe(id);
        expect(leg.operation_fingerprint).toBe('transfer');
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('lets a department-scoped dispatcher send stock from their department', async () => {
    // G3 in the plan: checked at the in-transit location, a scoped user could
    // never dispatch, because transit is outside every department's scope.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let s = {} as Awaited<ReturnType<typeof stocked>>;
      await asUser(client, userId, async () => {
        s = await stocked(client, 'TF-02', 10);
      });
      const scoped = await addMember(client, orgId, ['transfer_within_site'], s.deptA);
      await asUser(client, scoped, async () => {
        const id = await dispatch(client, s, 3);
        expect((await transferRow(client, id)).status).toBe('dispatched');
      });
    });
  });

  it('needs transfer_between_sites at the source for a cross-site transfer', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let s = {} as Awaited<ReturnType<typeof stocked>>;
      await asUser(client, userId, async () => {
        s = await stocked(client, 'TF-03', 10, { crossSite: true });
      });
      const within = await addMember(client, orgId, ['transfer_within_site'], null);
      await asUser(client, within, async () => {
        const error = await expectRejection(
          client,
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4)`,
          [s.item, s.deptA, s.deptB, randomUUID()],
        );
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/transfer_between_sites/);
      });
      // The permitted twin: a caller holding ONLY the cross-site key may send.
      const between = await addMember(client, orgId, ['transfer_between_sites'], null);
      await asUser(client, between, async () => {
        const id = await dispatch(client, s, 5);
        expect((await transferRow(client, id)).status).toBe('dispatched');
      });
    });
  });

  it('refuses the in-transit location as an endpoint, and a transfer to the same place', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      const transit = await transitOf(client, orgId);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-04', 10);
        const toTransit = await expectRejection(
          client,
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4)`,
          [s.item, s.deptA, transit, randomUUID()],
        );
        expect(codeOf(toTransit)).toBe('42704');
        const same = await expectRejection(
          client,
          `select public.dispatch_transfer($1,$2,$2,5,'transfer',null,null,$3)`,
          [s.item, s.deptA, randomUUID()],
        );
        expect(codeOf(same)).toBe('22023');
      });
    });
  });
});

describe('receipt', () => {
  it('closes the transfer on a full receipt and lands the stock at the destination', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-10', 10);
        const id = await dispatch(client, s, 10);
        await client.query(`select public.receive_transfer($1,10,$2)`, [id, randomUUID()]);
        const t = await transferRow(client, id);
        expect(t.status).toBe('received');
        expect(t.closed_at).not.toBeNull();
        expect(await held(client, s.deptB, s.item)).toBe(10);
        expect(await held(client, await transitOf(client, orgId), s.item)).toBe(0);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('needs a reason for a shortfall, records it, and leaves the remainder in transit', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-11', 50);
        const id = await dispatch(client, s, 50);
        const noReason = await expectRejection(
          client,
          `select public.receive_transfer($1,48,$2)`,
          [id, randomUUID()],
        );
        expect(codeOf(noReason)).toBe('22023');
        expect(noReason.message).toMatch(/shortfall reason/);

        await client.query(`select public.receive_transfer($1,48,$2,'Two units missing')`, [
          id,
          randomUUID(),
        ]);
        const t = await transferRow(client, id);
        expect(t.status).toBe('part_received');
        expect(await held(client, s.deptB, s.item)).toBe(48);
        expect(await held(client, await transitOf(client, orgId), s.item)).toBe(2);
        const d = await client.query(
          `select quantity_outstanding::float8 as q, reason from public.list_transfer_discrepancies($1)`,
          [id],
        );
        expect(d.rows).toEqual([{ q: 2, reason: 'Two units missing' }]);
        await expectPoolInvariant(client, orgId, s.item);

        // The missing two turn up: a later receipt closes it.
        await client.query(`select public.receive_transfer($1,2,$2)`, [id, randomUUID()]);
        expect((await transferRow(client, id)).status).toBe('received');
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('refuses to receive more than is outstanding, and changes nothing', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-12', 10);
        const id = await dispatch(client, s, 5);
        const error = await expectRejection(
          client,
          `select public.receive_transfer($1,6,$2)`,
          [id, randomUUID()],
        );
        expect(codeOf(error)).toBe('22023');
        expect(error.message).toMatch(/outstanding/);
        const t = await transferRow(client, id);
        expect(t.status).toBe('dispatched');
        expect(Number(t.quantity_received)).toBe(0);
        expect(await held(client, s.deptB, s.item)).toBe(0);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('needs the key at the destination: rights at the source alone are refused', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let s = {} as Awaited<ReturnType<typeof stocked>>;
      let id = '';
      await asUser(client, userId, async () => {
        s = await stocked(client, 'TF-13', 10);
        id = await dispatch(client, s, 10);
      });
      const sourceOnly = await addMember(client, orgId, ['transfer_within_site'], s.deptA);
      await asUser(client, sourceOnly, async () => {
        const error = await expectRejection(
          client,
          `select public.receive_transfer($1,10,$2)`,
          [id, randomUUID()],
        );
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/destination/);
      });
      // The permitted twin: rights scoped to the destination are enough.
      const destOnly = await addMember(client, orgId, ['transfer_within_site'], s.deptB);
      await asUser(client, destOnly, async () => {
        await client.query(`select public.receive_transfer($1,10,$2)`, [id, randomUUID()]);
      });
      expect((await transferRow(client, id)).status).toBe('received');
    });
  });
});

describe('cancellation and write-off', () => {
  it('returns everything to the source before receipt, as a recorded leg', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-20', 10);
        const id = await dispatch(client, s, 10);
        await client.query(`select public.cancel_transfer($1,'Sent in error',$2)`, [
          id,
          randomUUID(),
        ]);
        const t = await transferRow(client, id);
        expect(t.status).toBe('cancelled');
        expect(await held(client, s.deptA, s.item)).toBe(10);
        // Recorded, not erased: both legs remain in the ledger.
        const legs = await asOwner(client, async () =>
          (await client.query(
            `select movement_type from public.stock_movements
              where operation_id = $1 order by seq`, [id])).rows.map((r) => r.movement_type));
        expect(legs).toEqual(['transfer_out', 'transfer_in']);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('returns only the remainder after a part receipt, and closes the transfer', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-21', 10);
        const id = await dispatch(client, s, 10);
        await client.query(`select public.receive_transfer($1,7,$2,'Three still at source')`, [
          id,
          randomUUID(),
        ]);
        await client.query(`select public.cancel_transfer($1,'Found at source',$2)`, [
          id,
          randomUUID(),
        ]);
        const t = await transferRow(client, id);
        expect(t.status).toBe('closed');
        expect(Number(t.quantity_returned)).toBe(3);
        expect(await held(client, s.deptA, s.item)).toBe(3);
        expect(await held(client, s.deptB, s.item)).toBe(7);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('writes off what is lost, needing adjust_stock and a discarded-type reason', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      let s = {} as Awaited<ReturnType<typeof stocked>>;
      let id = '';
      await asUser(client, userId, async () => {
        s = await stocked(client, 'TF-22', 10);
        id = await dispatch(client, s, 10);
      });
      const noAdjust = await addMember(client, orgId, ['transfer_within_site'], null);
      await asUser(client, noAdjust, async () => {
        const error = await expectRejection(
          client,
          `select public.write_off_transfer($1,'discarded',$2)`,
          [id, randomUUID()],
        );
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/adjust_stock/);
      });
      await asUser(client, userId, async () => {
        const wrongType = await expectRejection(
          client,
          `select public.write_off_transfer($1,'transfer',$2)`,
          [id, randomUUID()],
        );
        expect(codeOf(wrongType)).toBe('22023');
        await client.query(`select public.write_off_transfer($1,'discarded',$2)`, [
          id,
          randomUUID(),
        ]);
        const t = await transferRow(client, id);
        expect(t.status).toBe('closed');
        expect(Number(t.quantity_written_off)).toBe(10);
        expect(await held(client, await transitOf(client, orgId), s.item)).toBe(0);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('can write off an expired batch lost in transit', async () => {
    // Expired stock may be moved for quarantine (spec 8.1), so it can be in
    // transit, and recording its loss must not be blocked by the expiry rule.
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-23', 10, { mode: 'batch', batchExpiry: '2020-01-31' });
        const id = await dispatch(client, s, 10);
        await client.query(`select public.write_off_transfer($1,'discarded',$2)`, [
          id,
          randomUUID(),
        ]);
        expect((await transferRow(client, id)).status).toBe('closed');
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('refuses to reverse a transfer leg, pointing to cancellation', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-24', 10);
        const id = await dispatch(client, s, 10);
        const leg = (await client.query(`select dispatch_movement_id from public.list_transfers()
                                          where id = $1`, [id])).rows[0].dispatch_movement_id;
        const error = await expectRejection(client, `select public.reverse_movement($1)`, [leg]);
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/cancel/);
      });
    });
  });
});

describe('replay and identity', () => {
  it('makes every transfer write harmless to replay', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-30', 20);
        const dKey = randomUUID();
        const first = await dispatch(client, s, 10, dKey);
        const again = await dispatch(client, s, 10, dKey);
        expect(again).toBe(first);

        const rKey = randomUUID();
        const r1 = await client.query(`select public.receive_transfer($1,4,$2,'rest to follow') as id`, [first, rKey]);
        const r2 = await client.query(`select public.receive_transfer($1,4,$2,'rest to follow') as id`, [first, rKey]);
        expect(r2.rows[0].id).toBe(r1.rows[0].id);

        const second = await dispatch(client, s, 10);
        const cKey = randomUUID();
        const c1 = await client.query(`select public.cancel_transfer($1,'no longer needed',$2) as id`, [second, cKey]);
        const c2 = await client.query(`select public.cancel_transfer($1,'no longer needed',$2) as id`, [second, cKey]);
        expect(c2.rows[0].id).toBe(c1.rows[0].id);

        const wKey = randomUUID();
        const w1 = await client.query(`select public.write_off_transfer($1,'discarded',$2) as id`, [first, wKey]);
        const w2 = await client.query(`select public.write_off_transfer($1,'discarded',$2) as id`, [first, wKey]);
        expect(w2.rows[0].id).toBe(w1.rows[0].id);

        const counts = await asOwner(client, async () => (await client.query(
          `select (select count(*)::int from public.transfers where org_id = $1) as transfers,
                  (select count(*)::int from public.stock_movements
                    where org_id = $1 and operation_id is not null) as legs`, [orgId])).rows[0]);
        // two dispatches, one receipt, one cancellation, one write-off
        expect(counts).toEqual({ transfers: 2, legs: 5 });
        expect(await held(client, s.deptB, s.item)).toBe(4);
        expect(await held(client, s.deptA, s.item)).toBe(10);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('refuses a key already used by a different operation', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-31', 10);
        const id = await dispatch(client, s, 10);
        const key = randomUUID();
        await client.query(`select public.receive_transfer($1,5,$2,'half now')`, [id, key]);
        const error = await expectRejection(
          client,
          `select public.cancel_transfer($1,'reused key',$2)`,
          [id, key],
        );
        expect(codeOf(error)).toBe('22023');
        expect(error.message).toMatch(/different operation/);
      });
    });
  });

  it('refuses a FEFO idempotency key equal to a transfer id', async () => {
    // Transfer legs carry the transfer id as operation_id. Without the marker
    // fingerprint, FEFO would treat a matching key as its own replay group.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-32', 10, { mode: 'batch' });
        const id = await dispatch(client, s, 4);
        const error = await expectRejection(
          client,
          `select * from public.issue_stock_fefo($1,$2,1,'used',$3)`,
          [s.item, s.deptA, id],
        );
        expect(codeOf(error)).toBe('22023');
        expect(error.message).toMatch(/reused/);
      });
    });
  });

  it('moves a serial held, then in transit, then held, in exactly one place throughout', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-33', 1, { mode: 'serial' });
        const state = async () => asOwner(client, async () => (await client.query(
          `select s.state, (select count(*)::int from public.stock_holdings h where h.serial_id = s.id) as places
             from public.serials s where s.id = $1`, [s.serial])).rows[0]);
        expect(await state()).toEqual({ state: 'held', places: 1 });
        const id = await dispatch(client, s, 1);
        expect(await state()).toEqual({ state: 'in_transit', places: 1 });
        await client.query(`select public.receive_transfer($1,1,$2)`, [id, randomUUID()]);
        expect(await state()).toEqual({ state: 'held', places: 1 });
        expect(await held(client, s.deptB, s.item)).toBe(1);
        await expectPoolInvariant(client, orgId, s.item);
      });
    });
  });

  it('keeps the pooled transit holding equal to what two open transfers still owe', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const s = await stocked(client, 'TF-34', 30);
        const one = await dispatch(client, s, 10);
        const two = await dispatch(client, s, 15);
        await expectPoolInvariant(client, orgId, s.item);
        await client.query(`select public.receive_transfer($1,6,$2,'four late')`, [one, randomUUID()]);
        await expectPoolInvariant(client, orgId, s.item);
        await client.query(`select public.cancel_transfer($1,'cancelled',$2)`, [two, randomUUID()]);
        await expectPoolInvariant(client, orgId, s.item);
        expect(await held(client, await transitOf(client, orgId), s.item)).toBe(4);
      });
    });
  });
});

describe('transfers across organisations', () => {
  it('refuses another organisation transfer to every transfer function, as it refuses an absent one', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let theirs = '';
      await asUser(client, b.userId, async () => {
        const s = await stocked(client, 'TF-40', 10);
        theirs = await dispatch(client, s, 10);
      });
      await asUser(client, a.userId, async () => {
        for (const [sql, args] of [
          [`select public.receive_transfer($1,1,$2)`, [randomUUID()]],
          [`select public.cancel_transfer($1,'x',$2)`, [randomUUID()]],
          [`select public.write_off_transfer($1,'discarded',$2)`, [randomUUID()]],
        ] as const) {
          const foreign = await expectRejection(client, sql, [theirs, ...args]);
          const absent = await expectRejection(client, sql, [randomUUID(), ...args]);
          expect(codeOf(foreign)).toBe('42704');
          expect(foreign.message).toBe(absent.message);
        }
      });
      // Nothing moved in the victim organisation.
      expect((await transferRow(client, theirs)).status).toBe('dispatched');
    });
  });

  it('refuses a destination belonging to another organisation at dispatch', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let foreignDept = '';
      await asUser(client, b.userId, async () => {
        const site = await seedLocation(client, null, 'B site');
        foreignDept = await seedLocation(client, site, 'B dept');
      });
      await asUser(client, a.userId, async () => {
        const s = await stocked(client, 'TF-41', 10);
        const error = await expectRejection(
          client,
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4)`,
          [s.item, s.deptA, foreignDept, randomUUID()],
        );
        expect(codeOf(error)).toBe('42704');
        expect(error.message).toMatch(/destination location not found/);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Concurrency. Cannot use withRollback: the two receipts must be genuinely
// concurrent, each seeing the other's committed effect. The ledger is
// append-only, so its rows pin everything they reference; like
// tests/inventory/integrity.test.ts, this uses one fixed organisation with
// idempotent setup, clearing only what can be cleared (holdings and transfer
// rows) before use.
// ---------------------------------------------------------------------------

const TRANSFER_RACE_ORG_ID = '00000000-0000-4000-8000-0000000071f6';
const TRANSFER_RACE_USER_ID = '00000000-0000-4000-8000-0000000071f7';

describe('transfers under concurrency', () => {
  it('lets exactly one of two simultaneous full receipts succeed', async () => {
    const setup = await pool.connect();
    const orgId = TRANSFER_RACE_ORG_ID;
    const userId = TRANSFER_RACE_USER_ID;
    const claims = JSON.stringify({ sub: userId, role: 'authenticated' });
    try {
      await setup.query(`delete from public.stock_holdings where org_id = $1`, [orgId]);
      await setup.query(`delete from public.transfers where org_id = $1`, [orgId]);
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Transfer race harness')
         on conflict (id) do nothing`,
        [orgId],
      );
      await setup.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
         on conflict do nothing`,
        [orgId, userId],
      );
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
          `update public.roles set permissions = $2::public.permission_key[] where id = $1`,
          [role.rows[0].id, ALL],
        );
      }
      await setup.query(
        `insert into public.role_assignments (org_id,user_id,role_id)
         select $1,$2,$3
         where not exists (select 1 from public.role_assignments
                           where org_id = $1 and user_id = $2 and role_id = $3)`,
        [orgId, userId, role.rows[0].id],
      );

      await setup.query('begin');
      await setup.query('set local role authenticated');
      await setup.query(`select set_config('request.jwt.claims',$1,true)`, [claims]);
      // Fixtures are reused across runs, because the ledger pins them.
      let item = await setup.query(
        `select id from public.items where org_id = $1 and code = 'RACE-T'`, [orgId]);
      let site = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Race site'`, [orgId]);
      let dept = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Race dept'`, [orgId]);
      if (item.rowCount === 0) {
        const unit = await setup.query(`select public.create_unit_of_measure('U-RACE-T','Unit') as id`);
        item = await setup.query(
          `select public.create_item('RACE-T','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id]);
        site = await setup.query(
          `select public.create_location(null,'site','Race site','Africa/Johannesburg') as id`);
        dept = await setup.query(
          `select public.create_location($1,'department','Race dept') as id`, [site.rows[0].id]);
      }
      const itemId = item.rows[0].id as string;
      const siteId = site.rows[0].id as string;
      const deptId = dept.rows[0].id as string;
      await setup.query(
        `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
        [itemId, siteId, randomUUID()]);
      const t = await setup.query(
        `select public.dispatch_transfer($1,$2,$3,10,'transfer',null,null,$4) as id`,
        [itemId, siteId, deptId, randomUUID()]);
      const transferId = t.rows[0].id as string;
      await setup.query('commit');

      // Exact interleaving: A receives and holds the transfer row's lock; B
      // starts and blocks on it; A commits; only then does B proceed, and it
      // must find nothing left to receive. Awaiting both together would
      // deadlock the TEST, not exercise the code.
      const a = await pool.connect();
      const b = await pool.connect();
      let succeeded = 0;
      let refused = '';
      try {
        for (const cx of [a, b]) {
          await cx.query('begin');
          await cx.query('set local role authenticated');
          await cx.query(`select set_config('request.jwt.claims',$1,true)`, [claims]);
        }
        await a.query(`select public.receive_transfer($1,10,$2)`, [transferId, randomUUID()]);
        succeeded += 1;
        const bReceipt = b
          .query(`select public.receive_transfer($1,10,$2)`, [transferId, randomUUID()])
          .then(() => { succeeded += 1; })
          .catch((e: Error) => { refused = `${codeOf(e)} ${e.message}`; });
        await a.query('commit');
        await bReceipt;
        await b.query('rollback');
      } finally {
        a.release();
        b.release();
      }

      expect(succeeded).toBe(1);
      expect(refused).toMatch(/^22023 transfer is received/);
      const after = await setup.query(
        `select status, quantity_received::float8 as q from public.transfers where id = $1`,
        [transferId]);
      expect(after.rows[0]).toEqual({ status: 'received', q: 10 });
      const atDept = await setup.query(
        `select coalesce(sum(quantity),0)::float8 as q from public.stock_holdings
          where location_id = $1 and item_id = $2`, [deptId, itemId]);
      expect(Number(atDept.rows[0].q)).toBe(10);
    } finally {
      // A failure inside the setup transaction leaves it aborted; roll back
      // first, or the pooled connection goes back still unusable.
      await setup.query('rollback').catch(() => {});
      await setup.query(`delete from public.stock_holdings where org_id = $1`, [orgId]).catch(() => {});
      await setup.query(`delete from public.transfers where org_id = $1`, [orgId]).catch(() => {});
      setup.release();
    }
  });
});

// Same-key retries racing an in-flight transfer call. A separate fixed
// organisation from the receipt race above: these runs raise discrepancy rows,
// which are append-only, so their transfers can never be deleted. Nothing here
// is deleted; each run makes fresh transfers from idempotent fixtures.
const REPLAY_RACE_ORG_ID = '00000000-0000-4000-8000-0000000071f8';
const REPLAY_RACE_USER_ID = '00000000-0000-4000-8000-0000000071f9';

describe('transfer replays under concurrency', () => {
  it('applies a key retried while its first call is in flight once, whichever transfer function retries it', async () => {
    // Task 8 (2026-10-13), found by the concurrency review and confirmed in the
    // code. receive_transfer, cancel_transfer and write_off_transfer looked for
    // a replay BEFORE locking the transfer row. A retry with the same key that
    // arrived while the first call was still in flight passed the replay check,
    // waited on the lock, and then booked the transfer a second time, while
    // record_movement_impl quietly returned the first call's leg: a 3-unit
    // receipt counted as 6 with two discrepancy rows, or a cancel or write-off
    // that closed the transfer with no ledger leg at all. The ledger stayed
    // right, so reconciliation could not see it. An ordinary retry after a
    // dropped connection reproduced it: the pooler keeps the orphaned call
    // running.
    const orgId = REPLAY_RACE_ORG_ID;
    const claims = JSON.stringify({ sub: REPLAY_RACE_USER_ID, role: 'authenticated' });
    const setup = await pool.connect();
    const asCaller = async (cx: PoolClient) => {
      await cx.query('begin');
      await cx.query('set local role authenticated');
      await cx.query(`select set_config('request.jwt.claims',$1,true)`, [claims]);
    };
    try {
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Transfer replay race harness')
         on conflict (id) do nothing`, [orgId]);
      await setup.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
         on conflict do nothing`, [orgId, REPLAY_RACE_USER_ID]);
      let role = await setup.query(
        `select id from public.roles where org_id = $1 and name = 'Seeded'`, [orgId]);
      if (role.rowCount === 0) {
        role = await setup.query(
          `insert into public.roles (org_id,name,permissions)
           values ($1,'Seeded',$2::public.permission_key[]) returning id`, [orgId, ALL]);
      }
      await setup.query(
        `insert into public.role_assignments (org_id,user_id,role_id)
         select $1,$2,$3
         where not exists (select 1 from public.role_assignments
                           where org_id = $1 and user_id = $2 and role_id = $3)`,
        [orgId, REPLAY_RACE_USER_ID, role.rows[0].id]);

      await asCaller(setup);
      let item = await setup.query(
        `select id from public.items where org_id = $1 and code = 'REPLAY-T'`, [orgId]);
      let site = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Replay site'`, [orgId]);
      let dept = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Replay dept'`, [orgId]);
      if (item.rowCount === 0) {
        const unit = await setup.query(`select public.create_unit_of_measure('U-REPLAY-T','Unit') as id`);
        item = await setup.query(
          `select public.create_item('REPLAY-T','Item',null,null,$1,'quantity') as id`, [unit.rows[0].id]);
        site = await setup.query(
          `select public.create_location(null,'site','Replay site','Africa/Johannesburg') as id`);
        dept = await setup.query(
          `select public.create_location($1,'department','Replay dept') as id`, [site.rows[0].id]);
      }
      const itemId = item.rows[0].id as string;
      const siteId = site.rows[0].id as string;
      const deptId = dept.rows[0].id as string;
      await setup.query(
        `select public.record_movement($1,null,$2,30,'receipt','purchase',null,null,$3)`,
        [itemId, siteId, randomUUID()]);
      const transfers: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const t = await setup.query(
          `select public.dispatch_transfer($1,$2,$3,10,'transfer',null,null,$4) as id`,
          [itemId, siteId, deptId, randomUUID()]);
        transfers.push(t.rows[0].id as string);
      }
      await setup.query('commit');

      // A receives 3 of 10 with key K and holds the transfer row; B retries K
      // through the given function and blocks; A commits; then B proceeds.
      const race = async (transferId: string, retry: string) => {
        const key = randomUUID();
        const a = await pool.connect();
        const b = await pool.connect();
        try {
          await asCaller(a);
          await asCaller(b);
          const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid as number;
          const first = await a.query(
            `select public.receive_transfer($1,3,$2,'short delivery') as id`, [transferId, key]);
          const second = b.query(retry, [transferId, key]).then(
            (r) => ({ id: Object.values(r.rows[0])[0] as string, error: '' }),
            (e: Error) => ({ id: '', error: `${codeOf(e)} ${e.message}` }));
          // Commit A only once B is waiting on a lock. Otherwise B may run after
          // A's commit, find an honest replay, and pass for the wrong reason.
          let waited = false;
          for (let i = 0; i < 50 && !waited; i += 1) {
            const w = await setup.query(
              `select wait_event_type from pg_stat_activity where pid = $1`, [bPid]);
            waited = w.rows[0]?.wait_event_type === 'Lock';
            if (!waited) await new Promise((r) => setTimeout(r, 100));
          }
          expect(waited).toBe(true);
          await a.query('commit');
          const outcome = await second;
          await b.query(outcome.error ? 'rollback' : 'commit');
          return { firstId: first.rows[0].id as string, ...outcome };
        } finally {
          a.release();
          b.release();
        }
      };
      const stateOf = async (transferId: string) => {
        const t = await setup.query(
          `select status::text,
                  quantity_received::float8 as received,
                  quantity_returned::float8 as returned,
                  quantity_written_off::float8 as written_off,
                  (select count(*)::int from public.transfer_discrepancies d
                    where d.transfer_id = t.id) as discrepancies,
                  (select count(*)::int from public.stock_movements m
                    where m.operation_id = t.id) as legs
             from public.transfers t where t.id = $1`, [transferId]);
        return t.rows[0];
      };
      const partReceived = {
        status: 'part_received', received: 3, returned: 0, written_off: 0, discrepancies: 1, legs: 2,
      };

      // The same receipt retried: the replay of the first, applied once.
      const receipt = await race(transfers[0],
        `select public.receive_transfer($1,3,$2,'short delivery') as id`);
      expect(receipt.error).toBe('');
      expect(receipt.id).toBe(receipt.firstId);
      expect(await stateOf(transfers[0])).toEqual(partReceived);

      // The receipt's key reused by a cancellation, then by a write-off:
      // refused as a different operation, and the transfer is untouched.
      const cancel = await race(transfers[1], `select public.cancel_transfer($1,'retry',$2) as id`);
      expect(cancel.error).toMatch(/^22023 idempotency key already used for a different operation/);
      expect(await stateOf(transfers[1])).toEqual(partReceived);
      const writeOff = await race(transfers[2],
        `select public.write_off_transfer($1,'discarded',$2) as id`);
      expect(writeOff.error).toMatch(/^22023 idempotency key already used for a different operation/);
      expect(await stateOf(transfers[2])).toEqual(partReceived);
    } finally {
      await setup.query('rollback').catch(() => {});
      setup.release();
    }
  });
});

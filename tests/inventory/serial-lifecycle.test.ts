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

/** A serial-tracked item, a site, and one serial. Caller must be asUser. */
async function seedSerial(client: PoolClient, code: string) {
  const unit = await client.query(
    `select public.create_unit_of_measure($1,'Unit') as id`,
    [`U-${code}`],
  );
  const item = await client.query(
    `select public.create_item($1,'Instrument',null,null,$2,'serial') as id`,
    [code, unit.rows[0].id],
  );
  const site = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [`Site ${code}`],
  );
  const serial = await client.query(
    `select public.create_serial($1,$2,null) as id`,
    [item.rows[0].id, `SN-${code}`],
  );
  return {
    itemId: item.rows[0].id as string,
    siteId: site.rows[0].id as string,
    serialId: serial.rows[0].id as string,
  };
}

async function stateOf(client: PoolClient, serialId: string) {
  const { rows } = await client.query(
    `select state from public.serials where id = $1`,
    [serialId],
  );
  return rows[0].state as string;
}

describe('serial state is driven by movements', () => {
  it('a receipt puts a serial in held', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-01');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        expect(await stateOf(client, serialId)).toBe('held');
      });
    });
  });

  it('an issue puts a serial in issued', async () => {
    // Before this, record_movement never touched public.serials: state was set
    // to 'held' at creation and stayed there forever, which made the enum, the
    // state index and the terminal-state trigger all dead weight.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-02');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,1,'issue','used',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        expect(await stateOf(client, serialId)).toBe('issued');
      });
    });
  });

  it('a disposal puts a serial in disposed', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-03');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,1,'disposal','damaged',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        expect(await stateOf(client, serialId)).toBe('disposed');
      });
    });
  });

  it('a return puts a serial in returned', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-04');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,1,'issue','used',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,null,$2,1,'return','returned',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        expect(await stateOf(client, serialId)).toBe('returned');
      });
    });
  });

  it('records the state before and after on the movement', async () => {
    // The ledger becomes self-describing: a serial's state history is readable
    // from the movements alone, with no replay.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-05');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        const issue = await client.query(
          `select public.record_movement($1,$2,null,1,'issue','used',null,$3,$4) as id`,
          [itemId, siteId, serialId, randomUUID()],
        );
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select serial_state_before, serial_state_after
             from public.stock_movements where id = $1`,
            [issue.rows[0].id],
          );
          return r;
        });
        expect(rows[0].serial_state_before).toBe('held');
        expect(rows[0].serial_state_after).toBe('issued');
      });
    });
  });

  it('leaves state columns null for a non-serial movement', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('U-NS','Unit') as id`,
        );
        const item = await client.query(
          `select public.create_item('NS','Gloves',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','Site NS','Africa/Johannesburg') as id`,
        );
        const m = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select serial_state_before, serial_state_after
             from public.stock_movements where id = $1`,
            [m.rows[0].id],
          );
          return r;
        });
        expect(rows[0].serial_state_before).toBeNull();
        expect(rows[0].serial_state_after).toBeNull();
      });
    });
  });
});

describe('a serial must be where the movement claims it is', () => {
  it('refuses to move a serial from a location that does not hold it', async () => {
    // Spec 8.1: "A serial-tracked item moves one unit at a time, and only if
    // that serial is currently where the movement claims it is."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-06');
        const other = await client.query(
          `select public.create_location(null,'site','Elsewhere SL-06','Africa/Johannesburg') as id`,
        );
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,1,'issue','used',null,$3,$4)`,
          [itemId, other.rows[0].id, serialId, randomUUID()],
        );
        expect(error.message).toMatch(/not held at|stated source/i);
      });
    });
  });
});

describe('disposal is terminal, with one audited way back', () => {
  it('refuses to receive a disposed serial through an ordinary movement', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-07');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,1,'disposal','damaged',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        expect(error.message).toMatch(/disposed/i);
      });
    });
  });

  it('reactivates a disposed serial explicitly, and audits it', async () => {
    // Spec 6.4: a disposed serial "cannot be received again without an
    // explicit audited reactivation, which is required for equipment
    // returning from repair."
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [...ALL, 'export_audit_log']);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-08');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(
          `select public.record_movement($1,$2,null,1,'disposal','damaged',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );

        await client.query(
          `select public.reactivate_serial($1,'returned from repair')`,
          [serialId],
        );
        expect(await stateOf(client, serialId)).toBe('returned');

        const rows = await asOwner(client, async () => {
          const { rows: r } = await client.query(
            `select count(*)::int as n from public.audit_log
             where action = 'reactivate_serial' and entity_id = $1`,
            [serialId],
          );
          return r;
        });
        expect(rows[0].n).toBe(1);
      });
    });
  });

  it('refuses reactivation without adjust_stock', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, [
        'manage_item_catalogue', 'manage_locations', 'receive_stock',
      ]);
      await asUser(client, userId, async () => {
        const { serialId } = await seedSerial(client, 'SL-09');
        const error = await expectRejection(
          client,
          `select public.reactivate_serial($1,'nice try')`,
          [serialId],
        );
        expect(error.message).toMatch(/not permitted/i);
      });
    });
  });

  it('refuses to reactivate a serial that is not disposed', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { serialId } = await seedSerial(client, 'SL-10');
        const error = await expectRejection(
          client,
          `select public.reactivate_serial($1,'not disposed')`,
          [serialId],
        );
        expect(error.message).toMatch(/not disposed/i);
      });
    });
  });

  it('will not reactivate another organisation\'s serial', async () => {
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let foreign = '';
      await asUser(client, b.userId, async () => {
        const s = await seedSerial(client, 'SL-11');
        foreign = s.serialId;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.reactivate_serial($1,'not mine')`,
          [foreign],
        );
        expect(error.message).toMatch(/not found/i);
      });
    });
  });
});

describe('reversal restores the prior serial state', () => {
  it('reversing a receipt does not leave the serial issued', async () => {
    // A reversal swaps source and destination, so deriving state from
    // direction would read a reversed receipt (location -> null) as 'issued',
    // when the truth is that the unit was never received. The prior state is
    // restored from the reversed movement instead.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-12');
        const receipt = await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4) as id`,
          [itemId, siteId, serialId, randomUUID()],
        );
        await client.query(`select public.reverse_movement($1,'correction')`, [
          receipt.rows[0].id,
        ]);
        // Back to what it was before the receipt: held at creation, never
        // issued.
        expect(await stateOf(client, serialId)).toBe('held');
      });
    });
  });

  it('reversing a disposal brings the serial back', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const { itemId, siteId, serialId } = await seedSerial(client, 'SL-13');
        await client.query(
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,$3,$4)`,
          [itemId, siteId, serialId, randomUUID()],
        );
        const disposal = await client.query(
          `select public.record_movement($1,$2,null,1,'disposal','damaged',null,$3,$4) as id`,
          [itemId, siteId, serialId, randomUUID()],
        );
        expect(await stateOf(client, serialId)).toBe('disposed');

        await client.query(`select public.reverse_movement($1,'correction')`, [
          disposal.rows[0].id,
        ]);
        expect(await stateOf(client, serialId)).toBe('held');
      });
    });
  });
});

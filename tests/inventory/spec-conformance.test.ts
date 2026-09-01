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
  'configure_departments',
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

describe('reason codes are configurable per department', () => {
  it('lets two departments each define the same code', async () => {
    // Spec 8.5: "Configurable per department, with a small set of system
    // reason types underneath ... A department may use its own vocabulary."
    //
    // Confirmed broken 2026-08-20: `unique (org_id, code)` rejected the second
    // department's identically-named code, so the documented per-department
    // vocabulary was impossible and location_id was inert on all 77 seeded
    // rows.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`, [site.rows[0].id],
        );
        const pharmacy = await client.query(
          `select public.create_location($1,'department','Pharmacy',null) as id`,
          [site.rows[0].id],
        );
        await client.query(
          `select public.create_reason_code('wastage','Bench wastage','discarded',$1)`,
          [lab.rows[0].id],
        );
        const { rows } = await client.query(
          `select public.create_reason_code('wastage','Dispensing wastage','discarded',$1) as id`,
          [pharmacy.rows[0].id],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('still rejects a duplicate within the same department', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`, [site.rows[0].id],
        );
        await client.query(
          `select public.create_reason_code('wastage','A','discarded',$1)`, [lab.rows[0].id],
        );
        const error = await expectRejection(
          client,
          `select public.create_reason_code('wastage','B','discarded',$1)`,
          [lab.rows[0].id],
        );
        expect(error.message).toMatch(/duplicate key|already exists/i);
      });
    });
  });

  it('accepts a department code for a movement at that department', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`, [site.rows[0].id],
        );
        await client.query(
          `select public.create_reason_code('bench_use','Used at the bench','issued_for_use',$1)`,
          [lab.rows[0].id],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item.rows[0].id, lab.rows[0].id, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.record_movement($1,$2,null,2,'issue','bench_use',null,null,$3) as id`,
          [item.rows[0].id, lab.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses a department code for a movement elsewhere', async () => {
    // The scoping must actually bite, or location_id is decoration again.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`, [site.rows[0].id],
        );
        const pharmacy = await client.query(
          `select public.create_location($1,'department','Pharmacy',null) as id`,
          [site.rows[0].id],
        );
        await client.query(
          `select public.create_reason_code('bench_use','Bench','issued_for_use',$1)`,
          [lab.rows[0].id],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`,
          [item.rows[0].id, pharmacy.rows[0].id, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,2,'issue','bench_use',null,null,$3)`,
          [item.rows[0].id, pharmacy.rows[0].id, randomUUID()],
        );
        expect(error.message).toMatch(/reason code/i);
      });
    });
  });

  it('an organisation-wide code works anywhere', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`, [site.rows[0].id],
        );
        // 'purchase' is seeded organisation-wide with a null location.
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, lab.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

describe('reason code resolution is tenant-scoped', () => {
  it('does not reveal another organisation\'s reason-code vocabulary', async () => {
    // REGRESSION, 2026-08-20. resolve_reason_code shipped taking the
    // organisation as a parameter and granted to authenticated, making it a
    // clean existence oracle: an attacker in another organisation got
    // 'issued_for_use' for a code that existed and null for one that did not.
    //
    // Reason codes are department vocabulary — "bench_use",
    // "protocol_x_dispense" — so the names themselves can disclose what
    // another site actually does.
    //
    // Introduced in the phase immediately AFTER the one that fixed
    // site_timezone for the same defect class, and caught by the
    // organisation-parameter gate before it reached a passing suite. The fix
    // removes the parameter rather than arguing an exception for it.
    await withRollback(async (client) => {
      const victim = await seedWith(client, ['configure_departments']);
      await asUser(client, victim.userId, async () => {
        await client.query(
          `select public.create_reason_code('secret_protocol_x','Confidential','issued_for_use',null)`,
        );
      });

      const attacker = await seedWith(client, []);
      await asUser(client, attacker.userId, async () => {
        // The old three-argument form must be gone entirely: a signature that
        // accepts an organisation is the vulnerability, not its misuse.
        const gone = await expectRejection(
          client,
          `select steward_private.resolve_reason_code($1,'secret_protocol_x',null)`,
          [victim.orgId],
        );
        expect(gone.message).toMatch(/does not exist/i);

        // And the caller-scoped form reveals nothing about the victim.
        const { rows } = await client.query(
          `select steward_private.resolve_reason_code('secret_protocol_x',null) as v`,
        );
        expect(rows[0].v).toBeNull();
      });
    });
  });
});

describe('discrete base units reject fractional quantities', () => {
  it('refuses a fractional movement of a discrete item', async () => {
    // Spec 6.3: "An item whose base unit is a discrete count rejects any
    // conversion producing a non-integer result — a factor that yields half a
    // vial is a data error, not a quantity."
    //
    // is_discrete was checked only inside convert_quantity. Since every stored
    // quantity is in base units, the rule belongs on the movement too:
    // record_movement accepted 2.5 vials.
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('VIAL','Vial',true) as id`,
        );
        const item = await client.query(
          `select public.create_item('V','Vaccine',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,2.5,'receipt','purchase',null,null,$3)`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        expect(error.message).toMatch(/discrete|whole/i);
      });
    });
  });

  it('permits a whole quantity of a discrete item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('VIAL','Vial',true) as id`,
        );
        const item = await client.query(
          `select public.create_item('V','Vaccine',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,3,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('still permits a fractional quantity of a continuous item', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedWith(client, ALL);
      await asUser(client, userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('ML','Millilitre',false) as id`,
        );
        const item = await client.query(
          `select public.create_item('R','Reagent',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        const site = await client.query(
          `select public.create_location(null,'site','S','Africa/Johannesburg') as id`,
        );
        const { rows } = await client.query(
          `select public.record_movement($1,null,$2,2.5,'receipt','purchase',null,null,$3) as id`,
          [item.rows[0].id, site.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

describe('expired stock cannot leave by the back door', () => {
  it('refuses an adjustment that removes expired stock', async () => {
    // Spec 8.1 sanctions moving expired stock "for quarantine or disposal".
    // adjustment is not sanctioned, and it worked — an untracked exit that
    // bypasses the disposal reason codes reporting depends on.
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
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        const error = await expectRejection(
          client,
          `select public.record_movement($1,$2,null,10,'adjustment','adjustment',$3,null,$4)`,
          [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        expect(error.message).toMatch(/expired/i);
      });
    });
  });

  it('still permits disposal of expired stock', async () => {
    // The sanctioned exit must stay open: expired stock physically exists and
    // its journey has to be recorded somewhere.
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
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.record_movement($1,$2,null,10,'disposal','expired',$3,null,$4) as id`,
          [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });

  it('still permits an adjustment of stock that is in date', async () => {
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
          `select public.create_batch($1,'LOT','2099-01-31',null) as id`, [item.rows[0].id],
        );
        await client.query(
          `select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        const { rows } = await client.query(
          `select public.record_movement($1,$2,null,2,'adjustment','adjustment',$3,null,$4) as id`,
          [item.rows[0].id, site.rows[0].id, batch.rows[0].id, randomUUID()],
        );
        expect(rows[0].id).toBeTruthy();
      });
    });
  });
});

describe('update_item validates the resource before the grant', () => {
  it('reports a foreign category as not found, not as not permitted', async () => {
    // The FOURTH appearance of the ordering defect, confirmed 2026-08-20.
    // A wrong error message is a real defect here: it tells a user they lack a
    // permission they may well hold, sending them to an administrator to fix
    // something that is not broken.
    await withRollback(async (client) => {
      const a = await seedWith(client, ['manage_item_catalogue']);
      const b = await seedWith(client, ['manage_item_catalogue']);
      let foreignCategory = '';
      await asUser(client, b.userId, async () => {
        const cat = await client.query(
          `select public.create_item_category('Theirs') as id`,
        );
        foreignCategory = cat.rows[0].id;
      });
      let itemId = '';
      await asUser(client, a.userId, async () => {
        const unit = await client.query(
          `select public.create_unit_of_measure('EA','Each') as id`,
        );
        const item = await client.query(
          `select public.create_item('I','Item',null,null,$1,'quantity') as id`,
          [unit.rows[0].id],
        );
        itemId = item.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const error = await expectRejection(
          client,
          `select public.update_item($1,'X',null,null,'quantity',null,$2)`,
          [itemId, foreignCategory],
        );
        expect(error.message).toMatch(/category not found/i);
      });
    });
  });
});

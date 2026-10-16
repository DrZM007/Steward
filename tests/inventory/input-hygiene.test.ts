/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Task 8 C5 (2026-10-14). A quantity with seven decimals was silently rounded
 * to six when stored, 10^14 failed with a raw 22003, every text column was
 * unbounded (100,000-character names were stored), and a right-to-left
 * override was accepted in an item code. Bounds by class, approved 2026-10-14:
 * code 64, name 200, note 2,000 (plan 2026-10-14-low-findings.md section 2).
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

const ALL = [
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'adjust_stock',
];

async function seedMember(client: PoolClient) {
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
    [orgId, ALL],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id],
  );
  return userId;
}

const code = (e: Error) => (e as Error & { code?: string }).code;

describe('quantities are exact to six decimals and below 10^14', () => {
  it('refuses a seventh decimal and 10^14 on every path, and accepts exact values', async () => {
    await withRollback(async (client) => {
      const userId = await seedMember(client);
      await asUser(client, userId, async () => {
        const ml = (await client.query(`select public.create_unit_of_measure('U-C5','ml',false) as id`)).rows[0].id;
        const box = (await client.query(`select public.create_unit_of_measure('U-C5-B','box',true) as id`)).rows[0].id;
        const item = (await client.query(
          `select public.create_item('C5-Q','Liquid',null,null,$1,'quantity') as id`, [ml])).rows[0].id;
        const reagent = (await client.query(
          `select public.create_item('C5-B','Reagent',null,null,$1,'batch') as id`, [ml])).rows[0].id;
        const site = (await client.query(
          `select public.create_location(null,'site','Site C5','Africa/Johannesburg') as id`)).rows[0].id;
        const lab = (await client.query(
          `select public.create_location($1,'department','Lab C5') as id`, [site])).rows[0].id;
        const batch = (await client.query(
          `select public.create_batch($1,'LOT-C5','2099-12-31',null) as id`, [reagent])).rows[0].id;
        const receipt = (q: string) => client.query(
          `select public.record_movement($1,null,$2,$3::numeric,'receipt','purchase',null,null,$4)`,
          [item, site, q, randomUUID()]);
        // Positive controls: six decimals, and a seventh that is zero.
        await receipt('1.123456');
        await receipt('1.5000000');
        await client.query(`select public.record_movement($1,null,$2,10,'receipt','purchase',$3,null,$4)`,
          [reagent, site, batch, randomUUID()]);
        await client.query(`select public.set_unit_conversion($1,$2,2.5)`, [ml, box]);
        const transfer = (await client.query(
          `select public.dispatch_transfer($1,$2,$3,2,'transfer',null,null,$4) as id`,
          [item, site, lab, randomUUID()])).rows[0].id;

        for (const [label, sql, params, reason] of [
          ['receipt, seventh decimal', `select public.record_movement($1,null,$2,1.1234567,'receipt','purchase',null,null,$3)`,
            [item, site, randomUUID()], /more than six decimal places/],
          ['issue, seventh decimal', `select public.record_movement($1,$2,null,0.0000001,'issue','used',null,null,$3)`,
            [item, site, randomUUID()], /more than six decimal places/],
          ['dispatch, seventh decimal', `select public.dispatch_transfer($1,$2,$3,0.1000001,'transfer',null,null,$4)`,
            [item, site, lab, randomUUID()], /more than six decimal places/],
          ['receive, seventh decimal', `select public.receive_transfer($1,1.9999999,$2,'short')`,
            [transfer, randomUUID()], /more than six decimal places/],
          ['FEFO issue, seventh decimal', `select public.issue_stock_fefo($1,$2,1.0000001,'used',$3)`,
            [reagent, site, randomUUID()], /more than six decimal places/],
          ['conversion factor, seventh decimal', `select public.set_unit_conversion($1,$2,2.5000001)`,
            [ml, box], /more than six decimal places/],
          ['receipt of 10^14', `select public.record_movement($1,null,$2,100000000000000,'receipt','purchase',null,null,$3)`,
            [item, site, randomUUID()], /too large/],
          ['conversion factor of 10^14', `select public.set_unit_conversion($1,$2,100000000000000)`,
            [ml, box], /too large/],
        ] as Array<[string, string, unknown[], RegExp]>) {
          const error = await expectRejection(client, sql, params);
          expect(`${label}: ${code(error)}`).toBe(`${label}: 22023`);
          expect(error.message).toMatch(reason);
        }
      });
      const held = await asOwner(client, async () => (await client.query(
        `select h.quantity::text as q from public.stock_holdings h join public.items i on i.id = h.item_id
          where i.code = 'C5-Q' and h.location_id = (select id from public.locations where name = 'Site C5')`)).rows);
      // 1.123456 + 1.5 - 2 dispatched; nothing refused left a trace.
      expect(held.map((r) => Number(r.q))).toEqual([0.623456]);
    });
  });
});

describe('text is bounded and clean', () => {
  it('bounds codes at 64, names at 200 and notes at 2,000 characters', async () => {
    await withRollback(async (client) => {
      const userId = await seedMember(client);
      await asUser(client, userId, async () => {
        const unit = (await client.query(`select public.create_unit_of_measure('U-C5-T','Unit') as id`)).rows[0].id;
        const site = (await client.query(
          `select public.create_location(null,'site','Site C5T','Africa/Johannesburg') as id`)).rows[0].id;
        const createItem = (c: string) =>
          `select public.create_item('${c}','Item',null,null,'${unit}','quantity') as id`;
        const item = (await client.query(createItem('X'.repeat(64)))).rows[0].id;
        const tooLongCode = await expectRejection(client, createItem('Y'.repeat(65)));
        expect(`${code(tooLongCode)} ${tooLongCode.message}`).toMatch(/^23514 .*items_code_bounded/);

        await client.query(`select public.create_location($1,'department',$2)`, [site, 'N'.repeat(200)]);
        const tooLongName = await expectRejection(
          client, `select public.create_location($1,'department',$2)`, [site, 'M'.repeat(201)]);
        expect(`${code(tooLongName)} ${tooLongName.message}`).toMatch(/^23514 .*locations_name_bounded/);

        const lab = (await client.query(
          `select public.create_location($1,'department','Lab C5T') as id`, [site])).rows[0].id;
        await client.query(`select public.record_movement($1,null,$2,20,'receipt','purchase',null,null,$3)`,
          [item, site, randomUUID()]);
        const short = async (reason: string) => {
          const t = (await client.query(
            `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4) as id`,
            [item, site, lab, randomUUID()])).rows[0].id;
          return [`select public.receive_transfer($1,3,$2,$3)`, [t, randomUUID(), reason]] as const;
        };
        const [okSql, okParams] = await short('R'.repeat(2000));
        await client.query(okSql, [...okParams]);
        const [badSql, badParams] = await short('S'.repeat(2001));
        const tooLongNote = await expectRejection(client, badSql, [...badParams]);
        expect(`${code(tooLongNote)} ${tooLongNote.message}`)
          .toMatch(/^23514 .*transfer_discrepancies_reason_bounded/);

        const tooLongReference = await expectRejection(
          client,
          `select public.record_movement($1,null,$2,1,'receipt','purchase',null,null,$3,$4)`,
          [item, site, randomUUID(), 'E'.repeat(201)]);
        expect(`${code(tooLongReference)} ${tooLongReference.message}`)
          .toMatch(/^23514 .*stock_movements_external_reference_bounded/);
      });
    });
  });

  it('refuses invisible and direction-changing characters, and accepts real names in any script', async () => {
    await withRollback(async (client) => {
      const userId = await seedMember(client);
      await asUser(client, userId, async () => {
        const unit = (await client.query(`select public.create_unit_of_measure('U-C5-C','Unit') as id`)).rows[0].id;
        const site = (await client.query(
          `select public.create_location(null,'site','Site C5C','Africa/Johannesburg') as id`)).rows[0].id;
        const createItem = (c: string, description: string | null = null) => client.query(
          `select public.create_item($1,'Item',$2,null,$3,'quantity') as id`, [c, description, unit]);
        const dept = (name: string) => client.query(
          `select public.create_location($1,'department',$2) as id`, [site, name]);

        // Accepted: an Arabic name, a name with a zero-width joiner, a
        // multi-line description, an ordinary code.
        await dept('المختبر');
        await dept('Lab‍1');
        await createItem('GLOVE-M', 'Nitrile gloves\nsize M\tbox of 100');

        for (const [label, sql, params, constraint] of [
          ['code with a right-to-left override', `select public.create_item($1,'Item',null,null,$2,'quantity')`,
            ['ABC‮123', unit], 'items_code_clean'],
          ['code with a zero-width space', `select public.create_item($1,'Item',null,null,$2,'quantity')`,
            ['AB​C', unit], 'items_code_clean'],
          ['code with a tab', `select public.create_item($1,'Item',null,null,$2,'quantity')`,
            ['AB\tC', unit], 'items_code_clean'],
          ['code with a leading space', `select public.create_item($1,'Item',null,null,$2,'quantity')`,
            [' ABC', unit], 'items_code_clean'],
          ['name with a right-to-left override', `select public.create_location($1,'department',$2)`,
            [site, 'Lab ‮evil'], 'locations_name_clean'],
          ['name with a direction isolate', `select public.create_location($1,'department',$2)`,
            [site, 'Lab ⁧x⁩'], 'locations_name_clean'],
          ['name with a newline', `select public.create_location($1,'department',$2)`,
            [site, 'Lab\nTwo'], 'locations_name_clean'],
          ['description with a right-to-left override', `select public.create_item($1,'Item',$2,null,$3,'quantity')`,
            ['DESC-1', 'fine‮enif', unit], 'items_description_clean'],
        ] as Array<[string, string, unknown[], string]>) {
          const error = await expectRejection(client, sql, params);
          expect(`${label}: ${code(error)} ${error.message}`).toMatch(new RegExp(`^${label}: 23514 .*${constraint}`));
        }
      });
    });
  });

  it('bounds a cancellation reason as a note, and keeps it on the transfer', async () => {
    // Follow-up F2 (docs/superpowers/plans/2026-10-16-optional-follow-ups.md
    // §2). cancel_transfer checked only that its reason was not blank and wrote
    // it into the append-only audit log's JSON, which no column constraint
    // reaches, so C5 never covered it: any length, any character. The reason
    // now lives in transfers.cancellation_reason under the note class (2,000
    // characters; tab and newline allowed; controls, direction overrides and
    // isolates refused), and the audit entry keeps it too.
    await withRollback(async (client) => {
      const userId = await seedMember(client);
      await asUser(client, userId, async () => {
        const unit = (await client.query(`select public.create_unit_of_measure('U-F2','Unit') as id`)).rows[0].id;
        const item = (await client.query(
          `select public.create_item('F2-Q','Item',null,null,$1,'quantity') as id`, [unit])).rows[0].id;
        const site = (await client.query(
          `select public.create_location(null,'site','Site F2','Africa/Johannesburg') as id`)).rows[0].id;
        const lab = (await client.query(
          `select public.create_location($1,'department','Lab F2') as id`, [site])).rows[0].id;
        await client.query(`select public.record_movement($1,null,$2,50,'receipt','purchase',null,null,$3)`,
          [item, site, randomUUID()]);
        const dispatched = async () => (await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4) as id`,
          [item, site, lab, randomUUID()])).rows[0].id as string;
        const cancel = (t: string, reason: string) =>
          [`select public.cancel_transfer($1,$2,$3)`, [t, reason, randomUUID()]] as const;

        // Accepted, and kept on the transfer: 2,000 characters, and a reason
        // over several lines with a tab.
        for (const reason of ['R'.repeat(2000), 'Wrong site\nresent next week\tref 12']) {
          const t = await dispatched();
          const [sql, params] = cancel(t, reason);
          await client.query(sql, [...params]);
          const kept = await asOwner(client, async () => (await client.query(
            `select cancellation_reason from public.transfers where id = $1`, [t])).rows[0].cancellation_reason);
          expect(kept === reason).toBe(true);
        }

        // Refused, naming the field.
        for (const [label, reason, constraint] of [
          ['2,001 characters', 'S'.repeat(2001), 'transfers_cancellation_reason_bounded'],
          ['a right-to-left override', 'returned ‮denrut', 'transfers_cancellation_reason_clean'],
          ['a control character', 'returned\u0007', 'transfers_cancellation_reason_clean'],
        ]) {
          const t = await dispatched();
          const [sql, params] = cancel(t, reason);
          const error = await expectRejection(client, sql, [...params]);
          expect(`${label}: ${code(error)} ${error.message}`).toMatch(new RegExp(`^${label}: 23514 .*${constraint}`));
        }
      });
    });
  });
});

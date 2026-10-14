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

// Task 8 A4 and A5 (docs/superpowers/plans/2026-10-14-a4-detail-scoping.md),
// approved 2026-10-14. Stock detail at a location is visible to a member who
// holds a stock-handling key, or view_stock_detail, at a scope covering it;
// batches and serials only when they have been at such a location. Before
// this, a member holding no permissions at all saw every holding, movement,
// transfer, batch and serial in the organisation (spec 7.3 contradicted).

const HANDLING = ['receive_stock', 'issue_stock', 'transfer_within_site', 'transfer_between_sites', 'adjust_stock'];
const ALL = [...HANDLING, 'view_stock_detail', 'view_reports', 'export_audit_log', 'manage_locations',
  'manage_item_catalogue', 'manage_users', 'backdate_movement'];
type Code = { code?: string };

interface World {
  orgId: string;
  admin: string;
  site: string; lab: string; fridge: string; pharmacy: string; transit: string;
  qty: string; bat: string; ser: string;
  labBatch: string; pharmBatch: string; pharmSerial: string; labSerial: string;
  transfer: string;
  member: (perms: string[], scope: string | null) => Promise<string>;
}

/** An organisation with a Lab (and its fridge) and a Pharmacy under one site,
 * stock in both, a transfer between them, and snapshot rows for both. */
async function world(client: PoolClient): Promise<World> {
  const orgId = randomUUID();
  const admin = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Detail scoping')`, [orgId]);
  const member = async (perms: string[], scope: string | null) => {
    const user = randomUUID();
    await client.query(`insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`, [orgId, user]);
    if (perms.length > 0) {
      const role = await client.query(
        `insert into public.roles (org_id,name,permissions) values ($1,$2,$3::public.permission_key[]) returning id`,
        [orgId, `R-${user.slice(0, 8)}`, perms]);
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id) values ($1,$2,$3,$4)`,
        [orgId, user, role.rows[0].id, scope]);
    }
    return user;
  };
  await client.query(`insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`, [orgId, admin]);
  const allRole = await client.query(
    `insert into public.roles (org_id,name,permissions) values ($1,'All',$2::public.permission_key[]) returning id`,
    [orgId, ALL]);
  await client.query(`insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, admin, allRole.rows[0].id]);
  const w = { orgId, admin, member } as unknown as World;
  await asUser(client, admin, async () => {
    const one = async (sql: string, p: unknown[] = []) => (await client.query(sql, p)).rows[0].id as string;
    const unit = await one(`select public.create_unit_of_measure('DS-EA','Each') as id`);
    w.qty = await one(`select public.create_item('DS-Q','Gloves',null,null,$1,'quantity') as id`, [unit]);
    w.bat = await one(`select public.create_item('DS-B','Reagent',null,null,$1,'batch') as id`, [unit]);
    w.ser = await one(`select public.create_item('DS-S','Pump',null,null,$1,'serial') as id`, [unit]);
    w.site = await one(`select public.create_location(null,'site','DS site','Africa/Johannesburg') as id`);
    w.lab = await one(`select public.create_location($1,'department','DS lab') as id`, [w.site]);
    w.fridge = await one(`select public.create_location($1,'storage','DS fridge') as id`, [w.lab]);
    w.pharmacy = await one(`select public.create_location($1,'department','DS pharmacy') as id`, [w.site]);
    w.labBatch = await one(`select public.create_batch($1,'LAB-LOT','2099-01-31') as id`, [w.bat]);
    w.pharmBatch = await one(`select public.create_batch($1,'PHARM-LOT','2099-02-28') as id`, [w.bat]);
    w.labSerial = await one(`select public.create_serial($1,'SN-LAB') as id`, [w.ser]);
    w.pharmSerial = await one(`select public.create_serial($1,'SN-PHARM') as id`, [w.ser]);
    const rec = (item: string, loc: string, n: number, b: string | null, s: string | null) => client.query(
      `select public.record_movement($1,null,$2,$3,'receipt','purchase',$4,$5,$6)`, [item, loc, n, b, s, randomUUID()]);
    await rec(w.qty, w.fridge, 10, null, null);
    await rec(w.qty, w.pharmacy, 10, null, null);
    await rec(w.bat, w.lab, 10, w.labBatch, null);
    await rec(w.bat, w.pharmacy, 10, w.pharmBatch, null);
    await rec(w.ser, w.lab, 1, null, w.labSerial);
    await rec(w.ser, w.pharmacy, 1, null, w.pharmSerial);
    w.transfer = await one(`select public.dispatch_transfer($1,$2,$3,2,'transfer',null,null,$4) as id`,
      [w.qty, w.fridge, w.pharmacy, randomUUID()]);
  });
  w.transit = (await client.query(
    `select id from public.locations where org_id = $1 and kind = 'in_transit'`, [orgId])).rows[0].id;
  for (const loc of [w.lab, w.pharmacy]) {
    await client.query(
      `insert into public.stock_ledger_snapshots (org_id,location_id,item_id,balance,through_seq)
       values ($1,$2,$3,10,1)`, [orgId, loc, w.qty]);
  }
  return w;
}

/** Location ids a member sees through each surface. */
async function seen(client: PoolClient, user: string) {
  return asUser(client, user, async () => {
    const ids = async (sql: string, col: string) => {
      const { rows } = await client.query(sql);
      return [...new Set(rows.flatMap((r) => col.split(',').map((c) => r[c]).filter(Boolean)))].sort();
    };
    return {
      holdings: await ids(`select location_id from public.list_stock_holdings(p_limit => 200)`, 'location_id'),
      movements: await ids(`select from_location_id, to_location_id from public.list_stock_movements_by_seq(null, 200)`,
        'from_location_id,to_location_id'),
      transfers: (await client.query(`select id from public.list_transfers()`)).rows.map((r) => r.id),
      snapshots: await ids(`select location_id from public.stock_ledger_snapshots`, 'location_id'),
      batches: (await client.query(`select lot_number from public.batches order by 1`)).rows.map((r) => r.lot_number),
      serials: (await client.query(`select serial_string from public.serials order by 1`)).rows.map((r) => r.serial_string),
    };
  });
}

describe('stock detail is scoped to the departments and permissions a member holds', () => {
  it('shows a member with no keys no stock detail at all', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const nobody = await w.member([], null);
      expect(await seen(client, nobody)).toEqual({
        holdings: [], movements: [], transfers: [], snapshots: [], batches: [], serials: [],
      });
    });
  });

  it('shows a member who handles stock in the Lab the Lab and its fridge, and nothing of the Pharmacy', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const tech = await w.member(['issue_stock'], w.lab);
      const s = await seen(client, tech);
      expect(s.holdings).toEqual([w.lab, w.fridge].sort());
      // The Lab-to-Pharmacy transfer's legs touch the fridge, so they show;
      // the Pharmacy's own receipts do not.
      expect(s.movements.every((id) => [w.lab, w.fridge, w.transit].includes(id))).toBe(true);
      expect(s.movements).toContain(w.fridge);
      expect(s.transfers).toEqual([w.transfer]);
      expect(s.snapshots).toEqual([w.lab]);
      expect(s.batches).toEqual(['LAB-LOT']);
      expect(s.serials).toEqual(['SN-LAB']);
    });
  });

  it('shows a member holding view_stock_detail at the Pharmacy the Pharmacy without any handling key', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const viewer = await w.member(['view_stock_detail'], w.pharmacy);
      const s = await seen(client, viewer);
      expect(s.holdings).toEqual([w.pharmacy]);
      expect(s.transfers).toEqual([w.transfer]);
      expect(s.snapshots).toEqual([w.pharmacy]);
      expect(s.batches).toEqual(['PHARM-LOT']);
      expect(s.serials).toEqual(['SN-PHARM']);
    });
  });

  it('shows an organisation-wide viewer everything, in-transit included', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const auditor = await w.member(['view_stock_detail'], null);
      const s = await seen(client, auditor);
      expect(s.holdings).toEqual([w.fridge, w.lab, w.pharmacy, w.transit].sort());
      expect(s.snapshots).toEqual([w.lab, w.pharmacy].sort());
      expect(s.batches).toEqual(['LAB-LOT', 'PHARM-LOT']);
      expect(s.serials).toEqual(['SN-LAB', 'SN-PHARM']);
    });
  });

  it('refuses a location the member cannot see exactly as one that does not exist', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const tech = await w.member(['issue_stock'], w.lab);
      await asUser(client, tech, async () => {
        for (const sql of [
          `select * from public.list_stock_holdings(null, $1)`,
          `select * from public.list_stock_movements(null, $1)`,
        ]) {
          const hidden = await expectRejection(client, sql, [w.pharmacy]);
          const absent = await expectRejection(client, sql, [randomUUID()]);
          expect(hidden.message).toBe(absent.message);
        }
        const hidden = await expectRejection(client, `select * from public.select_batches_fefo($1,$2,1)`, [w.bat, w.pharmacy]);
        const absent = await expectRejection(client, `select * from public.select_batches_fefo($1,$2,1)`, [w.bat, randomUUID()]);
        expect(hidden.message).toBe(absent.message);
        // Positive control: the Lab answers.
        const own = await client.query(`select * from public.list_stock_holdings(null, $1)`, [w.lab]);
        expect(own.rows.length).toBeGreaterThan(0);
      });
      const pharmTech = await w.member(['issue_stock'], w.pharmacy);
      await asUser(client, pharmTech, async () => {
        const hidden = await expectRejection(
          client, `select * from public.list_transfer_discrepancies($1)`, [randomUUID()]);
        expect(hidden.message).toMatch(/transfer not found/);
      });
    });
  });
});

describe('organisation-level checks need the key organisation-wide (A5)', () => {
  it('needs export_audit_log organisation-wide to read the audit log', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const scoped = await w.member(['export_audit_log'], w.lab);
      const orgWide = await w.member(['export_audit_log'], null);
      await asUser(client, scoped, async () => {
        const e = await expectRejection(client, `select * from public.list_audit_log()`);
        expect((e as Error & Code).code).toBe('42501');
      });
      await asUser(client, orgWide, async () => {
        const { rows } = await client.query(`select * from public.list_audit_log(p_limit => 200)`);
        expect(rows.length).toBeGreaterThan(0);
      });
    });
  });

  it('needs view_reports organisation-wide to reconcile an item across every location', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const scoped = await w.member(['view_reports'], w.lab);
      await asUser(client, scoped, async () => {
        const e = await expectRejection(client, `select * from steward_private.reconcile_holdings(null, $1)`, [w.qty]);
        expect((e as Error & Code).code).toBe('42501');
        // Positive control: its own location still reconciles.
        await client.query(`select * from steward_private.reconcile_holdings($1, $2)`, [w.lab, w.qty]);
      });
    });
  });

  it('needs manage_locations organisation-wide to create a new site', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const scoped = await w.member(['manage_locations'], w.lab);
      await asUser(client, scoped, async () => {
        const e = await expectRejection(client, `select public.create_location(null,'site','Rogue site','UTC')`);
        expect((e as Error & Code).code).toBe('42501');
        // Positive control: it may still create beneath its own scope.
        await client.query(`select public.create_location($1,'storage','Lab shelf')`, [w.lab]);
      });
    });
  });

  it('needs manage_item_catalogue organisation-wide to change the shared catalogue', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const scoped = await w.member(['manage_item_catalogue'], w.lab);
      const orgWide = await w.member(['manage_item_catalogue'], null);
      const unit = await asUser(client, w.admin, async () =>
        (await client.query(`select public.create_unit_of_measure('DS-ML','ml') as id`)).rows[0].id);
      for (const sql of [
        `select public.create_item('DS-NEW','New',null,null,'${unit}','quantity')`,
        `select public.create_item_category('DS cat')`,
        `select public.create_unit_of_measure('DS-L','litre')`,
        `select public.define_item_attribute('ds_attr','Attr','text')`,
        `select public.update_item('${w.qty}','Renamed',null,null,'quantity')`,
      ]) {
        await asUser(client, scoped, async () => {
          const e = await expectRejection(client, sql);
          expect(`${(e as Error & Code).code}: ${sql.slice(14, 40)}`).toMatch(/^42501/);
        });
      }
      await asUser(client, orgWide, async () => {
        await client.query(`select public.create_item_category('DS cat 2')`);
      });
    });
  });

  it('reactivates a serial only for adjust_stock where it was disposed of', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      await asUser(client, w.admin, async () => {
        await client.query(`select public.record_movement($1,$2,null,1,'disposal','discarded',null,$3,$4)`,
          [w.ser, w.pharmacy, w.pharmSerial, randomUUID()]);
      });
      const labAdjuster = await w.member(['adjust_stock'], w.lab);
      const pharmAdjuster = await w.member(['adjust_stock'], w.pharmacy);
      await asUser(client, labAdjuster, async () => {
        const e = await expectRejection(client, `select public.reactivate_serial($1,'repaired')`, [w.pharmSerial]);
        expect((e as Error & Code).code).toBe('42501');
      });
      await asUser(client, pharmAdjuster, async () => {
        await client.query(`select public.reactivate_serial($1,'repaired')`, [w.pharmSerial]);
      });
    });
  });

  it('allows backdating only where the member holds backdate_movement', async () => {
    await withRollback(async (client) => {
      const w = await world(client);
      const user = await w.member(['receive_stock'], null);
      const role = await client.query(
        `insert into public.roles (org_id,name,permissions) values ($1,'Backdater','{backdate_movement}') returning id`,
        [w.orgId]);
      await client.query(
        `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id) values ($1,$2,$3,$4)`,
        [w.orgId, user, role.rows[0].id, w.lab]);
      const old = `select public.record_movement($1,null,$2,1,'receipt','purchase',null,null,$3,null,now() - interval '100 hours')`;
      await asUser(client, user, async () => {
        const e = await expectRejection(client, old, [w.qty, w.pharmacy, randomUUID()]);
        expect(e.message).toMatch(/backdate_movement/);
        await client.query(old, [w.qty, w.lab, randomUUID()]);
      });
    });
  });
});

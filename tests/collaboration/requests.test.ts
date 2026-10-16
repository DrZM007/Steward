/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Collaboration stage, Part C: requests and approvals
 * (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 5; design
 * section 6.8).
 *
 * A request is a state machine like a transfer: mutable, changed only by its
 * functions, each status tied to its fields by a CHECK so an inconsistent row
 * cannot exist on any path. Six states (Q3): requested, approved, declined,
 * cancelled, fulfilled, and closed for a part delivery that was then stopped.
 * Fulfilled means dispatched (Q4); a request is fulfilled through transfers,
 * which carry its id.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asOwner, asDefinerFor, expectRejection } from '../helpers/db';
import {
  ALL,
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

type Places = Awaited<ReturnType<typeof seedTwoSites>>;

/** An item and the two-site organisation, built by `userId`, its administrator. */
async function world(client: PoolClient, userId: string, tag: string) {
  let p = {} as Places;
  let item = '';
  await asUser(client, userId, async () => {
    p = await seedTwoSites(client, tag);
    item = await seedItem(client, tag);
  });
  return { p, item };
}

/**
 * A request row inserted directly as the owner, past every function, for
 * testing the table's own guards: only a CHECK or a key can stop these.
 */
function requestInsert(orgId: string, item: string, p: Places, fields: Record<string, unknown>) {
  const row: Record<string, unknown> = {
    org_id: orgId,
    item_id: item,
    requesting_location_id: p.clinic,
    supplying_location_id: p.pharmacy,
    quantity_requested: 10,
    client_generated_id: randomUUID(),
    ...fields,
  };
  const cols = Object.keys(row);
  return {
    sql: `insert into public.requests (${cols.join(',')})
          values (${cols.map((_, i) => `$${i + 1}`).join(',')}) returning id`,
    params: Object.values(row),
  };
}

async function ownerRequest(
  client: PoolClient,
  orgId: string,
  item: string,
  p: Places,
  fields: Record<string, unknown> = {},
) {
  const { sql, params } = requestInsert(orgId, item, p, fields);
  const { rows } = await client.query(sql, params);
  return rows[0].id as string;
}

async function refusedRequest(
  client: PoolClient,
  orgId: string,
  item: string,
  p: Places,
  fields: Record<string, unknown>,
) {
  const { sql, params } = requestInsert(orgId, item, p, fields);
  return expectRejection(client, sql, params);
}

const NOW = new Date().toISOString();
const CONSISTENT: Record<string, Record<string, unknown>> = {
  requested: {},
  approved: { status: 'approved', quantity_approved: 8, quantity_dispatched: 3, decided_at: NOW },
  declined: { status: 'declined', decided_at: NOW, closed_at: NOW, decision_reason: 'None spare' },
  cancelled: { status: 'cancelled', closed_at: NOW, decision_reason: 'No longer needed' },
  fulfilled: {
    status: 'fulfilled', quantity_approved: 8, quantity_dispatched: 8, decided_at: NOW, closed_at: NOW,
  },
  closed: {
    status: 'closed', quantity_approved: 8, quantity_dispatched: 3, decided_at: NOW, closed_at: NOW,
    decision_reason: 'Stopped part way',
  },
};

describe('request records', () => {
  it('accepts a consistent request row in every status', async () => {
    // The permitted twin of every refusal below: a guard that only blocks is an outage.
    await withRollback(async (client) => {
      const { orgId, userId } = await newOrg(client);
      const { p, item } = await world(client, userId, 'RQ1');
      for (const [status, fields] of Object.entries(CONSISTENT)) {
        const id = await ownerRequest(client, orgId, item, p, fields);
        const { rows } = await client.query(`select status from public.requests where id = $1`, [id]);
        expect(rows[0].status).toBe(status);
      }
    });
  });

  it('refuses a status that contradicts its fields', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await newOrg(client);
      const { p, item } = await world(client, userId, 'RQ2');
      const contradictions: Array<Record<string, unknown>> = [
        { status: 'approved', decided_at: NOW }, // approved with no approved quantity
        { decided_at: NOW }, // requested, yet decided
        { status: 'declined', decided_at: NOW, closed_at: NOW }, // declined without a reason
        { status: 'fulfilled', quantity_approved: 8, quantity_dispatched: 5, decided_at: NOW, closed_at: NOW },
        { status: 'closed', quantity_approved: 8, quantity_dispatched: 3, decided_at: NOW, closed_at: NOW },
        { status: 'cancelled', quantity_approved: 8, quantity_dispatched: 3, decided_at: NOW, closed_at: NOW,
          decision_reason: 'x' }, // cancelled after something left
      ];
      for (const fields of contradictions) {
        const error = await refusedRequest(client, orgId, item, p, fields);
        expect(codeOf(error), JSON.stringify(fields)).toBe('23514');
      }
    });
  });

  it('refuses impossible quantities, one endpoint twice, and an unclean or oversized note', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await newOrg(client);
      const { p, item } = await world(client, userId, 'RQ3');
      const bad: Array<Record<string, unknown>> = [
        { quantity_requested: 0 },
        { quantity_requested: 'NaN' },
        { status: 'approved', quantity_approved: 11, decided_at: NOW }, // above the request
        { status: 'approved', quantity_approved: 'NaN', decided_at: NOW },
        { requesting_location_id: p.pharmacy }, // the same place at both ends
        { note: 'x'.repeat(2001) },
        { note: 'right-to-left ‮ override' },
      ];
      for (const fields of bad) {
        const error = await refusedRequest(client, orgId, item, p, fields);
        expect(codeOf(error), JSON.stringify(fields).slice(0, 80)).toBe('23514');
      }
      // The permitted twins: a 2,000-character note, and one with a newline and a tab.
      await ownerRequest(client, orgId, item, p, { note: 'x'.repeat(2000) });
      await ownerRequest(client, orgId, item, p, { note: 'For Tuesday\n\tbefore noon' });
    });
  });

  it("refuses a request pointing into another organisation's rows", async () => {
    await withRollback(async (client) => {
      const victim = await newOrg(client);
      const theirs = await world(client, victim.userId, 'RQ4V');
      const { orgId, userId } = await newOrg(client);
      const mine = await world(client, userId, 'RQ4A');
      for (const fields of [
        { item_id: theirs.item },
        { requesting_location_id: theirs.p.clinic },
        { supplying_location_id: theirs.p.pharmacy },
      ]) {
        const error = await refusedRequest(client, orgId, mine.item, mine.p, fields);
        expect(codeOf(error), Object.keys(fields)[0]).toBe('23503');
      }
    });
  });

  it('links a transfer only to a request of its own organisation', async () => {
    await withRollback(async (client) => {
      const victim = await newOrg(client);
      const theirs = await world(client, victim.userId, 'RQ5V');
      const theirRequest = await ownerRequest(client, victim.orgId, theirs.item, theirs.p);
      const { orgId, userId } = await newOrg(client);
      const { p, item } = await world(client, userId, 'RQ5A');
      const myRequest = await ownerRequest(client, orgId, item, p);
      let transferId = '';
      await asUser(client, userId, async () => {
        await receive(client, item, p.pharmacy, 5);
        const { rows } = await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4,null) as id`,
          [item, p.pharmacy, p.clinic, randomUUID()],
        );
        transferId = rows[0].id;
      });
      const error = await expectRejection(
        client, `update public.transfers set request_id = $1 where id = $2`, [theirRequest, transferId]);
      expect(codeOf(error)).toBe('23503');
      await client.query(`update public.transfers set request_id = $1 where id = $2`, [myRequest, transferId]);
    });
  });

  it('keeps one key namespace across requests, transfers and movements', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await newOrg(client);
      const { p, item } = await world(client, userId, 'RQ6');
      const requestKey = randomUUID();
      await ownerRequest(client, orgId, item, p, { client_generated_id: requestKey });
      const transferKey = randomUUID();
      await asUser(client, userId, async () => {
        await receive(client, item, p.pharmacy, 5);
        await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4,null)`,
          [item, p.pharmacy, p.clinic, transferKey],
        );
      });
      await asDefinerFor(client, userId, async () => {
        const check = `select steward_private.refuse_foreign_key_use($1,$2)`;
        // A request's key is refused to every other kind of operation ...
        for (const kind of ['transfer', 'movement', 'fefo', 'transfer_leg']) {
          const error = await expectRejection(client, check, [requestKey, kind]);
          expect(codeOf(error), kind).toBe('22023');
          expect(error.message, kind).toMatch(/already used for a different operation/);
        }
        // ... and another operation's key is refused to a request.
        const taken = await expectRejection(client, check, [transferKey, 'request']);
        expect(codeOf(taken)).toBe('22023');
        expect(taken.message).toMatch(/already used for a different operation/);
        // A fresh key is a request's to use, and a request's own key is its own.
        await client.query(check, [randomUUID(), 'request']);
        await client.query(check, [requestKey, 'request']);
      });
    });
  });

  it('lets no client role read requests directly', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        const error = await expectRejection(client, `select * from public.requests`);
        expect(codeOf(error)).toBe('42501');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// The request functions.
// ---------------------------------------------------------------------------

async function raise(
  client: PoolClient,
  item: string,
  requesting: string,
  supplying: string,
  quantity: number,
  options: { note?: string | null; key?: string } = {},
) {
  const { rows } = await client.query(`select public.raise_request($1,$2,$3,$4,$5,$6) as id`, [
    item,
    requesting,
    supplying,
    quantity,
    options.note ?? null,
    options.key ?? randomUUID(),
  ]);
  return rows[0].id as string;
}

async function approve(client: PoolClient, id: string, quantity: number) {
  await client.query(`select public.approve_request($1,$2)`, [id, quantity]);
}

async function fulfil(
  client: PoolClient,
  id: string,
  source: string,
  quantity: number,
  options: { reason?: string | null; batch?: string | null; serial?: string | null; key?: string } = {},
) {
  const { rows } = await client.query(
    `select public.fulfil_request($1,$2,$3,$4,$5,$6,$7) as ids`,
    [id, source, quantity, options.reason ?? null, options.batch ?? null, options.serial ?? null,
      options.key ?? randomUUID()],
  );
  return rows[0].ids as string[];
}

/** The request row, read as the owner: a fact about data, not access. */
async function requestRow(client: PoolClient, id: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(`select * from public.requests where id = $1`, [id]);
    return rows[0];
  });
}

async function transfersOf(client: PoolClient, id: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select * from public.transfers where request_id = $1 order by dispatched_at, client_generated_id`,
      [id],
    );
    return rows;
  });
}

async function notified(client: PoolClient, subjectId: string, type: string) {
  return asOwner(client, async () => {
    const { rows } = await client.query(
      `select recipient_user_id from public.notifications where subject_id = $1 and type = $2`,
      [subjectId, type],
    );
    return rows.map((r) => r.recipient_user_id as string).sort();
  });
}

/** An organisation, its administrator, the two-site world and a quantity-tracked item. */
async function scene(client: PoolClient, tag: string) {
  const { orgId, userId: admin } = await newOrg(client);
  const { p, item } = await world(client, admin, tag);
  return { orgId, admin, p, item };
}

describe('raising a request', () => {
  it('raises with raise_request at the requesting place or above it, and audits it', async () => {
    await withRollback(async (client) => {
      const { orgId, p, item } = await scene(client, 'RF1');
      const atClinic = await addMember(client, orgId, ['raise_request'], p.clinic);
      const atSite = await addMember(client, orgId, ['raise_request'], p.s1);
      const atLab = await addMember(client, orgId, ['raise_request'], p.lab);
      let first = '';
      await asUser(client, atClinic, async () => {
        first = await raise(client, item, p.clinic, p.pharmacy, 4, { note: 'For the Tuesday clinic' });
      });
      await asUser(client, atSite, async () => {
        await raise(client, item, p.clinic, p.pharmacy, 2);
      });
      await asUser(client, atLab, async () => {
        const error = await expectRejection(
          client, `select public.raise_request($1,$2,$3,4,null,$4)`, [item, p.clinic, p.pharmacy, randomUUID()]);
        expect(codeOf(error)).toBe('42501');
        expect(error.message).toMatch(/raise_request/);
      });
      expect(await requestRow(client, first)).toMatchObject({
        status: 'requested',
        raised_by: atClinic,
        note: 'For the Tuesday clinic',
        quantity_dispatched: '0.000000',
      });
      const { rows } = await client.query(
        `select count(*)::int as n from public.audit_log where entity_id = $1 and action = 'raise_request'`,
        [first],
      );
      expect(rows[0].n).toBe(1);
    });
  });

  it('refuses nested places, places in transit or deactivated, and impossible quantities', async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RF2');
      let discrete = '';
      await asUser(client, admin, async () => {
        discrete = await seedItem(client, 'RF2D', 'quantity', { discrete: true });
      });
      const transit = (
        await client.query(`select id from public.locations where org_id = $1 and kind = 'in_transit'`, [orgId])
      ).rows[0].id as string;
      const closedLab = p.lab;
      await client.query(`update public.locations set is_active = false where id = $1`, [closedLab]);
      await asUser(client, admin, async () => {
        const sql = `select public.raise_request($1,$2,$3,$4,null,$5)`;
        const cases: Array<[unknown[], string]> = [
          [[item, p.fridge, p.pharmacy, 1], '22023'], // the fridge is inside the pharmacy
          [[item, p.pharmacy, p.fridge, 1], '22023'],
          [[item, transit, p.pharmacy, 1], '42704'],
          [[item, p.clinic, transit, 1], '42704'],
          [[item, closedLab, p.pharmacy, 1], '55000'],
          [[discrete, p.clinic, p.pharmacy, 2.5], '22023'],
          [[item, p.clinic, p.pharmacy, 0], '22023'],
          [[item, p.clinic, p.pharmacy, 'NaN'], '22023'],
        ];
        for (const [args, code] of cases) {
          const error = await expectRejection(client, sql, [...args, randomUUID()]);
          expect(codeOf(error), JSON.stringify(args.slice(1))).toBe(code);
        }
        // The permitted twin: a whole number of a discrete unit.
        await raise(client, discrete, p.clinic, p.pharmacy, 2);
      });
    });
  });

  it("refuses another organisation's item or place to raise_request exactly as absent ones", async () => {
    await withRollback(async (client) => {
      const victim = await scene(client, 'RF3V');
      const me = await scene(client, 'RF3A');
      await asUser(client, me.admin, async () => {
        const sql = `select public.raise_request($1,$2,$3,1,null,$4)`;
        const pairs: Array<[unknown[], unknown[]]> = [
          [[victim.item, me.p.clinic, me.p.pharmacy], [randomUUID(), me.p.clinic, me.p.pharmacy]],
          [[me.item, victim.p.clinic, me.p.pharmacy], [me.item, randomUUID(), me.p.pharmacy]],
          [[me.item, me.p.clinic, victim.p.pharmacy], [me.item, me.p.clinic, randomUUID()]],
        ];
        for (const [foreignArgs, absentArgs] of pairs) {
          const foreign = await expectRejection(client, sql, [...foreignArgs, randomUUID()]);
          const absent = await expectRejection(client, sql, [...absentArgs, randomUUID()]);
          expect(codeOf(foreign)).not.toBe('42883');
          expect(codeOf(foreign)).toBe('42704');
          expect(foreign.message).toBe(absent.message);
        }
      });
    });
  });

  it("replays a raise, and refuses its key for a different request or another operation's key", async () => {
    await withRollback(async (client) => {
      const { admin, p, item } = await scene(client, 'RF4');
      await asUser(client, admin, async () => {
        const key = randomUUID();
        const id = await raise(client, item, p.clinic, p.pharmacy, 4, { key });
        expect(await raise(client, item, p.clinic, p.pharmacy, 4, { key })).toBe(id);
        const reused = await expectRejection(
          client, `select public.raise_request($1,$2,$3,5,null,$4)`, [item, p.clinic, p.pharmacy, key]);
        expect(codeOf(reused)).toBe('22023');

        await receive(client, item, p.pharmacy, 5);
        const transferKey = randomUUID();
        await client.query(
          `select public.dispatch_transfer($1,$2,$3,1,'transfer',null,null,$4,null)`,
          [item, p.pharmacy, p.lab, transferKey]);
        const taken = await expectRejection(
          client, `select public.raise_request($1,$2,$3,1,null,$4)`, [item, p.clinic, p.pharmacy, transferKey]);
        expect(codeOf(taken)).toBe('22023');
      });
    });
  });

  it("notifies the supplying place's approvers and not the raiser", async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RF5');
      const raiser = await addMember(client, orgId, ['raise_request', 'approve_request'], p.clinic);
      const pharmacyApprover = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      const labApprover = await addMember(client, orgId, ['approve_request'], p.lab);
      let id = '';
      await asUser(client, raiser, async () => {
        id = await raise(client, item, p.clinic, p.pharmacy, 3);
      });
      const got = await notified(client, id, 'request_raised');
      expect(got).toEqual([admin, pharmacyApprover].sort());
      expect(got).not.toContain(labApprover);
      expect(got).not.toContain(raiser);
    });
  });
});

describe('deciding a request', () => {
  it('approves with approve_request at the supplying place, in part if it chooses', async () => {
    await withRollback(async (client) => {
      const { orgId, p, item } = await scene(client, 'RD1');
      const raiser = await addMember(client, orgId, ['raise_request'], p.clinic);
      const approver = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      const elsewhere = await addMember(client, orgId, ['approve_request'], p.lab);
      let id = '';
      await asUser(client, raiser, async () => {
        id = await raise(client, item, p.clinic, p.pharmacy, 10);
      });
      await asUser(client, elsewhere, async () => {
        const error = await expectRejection(client, `select public.approve_request($1,6)`, [id]);
        expect(codeOf(error)).toBe('42501');
      });
      await asUser(client, approver, async () => {
        await approve(client, id, 6);
      });
      expect(await requestRow(client, id)).toMatchObject({
        status: 'approved', quantity_approved: '6.000000', decided_by: approver,
      });
      expect(await notified(client, id, 'request_approved')).toEqual([raiser]);
    });
  });

  it('refuses approving above the request; approving twice is harmless for the same quantity only', async () => {
    await withRollback(async (client) => {
      const { admin, p, item } = await scene(client, 'RD2');
      await asUser(client, admin, async () => {
        const id = await raise(client, item, p.clinic, p.pharmacy, 10);
        const above = await expectRejection(client, `select public.approve_request($1,11)`, [id]);
        expect(codeOf(above)).toBe('22023');
        await approve(client, id, 6);
        await approve(client, id, 6);
        const other = await expectRejection(client, `select public.approve_request($1,5)`, [id]);
        expect(codeOf(other)).toBe('22023');
        expect((await requestRow(client, id)).quantity_approved).toBe('6.000000');
      });
    });
  });

  it('declines with a reason, notifies the raiser, and declines only what is still requested', async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RD3');
      const raiser = await addMember(client, orgId, ['raise_request'], p.clinic);
      let id = '';
      let approvedId = '';
      await asUser(client, raiser, async () => {
        id = await raise(client, item, p.clinic, p.pharmacy, 2);
        approvedId = await raise(client, item, p.clinic, p.pharmacy, 2);
      });
      await asUser(client, admin, async () => {
        const blank = await expectRejection(client, `select public.decline_request($1,'  ')`, [id]);
        expect(codeOf(blank)).toBe('22023');
        await client.query(`select public.decline_request($1,'None to spare this week')`, [id]);
        await approve(client, approvedId, 2);
        const late = await expectRejection(client, `select public.decline_request($1,'Too late')`, [approvedId]);
        expect(codeOf(late)).toBe('55000');
      });
      expect(await requestRow(client, id)).toMatchObject({
        status: 'declined', decision_reason: 'None to spare this week', decided_by: admin,
      });
      expect(await notified(client, id, 'request_declined')).toEqual([raiser]);
    });
  });

  it('cancels from either side with a reason: cancelled before dispatch, closed after part of it', async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RD4');
      const raiser = await addMember(client, orgId, ['raise_request'], p.clinic);
      const approver = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      const bystander = await addMember(client, orgId, ['issue_stock'], p.lab);
      let early = '';
      let late = '';
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 10);
      });
      await asUser(client, raiser, async () => {
        early = await raise(client, item, p.clinic, p.pharmacy, 3);
        late = await raise(client, item, p.clinic, p.pharmacy, 6);
      });
      await asUser(client, bystander, async () => {
        const error = await expectRejection(client, `select public.cancel_request($1,'Not mine')`, [early]);
        expect(codeOf(error)).toBe('42501');
      });
      await asUser(client, raiser, async () => {
        await client.query(`select public.cancel_request($1,'No longer needed')`, [early]);
      });
      await asUser(client, admin, async () => {
        await approve(client, late, 6);
        await fulfil(client, late, p.pharmacy, 2);
      });
      await asUser(client, approver, async () => {
        await client.query(`select public.cancel_request($1,'Rest is spoken for')`, [late]);
      });
      expect(await requestRow(client, early)).toMatchObject({ status: 'cancelled', closed_by: raiser });
      expect(await requestRow(client, late)).toMatchObject({
        status: 'closed', quantity_dispatched: '2.000000', closed_by: approver,
      });
      // The other side hears of it; the canceller does not.
      expect(await notified(client, early, 'request_cancelled')).toContain(approver);
      expect(await notified(client, early, 'request_cancelled')).not.toContain(raiser);
      expect(await notified(client, late, 'request_cancelled')).toContain(raiser);
    });
  });

  it("refuses another organisation's request to every request function exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await scene(client, 'RD5V');
      let theirs = '';
      await asUser(client, victim.admin, async () => {
        theirs = await raise(client, victim.item, victim.p.clinic, victim.p.pharmacy, 2);
      });
      const me = await scene(client, 'RD5A');
      await asUser(client, me.admin, async () => {
        const calls = [
          `select public.approve_request($1,1)`,
          `select public.decline_request($1,'No')`,
          `select public.cancel_request($1,'No')`,
          `select public.fulfil_request($1,'${me.p.pharmacy}',1,null,null,null,'${randomUUID()}')`,
        ];
        for (const sql of calls) {
          const foreign = await expectRejection(client, sql, [theirs]);
          const absent = await expectRejection(client, sql, [randomUUID()]);
          expect(codeOf(foreign), sql).not.toBe('42883');
          expect(codeOf(foreign), sql).toBe('42704');
          expect(foreign.message, sql).toBe(absent.message);
        }
        // fulfil_request's source place, on a request of my own.
        await receive(client, me.item, me.p.pharmacy, 2);
        const mine = await raise(client, me.item, me.p.clinic, me.p.pharmacy, 1);
        await approve(client, mine, 1);
        const sql = `select public.fulfil_request($1,$2,1,null,null,null,$3)`;
        const foreign = await expectRejection(client, sql, [mine, victim.p.pharmacy, randomUUID()]);
        const absent = await expectRejection(client, sql, [mine, randomUUID(), randomUUID()]);
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
    });
  });
});

describe('fulfilling a request', () => {
  it('fulfils from a place beneath the supplying department, and never from outside it', async () => {
    await withRollback(async (client) => {
      const { admin, p, item } = await scene(client, 'RU1');
      let id = '';
      await asUser(client, admin, async () => {
        await receive(client, item, p.fridge, 5);
        await receive(client, item, p.lab, 5);
        id = await raise(client, item, p.clinic, p.pharmacy, 4);
        await approve(client, id, 4);
        const outside = await expectRejection(
          client, `select public.fulfil_request($1,$2,4,null,null,null,$3)`, [id, p.lab, randomUUID()]);
        expect(codeOf(outside)).toBe('22023');
        const ids = await fulfil(client, id, p.fridge, 4);
        expect(ids).toHaveLength(1);
      });
      const [t] = await transfersOf(client, id);
      expect(t).toMatchObject({ from_location_id: p.fridge, to_location_id: p.clinic, request_id: id });
      expect(await requestRow(client, id)).toMatchObject({
        status: 'fulfilled', quantity_dispatched: '4.000000', closed_by: admin,
      });
      // The administrator raised and fulfilled it: nobody is told of their own act.
      expect(await notified(client, id, 'request_fulfilled')).toEqual([]);
    });
  });

  it('fulfils a batch-tracked item across batches in first-expiring-first order', async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p } = await scene(client, 'RU2');
      const raiser = await addMember(client, orgId, ['raise_request'], p.clinic);
      let id = '';
      let early = '';
      let later = '';
      let item = '';
      await asUser(client, admin, async () => {
        item = await seedItem(client, 'RU2B', 'batch');
        early = await seedBatch(client, item, 'EARLY', '2030-01-01');
        later = await seedBatch(client, item, 'LATER', '2031-01-01');
        await receive(client, item, p.pharmacy, 5, later);
        await receive(client, item, p.pharmacy, 3, early);
      });
      await asUser(client, raiser, async () => {
        id = await raise(client, item, p.clinic, p.pharmacy, 6);
      });
      await asUser(client, admin, async () => {
        await approve(client, id, 6);
        expect(await fulfil(client, id, p.pharmacy, 6)).toHaveLength(2);
      });
      const ts = await transfersOf(client, id);
      const byBatch = Object.fromEntries(ts.map((t) => [t.batch_id, Number(t.quantity)]));
      expect(byBatch).toEqual({ [early]: 3, [later]: 3 });
      expect((await requestRow(client, id)).status).toBe('fulfilled');
      expect(await notified(client, id, 'request_fulfilled')).toEqual([raiser]);
    });
  });

  it('refuses dispatching more than the approved remainder, and changes nothing', async () => {
    await withRollback(async (client) => {
      const { admin, p, item } = await scene(client, 'RU3');
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 10);
        const id = await raise(client, item, p.clinic, p.pharmacy, 8);
        await approve(client, id, 6);
        await fulfil(client, id, p.pharmacy, 2);
        const above = await expectRejection(
          client, `select public.fulfil_request($1,$2,5,null,null,null,$3)`, [id, p.pharmacy, randomUUID()]);
        expect(codeOf(above)).toBe('22023');
        expect((await requestRow(client, id)).quantity_dispatched).toBe('2.000000');
        expect(await transfersOf(client, id)).toHaveLength(1);
      });
    });
  });

  it('replays a fulfil and moves nothing twice, and refuses its key for a different one', async () => {
    await withRollback(async (client) => {
      const { admin, p } = await scene(client, 'RU4');
      await asUser(client, admin, async () => {
        const item = await seedItem(client, 'RU4B', 'batch');
        const a = await seedBatch(client, item, 'A', '2030-01-01');
        const b = await seedBatch(client, item, 'B', '2031-01-01');
        await receive(client, item, p.pharmacy, 2, a);
        await receive(client, item, p.pharmacy, 8, b);
        const id = await raise(client, item, p.clinic, p.pharmacy, 9);
        await approve(client, id, 9);
        const key = randomUUID();
        const first = await fulfil(client, id, p.pharmacy, 5, { key });
        expect(first).toHaveLength(2);
        expect(await fulfil(client, id, p.pharmacy, 5, { key })).toEqual(first);
        expect((await requestRow(client, id)).quantity_dispatched).toBe('5.000000');
        const reused = await expectRejection(
          client, `select public.fulfil_request($1,$2,1,null,null,null,$3)`, [id, p.pharmacy, key]);
        expect(codeOf(reused)).toBe('22023');
      });
    });
  });

  it('refuses a reason code of another system type, and uses the transfer code by default', async () => {
    await withRollback(async (client) => {
      const { admin, p, item } = await scene(client, 'RU5');
      let id = '';
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 5);
        id = await raise(client, item, p.clinic, p.pharmacy, 2);
        await approve(client, id, 2);
        const wrong = await expectRejection(
          client, `select public.fulfil_request($1,$2,1,'purchase',null,null,$3)`, [id, p.pharmacy, randomUUID()]);
        expect(codeOf(wrong)).toBe('22023');
        await fulfil(client, id, p.pharmacy, 2);
      });
      expect((await transfersOf(client, id))[0].reason_code).toBe('transfer');
    });
  });

  it('needs only the transfer key at the source to fulfil, and approve_request alone is not enough', async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RU6');
      const clerk = await addMember(client, orgId, ['transfer_within_site'], p.pharmacy);
      const approverOnly = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      let id = '';
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 5);
        id = await raise(client, item, p.clinic, p.pharmacy, 3);
        await approve(client, id, 3);
      });
      await asUser(client, approverOnly, async () => {
        const error = await expectRejection(
          client, `select public.fulfil_request($1,$2,3,null,null,null,$3)`, [id, p.pharmacy, randomUUID()]);
        expect(codeOf(error)).toBe('42501');
      });
      await asUser(client, clerk, async () => {
        await fulfil(client, id, p.pharmacy, 3);
      });
      expect((await requestRow(client, id)).status).toBe('fulfilled');
    });
  });

  it('lets the requesting department receive with the key at the destination only', async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RU7');
      const receiver = await addMember(client, orgId, ['transfer_within_site'], p.clinic);
      let id = '';
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 5);
        id = await raise(client, item, p.clinic, p.pharmacy, 3);
        await approve(client, id, 3);
        await fulfil(client, id, p.pharmacy, 3);
      });
      const [t] = await transfersOf(client, id);
      await asUser(client, receiver, async () => {
        await client.query(`select public.receive_transfer($1,3,$2)`, [t.id, randomUUID()]);
      });
      expect((await transfersOf(client, id))[0].status).toBe('received');
    });
  });

  it("reopens the remainder when a request's transfer is cancelled", async () => {
    await withRollback(async (client) => {
      const { admin, p, item } = await scene(client, 'RU8');
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 10);
        // Fulfilled, then the transfer cancelled: back to approved, all of it open.
        const whole = await raise(client, item, p.clinic, p.pharmacy, 4);
        await approve(client, whole, 4);
        const [t1] = await fulfil(client, whole, p.pharmacy, 4);
        await client.query(`select public.cancel_transfer($1,'Wrong box',$2)`, [t1, randomUUID()]);
        expect(await requestRow(client, whole)).toMatchObject({
          status: 'approved', quantity_dispatched: '0.000000', closed_at: null, closed_by: null,
        });
        // Closed after part of it, then that part's transfer cancelled: cancelled.
        const part = await raise(client, item, p.clinic, p.pharmacy, 4);
        await approve(client, part, 4);
        const [t2] = await fulfil(client, part, p.pharmacy, 1);
        await client.query(`select public.cancel_request($1,'Stopped')`, [part]);
        await client.query(`select public.cancel_transfer($1,'Not sent after all',$2)`, [t2, randomUUID()]);
        expect(await requestRow(client, part)).toMatchObject({
          status: 'cancelled', quantity_dispatched: '0.000000',
        });
      });
    });
  });

  it('fulfils a serial-tracked item one named serial at a time', async () => {
    await withRollback(async (client) => {
      const { admin, p } = await scene(client, 'RU9');
      await asUser(client, admin, async () => {
        const item = await seedItem(client, 'RU9S', 'serial');
        const { rows } = await client.query(`select public.create_serial($1,'SN-1',null) as id`, [item]);
        await receive(client, item, p.pharmacy, 1, null, rows[0].id);
        const id = await raise(client, item, p.clinic, p.pharmacy, 1);
        await approve(client, id, 1);
        const unnamed = await expectRejection(
          client, `select public.fulfil_request($1,$2,1,null,null,null,$3)`, [id, p.pharmacy, randomUUID()]);
        expect(codeOf(unnamed)).toBe('22023');
        await fulfil(client, id, p.pharmacy, 1, { serial: rows[0].id });
        expect((await requestRow(client, id)).status).toBe('fulfilled');
      });
    });
  });
});

describe('listing requests', () => {
  async function listed(client: PoolClient, awaitingMe = false, after: string | null = null, limit = 50) {
    const { rows } = await client.query(`select * from public.list_requests(null,$1,$2,$3)`, [
      awaitingMe,
      after,
      limit,
    ]);
    return rows;
  }

  it('shows a request to its raiser, an approver without stock keys and stock handlers at either end, and no one else', async () => {
    await withRollback(async (client) => {
      const { orgId, p, item } = await scene(client, 'RL1');
      const raiser = await addMember(client, orgId, ['raise_request'], p.clinic);
      const approver = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      const clinicHandler = await addMember(client, orgId, ['issue_stock'], p.clinic);
      const pharmacyHandler = await addMember(client, orgId, ['receive_stock'], p.fridge);
      const labHandler = await addMember(client, orgId, ['issue_stock', 'raise_request', 'approve_request'], p.lab);
      let id = '';
      await asUser(client, raiser, async () => {
        id = await raise(client, item, p.clinic, p.pharmacy, 2);
      });
      for (const who of [raiser, approver, clinicHandler]) {
        await asUser(client, who, async () => {
          expect((await listed(client)).map((r) => r.id)).toEqual([id]);
        });
      }
      // A handler in the fridge sees stock beneath the pharmacy, not the pharmacy itself.
      await asUser(client, pharmacyHandler, async () => {
        expect(await listed(client)).toEqual([]);
      });
      await asUser(client, labHandler, async () => {
        expect(await listed(client)).toEqual([]);
      });
    });
  });

  it("narrows to the requests awaiting the caller's approval, and reports delivery", async () => {
    await withRollback(async (client) => {
      const { orgId, admin, p, item } = await scene(client, 'RL2');
      const approver = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      let waiting = '';
      let moving = '';
      await asUser(client, admin, async () => {
        await receive(client, item, p.pharmacy, 10);
        waiting = await raise(client, item, p.clinic, p.pharmacy, 2);
        moving = await raise(client, item, p.clinic, p.pharmacy, 5);
        await approve(client, moving, 5);
        const [t] = await fulfil(client, moving, p.pharmacy, 5);
        await client.query(`select public.receive_transfer($1,3,$2,'Two short')`, [t, randomUUID()]);
      });
      await asUser(client, approver, async () => {
        expect((await listed(client, true)).map((r) => r.id)).toEqual([waiting]);
        const row = (await listed(client)).find((r) => r.id === moving);
        expect(Number(row.quantity_received)).toBe(3);
        expect(Number(row.quantity_in_transit)).toBe(2);
      });
    });
  });

  it('shows list_requests only the caller organisation requests, and pages by keyset', async () => {
    await withRollback(async (client) => {
      const victim = await scene(client, 'RL3V');
      await asUser(client, victim.admin, async () => {
        await raise(client, victim.item, victim.p.clinic, victim.p.pharmacy, 1);
      });
      const me = await scene(client, 'RL3A');
      await asUser(client, me.admin, async () => {
        const mine = [];
        for (let i = 0; i < 3; i += 1) mine.push(await raise(client, me.item, me.p.clinic, me.p.pharmacy, 1));
        const all = await listed(client);
        expect(all.map((r) => r.id).sort()).toEqual([...mine].sort());
        const first = await listed(client, false, null, 2);
        const rest = await listed(client, false, first[1].id, 2);
        expect([...first, ...rest].map((r) => r.id)).toEqual(all.map((r) => r.id));
        const tooMany = await expectRejection(client, `select * from public.list_requests(null,false,null,201)`);
        expect(codeOf(tooMany)).toBe('22023');
      });
    });
  });

  it("refuses another organisation's request as a cursor exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await scene(client, 'RL4V');
      let theirs = '';
      await asUser(client, victim.admin, async () => {
        theirs = await raise(client, victim.item, victim.p.clinic, victim.p.pharmacy, 1);
      });
      const me = await scene(client, 'RL4A');
      await asUser(client, me.admin, async () => {
        const sql = `select * from public.list_requests(null,false,$1,50)`;
        const foreign = await expectRejection(client, sql, [theirs]);
        const absent = await expectRejection(client, sql, [randomUUID()]);
        expect(codeOf(foreign)).not.toBe('42883');
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Concurrency. Cannot use withRollback: the two fulfils must be genuinely
// concurrent, each seeing the other's committed effect. The ledger pins what
// it references, so this uses one fixed organisation with idempotent setup,
// clearing only what can be cleared (holdings, transfers, requests) first.
// ---------------------------------------------------------------------------

const REQUEST_RACE_ORG_ID = '00000000-0000-4000-8000-00000000c011';
const REQUEST_RACE_USER_ID = '00000000-0000-4000-8000-00000000c012';

describe('requests under concurrency', () => {
  it('lets exactly one of two simultaneous fulfils of the whole remainder succeed', async () => {
    const setup = await pool.connect();
    const orgId = REQUEST_RACE_ORG_ID;
    const userId = REQUEST_RACE_USER_ID;
    const claims = JSON.stringify({ sub: userId, role: 'authenticated' });
    try {
      await setup.query(`delete from public.stock_holdings where org_id = $1`, [orgId]);
      await setup.query(`delete from public.transfers where org_id = $1`, [orgId]);
      await setup.query(`delete from public.requests where org_id = $1`, [orgId]);
      await setup.query(
        `insert into public.organisations (id,name) values ($1,'Request race harness')
         on conflict (id) do nothing`,
        [orgId],
      );
      await setup.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)
         on conflict do nothing`,
        [orgId, userId],
      );
      let role = await setup.query(`select id from public.roles where org_id = $1 and name = 'Seeded'`, [orgId]);
      if (role.rowCount === 0) {
        role = await setup.query(
          `insert into public.roles (org_id,name,permissions)
           values ($1,'Seeded',$2::public.permission_key[]) returning id`,
          [orgId, ALL],
        );
      } else {
        await setup.query(`update public.roles set permissions = $2::public.permission_key[] where id = $1`, [
          role.rows[0].id,
          ALL,
        ]);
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
      let item = await setup.query(`select id from public.items where org_id = $1 and code = 'RACE-R'`, [orgId]);
      let site = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Request race site'`, [orgId]);
      let supplier = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Supplier'`, [orgId]);
      let requester = await setup.query(
        `select id from public.locations where org_id = $1 and name = 'Requester'`, [orgId]);
      if (item.rowCount === 0) {
        const unit = await setup.query(`select public.create_unit_of_measure('U-RACE-R','Unit') as id`);
        item = await setup.query(`select public.create_item('RACE-R','Item',null,null,$1,'quantity') as id`, [
          unit.rows[0].id,
        ]);
        site = await setup.query(
          `select public.create_location(null,'site','Request race site','Africa/Johannesburg') as id`);
        supplier = await setup.query(`select public.create_location($1,'department','Supplier') as id`, [
          site.rows[0].id,
        ]);
        requester = await setup.query(`select public.create_location($1,'department','Requester') as id`, [
          site.rows[0].id,
        ]);
      }
      const itemId = item.rows[0].id as string;
      const supplierId = supplier.rows[0].id as string;
      const requesterId = requester.rows[0].id as string;
      await setup.query(`select public.record_movement($1,null,$2,10,'receipt','purchase',null,null,$3)`, [
        itemId,
        supplierId,
        randomUUID(),
      ]);
      const r = await setup.query(`select public.raise_request($1,$2,$3,10,null,$4) as id`, [
        itemId,
        requesterId,
        supplierId,
        randomUUID(),
      ]);
      const requestId = r.rows[0].id as string;
      await setup.query(`select public.approve_request($1,10)`, [requestId]);
      await setup.query('commit');

      // Exact interleaving: A fulfils and holds the ledger lock; B starts and
      // blocks on it; A commits; only then does B proceed, and it must find the
      // request already fulfilled. Awaiting both together would deadlock the
      // TEST, not exercise the code.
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
        await a.query(`select public.fulfil_request($1,$2,10,null,null,null,$3)`, [
          requestId,
          supplierId,
          randomUUID(),
        ]);
        succeeded += 1;
        const bFulfil = b
          .query(`select public.fulfil_request($1,$2,10,null,null,null,$3)`, [requestId, supplierId, randomUUID()])
          .then(() => {
            succeeded += 1;
          })
          .catch((e: Error) => {
            refused = `${codeOf(e)} ${e.message}`;
          });
        await a.query('commit');
        await bFulfil;
        await b.query('rollback');
      } finally {
        a.release();
        b.release();
      }

      expect(succeeded).toBe(1);
      expect(refused).toMatch(/^55000 /);
      const after = await setup.query(
        `select status, quantity_dispatched::float8 as d from public.requests where id = $1`,
        [requestId],
      );
      expect(after.rows[0]).toEqual({ status: 'fulfilled', d: 10 });
      const held = await setup.query(
        `select coalesce(sum(quantity),0)::float8 as q from public.stock_holdings
          where org_id = $1 and location_id = $2`,
        [orgId, supplierId],
      );
      expect(held.rows[0].q).toBe(0);
    } finally {
      setup.release();
    }
  });
});

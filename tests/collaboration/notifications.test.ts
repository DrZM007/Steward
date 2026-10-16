/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Collaboration stage, Part B: in-app notifications
 * (docs/superpowers/plans/2026-10-16-collaboration-stage.md section 4; design
 * section 6.11, platform design section 6).
 *
 * One row per recipient, written inside the transaction of the event by an
 * internal helper that drops the actor and anyone who is not an active member.
 * The table grows without bound, so it is read only through list_notifications,
 * and a user reaches only their own notifications in their own organisation.
 */

import { describe, it, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asUser, asDefinerFor, expectRejection } from '../helpers/db';
import { codeOf, newOrg, addMember, seedItem, seedTwoSites, receive } from '../helpers/collaboration';

afterAll(async () => {
  await pool.end();
});

/** Raises a notification as `actor` would from inside a definer function. */
async function notify(client: PoolClient, actor: string, recipients: string[], subjectId = randomUUID()) {
  return asDefinerFor(client, actor, async () => {
    const { rows } = await client.query(
      `select steward_private.notify('request_raised','requests',$1,'{"quantity":3}'::jsonb,$2::uuid[]) as n`,
      [subjectId, recipients],
    );
    return rows[0].n as number;
  });
}

async function rowsFor(client: PoolClient, userId: string) {
  const { rows } = await client.query(
    `select * from public.notifications where recipient_user_id = $1 order by created_at, id`,
    [userId],
  );
  return rows;
}

async function list(client: PoolClient, unreadOnly = false, after: string | null = null, limit = 50) {
  const { rows } = await client.query(`select * from public.list_notifications($1,$2,$3)`, [
    unreadOnly,
    after,
    limit,
  ]);
  return rows;
}

describe('writing notifications', () => {
  it('drops the actor and non-members, and writes one row per recipient', async () => {
    await withRollback(async (client) => {
      const { orgId, userId: actor } = await newOrg(client);
      const peer = await addMember(client, orgId, ['issue_stock'], null);
      const lapsed = await addMember(client, orgId, ['issue_stock'], null);
      await client.query(`update public.memberships set is_active = false where user_id = $1`, [lapsed]);
      const outsider = (await newOrg(client)).userId;

      const written = await notify(client, actor, [actor, peer, peer, lapsed, outsider]);
      expect(written).toBe(1);
      const rows = await rowsFor(client, peer);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        org_id: orgId,
        type: 'request_raised',
        subject_table: 'requests',
        payload: { quantity: 3 },
        read_at: null,
      });
      expect(await rowsFor(client, actor)).toHaveLength(0);
      expect(await rowsFor(client, lapsed)).toHaveLength(0);
      expect(await rowsFor(client, outsider)).toHaveLength(0);
    });
  });

  it('finds the holders of a key at a place, its ancestors and organisation-wide', async () => {
    await withRollback(async (client) => {
      const { orgId, userId: admin } = await newOrg(client);
      let p = { lab: '', pharmacy: '', fridge: '', clinic: '', ward: '', s1: '', s2: '' };
      await asUser(client, admin, async () => {
        p = await seedTwoSites(client, 'NT2');
      });
      const atSite = await addMember(client, orgId, ['approve_request'], p.s1);
      const atPharmacy = await addMember(client, orgId, ['approve_request'], p.pharmacy);
      const atLab = await addMember(client, orgId, ['approve_request'], p.lab);
      const otherKey = await addMember(client, orgId, ['raise_request'], p.pharmacy);
      const lapsed = await addMember(client, orgId, ['approve_request'], null);
      await client.query(`update public.memberships set is_active = false where user_id = $1`, [lapsed]);

      const found = await asDefinerFor(client, admin, async () => {
        const { rows } = await client.query(
          `select steward_private.users_with_key_at('approve_request', $1) as users`,
          [p.fridge],
        );
        return (rows[0].users as string[]).sort();
      });
      expect(found).toEqual([admin, atSite, atPharmacy].sort());
      expect(found).not.toContain(atLab);
      expect(found).not.toContain(otherKey);
      expect(found).not.toContain(lapsed);
    });
  });

  it("refuses another organisation's location to users_with_key_at exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const victim = await newOrg(client);
      let theirs = '';
      await asUser(client, victim.userId, async () => {
        theirs = (await seedTwoSites(client, 'NT3V')).pharmacy;
      });
      const attacker = await newOrg(client);
      await asDefinerFor(client, attacker.userId, async () => {
        const sql = `select steward_private.users_with_key_at('approve_request', $1)`;
        const foreign = await expectRejection(client, sql, [theirs]);
        const absent = await expectRejection(client, sql, [randomUUID()]);
        expect(codeOf(foreign)).not.toBe('42883');
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
    });
  });

  it('keeps the notification helpers away from every client role', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname,
               has_function_privilege('authenticated', p.oid, 'execute')
                 or has_function_privilege('anon', p.oid, 'execute') as client
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private' and p.proname in ('notify', 'users_with_key_at')
        order by 1`);
      expect(rows.map((r) => r.proname)).toEqual(['notify', 'users_with_key_at']);
      expect(rows.filter((r) => r.client).map((r) => r.proname)).toEqual([]);
    });
  });
});

describe('reading notifications', () => {
  it("lists and counts only the caller's own notifications in their organisation", async () => {
    await withRollback(async (client) => {
      const { orgId, userId: actor } = await newOrg(client);
      const me = await addMember(client, orgId, ['issue_stock'], null);
      const colleague = await addMember(client, orgId, ['issue_stock'], null);
      await notify(client, actor, [me]);
      await notify(client, actor, [me, colleague]);
      await notify(client, actor, [colleague]);
      // Another organisation's row, written as the owner, carrying my user id:
      // only the organisation filter keeps it out.
      const other = await newOrg(client);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,false)`,
        [other.orgId, me],
      );
      await client.query(
        `insert into public.notifications (org_id,recipient_user_id,type,subject_table,subject_id)
         values ($1,$2,'request_raised','requests',$3)`,
        [other.orgId, me, randomUUID()],
      );

      await asUser(client, me, async () => {
        const mine = await list(client);
        expect(mine).toHaveLength(2);
        expect(mine.every((r) => r.recipient_user_id === me && r.org_id === orgId)).toBe(true);
        const { rows } = await client.query(`select public.count_unread_notifications() as n`);
        expect(rows[0].n).toBe(2);
      });
    });
  });

  it('pages newest first by keyset, filters unread, and refuses a page above 200', async () => {
    await withRollback(async (client) => {
      const { orgId, userId: actor } = await newOrg(client);
      const me = await addMember(client, orgId, ['issue_stock'], null);
      for (let i = 0; i < 3; i += 1) await notify(client, actor, [me]);
      await asUser(client, me, async () => {
        const all = await list(client);
        expect(all).toHaveLength(3);
        const first = await list(client, false, null, 2);
        const rest = await list(client, false, first[1].id, 2);
        expect([...first, ...rest].map((r) => r.id)).toEqual(all.map((r) => r.id));

        await client.query(`select public.mark_notification_read($1)`, [all[0].id]);
        expect((await list(client, true)).map((r) => r.id)).toEqual(all.slice(1).map((r) => r.id));

        const tooMany = await expectRejection(
          client, `select * from public.list_notifications(false,null,201)`);
        expect(codeOf(tooMany)).toBe('22023');
      });
    });
  });

  it("refuses another user's notification as a cursor exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const { orgId, userId: actor } = await newOrg(client);
      const me = await addMember(client, orgId, ['issue_stock'], null);
      const colleague = await addMember(client, orgId, ['issue_stock'], null);
      await notify(client, actor, [colleague]);
      const theirs = (await rowsFor(client, colleague))[0].id;
      await asUser(client, me, async () => {
        const sql = `select * from public.list_notifications(false,$1,50)`;
        const foreign = await expectRejection(client, sql, [theirs]);
        const absent = await expectRejection(client, sql, [randomUUID()]);
        expect(codeOf(foreign)).not.toBe('42883');
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
    });
  });

  it("marks a notification read, harmlessly twice, and refuses another user's exactly as an absent one", async () => {
    await withRollback(async (client) => {
      const { orgId, userId: actor } = await newOrg(client);
      const me = await addMember(client, orgId, ['issue_stock'], null);
      const colleague = await addMember(client, orgId, ['issue_stock'], null);
      await notify(client, actor, [me, colleague]);
      const mine = (await rowsFor(client, me))[0].id;
      const theirs = (await rowsFor(client, colleague))[0].id;
      await asUser(client, me, async () => {
        await client.query(`select public.mark_notification_read($1)`, [mine]);
        const first = (await list(client))[0].read_at;
        expect(first).not.toBeNull();
        await client.query(`select public.mark_notification_read($1)`, [mine]);
        expect((await list(client))[0].read_at).toEqual(first);

        const sql = `select public.mark_notification_read($1)`;
        const foreign = await expectRejection(client, sql, [theirs]);
        const absent = await expectRejection(client, sql, [randomUUID()]);
        expect(codeOf(foreign)).toBe('42704');
        expect(foreign.message).toBe(absent.message);
      });
      expect((await rowsFor(client, colleague))[0].read_at).toBeNull();
    });
  });

  it("marks all of the caller's notifications read and nobody else's", async () => {
    await withRollback(async (client) => {
      const { orgId, userId: actor } = await newOrg(client);
      const me = await addMember(client, orgId, ['issue_stock'], null);
      const colleague = await addMember(client, orgId, ['issue_stock'], null);
      await notify(client, actor, [me, colleague]);
      await notify(client, actor, [me]);
      await asUser(client, me, async () => {
        const { rows } = await client.query(`select public.mark_all_notifications_read() as n`);
        expect(rows[0].n).toBe(2);
        const { rows: unread } = await client.query(`select public.count_unread_notifications() as n`);
        expect(unread[0].n).toBe(0);
      });
      expect((await rowsFor(client, colleague))[0].read_at).toBeNull();
    });
  });

  it('lets no client role read notifications directly', async () => {
    await withRollback(async (client) => {
      const { userId } = await newOrg(client);
      await asUser(client, userId, async () => {
        const error = await expectRejection(client, `select * from public.notifications`);
        expect(codeOf(error)).toBe('42501');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Part D (plan section 6): transfers tell the other end, for every transfer,
// not only a request's (Q9).
// ---------------------------------------------------------------------------

async function typed(client: PoolClient, subjectId: string, type: string) {
  const { rows } = await client.query(
    `select recipient_user_id from public.notifications where subject_id = $1 and type = $2`,
    [subjectId, type],
  );
  return rows.map((r) => r.recipient_user_id as string).sort();
}

describe('transfer notifications', () => {
  it("tells the destination's receivers a transfer is on its way, and the dispatcher when it arrives", async () => {
    await withRollback(async (client) => {
      const { orgId, userId: admin } = await newOrg(client);
      let p = { lab: '', pharmacy: '', fridge: '', clinic: '', ward: '', s1: '', s2: '' };
      let item = '';
      await asUser(client, admin, async () => {
        p = await seedTwoSites(client, 'NT9');
        item = await seedItem(client, 'NT9');
        await receive(client, item, p.pharmacy, 5);
      });
      const dispatcher = await addMember(client, orgId, ['transfer_within_site'], p.pharmacy);
      const clinicReceiver = await addMember(client, orgId, ['transfer_within_site'], p.clinic);
      const clinicOther = await addMember(client, orgId, ['issue_stock'], p.clinic);
      let transfer = '';
      await asUser(client, dispatcher, async () => {
        const { rows } = await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4,null) as id`,
          [item, p.pharmacy, p.clinic, randomUUID()],
        );
        transfer = rows[0].id;
      });
      const told = await typed(client, transfer, 'transfer_dispatched');
      expect(told).toEqual([admin, clinicReceiver].sort());
      expect(told).not.toContain(dispatcher);
      expect(told).not.toContain(clinicOther);

      await asUser(client, clinicReceiver, async () => {
        await client.query(`select public.receive_transfer($1,5,$2)`, [transfer, randomUUID()]);
      });
      expect(await typed(client, transfer, 'transfer_received')).toEqual([dispatcher]);
    });
  });

  it('does not notify twice for a replayed dispatch or receipt', async () => {
    await withRollback(async (client) => {
      const { orgId, userId: admin } = await newOrg(client);
      let p = { lab: '', pharmacy: '', fridge: '', clinic: '', ward: '', s1: '', s2: '' };
      let item = '';
      await asUser(client, admin, async () => {
        p = await seedTwoSites(client, 'NT10');
        item = await seedItem(client, 'NT10');
        await receive(client, item, p.pharmacy, 5);
      });
      const receiver = await addMember(client, orgId, ['transfer_within_site'], p.clinic);
      const dispatchKey = randomUUID();
      const receiptKey = randomUUID();
      let transfer = '';
      await asUser(client, admin, async () => {
        for (let i = 0; i < 2; i += 1) {
          const { rows } = await client.query(
            `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4,null) as id`,
            [item, p.pharmacy, p.clinic, dispatchKey],
          );
          transfer = rows[0].id;
        }
      });
      await asUser(client, receiver, async () => {
        for (let i = 0; i < 2; i += 1) {
          await client.query(`select public.receive_transfer($1,5,$2)`, [transfer, receiptKey]);
        }
      });
      expect(await typed(client, transfer, 'transfer_dispatched')).toEqual([receiver]);
      expect(await typed(client, transfer, 'transfer_received')).toEqual([admin]);
    });
  });

  it('addresses a cross-site transfer to holders of transfer_between_sites at the destination', async () => {
    await withRollback(async (client) => {
      const { orgId, userId: admin } = await newOrg(client);
      let p = { lab: '', pharmacy: '', fridge: '', clinic: '', ward: '', s1: '', s2: '' };
      let item = '';
      await asUser(client, admin, async () => {
        p = await seedTwoSites(client, 'NT11');
        item = await seedItem(client, 'NT11');
        await receive(client, item, p.pharmacy, 5);
      });
      const withinOnly = await addMember(client, orgId, ['transfer_within_site'], p.ward);
      const between = await addMember(client, orgId, ['transfer_between_sites'], p.s2);
      let transfer = '';
      await asUser(client, admin, async () => {
        const { rows } = await client.query(
          `select public.dispatch_transfer($1,$2,$3,5,'transfer',null,null,$4,null) as id`,
          [item, p.pharmacy, p.ward, randomUUID()],
        );
        transfer = rows[0].id;
      });
      const told = await typed(client, transfer, 'transfer_dispatched');
      expect(told).toEqual([between]);
      expect(told).not.toContain(withinOnly);
    });
  });
});

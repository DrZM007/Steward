/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback, expectRejection } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

/**
 * The in-database heartbeat (docs/superpowers/plans/2026-11-25-keepalive.md,
 * option A). A free Supabase project is paused after a week without
 * "sufficient user database activity"; a read from this laptop every three
 * days did not count, and the laptop is not always awake. A pg_cron job inside
 * the project writes one timestamp daily instead. A workaround until the Pro
 * upgrade, deleted with the keepalive on that day.
 */
const JOB = 'steward-heartbeat';
const COMMAND = /^\s*update steward_private\.heartbeat set beat_at = now\(\) where id = 1;?\s*$/i;

describe('heartbeat', () => {
  it('keeps the heartbeat table away from every client role', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select r.role, p.priv,
               has_table_privilege(r.role, 'steward_private.heartbeat', p.priv) as granted
        from (values ('anon'), ('authenticated')) r(role),
             (values ('select'), ('insert'), ('update'), ('delete'), ('truncate')) p(priv)
      `);
      expect(rows).toHaveLength(10);
      expect(rows.filter((r) => r.granted)).toEqual([]);
    });
  });

  it('holds exactly one heartbeat row and refuses a second', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`select id from steward_private.heartbeat`);
      expect(rows).toEqual([{ id: 1 }]);
      const error = await expectRejection(
        client,
        `insert into steward_private.heartbeat (id, beat_at) values (2, now())`,
      );
      expect(error.message).toMatch(/check constraint|heartbeat/i);
    });
  });

  it('schedules one daily job that touches only the heartbeat', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select schedule, command, active from cron.job where jobname = $1`,
        [JOB],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].schedule).toBe('0 3 * * *');
      expect(rows[0].active).toBe(true);
      expect(rows[0].command).toMatch(COMMAND);
    });
  });

  it("moves the heartbeat when the job's own command runs", async () => {
    // The command is read from cron.job and run as written, so a job whose
    // text passes the pattern but fails to execute cannot pass this test.
    await withRollback(async (client) => {
      await client.query(`update steward_private.heartbeat set beat_at = now() - interval '2 days'`);
      const { rows } = await client.query(`select command from cron.job where jobname = $1`, [JOB]);
      await client.query(rows[0].command);
      const { rows: after } = await client.query(
        `select now() - beat_at < interval '1 minute' as fresh from steward_private.heartbeat`,
      );
      expect(after[0].fresh).toBe(true);
    });
  });
});

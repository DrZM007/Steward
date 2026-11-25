/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool, withRollback, asOwner, asDefinerFor } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

/**
 * The test harness itself. Found 2026-10-17 (Part 6): a red run through
 * asDefinerFor reported "current transaction is aborted" instead of the error
 * that aborted it, because the role restore in its `finally` ran on the
 * poisoned transaction and its own failure replaced the first. Causes then had
 * to be confirmed from other tests. A harness that hides the failure it is
 * there to show costs a debugging session each time.
 */
describe('test harness', () => {
  it('asDefinerFor surfaces the error that aborted the transaction, not the role restore', async () => {
    await withRollback(async (client) => {
      await expect(
        asDefinerFor(client, randomUUID(), () => client.query('select 1 / 0')),
      ).rejects.toThrow(/division by zero/);
    });
  });

  it('asOwner surfaces the error that aborted the transaction, not the role restore', async () => {
    await withRollback(async (client) => {
      await expect(asOwner(client, () => client.query('select 1 / 0'))).rejects.toThrow(
        /division by zero/,
      );
    });
  });

  it('still restores the previous role when nothing fails', async () => {
    await withRollback(async (client) => {
      await client.query('set local role authenticated');
      await asDefinerFor(client, randomUUID(), () => client.query('select 1'));
      expect((await client.query('select current_user as who')).rows[0].who).toBe('authenticated');
      await asOwner(client, () => client.query('select 1'));
      expect((await client.query('select current_user as who')).rows[0].who).toBe('authenticated');
      await client.query('set local role postgres');
    });
  });
});

/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Axis E remedy R3 (2026-10-14). At 37,110 transfers a department's transfer
 * list, and every overdue-only list, walked the organisation's whole transfer
 * history, because transfers were indexed only by organisation and time. These
 * tests assert the indexes; their effect is measured by
 * scripts/measure-scoped-reads.cjs, with the list functions pinned to custom
 * plans (the structural gate "plans every list function per call").
 */

import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

describe('transfers are indexed for department and open-transfer lists', () => {
  it('has a location index for each end, and an index of open transfers only', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING ', '') as def
        from pg_index i
        where i.indrelid = 'public.transfers'::regclass
        order by 1`);
      const defs = rows.map((r) => r.def as string);
      expect(defs).toContain('btree (org_id, from_location_id, dispatched_at DESC, id DESC)');
      expect(defs).toContain('btree (org_id, to_location_id, dispatched_at DESC, id DESC)');
      expect(defs).toContain(
        "btree (org_id, dispatched_at DESC, id DESC) WHERE (status = ANY (ARRAY['dispatched'::transfer_status, 'part_received'::transfer_status]))",
      );
    });
  });
});

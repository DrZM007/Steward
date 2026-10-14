/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Axis E remedy R2 (2026-10-14). At 278,520 movements a quiet department's
 * movement page walked 46,400 rows of the organisation's ledger, its own
 * location's history fell back to a sequential scan of 185,530 rows, and one
 * location's reconciliation read 182,671 rows, because no index led with the
 * organisation and a location on either side. These tests assert the indexes
 * themselves; their effect on plans is measured by
 * scripts/measure-scoped-reads.cjs, since a plan on the shared development
 * table proves nothing about volume (the plan-shape lesson of 2026-10-13).
 */

import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

describe('the ledger is indexed by location on both sides', () => {
  it('has an (org_id, location, occurred_at desc, id desc) index for each side of a movement', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING ', '') as def
        from pg_index i
        where i.indrelid = 'public.stock_movements'::regclass
        order by 1`);
      const defs = rows.map((r) => r.def as string);
      for (const side of ['from_location_id', 'to_location_id']) {
        expect(defs).toContain(`btree (org_id, ${side}, occurred_at DESC, id DESC)`);
      }
    });
  });
});

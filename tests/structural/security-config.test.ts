/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback } from '../helpers/db';

afterAll(async () => {
  await pool.end();
});

describe('security configuration', () => {
  it('grants no table privileges to anon in the public schema', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select table_name, privilege_type
        from information_schema.role_table_grants
        where grantee = 'anon' and table_schema = 'public'
      `);
      expect(rows).toEqual([]);
    });
  });

  it('has a private schema that anon cannot use', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select has_schema_privilege('anon', 'steward_private', 'usage') as allowed`,
      );
      expect(rows[0].allowed).toBe(false);
    });
  });

  it('does not let authenticated create objects in public', async () => {
    await withRollback(async (client) => {
      // Creating objects in the public schema is the search_path hijack
      // vector: a caller who can create a table or function there can shadow
      // an unqualified reference inside a security definer function and have
      // it run with the owner's privileges.
      const { rows } = await client.query(
        `select has_schema_privilege('authenticated', 'public', 'create') as allowed`,
      );
      expect(rows[0].allowed).toBe(false);
    });
  });

  it('does not let anon create objects in public', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select has_schema_privilege('anon', 'public', 'create') as allowed`,
      );
      expect(rows[0].allowed).toBe(false);
    });
  });

  it('has the ltree extension installed', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select 1 from pg_extension where extname = 'ltree'`,
      );
      expect(rows).toHaveLength(1);
    });
  });
});

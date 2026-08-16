/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

import { Pool, type PoolClient } from 'pg';
import { config } from 'dotenv';

config({ quiet: true });

const connectionString = process.env.STEWARD_DB_URL;
if (!connectionString) {
  throw new Error('STEWARD_DB_URL is not set. Copy .env.example to .env and fill it in.');
}

export const pool = new Pool({ connectionString, max: 4 });

/**
 * Runs `fn` inside a transaction that is always rolled back.
 *
 * Nothing a test does can persist, so tests are safe against a shared remote
 * database and can run in any order. There is no local Supabase stack on this
 * machine (no Docker), so isolation has to come from the transaction rather
 * than from a disposable database.
 */
export async function withRollback<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    return await fn(client);
  } finally {
    await client.query('rollback');
    client.release();
  }
}

/**
 * Executes `fn` as if `userId` were making an authenticated request.
 *
 * Sets the `authenticated` role and the JWT claim that auth.uid() reads, both
 * scoped to the current transaction. This is how RLS policies get exercised
 * without going through PostgREST.
 */
export async function asUser<T>(
  client: PoolClient,
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('set local role authenticated');
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: 'authenticated' }),
  ]);
  try {
    return await fn();
  } finally {
    await resetRole(client);
  }
}

/** Executes `fn` as an unauthenticated caller holding the public anon key. */
export async function asAnon<T>(
  client: PoolClient,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('set local role anon');
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ role: 'anon' }),
  ]);
  try {
    return await fn();
  } finally {
    await resetRole(client);
  }
}

/**
 * Restores the postgres role, tolerating an aborted transaction.
 *
 * If the caller's work raised, the transaction is poisoned and every further
 * statement fails until rollback. Swallowing that here keeps the original
 * assertion failure visible instead of masking it with a role-reset error.
 */
async function resetRole(client: PoolClient): Promise<void> {
  try {
    await client.query('set local role postgres');
  } catch {
    // Transaction already aborted; withRollback will clean up.
  }
}

/**
 * Runs a statement that is expected to be rejected, and returns the error.
 *
 * Wrapped in a savepoint so the failure does not poison the surrounding
 * transaction — without this, the first denial assertion in a test makes
 * every later statement fail with "current transaction is aborted".
 *
 * Throws with a descriptive message if the statement unexpectedly SUCCEEDS.
 * Returning null instead produced ".toMatch() received undefined", which
 * says nothing about what actually went wrong — and for security tests, a
 * statement succeeding when it should be denied is the finding.
 */
export async function expectRejection(
  client: PoolClient,
  sql: string,
  params: unknown[] = [],
): Promise<Error> {
  await client.query('savepoint probe');
  try {
    await client.query(sql, params);
    await client.query('release savepoint probe');
    throw new Error(
      `Expected this statement to be rejected, but it succeeded:\n  ${sql.trim()}`,
    );
  } catch (error) {
    const message = (error as Error).message;
    if (message.startsWith('Expected this statement to be rejected')) {
      throw error;
    }
    await client.query('rollback to savepoint probe');
    return error as Error;
  }
}

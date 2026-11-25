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

/**
 * Executes `fn` as the database owner, then restores the caller's role.
 *
 * Needed since 20260907120000 revoked `authenticated`'s direct SELECT on
 * stock_movements, stock_holdings and audit_log: those are now readable only
 * through the keyset list functions. Many tests read them inside an `asUser`
 * block merely to VERIFY AN EFFECT — "did the holding go up" — rather than to
 * make a claim about what a client may see. Rewriting those to page through a
 * list function would test the list function twice and the effect not at all,
 * so they read as the owner instead.
 *
 * The distinction matters and is worth keeping straight when editing tests:
 *
 *   asOwner  — "is the row there?"        a fact about data
 *   asUser   — "may this caller see it?"  a fact about access
 *
 * A test making the SECOND kind of claim must not use this helper; it would
 * assert the ledger is readable by a role that is no longer allowed to read
 * it, and pass for that reason. tests/foundation/audit.test.ts's visibility
 * block goes through public.list_audit_log for exactly that reason.
 */
export async function asOwner<T>(
  client: PoolClient,
  fn: () => Promise<T>,
): Promise<T> {
  const { rows } = await client.query(`select current_user as who`);
  const previous = rows[0].who as string;
  if (previous !== 'authenticated' && previous !== 'anon' && previous !== 'postgres') {
    throw new Error(`asOwner cannot restore an unexpected role: ${previous}`);
  }
  await client.query('set local role postgres');
  try {
    return await fn();
  } finally {
    await restoreRole(client, previous);
  }
}

/**
 * Restores `role` after an asOwner or asDefinerFor block. If the block's work
 * aborted the transaction (25P02 on the restore), the restore is skipped so the
 * block's own error propagates; withRollback ends the transaction anyway. Until
 * 2026-11-25 the restore ran unguarded and its "current transaction is aborted"
 * replaced the real failure (found 2026-10-17). Any other restore failure is
 * still thrown: a role that cannot be restored on a live transaction is a fault.
 */
async function restoreRole(client: PoolClient, role: string): Promise<void> {
  try {
    await client.query(`set local role ${role}`);
  } catch (error) {
    if ((error as { code?: string }).code !== '25P02') throw error;
  }
}

/**
 * Executes `fn` as the database owner while carrying `userId`'s identity.
 *
 * This is the context in which a security definer function runs the internal
 * helpers it calls: the owner's privileges, the caller's auth.uid(). It lets
 * tests exercise steward_private helpers that no client role may call
 * directly, without widening their grants. Since 2026-10-13 that includes
 * check_batch_expiry, next_serial_state and validate_serial_placement, which
 * look rows up by identifier with no organisation filter and so must stay
 * internal (20261013140000).
 */
export async function asDefinerFor<T>(
  client: PoolClient,
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const { rows } = await client.query(`select current_user as who`);
  const previous = rows[0].who as string;
  if (previous !== 'authenticated' && previous !== 'anon' && previous !== 'postgres') {
    throw new Error(`asDefinerFor cannot restore an unexpected role: ${previous}`);
  }
  await client.query('set local role postgres');
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: 'authenticated' }),
  ]);
  try {
    return await fn();
  } finally {
    await restoreRole(client, previous);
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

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
    await client.query('set local role postgres');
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
    await client.query('set local role postgres');
  }
}

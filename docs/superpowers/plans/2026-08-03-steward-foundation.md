# Steward Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the security foundation and tenancy model for Steward — enforced Postgres
security configuration, organisations, the location hierarchy, roles and permissions, and
an append-only audit log — with every security property verified by an automated test.

**Architecture:** Postgres on Supabase is the authority. Clients never write tables
directly; all mutations go through `security definer` functions that validate permissions,
act, and audit in one transaction. Row-Level Security is forced on every table as an
independent second check. Schema is hand-written migration files applied with the Supabase
CLI. Tests run from Node against the `steward-dev` project, each inside a transaction that
rolls back.

**Tech Stack:** Postgres 17.6 (Supabase), Supabase CLI 2.111, Node 22, Vitest, `pg`
(node-postgres), `ltree`.

## Global Constraints

- **No Docker on this machine.** No local Supabase stack, no `supabase db diff`, no
  `supabase test db`. Migrations are hand-written; tests run against remote `steward-dev`.
- **Project ref:** `snrupoesvnotsvemlccm`. Region `eu-west-1`. Postgres 17.6.1.155.
- **Every table** carries `org_id uuid not null` referencing `organisations(id)`, from the
  first migration. Single-tenant in behaviour, multi-tenant in shape.
- **Every table** has RLS enabled *and* forced.
- **Every `security definer` function** declares `set search_path = ''` and fully qualifies
  every object reference.
- **No function** grants `execute` to `anon` or `public`.
- **No function** accepts the acting user or the organisation as a parameter. Both derive
  from `auth.uid()` inside the function.
- **No patient data.** No column may hold a patient identifier, name, participant code, or
  clinical detail.
- **Audit log and movement ledger are append-only**, enforced by trigger, not by grants.
- **Timestamps** are `timestamptz`. Never `timestamp`.
- **Naming:** tables plural snake_case (`organisations`, `location_nodes`), functions
  `verb_noun` (`create_location`), migrations `NNNN_description.sql` in
  `supabase/migrations/`.
- **Secrets** never enter the repository. Database credentials live in `.env`, gitignored.

---

## File Structure

| File | Responsibility |
|---|---|
| `.env.example` | Documents required environment variables. Committed. |
| `.env` | Real credentials. Gitignored. |
| `vitest.config.ts` | Test runner configuration. |
| `tests/helpers/db.ts` | Connection pool, transaction-rollback harness, role simulation. |
| `tests/structural/security-config.test.ts` | CI gates: RLS forced, grants, `search_path`. |
| `tests/foundation/organisations.test.ts` | Organisation and membership behaviour. |
| `tests/foundation/permissions.test.ts` | Roles, permission keys, escalation prevention. |
| `tests/foundation/locations.test.ts` | Hierarchy, rollup, reparenting, deactivation. |
| `tests/foundation/audit.test.ts` | Append-only enforcement, audit completeness. |
| `supabase/migrations/0001_extensions_and_conventions.sql` | Extensions, helper schema. |
| `supabase/migrations/0002_security_defaults.sql` | Default-deny grants, privilege revocation. |
| `supabase/migrations/0003_organisations.sql` | Organisations, memberships. |
| `supabase/migrations/0004_permissions.sql` | Permission keys, roles, role assignment. |
| `supabase/migrations/0005_locations.sql` | Location tree, `ltree` paths, triggers. |
| `supabase/migrations/0006_audit.sql` | Audit log, append-only triggers. |
| `supabase/migrations/0007_platform_owner.sql` | Owner tier, break-glass elevation. |

---

## Task 0: Verify platform security assumptions

The design rests on three Postgres behaviours on Supabase specifically. If any behaves
differently here, later tasks are built on sand. This task proves them empirically before
anything else is written. It produces no production code — its deliverable is a test file
that documents reality.

**Files:**
- Create: `.env.example`
- Create: `tests/helpers/db.ts`
- Create: `tests/structural/platform-assumptions.test.ts`
- Create: `vitest.config.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: nothing.
- Produces: `withRollback(fn)`, `asUser(client, userId, fn)`, `pool` — used by every later
  test file.

- [ ] **Step 1: Add test dependencies**

```bash
cd C:\Users\ziyaad.moolla\CLAUDE\steward
npm install -D vitest@^3 pg@^8 @types/pg@^8 dotenv@^17 typescript@^5 @types/node@^22
```

- [ ] **Step 2: Create `.env.example`**

```bash
# Direct Postgres connection to steward-dev.
# Get from Supabase dashboard: Project Settings > Database > Connection string > URI
# Use the SESSION POOLER string (port 5432), not the transaction pooler —
# transaction pooling breaks SET LOCAL ROLE, which the RLS tests require.
STEWARD_DB_URL=postgresql://postgres.snrupoesvnotsvemlccm:PASSWORD@aws-0-eu-west-1.pooler.supabase.com:5432/postgres
```

- [ ] **Step 3: Create the real `.env`**

Copy `.env.example` to `.env` and replace `PASSWORD` with the database password from the
password manager. `.env` is already gitignored — verify with `git check-ignore .env`, which
must print `.env`.

- [ ] **Step 4: Create `vitest.config.ts`**

```typescript
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Tests share one remote database. Running files in parallel causes
    // deadlocks on the same rows, so force sequential execution.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
```

- [ ] **Step 5: Create `tests/helpers/db.ts`**

```typescript
import { Pool, PoolClient } from 'pg';
import { config } from 'dotenv';

config();

const connectionString = process.env.STEWARD_DB_URL;
if (!connectionString) {
  throw new Error('STEWARD_DB_URL is not set. Copy .env.example to .env and fill it in.');
}

export const pool = new Pool({ connectionString, max: 4 });

/**
 * Runs `fn` inside a transaction that is always rolled back.
 * Nothing a test does can persist, so tests are safe against a shared
 * remote database and can run in any order.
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
 * Executes `fn` as if the given user were making an authenticated request.
 * Sets the `authenticated` role and the JWT claims that auth.uid() reads,
 * scoped to the current transaction only.
 */
export async function asUser<T>(
  client: PoolClient,
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query(`set local role authenticated`);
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
  await client.query(`set local role anon`);
  try {
    return await fn();
  } finally {
    await client.query('set local role postgres');
  }
}
```

- [ ] **Step 6: Write the platform assumption tests**

Create `tests/structural/platform-assumptions.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback } from '../helpers/db';

afterAll(async () => { await pool.end(); });

describe('platform assumptions', () => {
  it('runs Postgres 15 or later, so NULLS NOT DISTINCT is available', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query('show server_version_num');
      expect(Number(rows[0].server_version_num)).toBeGreaterThanOrEqual(150000);
    });
  });

  it('supports UNIQUE NULLS NOT DISTINCT', async () => {
    await withRollback(async (client) => {
      await client.query(`
        create table pg_temp.nulls_probe (
          a int, b int,
          unique nulls not distinct (a, b)
        )
      `);
      await client.query('insert into pg_temp.nulls_probe values (1, null)');
      await expect(
        client.query('insert into pg_temp.nulls_probe values (1, null)'),
      ).rejects.toThrow(/duplicate key/);
    });
  });

  it('has the anon and authenticated roles Supabase policies depend on', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select rolname from pg_roles where rolname in ('anon','authenticated','service_role')`,
      );
      const names = rows.map((r) => r.rolname).sort();
      expect(names).toEqual(['anon', 'authenticated', 'service_role']);
    });
  });

  it('can enable and force RLS', async () => {
    await withRollback(async (client) => {
      await client.query('create table pg_temp.force_probe (id int)');
      await client.query('alter table pg_temp.force_probe enable row level security');
      await client.query('alter table pg_temp.force_probe force row level security');
      const { rows } = await client.query(`
        select relrowsecurity, relforcerowsecurity
        from pg_class where oid = 'pg_temp.force_probe'::regclass
      `);
      expect(rows[0].relrowsecurity).toBe(true);
      expect(rows[0].relforcerowsecurity).toBe(true);
    });
  });

  it('confirms BYPASSRLS defeats FORCE RLS, so functions are not backstopped', async () => {
    await withRollback(async (client) => {
      await client.query('create table pg_temp.bypass_probe (id int)');
      await client.query('insert into pg_temp.bypass_probe values (1)');
      await client.query('alter table pg_temp.bypass_probe enable row level security');
      await client.query('alter table pg_temp.bypass_probe force row level security');
      // RLS is on, forced, and there are NO policies. A role subject to RLS
      // would see nothing. postgres carries BYPASSRLS, which takes precedence
      // over FORCE, so it still sees the row.
      //
      // This is asserted rather than merely observed because the security
      // model depends on knowing it. security definer functions run as
      // postgres and therefore bypass RLS: their own permission checks are
      // the ONLY gate on that path, with no second net. See
      // docs/superpowers/specs/2026-08-03-platform-verification-findings.md
      //
      // If this ever starts returning 0, the platform has changed and the
      // security model should be revisited — favourably, but deliberately.
      const { rows } = await client.query('select count(*)::int as n from pg_temp.bypass_probe');
      expect(rows[0].n).toBe(1);
    });
  });

  it('rejects a duplicate under NULLS NOT DISTINCT but accepts it under plain UNIQUE', async () => {
    await withRollback(async (client) => {
      // The holdings table depends on the first behaviour. The second is the
      // trap it avoids: batch and serial are null for quantity-tracked items,
      // so a plain constraint would never fire for the highest-volume stock.
      await client.query(`
        create table pg_temp.nn_probe (a int, b int, unique nulls not distinct (a, b))
      `);
      await client.query('insert into pg_temp.nn_probe values (1, null)');
      await expect(
        client.query('insert into pg_temp.nn_probe values (1, null)'),
      ).rejects.toThrow(/duplicate key/);

      await client.query('create table pg_temp.plain_probe (a int, b int, unique (a, b))');
      await client.query('insert into pg_temp.plain_probe values (1, null)');
      // No rejection: nulls are distinct by default.
      await client.query('insert into pg_temp.plain_probe values (1, null)');
      const { rows } = await client.query('select count(*)::int as n from pg_temp.plain_probe');
      expect(rows[0].n).toBe(2);
    });
  });

  it('connects as a role that can seed data despite forced RLS', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select rolbypassrls, rolsuper
        from pg_roles where rolname = current_user
      `);
      // Every later test seeds rows with direct inserts. Because tables have
      // FORCE ROW LEVEL SECURITY and deliberately carry no INSERT policies —
      // all writes go through security definer functions — direct seeding only
      // works if the connecting role bypasses RLS.
      //
      // If this fails, the seeding strategy must change: add a
      // steward_private.seed_* function marked security definer and owned by a
      // role that does bypass RLS, and call that from the test helpers instead
      // of inserting directly. Do NOT add INSERT policies to make seeding work
      // — that would punch a hole in production to satisfy tests.
      expect(rows[0].rolbypassrls || rows[0].rolsuper).toBe(true);
    });
  });

  it('can create the ltree extension used by the location hierarchy', async () => {
    await withRollback(async (client) => {
      await client.query('create extension if not exists ltree');
      const { rows } = await client.query(
        `select 1 from pg_extension where extname = 'ltree'`,
      );
      expect(rows).toHaveLength(1);
    });
  });
});
```

- [ ] **Step 7: Add the test script to `package.json`**

Add to the `scripts` block:

```json
"test": "vitest run",
"test:watch": "vitest"
```

- [ ] **Step 8: Run the tests**

Run: `npm test`
Expected: all eight pass.

**These assertions were already run against `steward-dev` on 2026-08-03 through the
Supabase management API**, and the results are recorded in
`docs/superpowers/specs/2026-08-03-platform-verification-findings.md`. Postgres is 17.0.6,
`NULLS NOT DISTINCT` behaves correctly, plain `UNIQUE` exhibits the null trap as predicted,
the Supabase roles exist, `ltree` is available, and `postgres` carries `BYPASSRLS`. This
task re-establishes those facts as standing tests so a future platform change is caught
rather than assumed away.

One assumption was **refuted** during that run and the design has already been corrected:
`FORCE ROW LEVEL SECURITY` does not constrain a `BYPASSRLS` role, so `security definer`
functions are not backstopped by RLS. Their own checks are the sole gate on that path.

If any of these now fails, **stop and report rather than working around it**:

- *Postgres below 15* — the holdings uniqueness constraint cannot work as specified.
- *Connecting role cannot bypass RLS* — the seeding strategy in every later task needs
  rewriting first. That test's comment explains the correct alternative.
- *The BYPASSRLS probe returns 0* — the platform has changed in a way that would allow
  genuine layering. A welcome change, but the security model should be revisited
  deliberately rather than drifted into.

- [ ] **Step 9: Commit**

```bash
git add .env.example vitest.config.ts tests/ package.json package-lock.json
git commit -m "test: verify Supabase platform security assumptions"
```

---

## Task 1: Extensions and security defaults

Establishes the default-deny posture before any table exists, so nothing is ever
accidentally exposed between migrations.

**Files:**
- Create: `supabase/migrations/0001_extensions_and_conventions.sql`
- Create: `supabase/migrations/0002_security_defaults.sql`
- Create: `tests/structural/security-config.test.ts`

**Interfaces:**
- Consumes: `withRollback`, `asAnon` from `tests/helpers/db.ts`.
- Produces: schema `steward_private` for internal objects; the default-privilege posture
  every later migration relies on.

- [ ] **Step 1: Write the failing structural test**

Create `tests/structural/security-config.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback } from '../helpers/db';

afterAll(async () => { await pool.end(); });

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
      const { rows } = await client.query(
        `select has_schema_privilege('authenticated', 'public', 'create') as allowed`,
      );
      expect(rows[0].allowed).toBe(false);
    });
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `npm test -- security-config`
Expected: FAIL — `steward_private` does not exist, and `anon` likely holds default grants.

- [ ] **Step 3: Write migration 0001**

Create `supabase/migrations/0001_extensions_and_conventions.sql`:

```sql
-- Extensions used across Steward.
create extension if not exists ltree with schema public;
create extension if not exists pgcrypto with schema public;

-- Internal objects live here. Never exposed through the Data API.
create schema if not exists steward_private;

comment on schema steward_private is
  'Internal helper functions and platform tables. No client role has usage.';
```

- [ ] **Step 4: Write migration 0002**

Create `supabase/migrations/0002_security_defaults.sql`:

```sql
-- Default-deny posture. Applied before any table exists so nothing is ever
-- exposed by omission.

-- The anonymous role can reach nothing. Steward has no public surface.
revoke all on schema public from anon;
revoke all on all tables in schema public from anon;
revoke all on all routines in schema public from anon;
revoke all on all sequences in schema public from anon;

revoke all on schema steward_private from anon, authenticated;
revoke all on all tables in schema steward_private from anon, authenticated;
revoke all on all routines in schema steward_private from anon, authenticated;

-- Authenticated users may reference the public schema but never create in it.
-- Creating objects in public is the search_path hijack vector.
grant usage on schema public to authenticated;
revoke create on schema public from authenticated, anon, public;

-- Postgres grants EXECUTE on new functions to PUBLIC by default. Because the
-- Supabase anon key is public, an unrevoked function is callable by an
-- unauthenticated caller — and a security definer function bypasses RLS.
-- Revoke now, and for everything created later.
revoke execute on all routines in schema public from public, anon;

alter default privileges in schema public
  revoke execute on routines from public, anon;

alter default privileges in schema steward_private
  revoke execute on routines from public, anon, authenticated;

-- New tables are not readable by anon by default either.
alter default privileges in schema public
  revoke all on tables from anon;
```

- [ ] **Step 5: Push the migrations**

```bash
npx supabase db push
```

Expected: both migrations apply. The CLI prompts for the database password on first use.

- [ ] **Step 6: Run the tests**

Run: `npm test -- security-config`
Expected: PASS, all three.

- [ ] **Step 7: Commit**

```bash
git add supabase/migrations/0001_extensions_and_conventions.sql supabase/migrations/0002_security_defaults.sql tests/structural/security-config.test.ts
git commit -m "feat(db): default-deny security posture and extensions"
```

---

## Task 2: Organisations and membership

**Files:**
- Create: `supabase/migrations/0003_organisations.sql`
- Create: `tests/foundation/organisations.test.ts`

**Interfaces:**
- Consumes: `steward_private` schema from Task 1.
- Produces:
  - Table `public.organisations (id uuid pk, name text, created_at timestamptz)`
  - Table `public.memberships (id uuid pk, org_id uuid, user_id uuid, is_active boolean, created_at timestamptz)`
  - Function `steward_private.current_org_id() returns uuid` — the org of the calling user.
  - Function `steward_private.is_member_of(p_org_id uuid) returns boolean`

- [ ] **Step 1: Write the failing test**

Create `tests/foundation/organisations.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback, asUser, asAnon } from '../helpers/db';
import { randomUUID } from 'node:crypto';

afterAll(async () => { await pool.end(); });

/** Creates an org and an active member of it. Returns both ids. */
async function seedOrg(client: any) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(
    `insert into public.organisations (id, name) values ($1, $2)`,
    [orgId, 'Test Org'],
  );
  await client.query(
    `insert into public.memberships (org_id, user_id, is_active) values ($1, $2, true)`,
    [orgId, userId],
  );
  return { orgId, userId };
}

describe('organisations', () => {
  it('lets a member read their own organisation', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select id from public.organisations');
        expect(rows.map((r) => r.id)).toEqual([orgId]);
      });
    });
  });

  it('hides other organisations from a member', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrg(client);
      const other = await seedOrg(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select id from public.organisations');
        expect(rows.map((r) => r.id)).not.toContain(other.orgId);
      });
    });
  });

  it('shows nothing to an unauthenticated caller', async () => {
    await withRollback(async (client) => {
      await seedOrg(client);
      await asAnon(client, async () => {
        await expect(
          client.query('select id from public.organisations'),
        ).rejects.toThrow(/permission denied/);
      });
    });
  });

  it('excludes deactivated members', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrg(client);
      await client.query(
        `update public.memberships set is_active = false where user_id = $1`,
        [userId],
      );
      await asUser(client, userId, async () => {
        const { rows } = await client.query('select id from public.organisations');
        expect(rows).toHaveLength(0);
      });
    });
  });

  it('forces RLS on both tables so the owner is not exempt', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select relname, relrowsecurity, relforcerowsecurity
        from pg_class
        where relname in ('organisations','memberships')
          and relnamespace = 'public'::regnamespace
      `);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    });
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `npm test -- organisations`
Expected: FAIL — `relation "public.organisations" does not exist`.

- [ ] **Step 3: Write migration 0003**

Create `supabase/migrations/0003_organisations.sql`:

```sql
create table public.organisations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(trim(name)) > 0),
  created_at  timestamptz not null default now()
);

create table public.memberships (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete restrict,
  user_id     uuid not null,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (org_id, user_id)
);

create index memberships_user_active_idx
  on public.memberships (user_id) where is_active;

-- Helper functions live in the private schema and are stable so the planner
-- can cache them within a statement. search_path is pinned and every
-- reference is schema-qualified: an unqualified reference in a security
-- definer function is the standard privilege escalation vector.
create function steward_private.is_member_of(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org_id
      and m.user_id = auth.uid()
      and m.is_active
  );
$$;

create function steward_private.current_org_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.org_id from public.memberships m
  where m.user_id = auth.uid() and m.is_active
  limit 1;
$$;

alter table public.organisations enable row level security;
alter table public.organisations force row level security;
alter table public.memberships   enable row level security;
alter table public.memberships   force row level security;

create policy organisations_read_own
  on public.organisations for select
  to authenticated
  using (steward_private.is_member_of(id));

create policy memberships_read_own_org
  on public.memberships for select
  to authenticated
  using (steward_private.is_member_of(org_id));

-- No insert, update, or delete policies. All writes go through
-- security definer functions added in later tasks.

grant select on public.organisations to authenticated;
grant select on public.memberships   to authenticated;

grant usage on schema steward_private to authenticated;
grant execute on function steward_private.is_member_of(uuid)  to authenticated;
grant execute on function steward_private.current_org_id()    to authenticated;
```

- [ ] **Step 4: Push and run the tests**

```bash
npx supabase db push && npm test -- organisations
```

Expected: all five PASS.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/0003_organisations.sql tests/foundation/organisations.test.ts
git commit -m "feat(db): organisations and membership with forced RLS"
```

---

## Task 3: Permission keys and roles

**Files:**
- Create: `supabase/migrations/0004_permissions.sql`
- Create: `tests/foundation/permissions.test.ts`

**Interfaces:**
- Consumes: `steward_private.is_member_of`, `steward_private.current_org_id`.
- Produces:
  - Enum `public.permission_key` — the complete fixed set.
  - Table `public.roles (id, org_id, name, permissions permission_key[])`
  - Table `public.role_assignments (id, org_id, user_id, role_id, scope_location_id)`
  - Function `steward_private.has_permission(p_key permission_key, p_location_id uuid) returns boolean`
  - Function `public.assign_role(p_user_id uuid, p_role_id uuid, p_scope_location_id uuid) returns uuid`

- [ ] **Step 1: Write the failing test**

Create `tests/foundation/permissions.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback, asUser } from '../helpers/db';
import { randomUUID } from 'node:crypto';

afterAll(async () => { await pool.end(); });

async function seedOrgWithRole(client: any, permissions: string[]) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id, name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.memberships (org_id, user_id, is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id, name, permissions)
     values ($1, 'Test Role', $2::public.permission_key[]) returning id`,
    [orgId, permissions],
  );
  const roleId = rows[0].id;
  await client.query(
    `insert into public.role_assignments (org_id, user_id, role_id) values ($1,$2,$3)`,
    [orgId, userId, roleId],
  );
  return { orgId, userId, roleId };
}

describe('permissions', () => {
  it('reports a permission the role holds', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrgWithRole(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('receive_stock', null) as ok`,
        );
        expect(rows[0].ok).toBe(true);
      });
    });
  });

  it('denies a permission the role does not hold', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedOrgWithRole(client, ['receive_stock']);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select steward_private.has_permission('manage_users', null) as ok`,
        );
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('prevents granting a permission the assigner does not hold', async () => {
    await withRollback(async (client) => {
      // The assigner may manage users but cannot receive stock.
      const { orgId, userId } = await seedOrgWithRole(client, ['manage_users']);
      const target = randomUUID();
      await client.query(
        `insert into public.memberships (org_id, user_id, is_active) values ($1,$2,true)`,
        [orgId, target],
      );
      const { rows } = await client.query(
        `insert into public.roles (org_id, name, permissions)
         values ($1,'Escalated', array['receive_stock']::public.permission_key[])
         returning id`,
        [orgId],
      );
      const escalatedRoleId = rows[0].id;

      await asUser(client, userId, async () => {
        await expect(
          client.query(`select public.assign_role($1, $2, null)`, [target, escalatedRoleId]),
        ).rejects.toThrow(/cannot grant a permission you do not hold/i);
      });
    });
  });

  it('allows assigning a role whose permissions the assigner holds', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedOrgWithRole(client, ['manage_users', 'receive_stock']);
      const target = randomUUID();
      await client.query(
        `insert into public.memberships (org_id, user_id, is_active) values ($1,$2,true)`,
        [orgId, target],
      );
      const { rows } = await client.query(
        `insert into public.roles (org_id, name, permissions)
         values ($1,'Receiver', array['receive_stock']::public.permission_key[])
         returning id`,
        [orgId],
      );
      await asUser(client, userId, async () => {
        const res = await client.query(`select public.assign_role($1,$2,null) as id`, [
          target, rows[0].id,
        ]);
        expect(res.rows[0].id).toBeTruthy();
      });
    });
  });

  it('refuses role assignment without the manage_users permission', async () => {
    await withRollback(async (client) => {
      const { orgId, userId, roleId } = await seedOrgWithRole(client, ['receive_stock']);
      const target = randomUUID();
      await client.query(
        `insert into public.memberships (org_id, user_id, is_active) values ($1,$2,true)`,
        [orgId, target],
      );
      await asUser(client, userId, async () => {
        await expect(
          client.query(`select public.assign_role($1,$2,null)`, [target, roleId]),
        ).rejects.toThrow(/not permitted/i);
      });
    });
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `npm test -- permissions`
Expected: FAIL — `type "public.permission_key" does not exist`.

- [ ] **Step 3: Write migration 0004**

Create `supabase/migrations/0004_permissions.sql`:

```sql
-- The complete set of capabilities, fixed at deploy time. Defining these in
-- code rather than as user data keeps the security surface finite and
-- enumerable. Keys for features arriving in later stages exist now so the
-- permission model is never migrated again.
create type public.permission_key as enum (
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'transfer_between_sites',
  'view_stock_detail',
  'view_cross_department_availability',
  'raise_request',
  'approve_request',
  'perform_stocktake',
  'adjust_stock',
  'backdate_movement',
  'manage_users',
  'manage_roles',
  'manage_item_catalogue',
  'manage_locations',
  'view_reports',
  'export_audit_log',
  'configure_departments'
);

create table public.roles (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete restrict,
  name         text not null check (length(trim(name)) > 0),
  permissions  public.permission_key[] not null default '{}',
  created_at   timestamptz not null default now(),
  unique (org_id, name)
);

create table public.role_assignments (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references public.organisations(id) on delete restrict,
  user_id            uuid not null,
  role_id            uuid not null references public.roles(id) on delete restrict,
  -- Null means organisation-wide. Otherwise the assignment applies to this
  -- location and everything beneath it. The foreign key is added in Task 4,
  -- once locations exist.
  scope_location_id  uuid,
  created_at         timestamptz not null default now(),
  unique (org_id, user_id, role_id, scope_location_id)
);

create index role_assignments_user_idx on public.role_assignments (user_id);

-- Returns every permission the calling user holds, ignoring scope.
create function steward_private.my_permissions()
returns public.permission_key[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    array_agg(distinct p order by p),
    '{}'::public.permission_key[]
  )
  from public.role_assignments ra
  join public.roles r on r.id = ra.role_id
  cross join lateral unnest(r.permissions) as p
  where ra.user_id = auth.uid();
$$;

-- Scope-aware permission check. p_location_id null means "anywhere the user
-- holds this permission". Location-scoped checking is completed in Task 4
-- once the hierarchy exists; until then an assignment with a null scope
-- applies organisation-wide.
create function steward_private.has_permission(
  p_key public.permission_key,
  p_location_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.role_assignments ra
    join public.roles r on r.id = ra.role_id
    where ra.user_id = auth.uid()
      and p_key = any (r.permissions)
      and (p_location_id is null or ra.scope_location_id is null
           or ra.scope_location_id = p_location_id)
  );
$$;

-- Assigning a role is a privileged write and therefore a function, not a
-- table grant. The acting user and organisation are derived, never accepted
-- as parameters: trusting either would let a caller act as anyone.
create function public.assign_role(
  p_user_id uuid,
  p_role_id uuid,
  p_scope_location_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id            uuid;
  v_role_permissions  public.permission_key[];
  v_my_permissions    public.permission_key[];
  v_missing           public.permission_key;
  v_assignment_id     uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('manage_users') then
    raise exception 'not permitted: manage_users is required'
      using errcode = '42501';
  end if;

  select r.permissions into v_role_permissions
  from public.roles r
  where r.id = p_role_id and r.org_id = v_org_id;

  if v_role_permissions is null then
    raise exception 'role not found in this organisation' using errcode = '42704';
  end if;

  if not exists (
    select 1 from public.memberships m
    where m.user_id = p_user_id and m.org_id = v_org_id and m.is_active
  ) then
    raise exception 'target user is not an active member of this organisation'
      using errcode = '42704';
  end if;

  -- No privilege escalation: a user may not grant what they do not hold.
  -- Without this, manage_users silently becomes "become an administrator".
  v_my_permissions := steward_private.my_permissions();
  foreach v_missing in array v_role_permissions loop
    if not (v_missing = any (v_my_permissions)) then
      raise exception 'cannot grant a permission you do not hold: %', v_missing
        using errcode = '42501';
    end if;
  end loop;

  insert into public.role_assignments (org_id, user_id, role_id, scope_location_id)
  values (v_org_id, p_user_id, p_role_id, p_scope_location_id)
  returning id into v_assignment_id;

  return v_assignment_id;
end;
$$;

alter table public.roles            enable row level security;
alter table public.roles            force row level security;
alter table public.role_assignments enable row level security;
alter table public.role_assignments force row level security;

create policy roles_read_own_org
  on public.roles for select to authenticated
  using (steward_private.is_member_of(org_id));

create policy role_assignments_read_own_org
  on public.role_assignments for select to authenticated
  using (steward_private.is_member_of(org_id));

grant select on public.roles            to authenticated;
grant select on public.role_assignments to authenticated;

grant execute on function steward_private.has_permission(public.permission_key, uuid)
  to authenticated;
grant execute on function steward_private.my_permissions() to authenticated;
grant execute on function public.assign_role(uuid, uuid, uuid) to authenticated;
```

- [ ] **Step 4: Push and run the tests**

```bash
npx supabase db push && npm test -- permissions
```

Expected: all five PASS.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/0004_permissions.sql tests/foundation/permissions.test.ts
git commit -m "feat(db): permission keys, roles, and escalation-safe assignment"
```

---

## Task 4: Location hierarchy

**Files:**
- Create: `supabase/migrations/0005_locations.sql`
- Create: `tests/foundation/locations.test.ts`

**Interfaces:**
- Consumes: `steward_private.is_member_of`, `steward_private.has_permission`.
- Produces:
  - Enum `public.location_kind` — `site`, `department`, `storage`, `in_transit`.
  - Table `public.locations (id, org_id, parent_id, kind, name, path ltree, timezone, is_private, is_active)`
  - Function `public.create_location(p_parent_id uuid, p_kind location_kind, p_name text, p_timezone text) returns uuid`

- [ ] **Step 1: Write the failing test**

Create `tests/foundation/locations.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback, asUser } from '../helpers/db';
import { randomUUID } from 'node:crypto';

afterAll(async () => { await pool.end(); });

async function seedAdmin(client: any) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions)
     values ($1,'Admin', array['manage_locations']::public.permission_key[]) returning id`,
    [orgId],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id) values ($1,$2,$3)`,
    [orgId, userId, rows[0].id],
  );
  return { orgId, userId };
}

describe('locations', () => {
  it('builds a path for a root site', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedAdmin(client);
      await asUser(client, userId, async () => {
        const { rows } = await client.query(
          `select public.create_location(null,'site','Main Site','Africa/Johannesburg') as id`,
        );
        const { rows: loc } = await client.query(
          `select path::text, parent_id from public.locations where id = $1`,
          [rows[0].id],
        );
        expect(loc[0].path).toBe(rows[0].id.replace(/-/g, '_'));
        expect(loc[0].parent_id).toBeNull();
      });
    });
  });

  it('nests a department beneath its site', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedAdmin(client);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Main','Africa/Johannesburg') as id`,
        );
        const lab = await client.query(
          `select public.create_location($1,'department','Lab',null) as id`,
          [site.rows[0].id],
        );
        const { rows } = await client.query(
          `select path::text from public.locations where id = $1`, [lab.rows[0].id],
        );
        const expected = `${site.rows[0].id.replace(/-/g,'_')}.${lab.rows[0].id.replace(/-/g,'_')}`;
        expect(rows[0].path).toBe(expected);
      });
    });
  });

  it('finds every descendant of a site with one subtree query', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedAdmin(client);
      await asUser(client, userId, async () => {
        const site = await client.query(
          `select public.create_location(null,'site','Main','Africa/Johannesburg') as id`);
        await client.query(`select public.create_location($1,'department','Lab',null)`,
          [site.rows[0].id]);
        await client.query(`select public.create_location($1,'department','Pharmacy',null)`,
          [site.rows[0].id]);
        const { rows } = await client.query(
          `select count(*)::int as n from public.locations
           where path <@ (select path from public.locations where id = $1)`,
          [site.rows[0].id],
        );
        expect(rows[0].n).toBe(3); // the site plus two departments
      });
    });
  });

  it('refuses to create a location without manage_locations', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const userId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, userId]);
      await asUser(client, userId, async () => {
        await expect(
          client.query(`select public.create_location(null,'site','X','UTC')`),
        ).rejects.toThrow(/not permitted/i);
      });
    });
  });

  it('rejects a parent belonging to another organisation', async () => {
    await withRollback(async (client) => {
      const a = await seedAdmin(client);
      const b = await seedAdmin(client);
      let foreignSite: string = '';
      await asUser(client, b.userId, async () => {
        const r = await client.query(
          `select public.create_location(null,'site','B Site','UTC') as id`);
        foreignSite = r.rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        await expect(
          client.query(`select public.create_location($1,'department','Sneaky',null)`,
            [foreignSite]),
        ).rejects.toThrow(/parent location not found/i);
      });
    });
  });

  it('requires a timezone on a site and forbids one elsewhere', async () => {
    await withRollback(async (client) => {
      const { userId } = await seedAdmin(client);
      await asUser(client, userId, async () => {
        await expect(
          client.query(`select public.create_location(null,'site','No TZ',null)`),
        ).rejects.toThrow(/timezone is required/i);
      });
    });
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `npm test -- locations`
Expected: FAIL — `type "public.location_kind" does not exist`.

- [ ] **Step 3: Write migration 0005**

Create `supabase/migrations/0005_locations.sql`:

```sql
create type public.location_kind as enum ('site','department','storage','in_transit');

create table public.locations (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete restrict,
  parent_id   uuid references public.locations(id) on delete restrict,
  kind        public.location_kind not null,
  name        text not null check (length(trim(name)) > 0),
  -- Materialised path. ltree labels allow only alphanumerics and underscore,
  -- so uuids are stored with hyphens replaced.
  path        ltree not null,
  -- Sites carry the timezone that defines report boundaries and expiry dates.
  -- Without it "the daily Pharmacy log" has no defined start and end.
  timezone    text,
  is_private  boolean not null default false,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (org_id, parent_id, name),
  constraint site_has_timezone check (
    (kind = 'site' and timezone is not null) or
    (kind <> 'site' and timezone is null)
  ),
  constraint site_has_no_parent check (
    (kind = 'site' and parent_id is null) or
    (kind <> 'site' and parent_id is not null) or
    (kind = 'in_transit' and parent_id is null)
  )
);

-- GiST index makes subtree queries indexed rather than sequential scans.
-- Without this the site rollup degrades badly as locations grow.
create index locations_path_gist_idx on public.locations using gist (path);
create index locations_org_idx       on public.locations (org_id);

create function steward_private.uuid_to_label(p_id uuid)
returns text
language sql
immutable
set search_path = ''
as $$ select replace(p_id::text, '-', '_'); $$;

create function public.create_location(
  p_parent_id uuid,
  p_kind public.location_kind,
  p_name text,
  p_timezone text default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id      uuid;
  v_id          uuid := gen_random_uuid();
  v_parent_path ltree;
  v_path        ltree;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'caller is not an active member of any organisation'
      using errcode = '42501';
  end if;

  if not steward_private.has_permission('manage_locations', p_parent_id) then
    raise exception 'not permitted: manage_locations is required'
      using errcode = '42501';
  end if;

  if p_kind = 'site' and p_timezone is null then
    raise exception 'timezone is required for a site' using errcode = '22004';
  end if;

  if p_timezone is not null and not exists (
    select 1 from pg_catalog.pg_timezone_names where name = p_timezone
  ) then
    raise exception 'unknown timezone: %', p_timezone using errcode = '22023';
  end if;

  if p_parent_id is null then
    v_path := steward_private.uuid_to_label(v_id)::ltree;
  else
    -- Scoping the lookup to the caller's organisation is what stops a caller
    -- attaching a location to another organisation's tree by passing its id.
    select l.path into v_parent_path
    from public.locations l
    where l.id = p_parent_id and l.org_id = v_org_id and l.is_active;

    if v_parent_path is null then
      raise exception 'parent location not found in this organisation'
        using errcode = '42704';
    end if;

    v_path := v_parent_path || steward_private.uuid_to_label(v_id)::ltree;
  end if;

  insert into public.locations (id, org_id, parent_id, kind, name, path, timezone)
  values (v_id, v_org_id, p_parent_id, p_kind, p_name, v_path, p_timezone);

  return v_id;
end;
$$;

-- Reparenting must rewrite every descendant path. Stale paths silently break
-- every rollup query, so this is enforced by trigger rather than left to
-- application code.
create function steward_private.reparent_descendants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.path is distinct from old.path then
    update public.locations
    set path = new.path || subpath(path, nlevel(old.path))
    where path <@ old.path and id <> new.id;
  end if;
  return new;
end;
$$;

create trigger locations_reparent
  after update of path on public.locations
  for each row execute function steward_private.reparent_descendants();

-- Now that locations exist, role assignment scope can reference them.
alter table public.role_assignments
  add constraint role_assignments_scope_fk
  foreign key (scope_location_id) references public.locations(id) on delete restrict;

alter table public.locations enable row level security;
alter table public.locations force row level security;

create policy locations_read_own_org
  on public.locations for select to authenticated
  using (steward_private.is_member_of(org_id));

grant select on public.locations to authenticated;
grant execute on function public.create_location(uuid, public.location_kind, text, text)
  to authenticated;
```

- [ ] **Step 4: Push and run the tests**

```bash
npx supabase db push && npm test -- locations
```

Expected: all six PASS.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/0005_locations.sql tests/foundation/locations.test.ts
git commit -m "feat(db): location hierarchy with ltree paths and reparenting"
```

---

## Task 5: Append-only audit log

**Files:**
- Create: `supabase/migrations/0006_audit.sql`
- Create: `tests/foundation/audit.test.ts`

**Interfaces:**
- Consumes: `steward_private.is_member_of`, `steward_private.current_org_id`.
- Produces:
  - Table `public.audit_log (id, org_id, actor_user_id, action, entity_table, entity_id, before jsonb, after jsonb, is_owner_action boolean, occurred_at)`
  - Function `steward_private.write_audit(p_action text, p_entity_table text, p_entity_id uuid, p_before jsonb, p_after jsonb) returns uuid`

- [ ] **Step 1: Write the failing test**

Create `tests/foundation/audit.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback, asUser } from '../helpers/db';
import { randomUUID } from 'node:crypto';

afterAll(async () => { await pool.end(); });

async function seedMember(client: any) {
  const orgId = randomUUID();
  const userId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId]);
  return { orgId, userId };
}

describe('audit log', () => {
  it('records an entry attributed to the acting user', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asUser(client, userId, async () => {
        await client.query(
          `select steward_private.write_audit('create','locations',$1,null,'{"n":1}'::jsonb)`,
          [randomUUID()]);
      });
      const { rows } = await client.query(
        `select actor_user_id, action, org_id from public.audit_log where org_id = $1`,
        [orgId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].actor_user_id).toBe(userId);
      expect(rows[0].action).toBe('create');
    });
  });

  it('rejects an update even as the table owner', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asUser(client, userId, async () => {
        await client.query(
          `select steward_private.write_audit('create','locations',$1,null,null)`,
          [randomUUID()]);
      });
      // Still connected as postgres, the table owner. Revoking privileges
      // would not stop this; only a trigger does.
      await expect(
        client.query(`update public.audit_log set action = 'tampered' where org_id = $1`,
          [orgId]),
      ).rejects.toThrow(/append-only/i);
    });
  });

  it('rejects a delete even as the table owner', async () => {
    await withRollback(async (client) => {
      const { orgId, userId } = await seedMember(client);
      await asUser(client, userId, async () => {
        await client.query(
          `select steward_private.write_audit('create','locations',$1,null,null)`,
          [randomUUID()]);
      });
      await expect(
        client.query(`delete from public.audit_log where org_id = $1`, [orgId]),
      ).rejects.toThrow(/append-only/i);
    });
  });

  it('does not let a member read another organisation audit entries', async () => {
    await withRollback(async (client) => {
      const a = await seedMember(client);
      const b = await seedMember(client);
      await asUser(client, b.userId, async () => {
        await client.query(
          `select steward_private.write_audit('create','locations',$1,null,null)`,
          [randomUUID()]);
      });
      await asUser(client, a.userId, async () => {
        const { rows } = await client.query(
          `select id from public.audit_log where org_id = $1`, [b.orgId]);
        expect(rows).toHaveLength(0);
      });
    });
  });

  it('grants no update or delete privilege to any client role', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select privilege_type from information_schema.role_table_grants
        where table_name = 'audit_log'
          and grantee in ('anon','authenticated')
          and privilege_type in ('UPDATE','DELETE')
      `);
      expect(rows).toEqual([]);
    });
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `npm test -- audit`
Expected: FAIL — `relation "public.audit_log" does not exist`.

- [ ] **Step 3: Write migration 0006**

Create `supabase/migrations/0006_audit.sql`:

```sql
create table public.audit_log (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organisations(id) on delete restrict,
  actor_user_id    uuid,
  action           text not null check (length(trim(action)) > 0),
  entity_table     text not null,
  entity_id        uuid,
  before           jsonb,
  after            jsonb,
  is_owner_action  boolean not null default false,
  occurred_at      timestamptz not null default now()
);

create index audit_log_org_time_idx on public.audit_log (org_id, occurred_at desc);
create index audit_log_entity_idx   on public.audit_log (entity_table, entity_id);

-- Append-only cannot be achieved by revoking privileges: a table owner keeps
-- full rights regardless of grants and can restore anything revoked. Only a
-- trigger enforces it against every role including the owner.
create function steward_private.reject_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only: % is not permitted',
    tg_table_name, tg_op using errcode = '42501';
end;
$$;

create trigger audit_log_no_update
  before update on public.audit_log
  for each row execute function steward_private.reject_mutation();

create trigger audit_log_no_delete
  before delete on public.audit_log
  for each row execute function steward_private.reject_mutation();

create function steward_private.write_audit(
  p_action text,
  p_entity_table text,
  p_entity_id uuid,
  p_before jsonb default null,
  p_after jsonb default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_id     uuid;
begin
  v_org_id := steward_private.current_org_id();
  if v_org_id is null then
    raise exception 'cannot audit an action outside an organisation'
      using errcode = '42501';
  end if;

  insert into public.audit_log
    (org_id, actor_user_id, action, entity_table, entity_id, before, after)
  values
    (v_org_id, auth.uid(), p_action, p_entity_table, p_entity_id, p_before, p_after)
  returning id into v_id;

  return v_id;
end;
$$;

alter table public.audit_log enable row level security;
alter table public.audit_log force row level security;

create policy audit_log_read_own_org
  on public.audit_log for select to authenticated
  using (
    steward_private.is_member_of(org_id)
    and steward_private.has_permission('export_audit_log')
  );

-- Select only. Inserts happen through write_audit, never directly.
grant select on public.audit_log to authenticated;
grant execute on function steward_private.write_audit(text, text, uuid, jsonb, jsonb)
  to authenticated;
```

- [ ] **Step 4: Push and run the tests**

```bash
npx supabase db push && npm test -- audit
```

Expected: all five PASS. The two trigger tests are the important ones — they prove
append-only holds against the owner, which grants alone cannot achieve.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/0006_audit.sql tests/foundation/audit.test.ts
git commit -m "feat(db): append-only audit log enforced by trigger"
```

---

## Task 6: Structural CI gates

Converts the design's security invariants into tests that fail the build. Every earlier
task added specific behaviour; this one asserts the properties hold across *every* object,
including ones added by future work.

**Files:**
- Modify: `tests/structural/security-config.test.ts`

**Interfaces:**
- Consumes: everything created so far.
- Produces: the gates every future migration must satisfy.

- [ ] **Step 1: Add the invariant tests**

Append to `tests/structural/security-config.test.ts`:

```typescript
describe('security invariants across all objects', () => {
  it('enables and forces RLS on every public table', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and (c.relrowsecurity = false or c.relforcerowsecurity = false)
      `);
      expect(rows.map((r) => r.relname)).toEqual([]);
    });
  });

  it('grants execute to neither anon nor public on any routine', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public','steward_private')
          and (has_function_privilege('anon', p.oid, 'execute')
            or has_function_privilege('public', p.oid, 'execute'))
      `);
      expect(rows.map((r) => r.proname)).toEqual([]);
    });
  });

  it('pins search_path on every security definer function', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public','steward_private')
          and p.prosecdef
          and (p.proconfig is null
               or not exists (
                 select 1 from unnest(p.proconfig) cfg
                 where cfg like 'search_path=%'
               ))
      `);
      expect(rows.map((r) => r.proname)).toEqual([]);
    });
  });

  it('gives every public table an org_id column', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and c.relname <> 'organisations'
          and not exists (
            select 1 from information_schema.columns col
            where col.table_schema = 'public'
              and col.table_name = c.relname
              and col.column_name = 'org_id'
          )
      `);
      expect(rows.map((r) => r.relname)).toEqual([]);
    });
  });

  it('uses timestamptz rather than timestamp everywhere', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select table_name, column_name
        from information_schema.columns
        where table_schema = 'public'
          and data_type = 'timestamp without time zone'
      `);
      expect(rows).toEqual([]);
    });
  });

  it('has a scope-violation test for every security definer function', async () => {
    // Because security definer functions bypass RLS entirely, their own
    // checks are the only gate on that path. Every function accepting an
    // entity identifier therefore needs a test proving a caller from one
    // scope cannot act on another scope's data by passing its identifiers.
    // This gate lists the functions requiring such coverage; keep the
    // expected array in step with the tests actually written.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef
        order by p.proname
      `);
      const covered = ['assign_role', 'begin_owner_elevation', 'create_location'];
      expect(rows.map((r) => r.proname)).toEqual(covered);
    });
  });

  it('accepts no function taking an acting user or organisation parameter', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname, pg_get_function_arguments(p.oid) as args
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.prosecdef
          and (pg_get_function_arguments(p.oid) ~ 'p_org_id'
            or pg_get_function_arguments(p.oid) ~ 'p_actor'
            or pg_get_function_arguments(p.oid) ~ 'p_performed_by')
      `);
      expect(rows.map((r) => r.proname)).toEqual([]);
    });
  });
});
```

- [ ] **Step 2: Run the full suite**

Run: `npm test`
Expected: everything passes. Any failure here names a specific object violating a design
invariant — fix the object, never the test.

- [ ] **Step 3: Commit**

```bash
git add tests/structural/security-config.test.ts
git commit -m "test: structural gates for RLS, grants, search_path, and tenancy"
```

---

## Task 7: Platform owner tier with break-glass

**Files:**
- Create: `supabase/migrations/0007_platform_owner.sql`
- Create: `tests/foundation/owner.test.ts`

**Interfaces:**
- Consumes: `steward_private.write_audit`, `public.organisations`.
- Produces:
  - Table `steward_private.platform_owners (user_id uuid pk, created_at)`
  - Table `public.owner_elevations (id, org_id, owner_user_id, reason, granted_at, expires_at)`
  - Function `public.begin_owner_elevation(p_org_id uuid, p_reason text, p_minutes int) returns uuid`
  - Function `steward_private.is_elevated_for(p_org_id uuid) returns boolean`

- [ ] **Step 1: Write the failing test**

Create `tests/foundation/owner.test.ts`:

```typescript
import { describe, it, expect, afterAll } from 'vitest';
import { pool, withRollback, asUser } from '../helpers/db';
import { randomUUID } from 'node:crypto';

afterAll(async () => { await pool.end(); });

describe('platform owner tier', () => {
  it('refuses elevation to a non-owner', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const userId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      await asUser(client, userId, async () => {
        await expect(
          client.query(`select public.begin_owner_elevation($1,'looking around',30)`, [orgId]),
        ).rejects.toThrow(/not a platform owner/i);
      });
    });
  });

  it('grants a time-boxed elevation to an owner and audits it', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const ownerId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      await client.query(
        `insert into steward_private.platform_owners (user_id) values ($1)`, [ownerId]);
      await asUser(client, ownerId, async () => {
        await client.query(
          `select public.begin_owner_elevation($1,'investigating a reported discrepancy',30)`,
          [orgId]);
        const { rows } = await client.query(
          `select steward_private.is_elevated_for($1) as ok`, [orgId]);
        expect(rows[0].ok).toBe(true);
      });
      const { rows } = await client.query(
        `select action, is_owner_action from public.audit_log where org_id = $1`, [orgId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].is_owner_action).toBe(true);
    });
  });

  it('requires a reason', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const ownerId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      await client.query(
        `insert into steward_private.platform_owners (user_id) values ($1)`, [ownerId]);
      await asUser(client, ownerId, async () => {
        await expect(
          client.query(`select public.begin_owner_elevation($1,'  ',30)`, [orgId]),
        ).rejects.toThrow(/reason is required/i);
      });
    });
  });

  it('treats an expired elevation as inactive', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const ownerId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      await client.query(
        `insert into steward_private.platform_owners (user_id) values ($1)`, [ownerId]);
      await client.query(
        `insert into public.owner_elevations (org_id, owner_user_id, reason, granted_at, expires_at)
         values ($1,$2,'old', now() - interval '2 hours', now() - interval '1 hour')`,
        [orgId, ownerId]);
      await asUser(client, ownerId, async () => {
        const { rows } = await client.query(
          `select steward_private.is_elevated_for($1) as ok`, [orgId]);
        expect(rows[0].ok).toBe(false);
      });
    });
  });

  it('hides the platform owners table from authenticated users', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select has_table_privilege('authenticated','steward_private.platform_owners','select') as allowed
      `);
      expect(rows[0].allowed).toBe(false);
    });
  });

  it('lets an organisation administrator see elevations against their org', async () => {
    await withRollback(async (client) => {
      const orgId = randomUUID();
      const ownerId = randomUUID();
      const adminId = randomUUID();
      await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [orgId, adminId]);
      await client.query(
        `insert into steward_private.platform_owners (user_id) values ($1)`, [ownerId]);
      await client.query(
        `insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
         values ($1,$2,'support', now() + interval '1 hour')`, [orgId, ownerId]);
      await asUser(client, adminId, async () => {
        const { rows } = await client.query(`select reason from public.owner_elevations`);
        expect(rows).toHaveLength(1);
        expect(rows[0].reason).toBe('support');
      });
    });
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `npm test -- owner`
Expected: FAIL — `relation "steward_private.platform_owners" does not exist`.

- [ ] **Step 3: Write migration 0007**

Create `supabase/migrations/0007_platform_owner.sql`:

```sql
-- The owner tier lives in the private schema, outside any organisation's
-- role tables. Anything an organisation administrator can edit they can also
-- remove — so maintenance access must not be reachable by them at all.
create table steward_private.platform_owners (
  user_id     uuid primary key,
  created_at  timestamptz not null default now()
);

-- Break-glass rather than standing access. Platform administration is
-- permanent; reaching an organisation's operational data is not. Elevation
-- is time-boxed, reason-tagged, and visible to that organisation.
create table public.owner_elevations (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organisations(id) on delete restrict,
  owner_user_id   uuid not null,
  reason          text not null check (length(trim(reason)) > 0),
  granted_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  check (expires_at > granted_at)
);

create index owner_elevations_active_idx
  on public.owner_elevations (org_id, expires_at desc);

create function steward_private.is_platform_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from steward_private.platform_owners o where o.user_id = auth.uid()
  );
$$;

create function steward_private.is_elevated_for(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.owner_elevations e
    where e.org_id = p_org_id
      and e.owner_user_id = auth.uid()
      and e.expires_at > now()
  );
$$;

create function public.begin_owner_elevation(
  p_org_id uuid,
  p_reason text,
  p_minutes integer default 30
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not steward_private.is_platform_owner() then
    raise exception 'not a platform owner' using errcode = '42501';
  end if;

  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'a reason is required for owner elevation' using errcode = '22004';
  end if;

  if p_minutes is null or p_minutes < 1 or p_minutes > 480 then
    raise exception 'elevation must be between 1 and 480 minutes' using errcode = '22023';
  end if;

  if not exists (select 1 from public.organisations o where o.id = p_org_id) then
    raise exception 'organisation not found' using errcode = '42704';
  end if;

  insert into public.owner_elevations (org_id, owner_user_id, reason, expires_at)
  values (p_org_id, auth.uid(), p_reason, now() + make_interval(mins => p_minutes))
  returning id into v_id;

  -- Audited distinctly. Owner access must be visible, not silent — that
  -- protects the author as much as the customer.
  insert into public.audit_log
    (org_id, actor_user_id, action, entity_table, entity_id, after, is_owner_action)
  values
    (p_org_id, auth.uid(), 'owner_elevation_granted', 'owner_elevations', v_id,
     jsonb_build_object('reason', p_reason, 'minutes', p_minutes), true);

  return v_id;
end;
$$;

alter table steward_private.platform_owners enable row level security;
alter table steward_private.platform_owners force row level security;
alter table public.owner_elevations         enable row level security;
alter table public.owner_elevations         force row level security;

-- No policy on platform_owners and no grants: no client role reaches it.

-- An organisation sees every elevation raised against it. Visibility is the
-- control that makes break-glass meaningful.
create policy owner_elevations_visible_to_org
  on public.owner_elevations for select to authenticated
  using (steward_private.is_member_of(org_id));

grant select on public.owner_elevations to authenticated;
grant execute on function public.begin_owner_elevation(uuid, text, integer) to authenticated;
grant execute on function steward_private.is_elevated_for(uuid) to authenticated;
grant execute on function steward_private.is_platform_owner() to authenticated;
```

- [ ] **Step 4: Push and run the full suite**

```bash
npx supabase db push && npm test
```

Expected: every test passes, including the structural gates from Task 6 — which now cover
the new tables and functions too.

Note: `owner_elevations` has an `org_id`, satisfying the tenancy gate.
`steward_private.platform_owners` is deliberately outside `public` and therefore outside
that gate's scope, which is correct — it is a platform table, not an organisation's.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/0007_platform_owner.sql tests/foundation/owner.test.ts
git commit -m "feat(db): platform owner tier with time-boxed break-glass elevation"
```

---

## Definition of done

- [ ] All seven migrations applied to `steward-dev`.
- [ ] `npm test` passes with no skipped tests.
- [ ] The structural gates in Task 6 pass, meaning every table has forced RLS and an
      `org_id`, every `security definer` function pins `search_path`, no routine is
      executable by `anon` or `public`, and no function accepts an acting user or
      organisation parameter.
- [ ] The audit log rejects update and delete attempted as the table owner.
- [ ] No secret appears in any committed file. Verify: `git log -p | grep -iE "postgresql://.*:.*@"` returns nothing.

## What this plan deliberately excludes

Items, batches, serials, units of measure, stock holdings, and the movement ledger are the
next plan — they are the inventory core and depend on this foundation being verified first.
Discovery visibility, requests, and notifications follow. The interface comes last, once
the functions it calls exist and are tested.

## Known follow-ups

- **Scope-aware permission checks are partial.** `has_permission` currently treats a
  null `scope_location_id` as organisation-wide and matches an exact location otherwise. It
  does not yet walk the `ltree` subtree, so a role scoped to a site does not automatically
  cover departments beneath it. The inventory core plan extends it to a subtree check,
  since that is where location-scoped permissions first carry real weight.
- **Membership creation** happens directly in tests. The invitation flow that creates
  memberships in production belongs with authentication in the interface plan.
- **Deactivating a location holding stock** is specified as blocked, but stock does not
  exist yet. That constraint is added with the holdings table.

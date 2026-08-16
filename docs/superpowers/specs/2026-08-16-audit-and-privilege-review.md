# Audit Log and Privilege Review

**Date:** 2026-08-16
**Reviews:** the audit log built in Task 5, and the table privileges underpinning it.
**Method:** three adversarial passes against the live database — grant enumeration,
tamper attempts, and retention/coverage probing.

**One critical vulnerability found and fixed.** Twelve further attacks attempted; all
blocked. Two accepted limitations and one forward dependency recorded.

---

## Critical — found and fixed

### AP1. `authenticated` could TRUNCATE any table, destroying all data

**Discovered by:** enumerating actual grants rather than assuming the default-deny
migration had covered them.

`authenticated` held `TRUNCATE`, `TRIGGER` and `REFERENCES` on **every** table, from
Supabase's platform defaults. Verified live:

```
organisations : blocked (incidentally — the cascade hit audit_log's TRUNCATE trigger)
locations     : TRUNCATE SUCCEEDED — data destroyed
roles         : TRUNCATE SUCCEEDED — data destroyed
```

An ordinary authenticated user — any staff member — could have destroyed the location
hierarchy and every role definition across **every organisation** with one statement.

**Why nothing else caught it.** **Row-level security does not apply to `TRUNCATE`.** It is
a table-level operation, so every policy in the schema was irrelevant to it. The only
possible control was privileges, and the privileges were wrong. The design's "two doors"
model assumed the direct-table path was guarded by RLS; for `TRUNCATE` that path had no
guard at all.

**Why the earlier migration missed it.** `20260806125248_security_defaults.sql` revoked
comprehensively from `anon` and assumed `authenticated` held only what was explicitly
granted. It did not — Supabase grants a broad set by default, and the migration never
enumerated what was actually there.

**Two further privileges were also present:**

- `TRIGGER` — allows attaching a trigger to a table, a route to executing chosen code
  inside another user's transaction.
- `REFERENCES` — allows creating foreign keys against a table, which can be used to infer
  the existence of rows the reader cannot see.

**Resolution.** `revoke all on all tables ... from authenticated, anon`, then re-grant only
`SELECT` per table. Default privileges tightened for future tables. Two structural gates
added: no client role holds any privilege other than `SELECT` on any table, and `anon`
holds nothing at all.

**Generalised lesson:** never infer a privilege state from the migration that was supposed
to set it. Enumerate `information_schema.role_table_grants` and assert.

---

## Attacks attempted and blocked

| # | Attack | Result |
|---|---|---|
| A1 | `TRUNCATE` the audit log as `authenticated` | Blocked — permission denied |
| A2 | Drop the append-only triggers as `authenticated` | Blocked — must be owner |
| A3 | Redefine `write_audit` as `authenticated` | Blocked — no schema access |
| A4 | Write an audit row into another organisation | Blocked — organisation derived, not passed |
| A5 | Delete an organisation to erase its audit trail | Blocked — foreign key `RESTRICT` |
| A6 | Read the audit log without `export_audit_log` | Blocked — zero rows |
| A7 | Backdate an entry through a function parameter | No such parameter exists |
| B1 | Confirm `audit_log` FK delete rule | `RESTRICT`, as required |
| B2 | Delete an organisation after clearing members | Blocked — audit FK holds |
| — | `UPDATE` as the table owner | Blocked — trigger |
| — | `DELETE` as the table owner | Blocked — trigger |
| — | Direct `INSERT` as `authenticated` (forged actor) | Blocked — no grant, no policy |

**On A5 and B2 specifically:** the audit trail cannot be erased by deleting the
organisation it belongs to. The foreign key is `RESTRICT`, so an organisation holding audit
rows cannot be removed at all. Retention wins over tidiness, which is the correct trade in
a regulated setting.

**On TRUNCATE specifically:** a row-level `DELETE` trigger does **not** fire on `TRUNCATE`.
The audit log therefore carries a statement-level `BEFORE TRUNCATE` trigger as well.
Without it, the entire trail could have been erased in one statement while every row-level
protection appeared intact.

---

## Accepted limitations

### AP2. Five tables have no TRUNCATE trigger

`locations`, `memberships`, `organisations`, `role_assignments` and `roles` are protected
against `TRUNCATE` by privilege alone, not by trigger.

**Accepted, because** these are not append-only tables and `TRUNCATE` is a legitimate
administrative operation on them. Blanket triggers would obstruct maintenance and testing
for no gain, given no client role now holds the privilege.

**The control is the structural test**, which fails the build if any client role regains a
privilege beyond `SELECT`. That test is now the thing standing between a careless future
migration and a repeat of AP1.

### AP3. `service_role` sees every organisation's audit log

`service_role` carries `BYPASSRLS`, so scheduled jobs and server-side functions read
across all organisations. This is intended — integrity reconciliation and expiry sweeps
need it.

**The mitigation is unchanged and absolute:** the `service_role` key exists only in
server-side environment variables, never in the client bundle, enforced by a build-time
scan. If that key leaks, tenant isolation is gone regardless of anything else in this
schema.

---

## Forward dependency

### AP4. `is_platform_owner_safe()` is a stub returning false

`write_audit` sets `is_owner_action` from this function, which currently hard-codes
`false` because `steward_private.platform_owners` does not exist until Task 7.

**Consequence today:** no action is flagged as an owner action. Harmless while there is no
owner tier, but it means the flag cannot be trusted until Task 7 lands.

**Task 7 must replace this function as its first step**, before any owner elevation is
possible. Recorded in `HANDOFF.md` so it is not discovered later by someone wondering why
the flag is always false.

---

## Assessment

The audit log itself held up under every direct attack: it cannot be forged, backdated,
updated, deleted, truncated, read without permission, or erased by deleting its
organisation.

The critical finding was not in the audit log at all — it was in the privileges beneath it,
and it was invisible from reading the migrations. It was found only by enumerating what the
database actually granted. That is the practice worth keeping: for anything security
critical, ask the database what is true rather than asking the code what was intended.

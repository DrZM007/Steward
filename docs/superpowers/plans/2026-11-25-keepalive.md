# Keeping steward-dev awake: why the keepalive stopped working, and the options

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **option A chosen and built 2026-11-25** (the author: "A: pg_cron heartbeat"; daily at
03:00 UTC as recommended), migration `20261125090000_heartbeat.sql`, commit `f61891d`, pushed 2026-11-25 (§7).
**Under observation until 2026-12-09.**
**Date:** 2026-11-25
**Source:** the author's "keep going" after the null-scope barrier was pushed. The keepalive has been an
open item since 2026-11-15. Facts read from `scripts/keepalive.log` and `scripts/keepalive.cjs`; no
scheduled-task setting was read or changed.
**Form:** the project's plan form; no literal SQL.

---

## 1. What happened

`steward-dev` has been paused three times in November (found 11-02, 11-15, 11-24), each time restored by
hand. The keepalive (Windows task `Steward keepalive`, every three days at 09:00 SAST, registered
2026-10-01) runs one read, `count(*)` of `supabase_migrations.schema_migrations`, and logs the result.

The log shows two separate failures:

1. **Successful reads did not prevent a pause.** OK on 11-09, paused by 11-12 (three days later). OK on
   11-18, paused by 11-24 (six days later). Each pause came about nine to ten days after the last heavy
   use (a restore and a test run on 11-02, a restore and the full suite on 11-15). The project behaves as
   if a lone read every three days counts for nothing.
2. **Runs go missing.** No line for 10-28, 10-31 or 11-21, and some runs are hours late (10-10 18:43,
   11-07 07:36). The task fires only when this laptop is on and awake. A missed run is invisible
   until the next pause.

**Why the reads do not count.** Supabase's documentation says a free project is paused when it "does not
receive sufficient user database activity over the past week". A Supabase staff reply says the check
looks at actual database activity (queries, transactions), not connections, and suggests a scheduled
write to a small heartbeat table. It also says `pg_cron` inside the project counts as activity.
Third-party guides claim an HTTP health-check ping is enough, but Supabase's own wording does not support
that. The threshold is one week and has changed before. The exact measure is not published, so any
option below has to be **proved by observation**, not assumed.

## 2. Options

- **A. Heartbeat inside the database, on `pg_cron`.** Enable the `pg_cron` extension. Add a one-row
  table in `steward_private` (not `public`, so the tenant gates do not apply; no client grant, RLS
  forced), and a daily job that updates its timestamp. It runs in Supabase, so it no longer depends on
  this laptop being awake: this fixes failure 2 as well as failure 1. Costs: a migration, an extension, a
  table, and a job that the structural gates must know about (a gate entry that the job exists and writes
  only that table). It is staff-suggested, not documented, so it is observed for two weeks with the laptop
  task kept as a logged backstop.
- **B. Make the laptop keepalive write, daily.** Same heartbeat table, written by `keepalive.cjs`, with the
  task moved from every three days to daily. It fixes failure 1 if writes count. It does not fix
  failure 2: a laptop off for a week still lets the project pause.
- **C. Self-heal.** On a `tenant/user not found` failure, the keepalive calls the Management API's restore
  endpoint (as this session did by hand on 2026-11-24) and logs it. The pause still happens; the project
  comes back within about ten minutes of the next run. It needs a standing approval, because today the rule
  is "restore only on the author's word". It also needs an access token available to an unattended task.
- **D. The Pro upgrade** (about USD 25 a month on the Steward organisation, which was kept separate so
  PantryAid stays free). Pro projects are never paused. It also brings daily backups and a second project
  for a migration replay, and it is already a go-live prerequisite. The keepalive script and task are then
  deleted (their own comment says so).
- **E. A local database for development** (Part 5B's plan, blocked on Docker Desktop and its licence
  category). It removes the dependency for day-to-day testing but not for anything that must run against
  Supabase itself.

## 3. Recommendation

**A, with the laptop task kept as a logged backstop, until D.** It is the only option that removes both
failures without money or a standing approval. It is small, it is proved or disproved within two weeks
by the log and the project status, and it is deleted with everything else on the day of the Pro upgrade.
If the author would rather spend than build, **D** ends the problem outright.

## 4. What A would involve

1. A migration: enable `pg_cron`; create `steward_private.heartbeat` (one row, a timestamp, a CHECK
   making a second row impossible); no grant to any client role; RLS enabled and forced; schedule a daily
   job (03:00 UTC) that updates the timestamp; a comment on the table and the job naming this plan and
   "delete at the Pro upgrade".
2. Tests: the table refuses client access; the job exists, is scheduled daily, and its command touches only
   the heartbeat table (read from `cron.job`); a structural gate entry so a second, unreviewed cron job
   fails the build.
3. `keepalive.cjs`: also reads the heartbeat's timestamp and logs its age, so the log shows whether the
   in-database job is running (age under 25 hours) separately from whether the laptop is.
4. Observation: two weeks without touching the project, then read the log. Success: no pause, and the
   heartbeat age always under 25 hours. A pause in that time disproves A, and the choice falls to C or D.
5. The full suite is not needed (no existing object changes); structural, the probe, and the new tests are.

## 5. Decisions for the author

1. **Which option**: A with the backstop (recommended), B, C, D, or A now and D later.
2. **If A**: run the job daily at 03:00 UTC (recommended), or every 12 hours.
3. **If C**: a standing approval for the keepalive to restore `steward-dev` without asking, and where its
   access token may live. This is a persistent permission, so it is asked on its own.

## 6. Out of scope

Changing the scheduled task's interval or registration (a persistent system change, its own yes); the
Pro upgrade itself (the author's purchase); Part 5B's local stack.

## 7. Built

- Migration `20261125090000_heartbeat.sql` (95 live): `pg_cron` 1.6.4 in `pg_catalog`;
  `steward_private.heartbeat` (`id smallint` held to 1 by a CHECK, `beat_at timestamptz`), RLS enabled and
  forced, every client privilege revoked, one row seeded; job `steward-heartbeat`, `0 3 * * *`, one
  `update` of that row.
- Tests, red first (five failing on the missing table and `cron` schema):
  `tests/foundation/heartbeat.test.ts` (no client privilege of five kinds for `anon` or
  `authenticated`; exactly one row, a second refused; the job's schedule, state and command; the job's own
  command, read from `cron.job` and run, moves the timestamp) and the gate "runs no scheduled database job
  beyond the reviewed ones" in `invariants.test.ts`, with a negative control (a job scheduled inside the
  rolled-back transaction is caught).
- `scripts/keepalive.cjs` also logs `heartbeat_age_h`, read separately so a missing table cannot turn a
  live project into a FAIL. First line: `OK migrations=95 heartbeat_age_h=0.0`.
- Verified: heartbeat and structural 71/71 across 6 files; the probe, alone, 142 slots, 0 findings. The
  full suite was not run: no existing object changed.
- **Observation, until 2026-12-09**: leave the project untouched where possible and read the log. Success:
  no pause, every `heartbeat_age_h` under 25. The first job run is 2026-11-26 03:00 UTC, so the next
  keepalive line after that must show an age under 25 hours. A pause in that window disproves A; then C or D.
- Deviation: none.

## Sources

- Supabase, "Project Pausing": https://supabase.com/docs/guides/platform/free-project-pausing
- Supabase discussions on what counts as activity (the staff reply as reported by a web search summary
  on 2026-11-25; the thread itself was not opened, so confirm it before building A):
  https://github.com/orgs/supabase/discussions/33121

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

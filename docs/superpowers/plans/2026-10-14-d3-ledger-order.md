# D3 — ledger order equals commit order, per organisation

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved 2026-10-14: option A**, the per-organisation ledger lock. It closes D3, D4,
D5 and D6 together.
**Date:** 2026-10-14
**Source:** the Task 8 review, `docs/superpowers/specs/2026-10-13-task-8-adversarial-review.md`.

## 1. The problem, and three relatives

`stock_movements.seq` is assigned when a row is inserted, not when its transaction commits. A
movement that takes `seq` n but commits after n+1 is never returned to a reader paging with
`list_stock_movements_by_seq(after n+1)` (D3, 2 of 2). `stock_ledger_snapshots.through_seq`
assumes the same order, though nothing refreshes snapshots yet.

Three more concurrency findings share one cause, that two ledger writers in the same organisation
can interleave:

- **D4**: a dispatch out of a location deadlocks with a receipt or cancellation into it (they
  lock the source and in-transit holdings in opposite orders), 40P01 after about 1.2 s;
- **D5**: under contention a FEFO issue fails "insufficient stock" while stock remains, because
  its selection read holdings before the other issue committed;
- **D6**: the second of two simultaneous calls with one key gets 23505 instead of the replay (FEFO
  already fixed by D2's lock).

## 2. Options considered

| Option | D3 | D4 | D5 | D6 | Cost |
|---|---|---|---|---|---|
| **A. A per-organisation ledger lock**, taken first by every ledger-writing function and held to commit | yes | yes | yes | yes | ledger writes in one organisation run one at a time |
| B. Assign a commit-order number in a deferred trigger, under a short lock at commit, into a side table the reader uses | yes | no | no | no | a second table and a join on every read; the ledger is append-only, so the number cannot live on the row |
| C. Reader-side horizon (return only rows older than the reader's snapshot) | **no** | no | no | no | transaction ids are not in `seq` order either, so a row can still be skipped |
| D. Leave it, documented | no | no | no | no | nothing reads `by_seq` in order today; the first sync client would lose rows |

Option C looks like the textbook fix and does not work here: a transaction that started earlier
can take a later `seq`, so "older than my snapshot" does not imply "every lower `seq` is
committed".

## 3. Recommendation: option A

At the top of every function that writes the ledger, before any row lock:

```sql
perform pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended(v_org_id::text || ':ledger', 0));
```

`record_movement_impl` is the one place every write passes through, but the transfer functions
lock their transfer row before calling it. Taking the ledger lock **first** in each public entry
point (`record_movement`, `issue_stock_fefo`, `reverse_movement`, `dispatch_transfer`,
`receive_transfer`, `cancel_transfer`, `write_off_transfer`) gives one lock order everywhere:
ledger lock, then transfer row, then holdings. `record_movement_impl` takes it too, as a
re-entrant no-op, so a future caller that forgets cannot write out of order.

What it buys: within an organisation, ledger transactions commit one at a time in the order they
took `seq`, so `by_seq` never skips; no two writers can lock holdings in opposite orders; a FEFO
selection always sees the previous writer's committed holdings; and a same-key retry waits and
then replays.

What it costs: ledger writes in one organisation are serialised. A movement takes a few
milliseconds of server time, so the ceiling is of the order of a hundred movements a second per
organisation, far above a clinical site and above most single-site stores. A warehouse-scale
customer (stage 3) might need option B later; organisations never wait on each other, because
the lock is keyed by organisation.

## 4. Tests, failing first

- **D3**: the subagent's scenario as a committed-harness test: A takes `seq` n and holds; B
  commits n+1; a reader pages past n+1; A commits; the reader must still see n. Red now.
- **D4**: dispatch out of L racing a receipt into L, 10 pairs: no 40P01. Red now (statistically:
  the review saw up to 18 of 25).
- **D5**: two FEFO issues racing over 26 units in three batches, 10 and 5: both succeed. Red now.
- **D6**: two simultaneous `record_movement` calls with one key: both return the same id. Red
  now.
- The structural suite gains a gate: every function that inserts into `stock_movements` takes the
  ledger lock before its first row lock (read from the function bodies, with a negative control).

The concurrency tests commit in fixed harness organisations that are never deleted.

## 5. Decision for the author

- **Q1.** Option A (recommended), option B, or D (defer until a sync client exists).

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

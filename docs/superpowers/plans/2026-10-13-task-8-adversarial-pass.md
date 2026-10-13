# Task 8 — adversarial pass on the inventory core

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **approved** 2026-10-13, to run after Task 7. Q2: fresh eyes by parallel subagents.
Q3: whether the cross-tenant probe becomes a standing test is decided in the results.
**Date:** 2026-10-13
**Authority:** inventory core plan, Task 8; platform design §10.1 (pass 3: "adversarial, on the
live database, with fresh eyes", not optional) and §10.3 (the stress and error checklist).
**Runs after:** Task 7, so that a structural finding here can land as a gate that already
proves it can fail.

---

## 1. What Task 8 is

Attack the running `steward-dev` as though unfamiliar with the code, and enumerate **what the
database actually grants, rather than what the migrations intended**. Scope: everything in Tasks
1–7 of the inventory core. That is 21 tables, 58 definer functions, 56 migrations, the
transfer state machine and the in-transit location.

The deliverable is a dated review in `docs/superpowers/specs/`, in the form of
`2026-08-18-full-adversarial-review.md`: findings by severity with their live probe output, a
table of attacks blocked, confirmed behaviour worth recording, a contradiction hunt, and an
assessment. Every finding is either fixed (test-first, its own migration, security fixes alone)
or deferred with a written reason.

**Why it earns its cost.** Every serious defect in this project was invisible to reading the
code: TRUNCATE granted to every user, the null-uniqueness hole, BYPASSRLS beating FORCE RLS, the
permission short-circuit, and, two days ago, the caller-made in-transit location. Each was found
by asking the live database a question nobody had thought to ask.

## 2. Fresh eyes: how they are provided

Reviewers who wrote the code reason from its intentions. The four attack axes below each go to a
**separate subagent**, briefed with the live database, the catalogue and the attack list for
that axis. They are **not** given the plans' reasoning. Each must:

- reproduce every claimed finding live, in a transaction that always rolls back, with a control
  showing the expected refusal works elsewhere;
- report what was tried and blocked, not only what succeeded;
- write nothing that persists, except in a fixed, named harness organisation and only for the
  concurrency axis.

**I verify every reported finding myself, from its probe, before it enters the review.** Two
reviewers agreeing is not evidence (standing rule 9); the database is. I take axis E (volume) and
axis F (contradictions) myself, because both need this project's measurement history.

## 3. The attack axes

**A. Cross-tenant, automated, every function.** A probe script,
`scripts/probe-cross-tenant.cjs`, kept and re-runnable:

- enumerates every definer function with an identifier parameter from the catalogue (both
  schemas);
- builds two organisations holding one of every entity kind: unit, item, category, attribute
  definition, batch, serial, location, reason code, role, movement, transfer, discrepancy;
- calls every function as organisation A's fully privileged member, with organisation B's
  identifier substituted parameter by parameter.

A pass is a refusal **with the same message a random uuid gets** (no existence oracle) **and** B's
rows unchanged, checked by a checksum before and after. Every client-readable table is also read
directly as A, and none of B's rows may appear. The probe is meant to become a standing test once
proven; the decision sits in Task 8's results.

**B. The permission model.** Platform design §10.3's matrix: every permission key against the
operations it gates, both directions (a holder succeeds, a non-holder is refused), and
organisation-wide, site-scoped and department-scoped grants against subtree and sibling
locations. Then **the sweep Task 6 taught**: every special case a function body makes on a kind,
flag or state is listed, and for each the question is whether a client can manufacture the
special case. The candidates include location kinds, `is_private` locations, system reason codes,
`is_active`, disposed serials, the platform-owner and elevation paths, and the in-transit fallback.

**C. The ledger and its state machines.** Every legal and illegal transfer transition;
reversal chains, reversing a reversal included; FEFO against mixed expiries; the serial
lifecycle; idempotency keys reused **across** functions (`record_movement`, FEFO, every transfer
function). Boundary values for every input: zero, negative, the numeric(20,6) maximum, null,
empty strings, very long strings. Time: `occurred_at` at the edges of the future margin and the
backdating window. After each scenario, `reconcile_holdings` must be clean and the pooled
in-transit invariant must hold.

**D. Concurrency and fault injection.** Simultaneous callers on every write path not already
covered. Already covered: the first-receipt upsert, the reversal race, the double receipt. To
add: two issues against one holding, two FEFO issues, dispatch against cancel, receive against
write-off. Then a connection killed mid-transaction on each composite operation (FEFO, dispatch,
receive): no partial state, and a replay completes.

**E. Volume** (mine). Platform design §10.3 asks for plans at the 10M target. Measured already:
the ledger list functions (D2) and FEFO (D6). To measure here: `list_stock_holdings` (item and
location filters), `list_transfers` including overdue, and `reconcile_holdings`. The method is
the residue-free copy-and-swap harness, generalised to any table. The free tier's 500 MB cap
limits a run to about 700k rows, so 10M figures are extrapolated from rows read, and labelled as
extrapolations.

**F. Contradictions** (mine). Spec §6–8 against live behaviour; the Task 1–6 plans against what
shipped (Task 6's nine deviations included); HANDOFF.md's standing claims against the database.

## 4. Safety

- Every probe runs in a transaction that always rolls back, apart from axis D's committed
  fixtures in fixed harness organisations, with idempotent setup.
- Volume runs only when nothing else uses `steward-dev`, with the disk guard; nothing persists.
- No destructive DDL outside rolled-back transactions. No pushing without the author.
- A live finding with exploitable impact is reported to the author when confirmed, not held for
  the review.

## 5. Sequence

1. Task 7 completes.
2. Build and prove the cross-tenant probe (A), with a positive control: a deliberately leaky
   throwaway function inside the probe's own transaction must be caught.
3. Launch subagents for axes A–D in parallel. Meanwhile I run E and F.
4. Verify every finding from its probe; classify by severity.
5. Write the review document.
6. Fix, each test-first: security fixes alone and first, then the rest by severity. Deferrals
   carry reasons.
7. Re-run the probes and the full suite. Update the handoff. Ask before pushing.

## 6. Cost

Four subagents working in parallel against the live database, plus this session. That is a
substantial but bounded token cost, of the order of a large build day. Narrower alternative: run
all axes in this session, sequentially. It is cheaper and slower, but **not fresh eyes**: the
reviewer would be the author of Task 6.

## 7. Decisions for the author

- **Q1. Approve**, after Task 7.
- **Q2. Fresh eyes by parallel subagents** (recommended), or everything in this session.
- **Q3. Promote the cross-tenant probe to a standing test** if it proves sound: decided in the
  results, or now.

## 8. Out of scope

The module boundary checks in §10.3 (there are no modules yet); the collaboration stage; the
interface; load testing beyond the free tier's limits.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

# Steward — Second Review

**Date:** 2026-08-01
**Reviews:** the design document after the nineteen first-round resolutions were folded in.
**Purpose:** verify the document is still coherent after twelve surgical edits, and hunt
for defects the first review missed.

Eleven findings. Three critical, three high, five medium. The three critical findings are
Postgres behaviours that silently defeat mechanisms the design already specified — the
first review checked whether the rules were right, this one checks whether Postgres
actually enforces them the way the document assumes.

---

## Critical

### S1. The holdings uniqueness constraint does not do what the design requires

**The flaw.** Section 6.5 specifies a uniqueness constraint across location, item, batch,
and serial, and the first review's resolution H2 depends on `INSERT ... ON CONFLICT` firing
against it. But batch and serial are null for quantity-tracked items, and **Postgres treats
nulls as distinct in unique constraints by default**. Two rows holding the same
quantity-tracked item at the same location, both with null batch and null serial, do not
violate the constraint.

The consequence is severe and specific: for every quantity-tracked item — gloves,
disposables, the highest-volume stock in the building — the constraint never fires, the
`ON CONFLICT` clause never triggers, and each receipt creates an additional holding row.
Stock levels then depend on summing rows that were supposed to be unique, the integrity
reconciliation reports a mismatch it cannot explain, and the concurrency protection the
first review added is bypassed entirely.

This defeats resolution H2 for the majority of the catalogue while appearing to work.

**Resolution.** The project runs Postgres 17, so `UNIQUE NULLS NOT DISTINCT` is available
and is the correct construct — it makes nulls compare equal for constraint purposes. The
alternative, a unique expression index over `coalesce()` with sentinel values, is available
if a fallback is needed but is harder to read and easier to get wrong. Test: two
consecutive receipts of a quantity-tracked item at one location produce exactly one holding
row.

### S2. Table owners bypass RLS, so the "last line of defence" is absent where it matters

**The flaw.** Section 5.3 presents RLS as the independent second check that catches a bug
in a function. But **a table's owner is exempt from RLS on that table unless `FORCE ROW
LEVEL SECURITY` is set**, and `security definer` functions execute as their owner. If the
functions and the tables share an owner — the default outcome of running migrations as one
role — then every function runs with RLS switched off.

That is intentional for functions that legitimately need to write across scopes. The
problem is that it is also true for any path that reaches owner context accidentally, and
the design claims two independent layers when the arrangement as described gives one.
Section 7.4's "a mistake in one is caught by the other" does not hold.

**Resolution.** Deliberate role separation, stated as a migration requirement:

- Tables are owned by a role distinct from the role that owns the `security definer`
  functions.
- `ALTER TABLE ... FORCE ROW LEVEL SECURITY` on every table, so even the owning role is
  subject to policy.
- Functions that must legitimately cross scope do so through explicitly reasoned,
  individually reviewed exceptions rather than as an ambient property of running as owner.
- CI test: every table has both `rowsecurity` and `forcerowsecurity` set.

### S3. Append-only cannot be enforced by revoking privileges alone

**The flaw.** Sections 6.10 and 13.4 state that no role, including owner, may update or
delete audit rows, and that this is verified by test. Privilege revocation cannot achieve
this: a table's owner retains full rights on it regardless of grants, and can restore any
revoked privilege at will. The ledger has the same problem — it is described as append-only
but nothing structurally prevents an update.

Append-only is currently a claim, not a property.

**Resolution.** Enforce in the database, not in the grant table:

- A trigger on the audit log and on the movement ledger raises an exception on any `UPDATE`
  or `DELETE`, regardless of the role attempting it.
- Revoked grants remain as defence in depth, but the trigger is the mechanism.
- Test: an update or delete attempted as the table owner raises an exception.

---

## High

### S4. In-transit stock has no location to be held at

**The flaw.** Section 6.7 says stock leaves the source into "a system-owned in-transit
holding". Every holding row requires a location, and the location model in Section 6.1
defines only sites, departments, and storage locations. There is nowhere for in-transit
stock to be.

**Resolution.** A location kind of `in_transit`, one per organisation, owned by the system
and not user-manageable. It is excluded from availability discovery, excluded from
department and site rollups, and reported separately — in-transit stock belongs to the
organisation but to no department, which is exactly what the ageing report in Section 6.7
needs to surface.

### S5. Replay semantics are described but not defined

**The flaw.** Section 8.3 says submitting the same identifier twice "applies once and
returns the same result". As specified, the second call would hit a uniqueness violation on
the movement identifier and return a database error, which is not the same result — and a
client that treats an error as failure will retry indefinitely or show a false failure to
the user.

**Resolution.** The movement function detects an existing movement with the same identifier
and returns that movement's outcome as a success, without writing anything. The client
cannot distinguish a first application from a replay, which is the property that makes
retry safe. Test: a replayed identifier returns success with identical content and creates
no second ledger row.

### S6. "Expired" has no defined moment

**The flaw.** Section 8.1 blocks issuing expired batches. Expiry is stored as a date;
whether a batch is expired depends on which timezone's date is used. A site in South Africa
running against a database in Ireland can be two hours either side of a boundary, and stock
would be issuable or blocked inconsistently around midnight.

**Resolution.** Expiry is evaluated against the current date in the *site's* timezone,
consistent with the report boundary rule added in Section 6.1. Test: a batch expiring today
behaves identically regardless of the database server's timezone.

---

## Medium

### S7. Notifications are required but absent from the data model

Section 6.8 requires in-app notification of requests with an unread indicator. Section 6
defines no notification entity. **Resolution:** a notification record scoped to
organisation and recipient, with a type, a reference to the subject record, and a read
state. Small, but it is a stage 1a requirement with no home.

### S8. No index plan

The design asserts performance "well beyond expected scale" without naming a single index.
The access patterns are known and specific — holdings by location subtree, holdings by
batch for recall, ledger by date range and scope, ledger by batch or serial.
**Resolution:** the implementation plan names the indexes for each stated access pattern,
including the `ltree` GiST index without which the rollup query in Section 6.1 is a
sequential scan.

### S9. Sections 5.8 and 14 are stale

Both record the Supabase organisation structure and the database region as open decisions.
Both were decided: a separate `Steward` organisation, region `eu-west-1`, project
`steward-dev` created. **Resolution:** move them out of open decisions and record what was
chosen and why.

### S10. Cross-reference error

Hard constraint 5 in Section 4 cites Section 5 for the ledger. The ledger is Section 6.

### S11. The production project cannot yet exist

Section 5.7 requires separate development and production projects. The free plan allows two
projects in total and both slots are now used — one by the author's unrelated project, one
by `steward-dev`. The production project cannot be created until the organisation upgrades.
**Resolution:** state this explicitly, with the Pro upgrade as a prerequisite of go-live
rather than an afterthought.

---

## Assessment

The first review asked whether the rules were correct. This one asked whether the database
enforces them as written, and the answer in three places was no.

All three critical findings share a shape: the design named a guarantee — uniqueness,
independent RLS enforcement, append-only — and Postgres provides something weaker than the
plain reading suggests. Nulls are distinct, owners bypass policy, and owners keep
privileges they have revoked. Each gap is invisible in normal operation and would surface
either as slow data corruption or during an audit.

None of the findings change the architecture. All are enforceable at the migration and test
layer, which is where they belong.

**Recommendation:** fold all eleven into the design, then proceed to implementation
planning. Two further reviews are not warranted — the remaining risk is in implementation
fidelity rather than design, and that is what the CI tests exist to catch.

# Task 7 W4 — staged, not yet applied

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **applied 2026-10-13 as `4f98d09`**, with the differences recorded in §9.3 of
`2026-10-13-task-7-structural-gates.md` (gate before gap tests, two gap tests strengthened, the
false-claims control written). Kept as history. Originally staged while a full-suite run was in progress,
so it was kept out of the test files (a running suite reads each file when it reaches it).
Plan: `2026-10-13-task-7-structural-gates.md` §4 W4. Apply in this order, test-first:

1. Add the four gap tests in Part B to their files. Run those files: the gap tests should pass
   against the live database (they pin behaviour that is already correct, or, for the
   issue_stock_fefo test, may expose an oracle: if the foreign and absent messages differ,
   that is a finding, fixed test-first in its own migration before W4 continues).
2. In `tests/structural/invariants.test.ts`: add
   `import { readFileSync } from 'node:fs';`, `import { join } from 'node:path';` and
   `const ROOT = join(import.meta.dirname, '..', '..');` (the pattern in
   `authorship.test.ts`), then replace the `const covered = [ ... ];` array and the
   `expect(rows.map((r) => r.proname)).toEqual(covered);` line in "has a scope-violation test
   for every security definer function" with Part A. Keep the long comment history above it.
3. **One addition Part A still needs**: a negative control for the false-claims check. Refactor
   the `falseClaims` computation into a function taking the map, and assert that a deliberate
   lie (for example `{ record_movement: [{ notClientCallable: 'x', file: F.mov }] }`) is
   flagged, as the citation check's control already does.
4. Run the structural suite, then the full suite. Commit as Task 7 W4.

## Part A — the scope-violation map and its verifier

```ts
      // TASK 7 (W4), 2026-10-13: the list above was prose. Each entry is now a
      // CHECKED CLAIM in one of four forms, and the gate verifies every one:
      //   test               — an it(...) title that must exist in the named file
      //   notClientCallable  — a test title, AND the catalogue must confirm no
      //                        client role can execute the function
      //   noEntityId         — a reason, AND the catalogue must confirm the
      //                        function takes no uuid parameter at all
      //   argued             — a written argument, plus the title of the test
      //                        that pins the behaviour the argument rests on
      // The audit that produced this map found three client-callable helpers
      // that read another organisation's rows (fixed in 20261013140000) and
      // four functions whose waiver had no test behind it (tests added).
      type Coverage =
        | { test: string; file: string }
        | { notClientCallable: string; file: string }
        | { noEntityId: string }
        | { argued: string; test: string; file: string };
      const F = {
        audit: 'tests/foundation/audit.test.ts',
        bs: 'tests/inventory/batches-serials.test.ts',
        fefo: 'tests/inventory/fefo.test.ts',
        items: 'tests/inventory/items.test.ts',
        li: 'tests/inventory/ledger-integrity.test.ts',
        loc: 'tests/foundation/locations.test.ts',
        mh: 'tests/inventory/movement-helpers.test.ts',
        mov: 'tests/inventory/movements.test.ts',
        orgs: 'tests/foundation/organisations.test.ts',
        owner: 'tests/foundation/owner.test.ts',
        pag: 'tests/inventory/pagination.test.ts',
        perm: 'tests/foundation/permissions.test.ts',
        rc: 'tests/inventory/reason-codes.test.ts',
        rs: 'tests/inventory/reconciliation-scale.test.ts',
        sc: 'tests/inventory/spec-conformance.test.ts',
        sl: 'tests/inventory/serial-lifecycle.test.ts',
        ti: 'tests/inventory/tenant-isolation.test.ts',
        tr: 'tests/inventory/transfers.test.ts',
        uom: 'tests/inventory/units-of-measure.test.ts',
      };
      const EVERY_TRANSFER_FN =
        'refuses another organisation transfer to every transfer function, as it refuses an absent one';
      const MOVEMENT_HELPERS = 'keeps the movement helpers that read rows by id away from every client role';
      const OTHER_INTERNAL = 'keeps the other internal helpers away from every client role';
      const SCOPE_COVERAGE: Record<string, Coverage[]> = {
        apply_holding_delta: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        assign_role: [{ test: 'refuses to assign a role belonging to another organisation', file: F.perm }],
        begin_owner_elevation: [
          {
            argued:
              'Takes p_org_id because an owner entering an organisation is by definition not a '
              + 'member of it; the caller must be in steward_private.platform_owners instead.',
            test: 'refuses elevation to a non-owner',
            file: F.owner,
          },
          { test: 'refuses elevation from a member of the target organisation who is not an owner', file: F.owner },
        ],
        cancel_transfer: [{ test: EVERY_TRANSFER_FN, file: F.tr }],
        check_batch_expiry: [{ notClientCallable: MOVEMENT_HELPERS, file: F.li }],
        convert_quantity: [
          { test: "will not convert using another organisation's conversion", file: F.uom },
          { test: 'refuses an item from another organisation', file: F.uom },
        ],
        create_batch: [{ test: "will not create a batch against another organisation's item", file: F.bs }],
        create_item: [{ test: 'rejects an item whose base unit belongs to another organisation', file: F.items }],
        create_item_category: [{ noEntityId: 'Takes a name and a flag; the organisation is derived.' }],
        create_location: [{ test: 'rejects a parent belonging to another organisation', file: F.loc }],
        create_reason_code: [
          { test: "will not scope a reason code to another organisation's location", file: F.rc },
        ],
        create_serial: [{ test: "will not create a serial against another organisation's item", file: F.bs }],
        create_unit_of_measure: [
          { noEntityId: 'Takes a code, a name and a flag; scoping proven by "unit of measure codes are unique per organisation, not global".' },
        ],
        deactivate_item: [{ test: "will not deactivate another organisation's item", file: F.items }],
        define_item_attribute: [
          { noEntityId: 'Takes a key, label, type and flag; scoping proven by "scopes attribute definitions per organisation".' },
        ],
        dispatch_transfer: [{ test: 'refuses a destination belonging to another organisation at dispatch', file: F.tr }],
        has_permission: [
          { test: 'denies an organisation-wide permission at another organisation location', file: F.loc },
        ],
        is_elevated_for: [
          {
            argued: 'A predicate about the CALLER ("am I elevated into X"): one boolean the caller already knows.',
            test: 'does not elevate an owner for a different organisation',
            file: F.owner,
          },
        ],
        is_member_of: [
          {
            argued: 'A predicate about the CALLER ("am I a member of X"): one boolean the caller already knows.',
            test: 'answers alike for a foreign organisation and one that does not exist',
            file: F.orgs,
          },
        ],
        issue_stock_fefo: [
          { test: "will not issue from another organisation's location through issue_stock_fefo", file: F.fefo },
        ],
        list_audit_log: [{ test: 'shows list_audit_log only the caller organisation rows', file: F.pag }],
        list_stock_holdings: [
          { test: 'refuses a foreign location to list_stock_holdings, indistinguishably from an absent one', file: F.pag },
        ],
        list_stock_movements: [
          { test: 'answers identically for a foreign item and an item that does not exist', file: F.pag },
        ],
        list_stock_movements_by_seq: [
          { test: 'does not leak another organisation via a seq cursor harvested from it', file: F.pag },
        ],
        list_transfer_discrepancies: [
          {
            test: 'refuses another organisation transfer to list_transfer_discrepancies, indistinguishably from an absent one',
            file: F.tr,
          },
        ],
        list_transfers: [
          { test: 'shows list_transfers only the caller organisation transfers', file: F.tr },
          { test: 'refuses a cursor from another organisation exactly as it refuses an absent one', file: F.tr },
        ],
        next_serial_state: [{ notClientCallable: MOVEMENT_HELPERS, file: F.li }],
        reactivate_serial: [{ test: "will not reactivate another organisation's serial", file: F.sl }],
        receive_transfer: [{ test: EVERY_TRANSFER_FN, file: F.tr }],
        reconcile_holdings: [
          { test: "will not reconcile another organisation's location", file: F.rs },
          { test: "will not reconcile another organisation's holdings", file: F.mov },
        ],
        reconcile_holdings_full: [
          { notClientCallable: 'reconcile_holdings_full is not callable by any client role', file: F.rs },
        ],
        record_movement: [{ test: "will not move stock at another organisation's location", file: F.mov }],
        record_movement_impl: [
          { notClientCallable: 'record_movement_impl is not callable by any client role', file: F.li },
        ],
        resolve_reason_code: [
          { test: "does not reveal another organisation's reason-code vocabulary", file: F.sc },
        ],
        resolve_required_permission: [{ test: 'answers a foreign location exactly as an absent one', file: F.mh }],
        reverse_movement: [{ test: "will not reverse another organisation's movement", file: F.mov }],
        select_batches_fefo: [{ test: "will not select from another organisation's location", file: F.fefo }],
        set_unit_conversion: [
          { test: "rejects a conversion referencing another organisation's unit", file: F.uom },
        ],
        site_of: [{ test: 'refuses a location belonging to another organisation', file: F.ti }],
        site_timezone: [{ test: 'refuses a location belonging to another organisation', file: F.ti }],
        update_item: [{ test: "will not update another organisation's item", file: F.items }],
        validate_item_attributes: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        validate_page_limit: [{ notClientCallable: OTHER_INTERNAL, file: F.li }],
        validate_serial_placement: [{ notClientCallable: MOVEMENT_HELPERS, file: F.li }],
        write_audit: [
          {
            argued:
              'Derives the organisation and the actor itself, so an entry can only land in the '
              + "caller's own organisation, attributed to the caller. Whether clients should write "
              + 'audit entries at all is for the Task 8 pass.',
            test: 'cannot be forged: actor_user_id is derived, never supplied',
            file: F.audit,
          },
        ],
        write_off_transfer: [{ test: EVERY_TRANSFER_FN, file: F.tr }],
      };

      // Exact equality with the catalogue: a new definer function fails this
      // gate until it is mapped.
      expect(rows.map((r) => r.proname)).toEqual(Object.keys(SCOPE_COVERAGE).sort());

      // Every cited title must exist, as an it(...) title in the named file.
      const TITLE = /\bit\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
      const titles = new Map<string, Set<string>>();
      const titlesIn = (file: string) => {
        if (!titles.has(file)) {
          const src = readFileSync(join(ROOT, file), 'utf8');
          titles.set(file, new Set([...src.matchAll(TITLE)].map((m) => m[2].replace(/\\(.)/g, '$1'))));
        }
        return titles.get(file)!;
      };
      const uncited = (map: Record<string, Coverage[]>) => {
        const missing: string[] = [];
        for (const [fn, entries] of Object.entries(map)) {
          for (const e of entries) {
            const title = 'notClientCallable' in e ? e.notClientCallable : 'test' in e ? e.test : null;
            if (title !== null && 'file' in e && !titlesIn(e.file).has(title)) {
              missing.push(`${fn}: "${title}" is not a test in ${e.file}`);
            }
          }
        }
        return missing;
      };
      expect(uncited(SCOPE_COVERAGE)).toEqual([]);
      // Negative control: a citation of a test that does not exist is caught.
      expect(uncited({ probe: [{ test: 'no test has this title', file: F.mov }] })).toHaveLength(1);

      // The two catalogue-checkable claims are checked against the catalogue.
      const facts = new Map(
        (
          await client.query(`
            select p.proname,
                   has_function_privilege('authenticated', p.oid, 'execute')
                     or has_function_privilege('anon', p.oid, 'execute') as client_callable,
                   exists (select 1 from unnest(p.proargtypes) t where t = 'uuid'::regtype) as takes_uuid
            from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public','steward_private') and p.prosecdef and p.pronargs > 0
          `)
        ).rows.map((r) => [r.proname as string, r]),
      );
      const falseClaims = Object.entries(SCOPE_COVERAGE).flatMap(([fn, entries]) =>
        entries.flatMap((e) => {
          const f = facts.get(fn);
          if ('notClientCallable' in e && f?.client_callable) return [`${fn} claims not client-callable but is`];
          if ('noEntityId' in e && f?.takes_uuid) return [`${fn} claims no entity identifier but takes a uuid`];
          return [];
        }),
      );
      expect(falseClaims).toEqual([]);
```

## Part B — the four gap tests

## fefo.test.ts — insert after "will not select from another organisation's location" test, inside 'FEFO batch selection'

  it("will not issue from another organisation's location through issue_stock_fefo", async () => {
    // Task 7 (W4). This function's waiver cited nearby tests rather than its
    // own cross-organisation case. The victim's item and location, handed to
    // the attacker's issue, must be refused exactly as absent ones are, and the
    // victim's stock must not move.
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let victim = { itemId: '', siteId: '' };
      await asUser(client, b.userId, async () => {
        victim = await seedBatchItem(client, 'FE-X1');
        await receiveBatch(client, victim.itemId, victim.siteId, 'LOT-V', '2099-01-31', 10);
      });
      await asUser(client, a.userId, async () => {
        const foreign = await expectRejection(
          client,
          `select * from public.issue_stock_fefo($1,$2,1,'used',$3)`,
          [victim.itemId, victim.siteId, randomUUID()],
        );
        const absent = await expectRejection(
          client,
          `select * from public.issue_stock_fefo($1,$2,1,'used',$3)`,
          [randomUUID(), randomUUID(), randomUUID()],
        );
        expect((foreign as Error & { code?: string }).code).not.toBe('42883');
        expect(foreign.message).toBe(absent.message);
      });
      const held = await asOwner(client, async () => {
        const { rows } = await client.query(
          `select coalesce(sum(quantity), 0)::int as q from public.stock_holdings
            where location_id = $1 and item_id = $2`,
          [victim.siteId, victim.itemId],
        );
        return rows[0].q as number;
      });
      expect(held).toBe(10);
    });
  });

## movement-helpers.test.ts — inside describe('resolve_required_permission'), after its last test

  it('answers a foreign location exactly as an absent one', async () => {
    // Task 7 (W4). Client-callable: it resolves sites through site_of, which
    // derives the caller's organisation, so another organisation's locations
    // must yield what absent ones do and reveal nothing about its sites.
    await withRollback(async (client) => {
      const a = await seedWith(client, ALL);
      const b = await seedWith(client, ALL);
      let siteB1 = '';
      let siteB2 = '';
      await asUser(client, b.userId, async () => {
        siteB1 = (await client.query(
          `select public.create_location(null,'site','B1','Africa/Johannesburg') as id`)).rows[0].id;
        siteB2 = (await client.query(
          `select public.create_location(null,'site','B2','Africa/Johannesburg') as id`)).rows[0].id;
      });
      await asUser(client, a.userId, async () => {
        const foreign = await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [siteB1, siteB2],
        );
        const absent = await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [randomUUID(), randomUUID()],
        );
        expect(foreign.rows[0].k).toBe(absent.rows[0].k);
      });
      // Positive control: asked by their own organisation, the same two sites
      // ARE different sites, so the equality above is not vacuous.
      await asUser(client, b.userId, async () => {
        const own = await client.query(
          `select steward_private.resolve_required_permission('transfer_out',$1,$2) as k`,
          [siteB1, siteB2],
        );
        expect(own.rows[0].k).toBe('transfer_between_sites');
      });
    });
  });

## organisations.test.ts — end of the main describe

  it('answers alike for a foreign organisation and one that does not exist', async () => {
    // Task 7 (W4). is_member_of is a predicate about the CALLER. Asked about
    // another organisation it must answer exactly as for one that does not
    // exist, or it is an existence oracle over organisations.
    await withRollback(async (client) => {
      const mine = randomUUID();
      const theirs = randomUUID();
      const userId = randomUUID();
      await client.query(
        `insert into public.organisations (id,name) values ($1,'Mine'),($2,'Theirs')`,
        [mine, theirs],
      );
      await client.query(
        `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
        [mine, userId],
      );
      await asUser(client, userId, async () => {
        const ask = async (org: string) =>
          (await client.query(`select steward_private.is_member_of($1) as m`, [org])).rows[0].m;
        expect(await ask(mine)).toBe(true); // positive control
        expect(await ask(theirs)).toBe(false);
        expect(await ask(randomUUID())).toBe(false);
      });
    });
  });

## ledger-integrity.test.ts — after the movement-helpers internal test

  it('keeps the other internal helpers away from every client role', async () => {
    // Task 7 (W4). These waivers said "not granted to any client role" with no
    // test behind the claim. apply_holding_delta takes p_org_id and must never
    // be client-callable; validate_item_attributes and validate_page_limit are
    // reachable only from functions that have already derived the organisation.
    await withRollback(async (client) => {
      const { rows } = await client.query(`
        select p.proname,
               has_function_privilege('authenticated', p.oid, 'execute') as authed,
               has_function_privilege('anon', p.oid, 'execute') as anon
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'steward_private'
          and p.proname in ('apply_holding_delta', 'validate_item_attributes', 'validate_page_limit')
        order by 1
      `);
      expect(rows.map((r) => r.proname)).toEqual([
        'apply_holding_delta',
        'validate_item_attributes',
        'validate_page_limit',
      ]);
      expect(rows.filter((r) => r.authed || r.anon).map((r) => r.proname)).toEqual([]);
    });
  });

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

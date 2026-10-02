# Brand starter pack — logo, icons, images

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../../../LICENSE) and [AUTHORSHIP.md](../../../AUTHORSHIP.md).

**Status:** **built** 2026-10-01/02. Approved as written; wordmark hand-built; push when
green. Results and what the reviews changed: §6.
**Date:** 2026-10-01
**Requested:** a logo, icon and image pack usable now, easily replaceable later, carrying
authorship marks and tripwires.
**Design lead:** `impeccable` (the author's instruction for Steward visual work). Product
record: `PRODUCT.md`, written by impeccable's init on 2026-10-01.

---

## 1. Direction — Ledger Card

Chosen 2026-10-01 by the author: **a mix of the best of the two lead options**, the
Balanced Ledger (the roll) and the Stock Card (impeccable's pick). Fused:

| From the Stock Card | From the Balanced Ledger |
|---|---|
| The record that lives with the stock: three printed columns, **In · Out · Balance** | Green columnar ledger paper, ink rules, tabular figures |
| The initials box: a person answers for every line (custody) | The **double rule** that closes a total that balances |
| A card is one object you can hold: the icon is a tile, not an abstract glyph | Measured geometry: rule weights and gaps follow one fixed ratio |

**Dropped deliberately:** the Stock Card's buff/manila stock and red rule. Warm buff paper is
the most common default look for this kind of brief, and red belongs to refusal states in an
operating interface, not to the brand.

**Raises carried from the challengers** (each a discipline, not a costume): flat unmodulated
colour, no gradients or glow (site map); one subject owns each frame (feed); the image set
shares one scale, one baseline and one ruled ground (folio); geometry encodes quantity, never
decoration (notation); one small seal is the single human signature on official output
(signed plate).

**Industry-neutral by construction.** A card with In · Out · Balance is how a lab, a pharmacy
store, a butcher's cold room and a brewery cellar all keep stock by hand. Nothing in the pack
is clinical: no crosses, flasks, pills or patients.

**Scene that sets light vs dark:** staff at shared workstations under stock-room fluorescents,
glancing between tasks. **Light is the primary ground**; every mark also ships a dark variant.

Exact colour values are confirmed against `ui-ux-pro-max` data at build time (global rule:
query it rather than invent palettes). Starting point from the chosen card:
ledger green `#1E4636`, ledger paper `#EAF1EA`, ink `#15211B`, rule green `#8FB59A`.

## 2. What the pack contains

**Marks**
- **Symbol**: a card tile ruled into three columns; the Balance column closes on a heavy
  double rule. Three drawn tiers, not one shape scaled: full (≥128 px), mid (48–96 px), micro
  (16–32 px, which reduces to one column stroke over the double rule).
- **Wordmark** "Steward", constructed on the ledger's ruling grid as SVG paths (see decision 2).
- **Lockups**: horizontal, stacked, wordmark-only; light and dark.
- **Customer-logo slot**: the "Steward + your organisation" lockup spec with a clearly
  labelled placeholder, per the standalone-plus-slot commitment in PRODUCT.md.
- **ZM seal**: a small circular monogram stamp for PDFs and the about line. It is separate
  from the Steward logo, which carries no name (discreet-authorship commitment).

**Icons**: `favicon.svg`, 16 and 32 px PNGs, 180 px Apple touch, 192 and 512 px app icons, a
512 px maskable icon with the safe zone respected, and a monochrome mask icon.

**Images**: all SVG, synthetic, no people, no patient data, no invented customers or figures.
- Four empty states, one set: *no stock here yet*, *no movements yet*, *nothing expiring*, and
  *refused, with the way forward* (an expired batch pointing to disposal or quarantine). Same
  scale, same baseline, same ruled ground; one subject each.
- Social/OG card, 1200×630.
- PDF header band, A4 width, with the customer-logo slot and the ZM seal position.
- A ledger-ruling background tile for login or empty canvases.

## 3. Easily replaceable — how

```
brand/
  README.md          how to replace any asset, in five lines
  manifest.json      logical id -> source, outputs, sizes, purpose, source hash
  tokens.json        colours and type, the one place they live
  tokens.css         generated from tokens.json (CSS custom properties)
  src/               hand-authored SVG masters, the only files a person edits
  dist/              generated rasters and optimised SVGs, never hand-edited
scripts/build-brand.cjs   src -> dist; rasterises with headless Edge (already installed,
                          no downloads), writes PNG authorship chunks, records hashes
```

Consumers (the future frontend, the PDF renderer) reference **logical ids** such as
`logo.horizontal.light`, never file paths. To replace an asset: drop the new SVG at the same
`src/` path, run `node scripts/build-brand.cjs`, run the tests. To rebrand entirely: replace
`src/` and `tokens.json`; no consumer changes.

## 4. Authorship marks and tripwires

**Marks, in every asset** (the four-layer authorship model in the platform design):
1. SVG: `<title>` and `<desc>` carrying "Created by Dr Ziyaad Moolla", `<metadata>` carrying
   the copyright line, and a provenance canary token.
2. PNG: `tEXt` chunks for Author, Copyright, Description and the same canary, written by the
   build script (pure Node, no dependency).
3. The ZM seal itself on official output.
4. `AUTHORSHIP.md` gains a brand section listing all of the above.

**Tripwires**: `tests/structural/brand.test.ts`, filesystem only, so it runs in seconds:
- every SVG in `src/` and `dist/` carries the title, desc, metadata and canary;
- every PNG carries the Author, Copyright and canary chunks;
- manifest and disk agree both ways: no missing file, no orphan file;
- **freshness**: each `dist/` output's recorded source hash matches its current `src/` master,
  so a master replaced without a rebuild fails loudly instead of shipping stale art;
- `tokens.css` matches `tokens.json`;
- the ZM seal exists and is the manifest's `authorship-seal`;
- **positive controls**: each checker is run against a planted unmarked SVG and an unmarked PNG
  and must flag both. A gate that cannot fail proves nothing (standing rule 13's sibling).

Also extend `tests/structural/authorship.test.ts` to cover `scripts/*.cjs`, which three
scripts now live in and nothing yet checks.

## 5. Verification

- Contact sheet of every asset, light and dark, at true sizes including 16 px, rendered with
  headless Edge — **looked at by me before anything is called ready**.
- Impeccable finish: the shipped finish reviewer on the contact sheets, then its documenter
  writes `DESIGN.md` from the built world.
- `brand.test.ts` and `authorship.test.ts` green; the rest of the suite is untouched, since the
  pack changes no SQL.

## 6. Results, and what the reviews changed

Built: 15 masters, 23 manifest assets (9 of them compositions), 33 SVG and 24 PNG outputs.
Tripwires: `brand.test.ts` 12 tests, `authorship.test.ts` 13 (now covering `scripts/`), every
check paired with a control proving it can fail. The freshness tripwire was also shown failing
live on a master edited without a rebuild.

**My own first look at the contact sheet** caught the symbol's parts joining into the letters
"TE" at 16–96 px. Fixed by separating them with measured gaps.

**Impeccable finish review, round one: disposition fix, seven material findings, all resolved.**
- Type: a round-capped wordmark beside a square-ruled card was two geometries in one lockup,
  and the rounded monoline read as the generic friendly-SaaS letter. Wordmark and ZM seal are
  now square-cut on the same skeleton.
- Mid tier read as "π=" and micro tier as "T=". Mid got its entry hairlines back; micro lost
  its stem.
- The customer-slot label failed contrast at 1.98:1 and depended on a font the rasteriser may
  not have. It is now hand-built LOGO paths at 9.2:1.
- The dark tile's edge dissolved at 2.72:1. It is now 3.21:1.
- PNG titles read "Steward Steward …". Fixed; a tripwire now refuses a doubled brand name in
  any title, after the first fix produced "Steward: Steward symbol", which slipped past a
  back-to-back word check.
- The as-built lockup rule had to be written down (DESIGN.md).

**Round two: three regressions from round one's fixes, all resolved.** The dark hairlines fell
to 2.35:1 on the lighter tile (now 3.01:1). The mid tier's rules smeared across pixel rows at
48 px (redrawn on a 48-unit grid). `deep.dark` had nearly merged with the new tile (retuned).

**Deliberately not built** (the reviewer's ceiling notes, not defects): lettered In / Out /
Balance heads, numerals in any asset, and a descriptor line on the social card. Each needs more
hand-built letterforms. The social-card descriptor is the strongest next candidate.

**Tooling found on the way:** headless Edge fails silently (exit 0, no file) three ways, all
now handled in `scripts/edge-shot.cjs`: a shared profile handed to a live process, the launcher
exiting before its child writes the file, and a sandboxed shell stopping it starting.

## 7. Out of scope

The frontend, the PDF renderer, real customer logos, motion, and trademark clearance.
**"Steward" has not been checked for trademark conflicts.** That needs a search before the name
is used commercially, not before an internal starter pack.

---

Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.

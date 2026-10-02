# Steward brand pack

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](../LICENSE) and [AUTHORSHIP.md](../AUTHORSHIP.md).

Starter identity, direction **Ledger Card**: a stock card's In · Out · Balance columns, ruled
like a ledger, the Balance column closed by a double rule. Plan and reasoning:
`docs/superpowers/plans/2026-10-01-brand-starter-pack.md`.

## Use an asset

Refer to assets by **logical id and theme**, never by file path: `dist/outputs.json` maps
`logo.horizontal` + `light` to its files. Ids are listed in `manifest.json`. Colours and the
UI face are CSS custom properties in `tokens.css` (`--steward-*`; add `data-theme="dark"` to
switch).

| Need | Id |
|---|---|
| App header logo | `logo.horizontal` |
| Logo beside a customer's own | `logo.with-customer` (the dashed slot is a placeholder: never ship it) |
| Favicon | `symbol.micro` (SVG, 16 and 32 px PNG) and `icon.mask` |
| App icons | `symbol.full` 192/512, `icon.maskable` 512, `icon.apple-touch` 180 |
| Empty states | `empty.no-stock`, `empty.no-movements`, `empty.nothing-expiring`, `empty.refused` |
| Social card | `og.card` 1200 × 630 |
| PDF header | `pdf.header`, with `seal.zm` as the authorship mark |

## Replace an asset

1. Edit or replace the master in `src/` under the same file name. To use a new name, change
   its `src` in `manifest.json`.
2. Colour with role classes (`f-<role>` fill, `s-<role>` stroke, roles in `tokens.json`) so it
   themes; literal colours also work but will not change with the theme.
3. Keep its `<title>`, `<desc>` crediting the Author, and `<metadata>` with the copyright and
   `steward-provenance:dzm-2026`. The tests refuse a master without them.
4. `node scripts/build-brand.cjs`, then `node scripts/brand-contact-sheet.cjs`, and **look at**
   `.impeccable/review/desktop.png`.
5. `npx vitest run tests/structural/brand.test.ts`.

Compositions (lockups, icons, social card, PDF header) are built from the masters, so
replacing `symbol-full.svg` or `wordmark.svg` re-flows every one of them. A full rebrand is a
new `src/` and `tokens.json`; nothing that consumes an id has to change.

Run the build from an ordinary terminal. It drives headless Edge, which a sandboxed shell can
stop from starting; the traps are recorded in `scripts/edge-shot.cjs`.

## Authorship

Every master and every built SVG carries a title, a desc crediting the Author, metadata with the
copyright, and a provenance canary. Every PNG carries Author, Copyright and Source text chunks.
The ZM seal is the authorship mark on official output. `tests/structural/brand.test.ts` enforces
all of it, including that `dist/` was built from the current sources. **"Steward" has not been
checked for trademark conflicts.** Do that before any commercial use.

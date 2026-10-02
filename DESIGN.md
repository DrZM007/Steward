---
name: Steward
description: Brand system for an industry-neutral stock-control system, drawn as a stock card ruled like a ledger.
colors:
  tile: "#1E4636"
  tile-dark: "#35775B"
  mark: "#EAF1EA"
  hair: "#8FB59A"
  hair-dark: "#A9CBB3"
  deep: "#285A45"
  deep-dark: "#2B6049"
  text: "#15211B"
  text-dark: "#EAF1EA"
  ground: "#EAF1EA"
  ground-dark: "#0F1F18"
  card: "#F7FAF6"
  card-dark: "#16302A"
  line: "#1E4636"
  line-dark: "#8FB59A"
  faint: "#D3E2D5"
  faint-dark: "#1E3A2E"
  alert: "#DC2626"
  alert-dark: "#F87171"
  print: "#FFFFFF"
typography:
  body:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontFeature: "tnum"
rounded:
  tile-512: "96px"
  tile-48: "9px"
  tile-16: "3px"
  slot: "10px"
  inset: "4px"
components:
  symbol-tile:
    backgroundColor: "{colors.tile}"
    textColor: "{colors.mark}"
    rounded: "{rounded.tile-512}"
    size: "512px"
  symbol-tile-dark:
    backgroundColor: "{colors.tile-dark}"
    textColor: "{colors.mark}"
    rounded: "{rounded.tile-512}"
    size: "512px"
  lockup-horizontal:
    textColor: "{colors.text}"
    width: "534px"
    height: "120px"
  empty-state:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.line}"
    width: "480px"
    height: "320px"
  customer-slot:
    textColor: "{colors.hair}"
    rounded: "{rounded.slot}"
    width: "334px"
    height: "120px"
---

# Design System: Steward

**Created by Dr Ziyaad Moolla.** Copyright © 2026 Dr Ziyaad Moolla. All rights reserved.
Proprietary — see [LICENSE](LICENSE) and [AUTHORSHIP.md](AUTHORSHIP.md).

## Overview

**Creative North Star: "The Ledger Card"**

Every Steward mark is a stock card ruled as a ledger: a header band, In, Out and Balance columns, entry hairlines, and the Balance column closed by one heavy double rule. The double rule is the signature. It closes the symbol, sits under the wordmark when the symbol is absent, underlines the ZM seal, and runs the width of the PDF header. Staff should recognise the card they keep by hand; nothing in the system reaches for the category's box-and-check glyph or blue-teal SaaS gradients.

The world is ledger green on cool ledger paper, near-black green ink, pale rule green. Colour is flat throughout. Depth, where it exists at all, comes from a paper card sitting on a paper ground with a structure line around it. The marks are drawn, not typeset: the wordmark and the ZM seal are hand-built monoline paths, square-cut like the rules of the symbol, so no typeface is embedded in any mark.

The system is currently a brand pack, not an interface. The UI face is recorded as a token for the interface to come; no brand asset uses it.

**Key Characteristics:**
- One symbol, drawn in three tiers for its size, not scaled.
- Hairline rules plus one heavy double rule (bars and gap at 1:1).
- Square-cut monoline lettering: butt ends, mitred joins, the w and M clipped flat.
- Flat colour only. Every colour is a named role, themed light and dark.
- Alert red is a product state colour, never a brand colour.

## Colors

A narrow green family on cool paper, every value a role in `brand/tokens.json` with a light and a dark value; masters name the role (`f-<role>`, `s-<role>`) and the build writes the hex.

### Primary
- **Ledger Green** (`tile` / `tile-dark`): the symbol's tile, the social card ground, the app-icon field. The dark-theme tile is raised to a lighter green so the tile holds 3.21:1 against the dark ground; the light-theme tile carries the rules at 9.21:1.

### Secondary
- **Rule Paper** (`mark`): the header band, column rules and double rule drawn on the tile. Same value in both themes.
- **Pale Rule Green** (`hair` / `hair-dark`): entry hairlines on the tile, the lockup divider, the dashed customer slot outline. Raised in dark so hairlines hold 3.01:1 on the dark tile (4.66:1 on the light tile).
- **Deep Ruling** (`deep` / `deep-dark`): ledger ruling drawn on a tile-coloured ground, kept one shade from the tile. Used today only on the social card base (light); no dark asset uses it yet.

### Tertiary
- **Refused Red** (`alert` / `alert-dark`): the bar on the rejected tag in the refused empty state. Nothing else.

### Neutral
- **Ledger Ink** (`text` / `text-dark`): the wordmark and the ZM seal; 14.44:1 on the light ground. In dark it becomes Rule Paper.
- **Cool Ledger Paper** (`ground` / `ground-dark`): page and canvas ground; near-black green in dark.
- **Card Face** (`card` / `card-dark`): faces of cards, bins and tags inside the illustrations.
- **Structure Line** (`line` / `line-dark`): outlines and baselines in the illustrations; Ledger Green in light, Pale Rule Green in dark. The PDF header's double rule maps to this role.
- **Faint Ruling** (`faint` / `faint-dark`): ledger ruling on paper (the empty-state backgrounds, the repeating ledger tile).
- **Print White** (`print`): paper for printed output, the PDF header ground.

### Named Rules
**The Red Is Not Brand Rule.** Alert red appears only in the refused state. It never touches a logo, symbol, seal, icon or social card.

**The Role Not Hex Rule.** A master names a role class; it never hard-codes a brand colour. A literal colour will not theme. The one exception is the monochrome mask icon, which is black by platform requirement.

## Typography

**Display Font:** none. The wordmark is drawn paths, not type.
**Body Font:** Fira Sans (with system-ui, -apple-system, Segoe UI, Roboto, sans-serif), tabular figures.

**Character:** A plain, legible humanist sans with tabular figures so quantities align in columns, picked from the ui-ux-pro-max Dashboard Data pairing. It is a token for the future interface; no brand asset sets text in it. No size ramp exists yet and none is recorded.

### The wordmark
"Steward" in hand-built monoline lowercase after a capital S: stroke 12, x-height 52, cap and ascender height 72, baseline at y 100 of its master. Bowls are circles of centre-line radius 20; the S is two arcs of radius 14 over 16. Butt ends and mitred joins throughout; the w is clipped flat to the x-height and the baseline.

### Named Rules
**The Drawn Mark Rule.** No typeface is embedded in any mark. The wordmark, the ZM seal and the placeholder "LOGO" lettering are all paths.

**The Tabular Figure Rule.** Wherever the UI face sets numbers, it sets them tabular (`tabular-nums`).

## Layout

The symbol is built on a grid per tier: the full tier on a 64-unit grid (8 px a unit at 512), rules 1 unit, double-rule bars 2 units with a 2-unit gap. The mid tier uses a 48-unit whole-pixel grid, crisp at 48 and 96 px and slightly soft at 64 px by design. The micro tier sits on the 16 px pixel grid with whole-pixel coordinates.

**The Baseline On The Rule Rule.** In the horizontal lockup (534 x 120) the symbol is 120 px and the wordmark sits at scale about 1, 28 px to its right. The wordmark's x-height spans from the lower edge of the symbol's header band to the bottom edge of the closing double rule, so the wordmark's baseline sits on the double rule. This is the as-built rule. It departs from the direction contract's first-viewport wording, which matched cap height to the header band; the cap and ascender rise above the band instead.

Other lockups as built: stacked (symbol 120 px centred over the wordmark, 24 px gap); wordmark with closing rule (the double rule stretched under the wordmark, 12 px below the baseline, so the signature survives without the symbol); with customer (horizontal lockup, 30 px space, a 4 px Pale Rule Green divider, then the 334 x 120 customer slot). The maskable icon keeps the symbol inside the 80% safe zone; the Apple touch icon is full bleed and the platform masks it.

Empty states share one composition: a 480 x 320 ground, faint ledger ruling every 32 px with one margin rule at x 56, and a single structure-line baseline at y 256 on which every object stands.

## Elevation & Depth

Flat. There are no shadows, gradients, glass or glow anywhere in the pack. Separation comes from tone (a Card Face object on Cool Ledger Paper) and from Structure Line outlines.

**The Flat Ledger Rule.** Colour is flat fills and strokes only. A mark that needs a gradient or glow to read is the wrong drawing.

## Shapes

The tile corner is a constant ratio of the tile, 18.75% of its side, in every tier (96 at 512, 9 at 48, 3 at 16). Inside the tile, everything is rectangular: bands, rules and double-rule bars are square-ended and never rounded.

**The Square Cut Rule.** Marks (symbol, wordmark, seal) are square-cut: butt line ends, mitred joins, letters clipped flat at x-height and baseline.

**The Measured Gap Rule.** The symbol's parts never touch. A 2-unit gap separates the header band from the column rules, and the column rule from the double rule, so the mark reads as a ruled card and never as letters.

Illustrations are softer by contrast: 3 to 4 px structure strokes with round caps and round joins, small 4 px inset corners on inner cards, a dashed motion arc in the refused state. The customer slot is a dashed (10 / 8) outline at a 10 px radius.

## Components

### Symbol, three tiers
- **Full (128 px and up):** header band, two column rules dividing In, Out and Balance, two entry hairlines, and the double rule closing the Balance column at roughly two-thirds height.
- **Mid (48 to 96 px):** the full tier redrawn on whole pixels, column rules and double rule heavier, both entry hairlines kept so the band reads as the top row of a grid and not a crossbar.
- **Micro (16 and 32 px, and the SVG favicon):** band, one entry line and the double rule. No stem: any stem under the band reads as a T.
- **Mask icon:** the micro tier cut out of a black rounded square.

### Lockups
Horizontal (the app header logo), stacked, wordmark with closing rule, and with customer. Ids resolve through `brand/dist/outputs.json`; consumers never reference file paths.

### ZM seal
The single human signature on official output: a ZM monogram, square-cut and clipped flat, in a double ring (4 px outer, 1.5 px inner) over a small double rule. Separate from the Steward logo, which carries no name. Used on the PDF header and the about line.

### Empty states
No stock (an empty bin with a tag), No movements (an empty ruled ledger), Nothing expiring (a tag with no date), Refused (a tag marked in Refused Red, with a dashed arc carrying the stock to the bin where it goes instead). One ground, one baseline, light and dark.

### Social card
1200 x 630, light only: the Ledger Green ground ruled as a card, a full-width header band, the Rule Paper wordmark at 1.5x in the left column, and the Balance column closed by the double rule on the right.

### PDF header
A4 width on Print White: the horizontal lockup at left, the customer slot and ZM seal at right, the double rule in Structure Line across the full width beneath.

### Customer slot
A placeholder only, dashed in Pale Rule Green with "LOGO" in drawn letters. It marks where a customer's own logo goes and never ships.

### Not yet built
Lettered column heads (In, Out, Balance) do not exist in any asset. No asset carries numerals. The social card has no descriptor line. No interface components exist yet, so there are no buttons, inputs or navigation to record. "Steward" has not been trademark-checked.

## Do's and Don'ts

### Do:
- **Do** pick the symbol tier by rendered size: full at 128 px and up, mid at 48 to 96 px, micro at 16 and 32 px.
- **Do** sit the wordmark's baseline on the symbol's closing double rule in the horizontal lockup, x-height spanning band edge to rule bottom.
- **Do** carry the double rule (bars and gap at 1:1) wherever the symbol is absent and the signature must survive.
- **Do** colour masters with role classes from `brand/tokens.json` so both themes build from one source.
- **Do** keep the tile corner at 18.75% of the tile side in every tier.
- **Do** set figures tabular when the UI face is used.

### Don't:
- **Don't** use gradients, glass, glow or shadows.
- **Don't** use alert red in any brand asset; it belongs to the refused state.
- **Don't** embed a typeface in a mark or retype the wordmark in a font.
- **Don't** add a stem under the band in the micro tier; it reads as a T.
- **Don't** let the symbol's parts touch; the measured gaps keep it from reading as letters.
- **Don't** use medical crosses, flasks, people, or a box-and-check glyph. (The ledger grid's own crossing rules are the world, not a cross.)
- **Don't** ship the customer slot placeholder.

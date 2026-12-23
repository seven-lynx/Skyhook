# Brand assets

Status: **reference** - the Designer's Batch 4 brand core set, the mark, the wordmark, the palette
and the social card.

## Concept

An industrial crane hook seen head-on on Console Obsidian (`#090A0C`) - a diagonal tension cable in
Cable Sky Blue (`#6CB6FF`) descending from the upper left along the `225°` tangent into a thick Hook
Bowl Ice (`#CFE3EF`) arc whose rounded tip curls upward to the right and leaves the throat open. The
crane hook is drawn on a rounded Console Obsidian tile so the same vector works on the dark console,
on a light splash and in the installer.

## Canonical assets

| File | What it is |
|---|---|
| [`mark.svg`](mark.svg) | Primary vector mark (`512x512` viewBox, transparent outside the rounded tile) |
| [`mark-mono.svg`](mark-mono.svg) | Single-ink (`currentColor`) vector mark |
| [`logo.svg`](logo.svg) | Horizontal mark + wordmark lockup (`680x160` viewBox) |
| [`favicon.svg`](favicon.svg) | Small-size `32x32` icon optimized for `16px` legibility |
| [`icon-512.png`](icon-512.png) | `512x512` PNG product icon |
| [`social-card.png`](social-card.png) | `1200x630` PNG link preview card |
| [`social-card.svg`](social-card.svg) | `1200x630` social card vector source |

The canonical `mark.svg` preserves the exact tangent-joined crane hook geometry
(`M18.53 15.62 L42.53 39.62` cable + `M42.53 39.62 A20 20 0 1 0 73.7 59.47` hook bowl) inside a
rounded `#090A0C` tile (`rx="108"`). `logo.svg` carries the horizontal mark + `Skyhook` wordmark
lockup over the legacy configuration (`wordmark.svg` and `social-preview.svg`).

## Legacy files

The original art is retained in place so existing references keep resolving. Prefer the canonical
set above for new work.

| File | What it is |
|---|---|
| [`logo-512.png`](logo-512.png) | the legacy rounded 512 px app tile (alpha corners) |
| [`wordmark.svg`](wordmark.svg) | the legacy horizontal lockup: mark plus the word Skyhook |
| [`wordmark.png`](wordmark.png) | the legacy lockup rendered at 1280x320 |
| [`social-preview.svg`](social-preview.svg) | the legacy 1280x630 social preview source |
| [`social-preview.png`](social-preview.png) | the legacy 1280x630 social preview image |

`skyhook-logo.svg` at the repository root is the legacy `96x96` bare mark. The legacy wordmark and
social preview were rendered from their SVG sources with the existing `sharp` devDependency. Change
the SVG and re-render; never hand-edit a PNG. The app icons and the desktop shell's ICO come from
`scripts/build-icons.js` and `scripts/build-desktop-icons.js`, not from here.

## Palette

The interface tokens live in `src/gui/styles.css`; the mark uses the brand and accent tokens.

| Token | Hex | Use |
|---|---|---|
| `--bg` | `#090a0c` | the console and social-card backdrop |
| `--bg-elevated` | `#101215` | raised panels |
| `--border` | `#23272c` | hairlines and frames |
| `--text` | `#d6dbe1` | body text |
| `--text-muted` | `#8b939d` | secondary text |
| `--brand` | `#cfe3ef` | the hook bowl, primary action and selection |
| `--accent` | `#6cb6ff` | the cable, links and focus |
| `--accent-deep` | `#1d63b8` | wordmark/link accent on light `#F8FAFC` / `#FFFFFF` surfaces |
| `--accent-2` | `#a78bfa` | secondary accent |
| `--ok` | `#3ecf8e` | success |
| `--warn` | `#f5a623` | warning |
| `--err` | `#ff5f56` | error |

Contrast notes: `--brand` 15.6:1 against `--bg` (WCAG AAA); `--accent` 9.6:1 against `--bg`
(WCAG AAA); `--accent-deep` 6.1:1 against `#FFFFFF` (WCAG AA); `--text` 14.5:1 against `--bg`
(WCAG AAA); `--text-muted` 6.6:1 against `--bg` (WCAG AA); `--ok` 10.4:1, `--warn` 9.9:1 and
`--err` 6.1:1 against `--bg`.

## Typography

- **Wordmark**: `Segoe UI Bold` / `Inter Bold`
  (`font-family: "Segoe UI", Arial, Helvetica, sans-serif; font-weight: 700; letter-spacing: -0.02em`),
  set in Title Case (`Skyhook`) with `Sky` in `#090A0C` (`#CFE3EF` on dark) and `hook` accented in
  `#1D63B8` on light surfaces or `#CFE3EF` / `#6CB6FF` on dark surfaces.
- **CLI & Pipeline Stages**: `Consolas` / `Cascadia Mono` / `Liberation Mono` for
  `discover -> enrich -> stage -> curate -> tag -> push` and `http://localhost:4173`.

## Clear space & sizing

- Maintain clear space around the icon tile of at least `1/8` of the mark's width (`64px` on the
  `512px` master canvas).
- Use `favicon.svg` at `16px-24px` (where the `8/96` cable and `12.5/96` hook bowl strokes remain
  ~3px thick at `24px` and never collapse to a hairline).
- Use `mark.svg` from `24px` to `512px`.

## Usage

- Keep the mark's proportions and clear space; scale it uniformly.
- Use the ice and accent colours as drawn; do not recolour the mark or add effects.
- Keep the `225°` tangent joint between the `#6CB6FF` cable and the `#CFE3EF` hook bowl intact so
  the round caps hide the joint and read as one continuous mechanical object.
- Use `mark-mono.svg` (`currentColor`) for single-ink stamps and terminal headers.
- On a dark surface the bare mark is enough; on a light surface use the rounded plate from the
  app icon set rather than drawing a new background.
- The social card is `1200x630`. GitHub takes the README's social preview from the repository's
  Settings page under *Social preview*; upload `social-card.png` there. The image is not uploaded by
  this tree.

## Do / Don't

- **Do** keep the `225°` tangent joint between the `#6CB6FF` cable and the `#CFE3EF` hook bowl intact.
- **Do** use `mark-mono.svg` (`currentColor`) for single-ink stamps and terminal headers.
- **Don't** recolour the hook or add drop shadows/glows.
- **Don't** close the throat of the hook into a full circle (`ShotKit` and `DroidLoop` own closed
  circular/stadium loops).

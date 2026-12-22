# Brand assets

Status: **reference** - the mark, the wordmark, the palette and the social preview.

The mark is a crane hook: a cable in the accent token feeding a thick bowl whose tip curls up
and leaves the throat open. It is drawn on nothing, so the same vector works on the dark console,
on a light splash and in the installer. The master is `skyhook-logo.svg` at the repository root;
`logo.svg` here is its byte-identical copy.

## Files

| File | What it is |
|---|---|
| [`logo.svg`](logo.svg) | the mark, vector master (96x96 viewBox, transparent) |
| [`logo-512.png`](logo-512.png) | the rounded 512 px app tile (alpha corners) |
| [`wordmark.svg`](wordmark.svg) | the horizontal lockup: mark plus the word Skyhook |
| [`wordmark.png`](wordmark.png) | the lockup rendered at 1280x320 |
| [`social-preview.svg`](social-preview.svg) | the 1280x630 social preview source |
| [`social-preview.png`](social-preview.png) | the 1280x630 social preview image |

The wordmark and social preview are rendered from their SVG sources with the existing `sharp`
devDependency. Change the SVG and re-render; never hand-edit a PNG. The app icons and the desktop
shell's ICO come from `scripts/build-icons.js` and `scripts/build-desktop-icons.js`, not from here.

## Palette

The interface tokens live in `src/gui/styles.css`; the mark uses the brand and accent tokens.

| Token | Hex | Use |
|---|---|---|
| `--bg` | `#090a0c` | the console and social-preview backdrop |
| `--bg-elevated` | `#101215` | raised panels |
| `--border` | `#23272c` | hairlines and frames |
| `--text` | `#d6dbe1` | body text |
| `--text-muted` | `#8b939d` | secondary text |
| `--brand` | `#cfe3ef` | the hook bowl, primary action and selection |
| `--accent` | `#6cb6ff` | the cable, links and focus |
| `--accent-2` | `#a78bfa` | secondary accent |
| `--ok` | `#3ecf8e` | success |
| `--warn` | `#f5a623` | warning |
| `--err` | `#ff5f56` | error |

## Usage

- Keep the mark's proportions and clear space; scale it uniformly.
- Use the ice and accent colours as drawn; do not recolour the mark or add effects.
- On a dark surface the bare mark is enough; on a light surface use the rounded plate from the
  app icon set rather than drawing a new background.
- The social preview is 1280x630. GitHub takes it from the repository's Settings page under
  *Social preview*; upload `social-preview.png` there. The image is not uploaded by this tree.

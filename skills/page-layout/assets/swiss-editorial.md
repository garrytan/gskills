# Swiss editorial preset (optional, unbranded)

Clean-room `6 × 9 in` Swiss editorial layout preset for `skills/page-layout/`. Linking `assets/swiss-editorial.css` (or a `grid.json` written with `--preset swiss-editorial`) automatically activates strict layout, anti-shrink, structural PDF font-embedding, and `390 px` phone-width PDF rasterization checks. Existing non-preset pages stay unchanged.

## Quick start (3 commands)

```bash
# 1. Scaffold local grid.json, grid.css, page.html, and copy.txt
node skills/page-layout/scripts/grid.mjs --preset swiss-editorial --init memo --out out/memo

# 2. Edit out/memo/page.html and out/memo/copy.txt locally

# 3. Strict render (PDF + full PNGs + 390 px phone PNGs + contact sheets) and copy parity
node skills/page-layout/scripts/render.mjs out/memo/page.html --strict --out out/memo
node skills/page-layout/scripts/copycheck.mjs out/memo/page.html out/memo/copy.txt
```

Use `--body 13/18` on `grid.mjs` for the larger body-scale opt-in (default is `12/16`). Valid `--init` modes: `memo`, `feature`, `schedule`, `evidence`.

## Geometry, palette, and bundled typography

| Property | Value | Notes |
| --- | --- | --- |
| Trim | `6 × 9 in` (`432 × 648 pt`) | Checked to `±0.02 in` (`preset-trim`) |
| Margins | `36 pt` top, inside, outside | Bottom derived to whole lines (`52 pt` on `12/16`, `54 pt` on `13/18`) |
| Columns | `6 × 50 pt` tracks, `12 pt` gutters | Type area `360 pt` wide (`5 in`) |
| Rows | `4` field rows, `1`-line gaps | `12/16`: `35` lines (`8`/field, `124 pt` 1-field, `268 pt` 2-field); `13/18`: `31` lines (`7`/field, `121 pt` 1-field, `265 pt` 2-field) |
| Paper | `#fbfaf5` (`--se-paper`) | Opt-in `.se-paper-white` (`#ffffff`) for white-stock commercial press runs without bleed |
| Ink | `#181917` (`--se-ink`) | `16.88:1` WCAG contrast vs `#fbfaf5`; major rules `0.75 pt` zero-flow-height `linear-gradient` |
| Accent text | `#b12b16` (`--se-accent`) | `6.23:1` contrast vs `#fbfaf5` |
| Muted ink | `#52534f` (`--se-muted`) | `7.42:1` contrast vs `#fbfaf5` (notes, labels, axes) |
| Light rule | `#8c8b85` (`--se-rule`) | `3.27:1` contrast vs `#fbfaf5` (`0.5 pt` zero-flow-height `linear-gradient`) |

All fonts come from the static SIL OFL 1.1 files already bundled in `assets/fonts/` (imported by `swiss-editorial.css` via `@import url("fonts.css")`; `font-synthesis: none`):

- **Display:** `Inter Display` 700 `32/32 pt` (`.se-display`). On `12/16`, `32/16 = 2:1` locks on every line. On `13/18`, single-line `32/32` aligns via `.sit` (not `.hang`); multi-line `32/32` carries `data-grid-free`.
- **Title / Subhead:** `.se-title` (`22/32` on `12/16`, `24/36` on `13/18`), `.se-subhead` (`13/16` on `12/16`, `15/18` on `13/18`).
- **Body:** `Source Serif 4 Text` 400/400i/600/700 `12/16 pt` default (`1:1`) or `13/18 pt` opt-in (`1:1`), `hyphens: none`.
- **Notes / captions / denominators:** `Inter Text` 400 `9/12 pt` (`3:4` on `16 pt`, `2:3` on `18 pt`; use `.se-top-snap` to lock Line 1 to track `lN`).
- **Schedule times:** `Inter Text` 500 `9/16 pt` (or `9/18 pt` on `13/18`), `tnum`, `white-space: nowrap`, baseline-snapped via `--se-time-top-offset`.

### Measured horizontal spans and headline budget

| Span | Width | `12/16` body (~wpl) | `13/18` body (~wpl) | `9/12` notes (~wpl) | Primary use |
| --- | --- | --- | --- | --- | --- |
| `w1` | `50 pt` | — | — | `~2.0` | 24h start-only times (`08:30`) |
| `w2` | `112 pt` | — | — | `~4.4` | `<= 3`-line marginalia, time ranges (`09:30–10:15`), 12h AM/PM |
| `w3` | `174 pt` | `~5.2` | `~4.8` | `~6.9` | Narrow callout or paired summary |
| `w4` | `236 pt` | `~7.1` | `~6.5` | `~9.3` | Primary running prose beside `w2` marginalia or schedule times |
| `w5` | `298 pt` | `~9.0` | `~8.3` | `~11.8` | Wide memo prose or schedule body beside `w1` start times |
| `w6` | `360 pt` | `~10.9` | `~10.0` | `~14.2` | Display heads (`~20–22` chars/line at `32/32`), full-width prose, stacked Evidence charts |

Keep `32/32` `.se-display` headlines to 1 line (`<= 20` chars, `n2`) or 2 lines (`<= 40` chars, `n4` on `12/16`, `data-grid-free` on `13/18`).

## Four editorial modes

All structural horizontal rules use zero-flow-height `linear-gradient` backgrounds so borders never drift baselines or produce PDF inset-shadow side bleed. For `13/18` body prose, prefer `w5` or `w6` spans so average measure stays comfortably above 5 words per line. Maintain semantic DOM reading order inside `.ta` (top-to-bottom, primary lead before marginalia) for screen readers and tagged PDF extraction.

### 1. Feature (`.se-mode-feature`)

- Lead with a concrete, **attributed event** (`.se-event` + `.se-attribution`) before `.se-explanation`.
- Include **one original visual motif** that teaches in the body (`.pic.se-motif` on whole fields, e.g. `c1 w6 f2 h1`, with `data-art` and `role="img" aria-label="..."`).

```html
<section class="page se-page se-mode-feature" data-grid="grid.json">
  <div class="ta">
    <p class="se-kicker se-top-snap c1 w6 l1 n1">Field report · Topic</p>
    <h1 class="se-display sit c1 w6 l2 n2">Headline here</h1>
    <div class="se-event se-body c1 w4 l5 n4"><p class="se-noindent">Attributed event…</p></div>
    <p class="se-attribution se-top-snap c5 w2 l5 n3">Source log, date, location.</p>
    <div class="pic se-motif c1 w6 f2 h1" data-art><!-- inline teaching SVG --></div>
    <div class="se-explanation se-body c1 w4 l19 n17"><p class="se-noindent">Explanation…</p></div>
    <p class="se-caption se-top-snap c5 w2 l19 n3">Caption (<= 3 lines).</p>
  </div>
  <div class="se-folio" data-grid-free><span>Section</span><span>1</span></div>
</section>
```

### 2. Memo (`.se-mode-memo`)

- **Decision first, no cover page:** Page 1 must hold a visible `.se-decision` (`>= 10` words) starting in the upper half of `.ta` (enforced by `preset-mode-memo`).
- Standard layout uses `4+2` (`c1 w4` prose + `c5 w2` `<= 3`-line top-snapped marginalia).
- **No-marginalia variant:** omit `c5 w2` notes and set `.se-decision` and `.se-body` across `c1 w5` (or `c1 w6`) for dense decision memos.

### 3. Schedule (`.se-mode-schedule`)

- Put tabular times (`.se-time`) in `c1 w1` for start-only 24h times (`08:30`) or `c1 w2` for ranges (`09:30–10:15`) and 12h AM/PM times, beside session details in `c2 w5` or `c3 w4`.
- Keep `.se-time` on `white-space: nowrap` and tabular figures (`tnum`).

### 4. Evidence (`.se-mode-evidence`)

- State explicit **denominators** (`.se-denom`) on every chart/table, including small-`n` cautions or suppressed-value notes (e.g. `n = 48; cells with n < 5 suppressed`).
- Use **direct labels** (no legends) and **equal scales** across compared panels.
- Stack `w6` comparison charts in explicit whole-grid fields (`f2 h1` and `f3 h1`, or inside a `data-grid-free` wrapper) with identical `width`, `height`, `min`, `max`, and `labelWidth`.

#### `chart.mjs` equal-scale recipes

Bar comparison (two stacked `w6` panels sharing `max: 100` and `labelWidth: 112`):

```json
{
  "type": "bar",
  "width": 360,
  "height": 124,
  "max": 100,
  "unit": "%",
  "labelWidth": 112,
  "ink": "#181917",
  "accent": "#b12b16",
  "grey": "#52534f",
  "font": "Inter Text",
  "size": 9,
  "small": 8.5,
  "highlight": "Cold replay",
  "data": [
    { "label": "Build gate", "value": 92 },
    { "label": "Schema check", "value": 88 },
    { "label": "Cold replay", "value": 86 }
  ]
}
```

Negative-delta `line` or `scatter` panel (explicit negative `min` / `yMin`, `small: 8.5`):

```json
{
  "type": "line",
  "width": 360,
  "height": 124,
  "min": -20,
  "max": 20,
  "step": 10,
  "unit": "%",
  "labelRoom": 84,
  "ink": "#181917",
  "accent": "#b12b16",
  "grey": "#52534f",
  "font": "Inter Text",
  "size": 9,
  "small": 8.5,
  "highlight": ["Cohort B"],
  "series": [
    { "name": "Cohort A", "values": [[1, 4], [2, -6], [3, -12]] },
    { "name": "Cohort B", "values": [[1, 2], [2, 8], [3, 14]] }
  ]
}
```

Include generated SVGs via `<div class="pic se-chart c1 w6 f2 h1" data-art data-include="panel-a.svg"></div>` so `render.mjs` inlines the SVG, binds bundled fonts, and writes an editable `.standalone.html` with resolved font URLs.

## Swiss SVG teaching-motif craft contract

- Set `viewBox="0 0 360 <fieldH>"` matching the exact field box in points (`124 pt` for 1-field on `12/16`, `121 pt` on `13/18`).
- Restrict colours strictly to the preset palette (`#fbfaf5`, `#181917`, `#b12b16`, `#52534f`, `#8c8b85`).
- Use `0.75 pt` structural rules and `1.5 pt` emphasis strokes; keep all SVG `<text>` at `>= 9 pt` in `Inter Text` with direct annotation.
- No drop shadows, gradients, 3D effects, or decorative clip-art. Add `role="img" aria-label="..."` describing the relationship taught.

## Multi-page continuation, reflow, and `copycheck.mjs`

- **Reflow instead of shrinking:** When `render.mjs --strict` reports `overset` or `area-overflow` with `(~N grid lines over; move the last N lines to a new .page)`, add a second `<section class="page se-page ...">` with its own `.ta` and move the trailing paragraphs or blocks there. Never shrink body font size, apply `transform: scale` / `scale` / `zoom`, attach `data-fit` to running prose, or hide body copy inside `> 30`-word `.se-note` blocks.
- **Folios and `copycheck.mjs`:** Put running-header and folio text (including page numbers) in `copy.txt`, or inspect the `NUMBERS` line from `copycheck.mjs` to confirm only intentional page numbers appear.

## Preset error codes and Poppler phone inspection

| Check | Severity | Cause and fix |
| --- | --- | --- |
| `preset-shrink` | error | Body prose below preset floor (`12 pt` or `13 pt`), `data-fit` on prose, CSS `scale`/`transform`/`zoom` `< 0.98`, or `.se-note` `> 30` words. Restore scale and reflow onto a new `.page`. |
| `preset-mode-memo` | error | `.se-mode-memo` Page 1 lacks a visible `.se-decision` (`>= 10` words) starting in the upper half of `.ta`. Remove cover and lead with the decision. |
| `preset-phone-size` | error | Effective printed text or SVG `<text>` under `8.5 pt` (`8.0 pt` for `.se-folio`). Raise size so `390 px` phone renders stay readable. |
| `preset-trim` | error | Page box or PDF `MediaBox` deviates from `6 × 9 in` by `> 0.02 in`. Keep `@page { size: 6in 9in; margin: 0 }` and `.se-page`. |
| `pdf-unembedded-font` | error | Structural PDF check (`scripts/pdf-fonts.mjs`) found an unembedded font descriptor or 0 fonts on a preset text page. Use static bundled fonts. |
| `pdf-font-inspect-unknown` | warn (error on preset) | PDF uses unsupported `/ObjStm` or `/Encrypt` and `pdffonts` cross-check was unavailable. |
| `pdf-rasterize-missing` | warn (fails `--strict`) | `pdftoppm` is missing on PATH. Pass `--no-phone` to skip, or ask the user before installing Poppler (`brew install poppler` on macOS; `apt-get install poppler-utils` with admin privileges on Debian/Ubuntu). Explicit `--phone` exits `2` before Chrome launch if absent. |
| `pdf-rasterize-failed` | error | `pdftoppm` exited non-zero, timed out, or emitted no PNGs. |
| `local-file-outside-root` | error | Page requested a `file:` path outside the page folder, `assets/`, `--out`, or system font directories. Copy the asset beside the page. |

Inspect every emitted `<name>-pN.png`, `<name>-phone-pN.png`, and `<name>-phone-contact*.png` before delivery. For qualitative typography and rhythm grading, run the 8-dimension rubric in `skills/visual-design-eval` (grid, hierarchy, rhythm, micro-typography, colour restraint, texture, craft, genre integrity).

## Cross-skill composition contract

Any PDF-producing skill can compose this preset through the stable CLI and asset contract without copying styles or changing frontmatter:

1. Scaffold with `grid.mjs --preset swiss-editorial [--body 12/16|13/18] --init <mode> --out <dir>`.
2. Author editable HTML linking `assets/swiss-editorial.css` and `grid.css`, plus `copy.txt`.
3. Verify with `render.mjs <page.html> --strict --out <dir>` and `copycheck.mjs <page.html> <copy.txt>`, then inspect every full-size and `390 px` phone PDF PNG before handoff.

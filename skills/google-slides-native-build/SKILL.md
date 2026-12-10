---
name: google-slides-native-build
version: 1.0.0
description: "Build slides that stay fully editable in Google Slides: real shapes, text boxes, bars, cards and tables placed at exact coordinates on Google's own 720 x 405 pt page, never a flat picture of a slide. Checks a JSON layout for type below the floor, broken margins and copy that talks about the slide, writes it as a small .pptx with no dependencies, stages it in Google Drive for conversion, and has two vision models from different families score the converted deck before anything touches a live one. Also covers safe edits inside the Google Slides editor in a browser."
triggers:
  - "native google slides"
  - "editable google slides, not screenshots"
  - "build this slide in google slides with real shapes"
  - "rebuild this slide as native shapes"
  - "edit the live google slides deck"
  - "convert this pptx into google slides and check it"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
credentials:
  - provider: google_drive
    kind: oauth2
    scopes:
      - drive.file
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GOOGLE_DRIVE_ACCESS_TOKEN
  - provider: anthropic
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: OPENAI_API_KEY
composes:
  - skill: slide-craft-tufte
    mode: required
    sections: ["2", "3", "4", "5"]
    role: Assertion-Evidence copy, Tufte chart rules, typography floors, and QA
  - skill: visual-design-eval
    mode: optional
    role: multi-model visual QA grading of rendered slide PNGs
---

# Native Google Slides build

Pasted slide images cannot be edited, blur when scaled, and hide text from search. This skill builds editable native Google Slides parts (text boxes, vector shapes, real tables) and owns geometry, conversion, live-editor guards, and promotion; `slide-craft-tufte` owns copy and type craft.

## Composed Skills

- `slide-craft-tufte` (required), sections 2 to 5: claim titles, chart integrity, type-floor table, grid, and critics' hard-fail block and rubric. Read before writing copy; none of it is repeated here.
- `visual-design-eval` (optional): wider visual design grading of rendered pages.

## 1. The page and its units

Always target Google Slides' standard 16:9 page; PowerPoint widescreen slides rescale to 75% on copy and drift fonts and gaps.

| Quantity | Value |
|---|---|
| Google Slides 16:9 page | 10 x 5.625 in = 720 x 405 pt = 9,144,000 x 5,143,500 EMU |
| One point | 12,700 EMU |
| One inch | 72 pt = 914,400 EMU |
| Audit canvas | 1200 x 675 px (size critics judge renders at) |
| One audit pixel | 0.6 pt = 7,620 EMU |
| Side margins | 60 px each (5% of the width) = 36 pt = 457,200 EMU |
| Content rail | 1080 px = 648 pt, from x = 36 pt to x = 684 pt |
| Top margin | 5% of the height = 20.25 pt (33.75 px) |
| Font size in the file | `sz` in hundredths of a point (18 pt = `1800`) |
| PowerPoint widescreen (do not use) | 960 x 540 pt (13.333 x 7.5 in) |

Use either audit pixels or points per layout, never mix both.

## 2. Describe the slide, check it, build it

Represent a deck as one JSON layout (see `examples/two-slides.json` for KPI cards + table):

```bash
node skills/google-slides-native-build/scripts/native-slides.mjs check layout.json
node skills/google-slides-native-build/scripts/native-slides.mjs build layout.json out/staging.pptx
```

| Field | Meaning |
|---|---|
| `unit` | `"px"` (default audit canvas) or `"pt"` for all lengths and font sizes |
| `font` | deck theme font (sample from target deck first) |
| `margin` | side margin, default 60 px (5% width) |
| `slides[].background` | 6-digit hex without `#`, default white |
| `text` | `x y w h`, `text` (`\n` splits paragraphs), `role`, `size`, optional `bold`, `italic`, `color`, `align`, `anchor` |
| `rect`, `roundRect`, `ellipse` | `x y w h`, `fill` and/or `line: { color, width }`; `radius` on `roundRect` |
| `line` | `x1 y1 x2 y2`, `color`, `width` |
| `table` | `x y`, `colWidths`, `rowHeight`, `rows` (strings or `{ text, bold, color, fill, align }`), `size`; row 0 is bold header with bottom hairline |

Each text element sets `role` (`title`, `kpi`, `body`, `body-2col`, `body-dense`, `card-title`, `label`, `caption`) enforcing the section 4 floor of `slide-craft-tufte`. Text boxes have zero inner padding, so `x` is the first letter edge.

`check` exits 0 clean or 3 with findings; `build` checks first and writes nothing on error. It refuses: out-of-bounds, zero-size, or margin/top-5% violations without `"bleed": true` (full-width bands only); sub-floor type or unknown roles; two titles on one slide; meta-copy ("this slide shows", "as you can see", speaker-notes mentions), placeholders ("TBD", "lorem ipsum", `{{name}}`), or raw labels (`net_revenue_usd`, pasted SQL); non-6-hex colours, invisible shapes, or non-`.pptx` outputs.

Fix the layout, never the check. The script is deterministic (identical bytes for identical layouts) but cannot measure rendered font wrapping — section 4 critics catch that. Mark estimated/unaudited money or performance numbers "est." with one caption line noting they are unaudited estimates.

## 3. Stage in Drive and convert, away from the live deck

Never upload over a live deck. First verify target deck page size (**File -> Page setup**); stop if it is not standard 16:9.

1. **Drive API** (connected Drive tool or OAuth `drive.file` token): send multipart `files.create` with metadata `name` + `"mimeType": "application/vnd.google-apps.presentation"` (converts to native Slides) and media `application/vnd.openxmlformats-officedocument.presentationml.presentation`. Keep the file id.
2. **Browser fallback:** upload `.pptx` to Drive, open it, choose **File -> Save as Google Slides**, and record the converted deck id from the URL.
3. **Export converted deck to PDF** (`files.export` `mimeType=application/pdf` or **File -> Download -> PDF**) and render at 1200 px wide: `pdftoppm -png -r 120 staging.pdf slide`. Only the converted render counts as evidence (conversion swaps fonts and wraps).

State which route was used. If neither is available, deliver the `.pptx` and state it was not converted or visually verified in Google Slides.

## 4. Two critics, both must pass

1. Send each rendered PNG (plus reference image if rebuilding) to two vision critics from different model families in parallel (neither matching the builder model where host allows), using the hard-fail block and rubric from `slide-craft-tufte` section 5. Disclose hosted-critic data egress and ask first on confidential decks.
2. Both critics must score >= 9.0/10 with zero hard fails across type floors, alignment/margins, visual fidelity, and audience voice.
3. On any fail, apply pixel corrections (`px * 0.6 = pt`), rebuild, reconvert, and re-score.
4. Stop after 3 rounds without two passes and show the user the render and remaining defects.

## 5. Promote only on the user's word

Show the passing staging render and ask before copying into the target deck. Keep the replaced slide beside it as backup unless told to overwrite, and leave staging in place until verified.

## 6. Editing a live deck in the browser

For small or template-bound edits, use signed-in browser automation. Google Slides renders SVG with a hidden text target; stray keystrokes hit whatever has focus. Selectors below are observed, not a public API — stop and inspect if any is missing.

1. **Open by slide id** (`#slide=id.<slideId>`), wait ~4s, and verify editable: no `.docs-titlebar-badge-readonly` or `[aria-label*="View only"]`, and `#docs-file-menu` exists.
2. **Sample theme first:** read computed `font-family`, `font-size`, `fill` on an existing content slide's `<text>` nodes.
3. **Move by id:** filmstrip `.punch-filmstrip-thumbnail` nodes recycle; jump by hash or `PageDown` and read `location.href` after each step.
4. **Duplicate via menu:** `Slide` in `#docs-menubar` -> `.goog-menuitem` "Duplicate slide"; confirm hash changes to a new id.
5. **Edit on duplicate first:** click box center, double-click, select all by holding modifier (`Meta` macOS, `Control` Linux/Windows) + `a` + release (a single chord can miss placeholders), `Backspace`, insert lines via `keyboard.insertText` with `Enter` between lines. Read slide text back; undo and stop if anything else changed. Keep titles single-line on tight templates.
6. **Style after typing:** toggling bullets resets pre-set sizes. Type, select all, set font then size; copy format (modifier + `Alt` + `c`), move via `PageDown` (reloads clear format clipboard), paste format (modifier + `Alt` + `v`), press `Escape` twice.
7. **Paste chart images only when native shapes cannot work:** transparent background, no own title/footer. Write PNG bytes with `navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])` and await resolution (stop if rejected). Delete only the old body box (click, `Escape`, `Backspace`), verify title and footer remain (else undo and stop), then match `getBoundingClientRect().x` of title's first `<text>` and pasted `<image>` via arrow keys within 3 px.
8. **Guard speaker notes:** click `#speakernotes` and confirm `document.activeElement` is inside `#speakernotes` or its nested `.docs-texteventtarget-iframe` (never the slide's own) before select-all, `Backspace`, or paste — otherwise those keys wipe the slide.
9. **Wait for save:** close only when `.docs-save-indicator-caption` (or cloud badge label) reports "Saved to Drive" with no "Saving".

Export, render, and run section 4 on edited slides. Ask before the first write to any shared live presentation and list changed slides.

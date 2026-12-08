---
name: google-slides-native-build
version: 1.0.0
description: |
  Build slides that stay fully editable in Google Slides: real shapes, text
  boxes, bars, cards and tables placed at exact coordinates on Google's own
  720 x 405 pt page, never a flat picture of a slide. Checks a JSON layout for
  type below the floor, broken margins and copy that talks about the slide,
  writes it as a small .pptx with no dependencies, stages it in Google Drive
  for conversion, and has two vision models from different families score the
  converted deck before anything touches a live one. Also covers safe edits
  inside the Google Slides editor in a browser.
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

A picture of a slide pasted into Google Slides cannot be edited, blurs when
scaled and hides its text from search. This skill builds the slide from
Google's own parts: text boxes someone can click into, vector bars and cards,
real tables. It owns the geometry, the conversion, the live-editor guards and
the promotion to a real deck; the composed skill owns the words and the type.

## Composed Skills

- `slide-craft-tufte` (required), sections 2 to 5: titles as claims, chart
  integrity, the type-floor table, the grid, and the critics' hard-fail block
  and rubric. Read it before writing copy; none of it is repeated here.
- `visual-design-eval` (optional): a wider design grade of the rendered pages.

## 1. The page and its units

Work on Google Slides' own 16:9 page. A PowerPoint widescreen page is a
different size: a slide built on it is rescaled to three-quarters when it is
copied into a standard Google Slides deck, and every font and gap drifts.

| Quantity | Value |
|---|---|
| Google Slides 16:9 page | 10 x 5.625 in = 720 x 405 pt = 9,144,000 x 5,143,500 EMU |
| One point | 12,700 EMU |
| One inch | 72 pt = 914,400 EMU |
| Audit canvas | 1200 x 675 px, the size critics judge renders at |
| One audit pixel | 0.6 pt = 7,620 EMU |
| Side margins | 60 px each (5% of the width) = 36 pt = 457,200 EMU, half an inch |
| Content rail | 1080 px = 648 pt, from x = 36 pt to x = 684 pt |
| Top margin | 5% of the height = 20.25 pt (33.75 px) |
| Font size in the file | `sz` in hundredths of a point: 18 pt is `1800` |
| PowerPoint widescreen, do not use | 960 x 540 pt (13.333 x 7.5 in) |

Design in audit pixels and let the script convert, or work in points; never
both in one layout.

## 2. Describe the slide, check it, build it

A deck is one JSON layout; `examples/two-slides.json` is a complete one: a
KPI-card slide and a table slide.

```bash
node skills/google-slides-native-build/scripts/native-slides.mjs check layout.json
node skills/google-slides-native-build/scripts/native-slides.mjs build layout.json out/staging.pptx
```

| Field | Meaning |
|---|---|
| `unit` | `"px"` (audit canvas, the default) or `"pt"`; every length and font size in the layout uses it |
| `font` | the deck's theme font; sample it from the target deck first |
| `margin` | side margin, 60 px (5% of the width) unless set |
| `slides[].background` | six-digit hex without `#`; white unless set |
| `text` element | `x y w h`, `text` (a newline starts a paragraph), `role`, `size`, and optional `bold`, `italic`, `color`, `align`, `anchor` |
| `rect`, `roundRect`, `ellipse` | `x y w h`, `fill` and/or `line: { color, width }`; `radius` on a `roundRect` |
| `line` | `x1 y1 x2 y2`, `color`, `width` |
| `table` | `x y`, `colWidths`, `rowHeight`, `rows` of strings or `{ text, bold, color, fill, align }`, `size`; the first row is a bold header with one hairline under it |

Every text element names its `role`, which sets its floor: `title`, `kpi`,
`body`, `body-2col`, `body-dense`, `card-title`, `label` or `caption`, the
rows of the type table in `slide-craft-tufte` section 4. Text boxes have no
inner padding, so `x` is where the first letter sits.

`check` exits 0 when the layout is clean and 3 with one line per finding;
`build` runs the same check and writes nothing on a finding. It refuses:

- an element that leaves the page, has no size, or crosses a side margin or
  sits in the top 5% without `"bleed": true` (use that only for a deliberate
  full-width band);
- type below the floor for its role, or a role it does not know;
- two titles on one slide;
- copy that talks about the slide instead of to the audience ("this slide
  shows", "as you can see", any mention of speaker notes), placeholders
  ("TBD", "lorem ipsum", `{{name}}`), and raw labels such as
  `net_revenue_usd` or a pasted SQL query;
- colours that are not six-digit hex strings, shapes nobody could see, and an
  output path that is not a `.pptx` file.

Fix the layout, never the check. The copy check catches only the obvious
cases, and the script cannot measure whether words fit their box, because it
does not know how the deck's font will be drawn; the critics in section 4
catch the rest. The same layout always produces the same bytes.

On a slide with money or performance figures that are estimated or unaudited,
mark each such number "est." and add one caption line saying the figures are
estimates and have not been audited.

## 3. Stage in Drive and convert, away from the live deck

Never upload over a live deck. Convert into a new staging file and judge that.
First check the target deck's page size (**File**, **Page setup**); if it is
not the standard 16:9 page, stop and tell the user, because everything here
assumes it.

1. **With Drive access** (a connected Drive tool, or an OAuth token with the
   `drive.file` scope, which reaches only files the app created or the user
   opened with it): send one multipart upload to the Drive API's
   `files.create`. The metadata part comes first and sets `name` and
   `"mimeType": "application/vnd.google-apps.presentation"`, which is what
   makes Drive convert the upload to native Slides; the media part is the
   .pptx, typed
   `application/vnd.openxmlformats-officedocument.presentationml.presentation`.
   Keep the returned file id.
2. **Without it**, use the browser the user is signed in to: upload the .pptx
   to Drive, open it, choose **File**, then **Save as Google Slides**, and
   wait for the converted copy to open. Record its id from the address bar.
3. Export the converted deck, not the .pptx, to PDF (`files.export` with
   `mimeType=application/pdf`, or **File**, **Download**, **PDF** in the
   browser) and render it at the audit size, 1200 px wide:
   `pdftoppm -png -r 120 staging.pdf slide`. Conversion swaps fonts and moves
   line breaks, so only the converted render counts as evidence.

Say which route was used. If neither is available, hand over the .pptx and
say that it has not been converted or seen in Google Slides.

## 4. Two critics, both must pass

1. Give each rendered PNG, and the reference image when rebuilding an existing
   slide, to two vision critics from different model families, in parallel.
   Where the host allows it, neither is the model that built the slide. Each
   gets the hard-fail block and rubric from `slide-craft-tufte` section 5.
   A hosted critic means the renders leave the machine: say which services
   will see them, and for a confidential deck get the user's yes first.
2. Both must return at least 9.0 out of 10 with no hard fail, across type and
   floors, alignment and margins (equal sides, nothing clipped or
   overlapping), chart and visual fidelity, and audience voice.
3. On any fail, however small (a one-word wrap, a margin 4 px off), apply
   the critics' pixel corrections (multiply by 0.6 for points), rebuild,
   convert again and score the new render.
4. After three rounds without two passes, stop and show the user the render
   and what still fails.

## 5. Promote only on the user's word

When both critics pass, show the user the staging render and ask. Only after a
yes, copy the slide from the staging deck into the target deck, keeping the
slide it replaces as a backup beside it unless the user says to replace it.
Leave the staging deck in place until the user has seen the result.

## 6. Editing a live deck in the browser

For a small change, or a deck bound to a template, edit in place through
browser automation (Playwright or the host's browser tool) in a session signed
in as the user. The editor draws the slide as SVG and takes input through a
hidden text target, so a stray keystroke lands on whatever has focus. The
selectors below are observed, not a documented interface: if one is missing,
stop and inspect the page instead of guessing.

1. **Open the slide by its id**, `#slide=id.<slideId>` on the deck's address,
   and wait about four seconds for the editor to load. Confirm the deck can be
   edited: no `.docs-titlebar-badge-readonly` or `[aria-label*="View only"]`
   element, and `#docs-file-menu` exists.
2. **Sample the theme first.** Read the computed `font-family`, `font-size` and
   `fill` of the `<text>` nodes on an existing content slide and match them.
3. **Move by id.** The filmstrip recycles and reorders its
   `.punch-filmstrip-thumbnail` nodes, so an index into it is not a slide
   number. Jump by hash, or press `PageDown` from a known slide, and read the
   id back from `location.href` each time.
4. **Duplicate through the menu** to inherit theme and layout: the `Slide`
   item in `#docs-menubar`, then the `.goog-menuitem` reading "Duplicate
   slide". Check that the hash now names a new slide id.
5. **Replace text with a copy of the slide kept,** so a wrong selection costs
   nothing: duplicate the slide first and edit one of the two. Click the
   middle of the box, double-click to enter it, then select all by holding
   the modifier down, pressing `a` and releasing it (`Meta` on macOS,
   `Control` on Linux and Windows); a single chord can miss placeholder
   text. Press `Backspace`, insert each line with `keyboard.insertText`, and
   press `Enter` between lines. Then read the slide's text back: if anything
   but the intended box changed, undo and stop. Keep a title on one line
   where the template leaves no room for two.
6. **Style after typing.** A size set before typing is lost when bullets are
   toggled. Type, select all, set the font family, then the size. Copy the
   formatting once (modifier, `Alt`, `c`), move to the next slide with
   `PageDown` and no page reload (a reload empties the format clipboard),
   select the body text and paste the formatting (modifier, `Alt`, `v`).
   Press `Escape` twice to commit and deselect.
7. **Paste a chart image only where a native shape cannot do the job.** Render
   it with a transparent background and no title or footer of its own. Write
   it to the clipboard with
   `navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])`,
   reading the bytes from the file and confirming the write resolved before
   pasting (the page needs clipboard permission; if the write is rejected,
   stop and say so). Delete only the old body box (click it, `Escape`,
   `Backspace`), then confirm the title and footer are still there; if not,
   undo and stop. Then read
   `getBoundingClientRect().x` of the title's first `<text>` node and of the
   pasted `<image>`, and nudge with the arrow keys until they differ by 3 px
   or less.
8. **Guard speaker notes.** Click inside `#speakernotes`, then confirm that
   `document.activeElement` is inside it, or is the
   `.docs-texteventtarget-iframe` that sits inside `#speakernotes` (not the
   slide's own), before any select-all, `Backspace` or paste; if you cannot
   confirm it, stop. With focus still on the slide, those keys erase the
   slide's content.
9. **Wait for the save.** Close the tab only after the save indicator
   (`.docs-save-indicator-caption`, or the label on the cloud badge beside the
   title) has reported "Saved to Drive" and no "Saving" message is showing.

Then export, render and run section 4 on the edited slides, as for a built
one. Ask before the first write to a deck other people are presenting from,
and say which slides changed.

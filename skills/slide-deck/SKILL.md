---
name: slide-deck
version: 1.0.0
description: |
  Build a presentation from notes or an outline as a real, editable PowerPoint
  file (.pptx) that opens in PowerPoint, Keynote and Google Slides, or as one
  offline HTML file to click through on a projector. Refuses to write a deck
  whose text will not fit, and checks any .pptx or HTML deck for wording cut
  off at a box edge, type too small to read, crowded slides and weak contrast.
triggers:
  - "make a powerpoint"
  - "build a slide deck"
  - "turn these notes into slides"
  - "pptx from this outline"
  - "presentation I can click through offline"
  - "check my slides for cut-off text"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
  - GSKILLS_TRACES_DIR
---

# Build a slide deck

A deck fails in two ways: it says too much per slide, or it looks unfinished
(text spilling out of boxes, six type sizes, grey on grey). This skill fixes
the second by construction (a grid, one type scale, measured text) and makes
the first visible. Slides are native and editable: real placeholders, real
tables, speaker notes. Use `visual-design-eval` to grade a finished deck
without changing it, `make-html` for a page people scroll and read, and
`render-pdf` for a handout.

## 1. Decide what each slide says

One point per slide, and the heading states it as a claim ("Late orders fell
by half"), not a topic ("Results"). What the speaker will say aloud goes in
`notes`. Ask for the audience and the time slot; one slide a minute at most.

## 2. Write the description and build

A deck is one JSON file; `examples/hello-deck.json` is a complete one.
`deck-tool.mjs kinds` lists the slide kinds (`title`, `section`, `bullets`,
`two-column`, `statement`, `metrics`, `image`, `table`, `closing`) and every
field. Images are PNG or JPEG files beside the description. Where a chart is
still to come, say so on the slide rather than inventing one.

```bash
node skills/slide-deck/scripts/deck-tool.mjs build deck.json out/deck.pptx
node skills/slide-deck/scripts/deck-tool.mjs html  deck.json out/deck.html
```

The build measures every text box first. If anything overflows, runs off the
slide or falls below the type floor, nothing is written and the report names
the slide and the fix: cut words, split the slide, or move detail to notes.
Do not pass `--allow-findings` to get past it. The HTML deck is one offline
file: arrow keys or a tap move, `N` shows notes, `F` goes full screen.

## 3. Check a deck, then look at it

```bash
node skills/slide-deck/scripts/deck-tool.mjs check training.pptx
node skills/slide-deck/scripts/deck-tool.mjs render out/deck.pptx out/preview
```

`check` reads any .pptx or HTML deck: exit 0 is clean, 3 is warnings, 5 is a
fault at or above `--fail-on`. Text boxes that take their size from the slide
master cannot be measured from the file; the report counts them and the
verdict is then `not_measured` (exit 3), never clean. Say so to the user.
`render` writes one PNG per slide; open every one, because the checker
estimates font widths and a slide can pass and still look wrong. It needs
LibreOffice and `pdftoppm` (.pptx) or a Chromium browser (.html). When one is
missing it exits 4 and names it: ask before installing, and tell the user the
deck was not looked at.

Every error code, its exit status and its fix is in [ERRORS.md](ERRORS.md).

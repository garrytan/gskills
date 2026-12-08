---
name: diagram-design
version: 1.0.0
description: |
  Make a clean vector diagram as a standalone SVG file (or one HTML file):
  a flow, a boxes-and-arrows graph, a layer stack, a timeline, a cycle or a
  side-by-side comparison, on a grid with one type scale, in light and dark.
  Also audits any SVG figure for labels that overlap or spill out of their
  boxes, text too small at the size it is shown, faint lines and no title.
triggers:
  - "svg diagram"
  - "draw this as an svg"
  - "vector figure for the docs"
  - "architecture figure for the readme"
  - "draw a timeline for the report"
  - "fix the overlapping labels in this svg"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Design a diagram

A figure in a README, a manual or a paper is read at one size, with no one
there to explain it. It has to be sharp, legible at that size, and say one
thing. This skill writes the finished figure as plain SVG from a short
description and refuses to write one whose own audit finds a fault. Use
`excalidraw` or `tldraw-diagram` when the user wants to drag the boxes around
on a whiteboard, and `page-layout` for a poster or flyer around a figure.

## 1. Say what the figure is for

One figure, one point. Pick the type from the shape of the idea:

| The idea is | Type |
| --- | --- |
| steps in order | `flow` |
| parts that call each other, with branches or loops | `graph` |
| things stacked on things | `layers` |
| dated events | `timeline` |
| a loop that repeats | `cycle` |
| options against each other | `compare` |

Keep labels to a few words (a sentence belongs in the caption) and mark at
most one or two elements with `emphasis`.

## 2. Write the description and build

```bash
node skills/diagram-design/scripts/diagram.mjs build spec.json out/figure.svg
```

`diagram.mjs types` lists the fields of each type; `examples/` has one of
each. Every type takes `title`, `caption`, `alt`, `theme` (`auto` follows the
reader's light or dark setting), `accent` and `width`. Always write `alt`: it
becomes the figure's accessible description. An output path ending in `.html`
wraps the same figure in one offline page. The build audits its own output:
a fault stops it with exit 5 and writes nothing, so shorten the label or split
the figure rather than passing `--allow-findings`.

## 3. Audit a figure someone else made, then look at it

```bash
node skills/diagram-design/scripts/svg-audit.mjs pump-cycle.svg --display-width 480
```

`--display-width` is the width in pixels the figure will be shown at (a
journal column, a README); type sizes are judged at that width. `--background`
sets the page colour when the figure has none. Exit 0 is clean, 3 warnings, 5
a fault at or above `--fail-on`. Fix what it names, then run it again.

The audit estimates text widths; it does not render. Open the SVG at the
size it will be shown, in light and dark, and say so if you could not.

Every error code, its exit status and its fix is in [ERRORS.md](ERRORS.md).

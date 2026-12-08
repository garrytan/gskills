---
name: excalidraw
version: 1.0.0
description: |
  Draw an editable diagram (a flow, an architecture sketch, a process, a room
  layout to scale) as an Excalidraw file the user can open and change at
  excalidraw.com, then render it to SVG and PNG locally and look at it before
  delivering. A checker flags labels that overflow their shapes, labels that
  overlap and arrows that run through text, so the first diagram handed over
  is clean.
triggers:
  - "excalidraw"
  - "draw a diagram"
  - "sketch the architecture"
  - "make a flowchart"
  - "whiteboard diagram"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
---

# Excalidraw diagrams: author, render, look, fix

Writing diagram JSON blind produces labels spilling out of boxes, arrows
stabbing through titles and empty voids in the middle. So every diagram is
rendered and looked at before anyone else sees it.

## 1. Author the scene

Save a `.excalidraw` file (it is JSON):

```json
{ "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
  "elements": [ ... ], "appState": { "viewBackgroundColor": "#ffffff" }, "files": {} }
```

A box with a label is two elements: the shape lists the text in
`boundElements`, and the text points back with `containerId`.

```json
{ "id": "api", "type": "rectangle", "x": 300, "y": 200, "width": 200, "height": 80,
  "strokeColor": "#1971c2", "backgroundColor": "#a5d8ff", "fillStyle": "solid",
  "strokeWidth": 2, "roughness": 0, "roundness": { "type": 3 },
  "boundElements": [{ "type": "text", "id": "api-label" }] },
{ "id": "api-label", "type": "text", "x": 310, "y": 225, "width": 180, "height": 25,
  "text": "API server", "fontSize": 18, "fontFamily": 2, "strokeColor": "#1971c2",
  "textAlign": "center", "verticalAlign": "middle", "containerId": "api" }
```

An arrow is a start point plus offsets: `{ "type": "arrow", "x": 500, "y": 240,
"points": [[0, 0], [120, 0]], "endArrowhead": "arrow" }`. A wall or divider is a
`line` the same way. Other shapes: `ellipse`, `diamond`. Excalidraw fills in
any property you leave out (`seed`, `version`, `updated`) when it opens the
file.

**Rules that keep it clean**

- **Room for text.** Short labels, body text at 14 to 18, title 24 to 28, and
  shapes sized generously around their labels. Text touching a border is the
  most common flaw.
- **Title at the top with space under it,** never crowded by the first shape.
- **Arrows in open lanes:** straight horizontal or vertical runs between
  shapes, never through text, arrowheads clear of labels.
- **`roughness: 0`** for technical diagrams; `1` (hand-drawn) only for a casual
  sketch. `fontFamily` 2 is a clean sans-serif, 1 the hand-drawn face, 3 monospace.
- **Colour means something:** a neutral dark (`#1e1e1e`) for structure, a
  blue (`#1971c2` on `#a5d8ff`) and a green (`#2f9e44` on `#b2f2bb`) for
  two kinds of thing, red (`#e03131`) for risk or external, grey (`#868e96`) for
  notes. Not a rainbow.
- **Balanced:** no big empty middle; move content in or shrink the frame.
- **To scale when sizes are known** (a floor plan, a rack), with the scale in
  a subtitle ("1 m = 50 px"). An honest tight fit beats a pretty lie.

## 2. Render and check

```bash
node skills/excalidraw/scripts/render.mjs diagrams/signup-flow.excalidraw out/signup-flow.png
```

It writes `out/signup-flow.svg` and `out/signup-flow.png` (through your local
Chrome, Chromium or Edge; set `GSKILLS_BROWSER` if it is not on your PATH, or
pass `--svg-only`), and prints a JSON report whose `issues` list:

- a label larger than the space its shape leaves, with both sizes;
- labels that overlap each other;
- arrows and lines that run through a label they don't belong to;
- a text whose container doesn't list it, or that points at a missing shape;
- duplicate ids;
- imported images, which the local render draws as a grey placeholder.

A diagram wider or taller than 4,000 px gets a PNG scaled down to fit, and the
report gives the scale (`pngScale`); the SVG is always full size. If the PNG
can't be made, the SVG is still written and the report says so, including when
an older PNG beside it no longer matches.

Exit 0 means no issues; 3 means issues (or no PNG); 1 means the file isn't a
valid scene. The local render uses clean system fonts, so it is close to what
excalidraw.com shows but not pixel-identical; the hand-drawn face in particular
looks different.

## 3. Look, fix, repeat

Open the PNG and look at it yourself. The checker estimates text size; your
eyes catch what it can't: cramped spacing, a confusing reading order, an
unbalanced layout. Fix the JSON, render again, look again. Two or three rounds
is normal. Deliver only a diagram you have looked at.

## 4. Deliver

Give the user the PNG to see, and the `.excalidraw` file to edit (they open
it at excalidraw.com with File, Open, or drag it onto the canvas). If the
diagram belongs in a brain page, keep the `.excalidraw` source next to the
page and embed the PNG; `brain-storage` can upload the image to the user's own
bucket when they keep images there. Sharing the diagram anywhere else is the
user's call.

## Hardening notes

- **Boundaries:** Owns editable `.excalidraw` architecture, flowchart, and whiteboard diagrams (MIT ecosystem). Use `tldraw-diagram` only when the user specifically wants a `.tldr` file, and `page-layout` / `render-pdf` for publication documents.
- **Bound-text geometry & validation:** Compute explicit bound-text `width`/`height`/`x`/`y` coordinates and container padding so Excalidraw's real web app renders labels centered without clipping; `scripts/render.mjs` validates strictly positive finite numeric dimensions/coordinates/stroke widths, checks arrow binding integrity, rejects unknown flags, requires `--overwrite` to replace existing files, and refuses input-equals-output aliasing.

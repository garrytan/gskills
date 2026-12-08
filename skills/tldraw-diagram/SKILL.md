---
name: tldraw-diagram
version: 1.0.0
description: |
  Draw an editable whiteboard diagram as a .tldr file that opens in tldraw
  (the free desktop app or tldraw.com): architecture sketches, flowcharts,
  org charts, wireframes, timelines and brainstorm boards with boxes,
  arrows that stay attached, frames, text and sticky notes. Written from a
  small JSON spec by a script with no dependencies, so the user can keep
  editing the diagram by hand.
triggers:
  - "draw a diagram in tldraw"
  - "tldraw whiteboard"
  - "editable architecture diagram"
  - "flowchart I can edit in tldraw"
  - "tldraw file of this system"
  - "whiteboard sketch of this architecture"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# tldraw diagram

A diagram the user can drag around and change beats an image they can only
look at. This skill writes `.tldr` files: tldraw's JSON format, which opens
in the tldraw desktop app (File, then Open, or drag the file in) and imports
at tldraw.com.

Use it when the user asks for a diagram, flowchart, architecture sketch,
wireframe, org chart, timeline or brainstorm board they will want to edit,
or when an explanation would land better as a spatial layout. For a quick
sketch inside a chat reply or a Markdown page, a Mermaid block is simpler;
offer the canvas when they'll want to rearrange it.

## 1. Write the spec

```json
{
  "pageName": "Checkout flow",
  "frames": [{ "id": "backend", "name": "Backend", "x": 0, "y": 0, "w": 900, "h": 500 }],
  "nodes": [
    { "id": "api", "label": "API server", "x": 80, "y": 120, "parent": "backend", "color": "blue" },
    { "id": "db", "label": "Orders\ndatabase", "x": 480, "y": 120, "geo": "ellipse", "parent": "backend" },
    { "id": "web", "label": "Web app", "x": -320, "y": 140 }
  ],
  "edges": [
    { "from": "web", "to": "api", "label": "POST /order" },
    { "from": "api", "to": "db", "label": "writes", "kind": "elbow" }
  ],
  "texts": [{ "text": "Checkout flow", "x": 0, "y": -80, "size": "xl" }],
  "notes": [{ "text": "Retries are not designed yet", "x": 960, "y": 0 }]
}
```

- **nodes** are shapes with a label. `geo`: rectangle (default), ellipse,
  triangle, diamond, pentagon, hexagon, octagon, star, rhombus, rhombus-2,
  oval, trapezoid, arrow-right, arrow-left, arrow-up, arrow-down, x-box,
  check-box, cloud or heart. Default size 200 by 100.
- **frames** group nodes. A node with `parent` is placed relative to its
  frame's top-left corner.
- **edges** connect two nodes by id and stay attached when the user moves
  them. `kind`: arc (default) or elbow for right angles; `bend` curves an
  arc; `arrowheadStart` and `arrowheadEnd`: arrow, triangle, square, dot,
  pipe, diamond, inverted, bar or none.
- **texts** are free labels; **notes** are sticky notes (yellow by default).
- `color`: black, grey, light-violet, violet, blue, light-blue, yellow,
  orange, green, light-green, light-red, red or white. `fill` (nodes):
  none, semi (default), solid, pattern or fill. `size`: s, m, l or xl.
  `dash`: draw (default, the hand-drawn look), solid, dashed or dotted.
- Use `\n` for a line break inside a label.

## 2. Generate the file

```bash
node skills/tldraw-diagram/scripts/tldraw.mjs spec.json checkout-flow.tldr
```

The script checks the spec first and names every problem (an edge to an
unknown node, a colour that doesn't exist, a duplicate id), then writes the
file in one step, so a failed run never writes half a file. Fix the spec,
not the output.

## 3. Lay it out well

- Think in screens of about 1600 by 900. The origin is the top left and y
  grows downwards.
- Keep at least 80 pixels between nodes so arrows have room.
- Flow left to right for pipelines and top to bottom for hierarchies.
- Use frames for subsystems and put a large title above the top frame.
- Sticky notes are for open questions and to-dos, not core content.
- Colour by meaning and sparingly: one colour per kind of thing.
- Keep the hand-drawn look; perfect grids fight it.

## 4. Deliver

Save the file under a new name where the user keeps their work and tell
them to open it in the tldraw desktop app. The script refuses to replace an
existing file; pass `--overwrite` only when the user agreed to replace it.
If the diagram belongs with a page in their notes, link the file from that
page. The files this script writes hold only shapes and text. Ask before
importing one into tldraw.com or anywhere shared, since that uploads it.

## About the format

The script writes plain JSON in the shape tldraw's file format expects and
includes no tldraw code. tldraw is a separate product under its own licence;
the free desktop app and tldraw.com open these files. The format was checked
against tldraw's published schema, version 5.6; if a future tldraw version
refuses a file, it will usually say which field is wrong.

## Hardening notes

- **Boundaries:** Use specifically when the user asks for a `.tldr` tldraw diagram file (clean-room JSON writer with zero external SDK code); use `excalidraw` for general editable architecture diagrams or flowcharts unless `.tldr` is requested.
- **Script hardening (`scripts/tldraw.mjs`):** Computes multi-line label heights so text does not overflow shape bounds, validates strictly positive finite coordinates/dimensions and binding IDs, requires `--overwrite` before replacing existing `.tldr` files, refuses input-equals-output aliasing, and exits with code 2 on invalid CLI flags.

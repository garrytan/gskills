---
name: tldraw-diagram
version: 1.0.0
description: |
  Export a .tldr canvas file for the tldraw desktop app or web editor from a
  small JSON spec (frames, geo nodes, bound arrows, free text and sticky
  notes) using a zero-dependency script so the user can open and edit it
  directly in tldraw.
triggers:
  - "make a .tldr file"
  - "export this to tldraw"
  - "tldraw canvas file"
  - "open this in tldraw"
  - "tldraw .tldr file of this system"
  - "build a .tldr board"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# tldraw diagram

**Requires:** Node.js (>= 18). Fully self-contained: no external packages,
repository imports, or network access needed.

A diagram the user can drag around and change beats an image they can only
look at. This skill writes `.tldr` JSON files that open in the tldraw
desktop app (File -> Open, or drag the file in) and import at tldraw.com.

## Boundaries

Use this skill only when the user specifically wants an editable `.tldr`
canvas for tldraw. For a generic editable diagram, whiteboard sketch, or
local SVG/PNG export without a tldraw request, use `excalidraw`. For a
quick diagram inside a chat reply or Markdown page, write a Mermaid block
directly.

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

- **ids** on frames and nodes must match `[A-Za-z0-9_-]{1,64}` and be unique.
- **nodes** are shapes with optional string `label`. `geo`: rectangle
  (default), ellipse, triangle, diamond, pentagon, hexagon, octagon, star,
  rhombus, rhombus-2, oval, trapezoid, arrow-right, arrow-left, arrow-up,
  arrow-down, x-box, check-box, cloud or heart. Optional `x`, `y`, positive
  `w` (default 200), `h` (default 100), `color`, `fill`, `size`, `dash`.
- **frames** group nodes: optional string `name`, `x`, `y`, positive `w`
  (default 800), `h` (default 600), and `color`. A node with `parent` uses
  frame-relative coordinates and must fit inside `[0, 0]..[frame.w, frame.h]`
  so the frame does not clip it.
- **edges** connect two distinct node ids (never frames, never self-loops)
  and stay attached when moved. Optional string `label`, `kind`: arc
  (default) or elbow, numeric `bend`, `color`, `dash`, and
  `arrowheadStart` / `arrowheadEnd`: arrow, triangle, square, dot, pipe,
  diamond, inverted, bar or none.
- **texts** are free labels (required `text`, optional `x`, `y`, positive
  `w`, `color`, `size`); **notes** are sticky notes (required `text`,
  optional `x`, `y`, `color` defaulting to yellow, `size`).
- **styles**: `color` is black, grey, light-violet, violet, blue, light-blue,
  yellow, orange, green, light-green, light-red, red or white; `fill` (nodes)
  is none, semi (default), solid, pattern or fill; `size` is s, m, l or xl;
  `dash` is draw (default), solid, dashed or dotted.
- Use `\n` for a line break inside a label (`\r\n` is normalized).

## 2. Generate the file

```bash
node skills/tldraw-diagram/scripts/tldraw.mjs spec.json checkout-flow.tldr
node skills/tldraw-diagram/scripts/tldraw.mjs spec.json checkout-flow.tldr --overwrite
```

Run from the user's workspace directory (pointing to this skill's
`scripts/tldraw.mjs` path) so relative input and output paths stay where the
user expects. The script validates the entire spec upfront (rejecting unknown
keys, empty specs with no shapes, bad ids, non-string names/labels,
out-of-frame child nodes, unknown or self-loop edge targets, and invalid
style values), refuses when input and output resolve to the same file,
creates parent directories if needed, and publishes without overwriting an
existing destination (atomic temp-file + link, with exclusive-create copy
fallback on filesystems without hard links). Fix the spec, never the
generated file.

Exit codes: `0` file written; `1` spec validation error or existing
destination without `--overwrite`; `2` CLI usage error, non-`.tldr` output
extension, same-file refusal, or unreadable/invalid JSON spec.

## 3. Lay it out well

- Think in screens of about 1600 by 900. Origin is top-left; y grows down.
- Leave at least 80 pixels between nodes so arrows and labels have room, and
  keep framed nodes at least 40 pixels inside frame edges.
- Flow left to right for pipelines and top to bottom for hierarchies.
- Use frames for subsystems, a large title above the top frame, and sticky
  notes for open questions or to-dos rather than core content.
- Colour sparingly by meaning and keep the default `draw` look.

## 4. Deliver

Save under a new `.tldr` filename where the user keeps their work and tell
them to open it in the tldraw desktop app. Pass `--overwrite` only when the
user explicitly agreed to replace an existing file. Ask before importing a
file into tldraw.com or any shared canvas, since that uploads its contents.

## About the format

The script emits plain JSON (`tldrawFileFormatVersion: 1`, `schemaVersion: 2`,
`com.tldraw.store: 5`) matching an exported `.tldr` file and includes no
third-party SDK or library code. If a newer desktop or web release rejects
the file, update the schema table inside `scripts/tldraw.mjs` rather than
hand-editing generated `.tldr` output.

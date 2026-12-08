---
name: excalidraw
version: 1.0.0
description: |
  Author an editable architecture, system, flowchart, or whiteboard diagram as
  an Excalidraw scene (.excalidraw JSON), render it locally to SVG and PNG,
  and lint for overflowing labels, overlapping text, and arrows crossing
  labels before delivery.
triggers:
  - "make an excalidraw diagram"
  - "draw an editable architecture diagram"
  - "draw an architecture diagram as an .excalidraw file"
  - "render a flowchart diagram as png and excalidraw"
  - "editable diagram with local png preview"
  - "export an excalidraw scene"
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

Writing diagram JSON blind produces overflowing labels, arrows cutting
through text, and unbalanced whitespace. Author `.excalidraw`, render
locally, inspect the output, and iterate until clean.

## Boundaries

Use `excalidraw` as the default for editable architecture/flow diagrams with
local SVG/PNG layout checking (and whenever `.excalidraw` is requested). Use
`tldraw-diagram` when the user specifically wants a `.tldr` file, and write a
fenced text diagram directly when the user only wants an inline code block.

## Prerequisites

Node.js (>= 20.11). `--svg-only` and linting run completely standalone with
zero external packages. PNG capture additionally requires an installed
`lib/browser.mjs` (repository checkout or `~/.gskills/lib/`), local Chrome,
Chromium, or Edge (override path via `GSKILLS_BROWSER`), and loopback TCP
socket permission for the local browser proxy (if your sandbox forbids listening
sockets, lacks a browser, or lacks `lib/browser.mjs`, the script still writes
the SVG, reports `pngError`, and exits `3`—or pass `--svg-only`). Works with
no GBrain required.

## 1. Author the scene

Save a `.excalidraw` JSON file. Connector `points` on `arrow` / `line` /
`freedraw` are **relative to the element's `x`/`y` origin** and must include
at least two `[dx, dy]` coordinate pairs. Excalidraw fills optional app
metadata (`seed`, `version`, `versionNonce`) on open, **not** text geometry:
always give every `text` element explicit `x`, `y`, positive `width`/`height`,
`originalText`, and `lineHeight` so labels survive opening in Excalidraw.

```json
{ "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
  "elements": [
    { "id": "b1", "type": "rectangle", "x": 0, "y": 0, "width": 200, "height": 80,
      "strokeColor": "#1e1e1e", "backgroundColor": "#a5d8ff", "fillStyle": "solid",
      "strokeWidth": 2, "roughness": 1, "roundness": { "type": 3 },
      "boundElements": [{ "type": "text", "id": "t1" }] },
    { "id": "t1", "type": "text", "x": 60, "y": 28, "width": 80, "height": 24,
      "text": "Web app", "originalText": "Web app", "fontSize": 18, "lineHeight": 1.25,
      "fontFamily": 2, "containerId": "b1", "textAlign": "center", "verticalAlign": "middle" },
    { "id": "b2", "type": "rectangle", "x": 360, "y": 0, "width": 200, "height": 80,
      "strokeColor": "#1e1e1e", "backgroundColor": "#b2f2bb", "fillStyle": "solid",
      "strokeWidth": 2, "roughness": 1, "roundness": { "type": 3 },
      "boundElements": [{ "type": "text", "id": "t2" }] },
    { "id": "t2", "type": "text", "x": 408, "y": 28, "width": 104, "height": 24,
      "text": "API server", "originalText": "API server", "fontSize": 18, "lineHeight": 1.25,
      "fontFamily": 2, "containerId": "b2", "textAlign": "center", "verticalAlign": "middle" },
    { "id": "a1", "type": "arrow", "x": 200, "y": 40, "points": [[0, 0], [160, 0]],
      "strokeColor": "#1e1e1e", "strokeWidth": 2, "endArrowhead": "arrow",
      "boundElements": [{ "type": "text", "id": "at1" }] },
    { "id": "at1", "type": "text", "x": 256, "y": 31, "width": 48, "height": 18,
      "text": "HTTPS", "originalText": "HTTPS", "fontSize": 14, "lineHeight": 1.25,
      "fontFamily": 2, "containerId": "a1" }
  ],
  "appState": { "viewBackgroundColor": "#ffffff" } }
```

Authoring rules:
- Give every element a unique `id`, numeric `x`/`y`, and positive `width`/
  `height` on sized shapes (`rectangle`, `ellipse`, `diamond`, `frame`).
- Use literal CSS colors only (`#hex`, `rgb()`, `hsl()`, named colors,
  `transparent`); non-literal paint references such as `url(...)` are
  stripped to safe defaults.
- Bind box and connector labels in BOTH directions: `containerId` on the
  text element AND `boundElements: [{ "type": "text", "id": "<text-id>" }]`
  on the container.
- Leave >= 60 px between boxes and >= 20 px padding inside containers for
  labels; route connectors through open space so they never cross unrelated
  text.

## 2. Render and lint

The CLI refuses to overwrite existing `.svg` / `.png` files by default;
pass `--overwrite` only when re-rendering your active iteration or after
user confirmation:

```bash
node skills/excalidraw/scripts/render.mjs architecture.excalidraw
node skills/excalidraw/scripts/render.mjs architecture.excalidraw --overwrite
node skills/excalidraw/scripts/render.mjs architecture.excalidraw --svg-only
```

Flags:
- `--overwrite`: explicitly replace existing `<base>.svg` / `<base>.png`.
- `--svg-only`: skip headless browser PNG capture (standalone, needs no
  `lib/browser.mjs`; reports `stalePng` if an older `.png` exists beside it).
- `--no-sandbox`: pass when running headless Chromium as root or inside a
  Linux container where OS browser sandboxing is unavailable.

The script computes translation-invariant bounds, writes `<base>.svg` and
(unless `--svg-only`) `<base>.png` with CSP network isolation, and prints a
JSON report flagging: missing/duplicate `id`s, unsupported element types,
connectors with < 2 valid points, overflowing bound labels, overlapping
text, connectors crossing unrelated labels, broken bidirectional bindings,
and imported `image` placeholders. If PNG capture throws or fails (including
missing `lib/browser.mjs`), SVG is still written and `pngError` is reported
with exit `3`. Exit codes: `0` clean; `3` lint issues or PNG failure; `1`
invalid scene; `2` bad usage, unknown flag, or existing file without
`--overwrite`.

## 3. Look, fix, repeat

- **With PNG:** Open the PNG and visually inspect spacing, alignment, and
  reading order. Fix the `.excalidraw` JSON, re-render with `--overwrite`,
  and re-inspect (2–3 rounds is normal).
- **Browserless (`--svg-only`):** Verify zero lint issues, inspect the
  generated SVG coordinates/text, and state honestly that PNG visual
  inspection was skipped because no browser/loopback was available.

## 4. Deliver

Deliver the `.excalidraw` source plus the verified PNG (or SVG when run with
`--svg-only`). Users can open `.excalidraw` at excalidraw.com via File ->
Open. Only if GBrain is installed and the diagram belongs in a brain page,
keep the `.excalidraw` source beside the page and optionally upload the PNG
with `brain-storage`. Sharing externally is the user's call.

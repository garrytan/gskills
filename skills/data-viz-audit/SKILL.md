---
name: data-viz-audit
version: 1.0.0
description: "Audit charts, plots, and visualization specifications (Vega-Lite JSON, SVG charts, and HTML chart embeds) for visual integrity and perceptual distortions: truncated y-axis distortion, dual-axis traps, missing titles, axis labels, or units, scatter overplotting, text-label collision, insufficient WCAG contrast, and colorblind-unsafe palettes."
triggers:
  - "audit this chart for misleading axes"
  - "check Vega-Lite spec or SVG chart"
  - "detect truncated y-axis or dual-axis trap"
  - "check chart palette for colorblind safety"
  - "audit scatter plot overplotting and labels"
  - "review data visualization integrity"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Data Visualization Audit

Use this skill to audit charts and visualization specs (Vega-Lite JSON, SVG, or HTML chart
embeds) for deceptive axes, missing labels/units, clutter, and color-vision accessibility.
For general web/PDF typography and layout polish use `visual-design-eval` or `page-layout`;
for drawing editable diagrams use `excalidraw` or `tldraw-diagram`.

## Audit a chart artifact

```bash
node skills/data-viz-audit/scripts/viz-audit.mjs charts/revenue.vl.json --json
node skills/data-viz-audit/scripts/viz-audit.mjs figures/latency.svg --fail-on medium --json
```

Key options:
- `--format auto|vegalite|svg|html` — override extension auto-detection.
- `--config <thresholds.json>` — tune `max_points` (`500`), `max_categories` (`30`),
  `max_series` (`8`), `min_cb_delta_e` (`12`), `min_text_contrast` (`4.5`), `require_units`.
- `--disable <rule-id>` — suppress specific rules (repeatable or comma-separated).
- `--fail-on high|medium|low|any|none` — threshold for exit `5` (default `high`).
- `--out <file>` — atomic JSON report write (refuses overwrite unless `--force`).

## Deterministic checks

- `viz/truncated-y-axis` (high): non-zero baseline on bar/area charts with distortion ratio.
- `viz/dual-axis` (high): independent dual y-axes in Vega-Lite, SVG, Chart.js, or Plotly.
- `viz/colorblind-palette` (high): unsafe scheme names and Vienot 1999 deuteranopia/protanopia CIE Lab delta-E collisions.
- `viz/missing-axis-label` (high), `viz/missing-title` (medium), `viz/missing-units` (medium).
- `viz/overplotting` (medium), `viz/label-overlap` (medium), `viz/low-contrast-text` (low).

## Errors and self-test

Run `node skills/data-viz-audit/scripts/viz-audit.mjs --selftest --json`.
See [ERRORS.md](ERRORS.md) for exit codes and coded errors.

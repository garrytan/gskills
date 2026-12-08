# data-viz-audit error reference

`scripts/viz-audit.mjs` uses the shared `gskills` exit-code contract (`lib/skill-cli.mjs`):

| Exit | Meaning |
| --- | --- |
| `0` | Chart artifact passed all enabled visual integrity rules cleanly. |
| `1` | Unexpected runtime or I/O error (scrubbed trace under `GSKILLS_TRACES_DIR` or `~/.gskills/traces/`). |
| `2` | Usage error, missing/invalid JSON or SVG file, no embedded chart in HTML, invalid `--config`, or `--out` exists without `--force`. |
| `3` | Audit completed with advisory findings below the active `--fail-on` threshold (default `high`). |
| `4` | Input chart file exceeded the `10 MiB` safety size cap. |
| `5` | One or more visual integrity findings met or exceeded `--fail-on`. |

## Coded errors

- **`gskills_viz_usage`** (exit `2`): Missing file argument or invalid option. Run `node scripts/viz-audit.mjs --help`.
- **`gskills_viz_input_not_found`** / **`gskills_viz_input_invalid`** (exit `2`): Target file does not exist or is not a regular file.
- **`gskills_viz_invalid_json`** / **`gskills_viz_invalid_spec`** / **`gskills_viz_invalid_svg`** / **`gskills_viz_no_charts_found`** (exit `2`): Target file could not be parsed as Vega-Lite JSON, SVG, or HTML containing an embedded chart.
- **`gskills_viz_config_invalid`** (exit `2`): `--config` file is unreadable or invalid JSON.
- **`gskills_viz_input_too_large`** (exit `4`): Chart artifact exceeds `10 MiB`.
- **`gskills_viz_dest_exists`** (exit `2`): `--out` already exists; pass `--force` to overwrite.

## Audit rule IDs (usable with `--disable`)

- `viz/truncated-y-axis` (high) — Non-zero baseline on bar/area charts.
- `viz/dual-axis` (high) — Dual independent y-axes.
- `viz/colorblind-palette` (high) — Unsafe scheme name or color pair colliding under deuteranopia/protanopia.
- `viz/missing-axis-label` (high) — Missing or placeholder axis label.
- `viz/missing-title` (medium) — Missing chart title.
- `viz/missing-units` (medium) — Quantitative axis/title lacks measurement units.
- `viz/overplotting` (medium) — Dense opaque scatter points, excessive bar categories, or excess color series.
- `viz/label-overlap` (medium) — Overlapping SVG text label bounding boxes.
- `viz/low-contrast-text` (low) — SVG text below 4.5:1 WCAG contrast.

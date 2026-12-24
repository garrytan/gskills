---
name: spec-sheet-pdf-generator
version: 1.0.0
description: "Generate a single-component mechanical specification sheet PDF, multi-view vector SVG, and lint.json report from a structured JSON part payload via scripts/spec-sheet.mjs with offline parameter linting and rendered-page visual inspection."
triggers:
  - "generate component spec sheet"
  - "create a spec sheet PDF from JSON payload"
  - "render component SVG and PDF spec sheet from JSON"
  - "build a mechanical part spec sheet PDF"
  - "lint and emit a part specification package from JSON"
  - "single-component spec sheet generator"
composes:
  - skill: open-drafting-standard
    mode: required
    sections:
      - "§1"
      - "§2"
      - "§4"
      - "§5"
      - "§6"
    role: "normative layout, projection, datum, and tolerance standard"
tools:
  - read
  - write
  - exec
mutating: true
proactive: on-request
---

# Single-Component Spec Sheet Generator

Build a self-contained single-component specification datasheet package (multi-view vector
`.svg`, standalone `.pdf`, and deterministic `.lint.json` report) from a
structured JSON part payload. All normative conventions come strictly from the
composed `open-drafting-standard` skill; this generator owns the JSON schema,
offline linter CLI, SVG/PDF emitter, and visual QA pass.

Resolve the bundled offline generator relative to this skill's installed folder
(never assume a repository checkout):

```bash
G="<this-skill-dir>/scripts/spec-sheet.mjs"
node "$G" --help
```

## Composed Skills

- `open-drafting-standard` (required; sections `§1`, `§2`, `§4`, `§5`, `§6`):
  authoritative standard referenced for all layout, view alignment, callout,
  allowance, and spacing constraints. Load and apply it before approving any
  payload or rendered sheet; never substitute guessed values when it is missing.

## Where it stops

- Stop if `open-drafting-standard` is unavailable or marked incomplete; never
  invent normative values when the required dependency is absent.
- Stop if `lint` exits non-zero; fix every reported schema, callout, chain,
  or layout defect in the component JSON before generating final deliverables.
- Never write to symlinked paths, overwrite files outside the requested
  `--out` directory, or place real personal contact data or credentials into
  metadata blocks or sample payloads.

## Pipeline

### Step 1: Prepare or inspect the component JSON payload

If starting from scratch, scaffold a clean-room template payload first:

```bash
node "$G" init <work-dir>/bracket.spec.json
```

Populate the component JSON with:
- `part` metadata (`part_number`, `revision`, `title`, `material`, `finish`,
  `author`, `checker`, `date`, `sheet_index`, `sheet_count`).
- `sheet` settings (`size`, `units`, `scale`, `projection`,
  `tolerance_class`, `font_height_mm`).
- `envelope` overall part extents (`width`, `height`, `depth`).
- `datums` array (`label`, `feature`, `view`).
- `features` array (bores, slots, bosses with coordinates, allowances,
  `critical`, and `ra_um` surface finish where applicable).
- `fcf` array of geometric callouts (`control`, `symbol`, `tolerance`,
  `modifier`, `datums`, `applies_to`, `feature_kind`).
- `dimensions` array (`id`, `axis`, `view`, `nominal`, `tol_plus`,
  `tol_minus`, `span`, `reference`, `label_offset_mm`).

### Step 2: Run the deterministic offline parameter linter

```bash
node "$G" lint <work-dir>/bracket.spec.json --json
```

The linter checks payload completeness, reference integrity, modifier validity,
closed-chain conflicts, critical finishes, and exact millimeter bounding-box
clearances across views and the lower-right metadata block per
`open-drafting-standard`. Resolve all `errors` until `ok: true`.

### Step 3: Build SVG blueprint, PDF spec sheet, and compliance report

```bash
node "$G" build <work-dir>/bracket.spec.json --out <out-dir> --json
```

Outputs written atomically under `--out`:
- `<part-slug>.svg` — multi-view vector blueprint with border zones, alignment
  symbol, reference flags, callout frames, dimension lines, and metadata block.
- `<part-slug>.pdf` — self-contained zero-dependency PDF 1.4 specification
  sheet combining the vector schematic, part metadata, callout table, dimension
  table, and lint verdict.
- `<part-slug>.lint.json` — structured compliance and bounding-box report.

### Step 4: Rendered-page vision review loop (mandatory)

Before delivering the package, visually inspect the rendered output:

1. Rasterize or open `<part-slug>.svg` (or `<part-slug>.pdf` via `pdftoppm`,
   Chromium headless, or a local viewer if installed) and inspect the rendered
   page image with your vision tool.
2. Check for the five visual defects that numeric linting alone can miss:
   - Colliding callout labels, leader lines crossing geometry, or cramped
     annotation stacks.
   - Clipped or overflowing text inside metadata cells or outside the border.
   - Misplaced views contradicting the declared symbol in the lower-right block.
   - Missing or illegible reference triangles, frame dividers, or faint strokes.
   - Unbalanced sheet whitespace or aspect-ratio distortion.
3. If any visual defect appears, adjust `scale`, `sheet.size`, or
   `label_offset_mm` in the component JSON, re-run `lint` and `build`, and
   re-inspect the newly rendered page. Repeat until no defect is left. Never
   deliver an uninspected output.
4. Stop earlier only when the user says so, when something only they can decide
   or provide is missing, or when there is nothing left to change. Then deliver
   the best version and say which defects are left.

## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+ / Bun 1.4+, zero
  external dependencies). Use when generating a component spec sheet PDF and
  multi-view SVG blueprint from JSON. For standalone compliance audits or rule
  lookups without generating files, use `open-drafting-standard` directly.

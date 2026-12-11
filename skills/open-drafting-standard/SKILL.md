---
name: open-drafting-standard
version: 1.0.0
description: "Clean-room open drafting reference standard covering ISO 2768 general tolerance classes, over-constrained dimension chains, GD&T datum frame rules and MMC flatness validity, extension line gaps and stacked dimension spacing, and ANSI B / ISO A4-A3 sheet layouts and title blocks."
triggers:
  - "open drafting standard"
  - "check engineering drawing tolerances and audit GD&T datum frame rules"
  - "check engineering drawing tolerances under medium tolerance class"
  - "flag over-constrained dimension chains against drafting standards"
  - "verify MMC modifier validity on a flatness control"
  - "drafting rules for extension line gaps and stacked dimension spacing"
  - "check sheet layout and tolerance stackup conventions for an ANSI B title block"
tools:
  - read
mutating: false
proactive: on-request
---

# Open Engineering Drafting Standard

Normative clean-room drafting specification for trimmed ISO/ANSI sheet layouts, title-block
schemas, general tolerance classes, dimension spacing, and component specification sheets. Synthesizes
widely established international orthographic drafting and geometric tolerancing
conventions in original operational prose.

## Composability Contract

- **Owns:** Sheet geometry, title-block fields, orthographic projection angle
  rules, scale/unit notation, 3-2-1 datum reference frame hierarchy, general and
  geometric tolerance tables, and dimensioning clearance rules (`§1`–`§6`).
- **Standalone use:** Invoke directly for drawing compliance audits, GD&T review,
  tolerance class lookup, or title-block verification without loading any
  downstream generator or rendering skill.
- **Composed use:** Workflow and generator skills compose this skill via
  `composes:` with explicit `sections:` anchors (for example `["§1", "§2", "§4", "§5", "§6"]`).
  Parent skills must reference these sections rather than copy-pasting tables or
  normative clauses.

## §1 Sheet Layout and Title Block

### Standard trimmed sheet formats and border margins

| Format | Width x Height (mm) | Top / Right / Bottom Margin | Left Margin (Binding) | Title Block Width |
|---|---:|---:|---:|---:|
| ISO A4 (landscape) | 297 x 210 | 10 mm | 20 mm | 170 mm |
| ISO A3 (landscape) | 420 x 297 | 10 mm | 20 mm | 180 mm |
| ISO A2 (landscape) | 594 x 420 | 10 mm | 20 mm | 180 mm |
| ISO A1 (landscape) | 841 x 594 | 20 mm | 20 mm | 180 mm |
| ANSI A (landscape) | 279.4 x 215.9 | 12.7 mm | 12.7 mm | 165 mm |
| ANSI B (landscape) | 431.8 x 279.4 | 12.7 mm | 12.7 mm | 175 mm |
| ANSI C (landscape) | 558.8 x 431.8 | 19.0 mm | 19.0 mm | 175 mm |
| ANSI D (landscape) | 863.6 x 558.8 | 19.0 mm | 19.0 mm | 175 mm |

- Place the **title block** strictly in the lower-right corner inside the
  drawing border. No orthographic view, note block, or dimension leader may
  intrude into the title-block bounding box.
- Add alphanumeric **zone markers** along the border (letters vertically from
  bottom or top, integers horizontally) on A3/ANSI-B and larger sheets.

### Mandatory title-block fields

Every released drawing must populate all ten fields explicitly:

1. **Part Number** (immutable identifier, e.g. `PN-4020-A`).
2. **Revision** (explicit token such as `REV-A`, `REV-B`, or `01`).
3. **Component Title** (concise noun-first description).
4. **Material & Protective Finish** (alloy/grade and coating, e.g. `6061-T6 Aluminum, Clear Anodize`).
5. **Primary Linear Units** (`mm` or `in`).
6. **Primary Scale** (e.g. `1:1`, `1:2`, `2:1`).
7. **Projection Convention** (`THIRD-ANGLE-ANSI` or `FIRST-ANGLE-ISO` plus standard cone symbol).
8. **General Tolerance Class** (`f` fine, `m` medium default, or `c` coarse).
9. **Sheet Pagination** (`SHEET X OF Y`).
10. **Author / Checker / Date** (ISO-8601 `YYYY-MM-DD` date).

### Typography and stroke line-weight hierarchy

| Element | Nominal Height / Stroke | Style |
|---|---|---|
| Drawing border frame | 0.70 mm stroke | Continuous solid |
| Visible object outlines | 0.50 mm stroke | Continuous solid |
| Hidden edges | 0.25 mm stroke | Short dashed (3 mm dash, 1.5 mm gap) |
| Centerlines & symmetry axes | 0.25 mm stroke | Chain long-dash / short-dash |
| Dimension, extension, leader lines | 0.25 mm stroke | Continuous solid |
| Dimension values & general notes | >= 2.5 mm text height | Sans-serif uppercase or crisp technical |
| View titles & section labels | >= 3.5 mm text height | Bold technical |
| Title-block part number | >= 5.0 mm text height | Bold technical |

## §2 Projection Convention and View Alignment

- Declare exactly **one** projection convention per sheet:
  - **`THIRD-ANGLE-ANSI`:** Top view sits directly **above** the front view;
    right-side view sits directly **to the right** of the front view; left-side
    view sits to the left. Title-block symbol shows the truncated cone on the
    left and concentric circles on the right.
  - **`FIRST-ANGLE-ISO`:** Top view sits directly **below** the front view;
    right-side view sits directly **to the left** of the front view; left-side
    view sits to the right. Title-block symbol shows concentric circles on the
    left and the truncated cone on the right.
- Never mix third-angle and first-angle views on the same sheet.
- Align projected orthographic views strictly along shared horizontal or vertical
  projection axes. Label section views with cutting-plane arrows (`SECTION A-A`)
  and detail enlargements with explicit local scale (`DETAIL B — SCALE 2:1`).

## §3 Scale, Units, and Numeric Notation

- Use a single primary linear unit system per sheet: millimeters (`mm`, default)
  or inches (`in`). Dual dimensions appear in square brackets only when an
  explicit contract requires them.
- Choose from preferred engineering scales: `1:1`, `1:2`, `1:5`, `1:10`,
  `1:20`, `2:1`, `5:1`, `10:1`. Non-preferred ratios require a written
  justification in the drawing notes. Marking machined functional views `NTS`
  (Not To Scale) fails audit.
- **Decimal discipline:**
  - Metric values under 1.0 must include a leading zero (`0.50`, never `.50`).
  - Inch values omit the leading zero (`.250`, never `0.250`).
  - Bilateral tolerances match the nominal decimal precision (e.g. `25.00 ±0.10`).
  - Angular values specify degrees and minutes or consistent decimal degrees.

## §4 Datum Reference Frame and GD&T Callouts

- Establish a **3-2-1 Datum Reference Frame** ordered by functional assembly
  priority:
  - **Primary Datum `A`:** Planar locating surface (constrains 3 degrees of freedom).
  - **Secondary Datum `B`:** Perpendicular plane, bore axis, or slot (constrains 2 DOF).
  - **Tertiary Datum `C`:** Final locating stop, pin, or edge (constrains 1 DOF).
- **Feature Control Frame syntax:**
  `[Characteristic | Tolerance Zone | Material Modifier | Primary | Secondary | Tertiary]`
  Example: `[⌖ | ∅0.20 Ⓜ | A | B | C]` (true position within 0.20 mm cylindrical
  zone at Maximum Material Condition relative to datums A, B, C).
- **Datum completeness rule:** Every datum letter referenced inside any feature
  control frame must appear as a labeled datum feature symbol on an orthographic
  view. Orphan datum references fail audit.
- **Hierarchy rule:** Multi-datum frames referencing `B` or `C` must include
  primary datum `A` first, except single-datum orientation callouts justified
  by an independent mating axis.
- **Material condition modifier rule:** Maximum Material Condition (`Ⓜ` / `M`)
  and Least Material Condition (`Ⓛ` / `L`) apply **strictly** to features of
  size (cylindrical bores, shafts, parallel-plane slots/tabs). Applying `M` or
  `L` to a planar surface control (flatness, surface profile, or plane
  perpendicularity) is invalid and fails audit.

## §5 General and Feature Tolerances

### General linear tolerance table (metric, mm)

| Nominal Dimension Band (mm) | Fine (`f`) | Medium (`m`, default) | Coarse (`c`) |
|---|---:|---:|---:|
| `0.5` to `6` | ±0.05 | ±0.10 | ±0.20 |
| `> 6` to `30` | ±0.05 | ±0.10 | ±0.30 |
| `> 30` to `120` | ±0.10 | ±0.15 | ±0.50 |
| `> 120` to `400` | ±0.15 | ±0.20 | ±0.80 |
| `> 400` to `1000` | ±0.20 | ±0.30 | ±1.20 |

### General angular tolerances (short leg length)

- Up to 10 mm: `±1°` | > 10 to 50 mm: `±0°30'` | > 50 to 120 mm: `±0°20'` | > 120 mm: `±0°10'`.

### Functional tolerance & over-constraining rules

- **No redundant closed chains:** Never fully dimension every segment of a
  linear chain AND its overall span with hard tolerances along the same axis.
  Omit one non-critical link or mark it as a reference dimension `(REF)`.
- **Critical mating features:** Bearing bores, dowel holes, press fits, and
  sealing grooves must carry explicit feature tolerances overriding the general
  class plus an explicit surface roughness callout (`Ra` in `µm`: `Ra 0.8 µm`
  sealing/bearing, `Ra 1.6 µm` precision machined, `Ra 3.2 µm` general machined).

## §6 Dimensioning, Clearance, and Review Checklist

- **Extension & dimension spacing:** Leave a `1.5 mm` visible gap between the
  part outline and the start of each extension line, and extend `2.0 mm` past
  the outermost dimension arrow. Place the first dimension chain at least
  `10 mm` outside the object outline and space parallel stacked chains at least
  `7 mm` apart.
- **No crossing clutter:** Dimension text must never overlap object geometry,
  hidden lines, leader arrows, or neighboring dimension labels. Place
  dimensions outside the part contour whenever feasible.
- **8-Point Standalone Audit Rubric (PASS requires 8/8):**
  1. Sheet format, border margins, and title block sit cleanly with zero view overlap (`§1`).
  2. All ten mandatory title-block fields are present and non-empty (`§1`).
  3. Projection convention is explicit, consistent across views, and matches the cone symbol (`§2`).
  4. Single primary unit system, preferred scale, and valid decimal notation (`§3`).
  5. All referenced datums exist on views, follow 3-2-1 order, and use `M`/`L` only on features of size (`§4`).
  6. General tolerance class declared; critical mating features have explicit tolerances and `Ra` (`§5`).
  7. Zero closed-chain over-dimensioning without `(REF)` (`§5`).
  8. Text height >= 2.5 mm, line-weight hierarchy intact, and zero overlapping dimension callouts (`§1`, `§6`).

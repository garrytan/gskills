---
name: technical-drawing-giesecke
version: 1.0.0
description: "Canonical ASME Y14.5 / Y14.3 / Y14.2 / ISO 128 engineering drawing audit standard (Giesecke 16th Ed.): review existing shop drawings for orthographic projection view placement vs symbol mismatches, hole-pattern datum order and position GD&T frames, section hatching, ISO 286 metric fit clearance limits, fasteners, and ELI10 callouts."
triggers:
  - "asme y14.5 drawing review"
  - "check shop drawing projection view placement and symbol"
  - "audit hole-pattern datum references and position tolerance frame"
  - "verify ISO 286 metric fit clearance limits on vendor drawing"
  - "gd&t datum scheme on existing orthographic drawing"
  - "section view hatching rules"
tools:
  - read
mutating: false
proactive: on-request
---

# Technical Drawing & Engineering Graphics Standard (Giesecke 16th Ed.)

**Source authority:** *Technical Drawing with Engineering Graphics, 16th Edition* (Giesecke, Lockhart, Goodman, Johnson).

## Composability Contract
- **Standalone mode:** Load this skill directly when auditing a CAD drawing, designing a datum scheme or GD&T feature control frame, choosing ISO/ANSI fits, calling out screw threads/tapped holes, specifying section views, or reviewing working drawings and electrical schematics.
- **Composed mode (for hardware blueprint and drawing-generator skills):** Parent skills own the file pipeline, CAD export, and rendering; this skill is the normative drafting law for lineweights, projection alignment, section hatching, dimension placement, tolerances/GD&T, fasteners, schematics, and drawing-check sign-off. Never duplicate these rules in parent skills—reference the numbered sections below.

---

## §1 — Sheet Format, Zones, Scale & Alphabet of Lines (ASME Y14.1, Y14.2, Y14.100)
1. **White paper, two line widths:** Thick lines **0.6 mm** (visible outlines, cutting planes, short breaks, sheet border) and thin lines **0.3 mm** (hidden dashes, centerlines, dimension/extension/leader lines, section hatching, phantom lines).
2. **Sheet anatomy:** Outer/inner border, alphanumeric reference zones (`A–D` bottom-to-top; `1–8` right-to-left under ASME Y14.1 or left-to-right under ISO 5457), top-right **Revision Block**, bottom-right **Title Block** (Title, Dwg No., Rev, Scale, Units, General Tolerances, Third-Angle Projection symbol, Sheet `X of Y`).
3. **Scale law:** State explicit plot scale (`1:1`, `1:2`, `2:1`, or `NTS` for schematics). Dimension values ALWAYS state actual full-size part geometry, never scaled paper lengths.
4. **Lettering:** Single-stroke Gothic uppercase; `>= 3 mm` (1/8") for dimensions/notes, `>= 6 mm` (1/4") for view/section titles.

## §2 — Orthographic Projection & Precedence of Lines (ASME Y14.3)
1. **Third-Angle Projection (default):** Top view directly above Front; Right-side view directly right of Front, strictly aligned. Place the Third-Angle symbol in the Title Block.
2. **Front view selection:** Choose the orientation showing the most characteristic profile, longest dimension, and fewest hidden lines.
3. **Precedence of Lines:** When lines coincide, always draw: **Visible > Hidden > Centerline**.
4. **Hidden & centerlines:** Hidden dashes meet cleanly at corners; leave a small gap where a hidden line aligns with a visible line. Centerlines extend ~3 mm beyond circles/axes.

## §3 — Section & Auxiliary Views (ASME Y14.3)
1. **Cutting-plane line:** Thick dashed/phantom line with bold arrows pointing in the direction of sight, labeled `A–A`, `B–B`.
2. **Lines in section views:** Show visible edges behind the cutting plane so the part stays connected; **omit hidden lines** in sections unless strictly necessary for clarity.
3. **Hatching (Section Lining):** Thin parallel lines at **45°** (change angle to 30°/60° or opposite direction for adjacent mating parts in assembly sections; never parallel/perpendicular to part edges).
4. **Never hatch thin/standard solid elements:** Ribs, webs, spokes, gear teeth, shafts, bolts, nuts, pins, and keys sliced longitudinally are **left unhatched** to avoid a false impression of solid thickness.
5. **Auxiliary views:** Project perpendicular to inclined/oblique surfaces to show true size and shape; use partial auxiliary views to omit foreshortened clutter.

## §4 — Dimensioning Rules (ASME Y14.5)
1. **Spacing:** First dimension line **>= 10 mm (3/8")** from part outline; parallel dimension lines **>= 6 mm (1/4")** apart.
2. **Extension lines:** **1.5 mm gap** from the object edge; extend **~3 mm** past the arrowhead. Never cross dimension lines.
3. **Contour rule:** Dimension every feature in the view showing its true contour. **Never dimension to hidden lines.**
4. **Zero over-dimensioning:** Dimension each feature **once and only once**. Put reference-only totals in parentheses `(150.0)` or mark `REF`.
5. **Baseline over chain:** Prefer datum/baseline dimensioning over chain dimensioning to stop cumulative tolerance growth.
6. **Standard symbols:** `Ø` diameter, `R` radius, `⌴` counterbore, `⌵` countersink, `↧` depth, `×` quantity (e.g., `4× Ø2.6 THRU`).

## §5 — Tolerancing, Fits & GD&T (ASME Y14.5-2018, ANSI B4.1/B4.2, ISO 286-1)
1. **1D Tolerance Stack-Up:** Whenever functional precision (e.g., optical focus, bearing preload) is tighter than fabrication tolerance, include an explicit 1D loop table (Nominal, Worst-Case/RSS tolerance, and mechanical/shim closure mechanism).
2. **Preferred Metric Fits (Basic Hole System):**
   - Clearance: `H11/c11` (loose), `H9/d9` (free), `H8/f7` (close running), `H7/g6` (precision sliding), `H7/h6` (snug locational).
   - Transition / Interference: `H7/k6` (transition), `H7/p6` (locational interference), `H7/s6` (medium drive), `H7/u6` (force).
3. **Datum Reference Frame (3-2-1):** Primary `[A]` (3 DoF plane), Secondary `[B]` (2 DoF axis/edge), Tertiary `[C]` (1 DoF anti-rotation). Never use `I, O, Q` as datum letters.
4. **Feature Control Frame (FCF):** `[ Symbol | Tolerance (Ø, Ⓜ/Ⓛ) | A | B | C ]`. Use Form tolerances (Flatness, Cylindricity) without datums; Orientation (Parallelism `//`, Perpendicularity `⊥`) and Location (Position `⌖`) with datums.
5. **Rule #1 (Envelope Principle):** Perfect form is required at MMC unless explicitly exempted.

## §6 — Threads, Fasteners & Electronic Diagrams (ASME B1.1/B1.13M, IEEE 315)
1. **Thread callouts:** Unified `1/4-20 UNC-2A/2B`; Metric `M3 × 0.5-6g/6H`. Blind tapped holes must specify tap drill diameter + depth AND thread spec + full-thread depth.
2. **Electronic schematics:** Orthogonal wire routing, explicit reference designators (`J12`, `U1`, `SW1`), exact connector pin numbers/signals, dot junctions only on 3-way T-junctions (never 4-way solder-dot intersections), and wire/bus labels.
3. **Welding (AWS A2.4):** Arrow-side weld symbol below the reference line; other-side above; process spec in tail.

## §7 — Working Drawings & Pre-Release Checking Checklist
Before releasing any drawing set, verify all 8 gates:
- [ ] Single frozen configuration & revision state across every sheet.
- [ ] All orthographic views strictly aligned in Third-Angle Projection with declared scale.
- [ ] Zero dimensions attached to hidden lines; zero redundant/over-constrained dimensions.
- [ ] Ribs, webs, shafts, and fasteners left unhatched in section views.
- [ ] Every BOM item has a 1:1 matching circular balloon on the assembly view (non-crossing leaders).
- [ ] Fastener schedule matches every tapped hole, clearance hole, and heat-set insert on the drawing.
- [ ] Critical functional loops (optical, moving stages, mating clearances) have closed 1D tolerance stack-ups.
- [ ] Title block, zones, projection symbol, general tolerances, and revision history block are complete with zero text collisions.
- **Plain-English Balloon Labels:** Keep every circled BOM item number AND place a short plain-English part name directly beside the balloon (e.g., `(6) CAMERA MODULE`, `(7) LINEAR STAGE`, `(16) DISPLAY`) on all section, detail, and exploded views so a human reader never has to hunt across the sheet to the BOM table.
- **ELI10 Reader Layer & Jargon Decoder:** Every technical sheet must include a short plain-English **"HOW THIS WORKS"** box (1–3 everyday sentences explaining what the drawing shows and how it works, zero unexplained jargon) plus a compact **"JARGON DECODER"** legend translating every abbreviation and symbol on that sheet (e.g., `Datum A`, `FFD`, `SHCS/FHCS`, `TVS/OVP`, `TDR`, `COTS`, `PETG-CF`, `↧ depth`, `Ø diameter`, `± tolerance`) into plain English so any layperson can follow the entire packet without sacrificing ASME Y14.5 or IEEE 315 rigor.

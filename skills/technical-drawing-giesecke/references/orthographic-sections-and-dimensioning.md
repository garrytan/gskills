# Orthographic Projection, Sectioning, Auxiliaries & Dimensioning Reference

ASME Y14.1, Y14.2, Y14.3, and Y14.5-2018 lookup tables for sheet formats, lineweights, line precedence, section hatching exclusions, auxiliary view projections, and non-redundant baseline dimensioning.

## Sheet Formats, Margins, Zones & Alphabet of Lines (ASME Y14.1 / Y14.2)

| Sheet (ANSI / ISO) | Dimensions | Line Type | Width (2:1 Ratio) | Primary Use |
|---|---|---|---|---|
| ANSI A / ISO A4 | `8.5 x 11 in` / `210 x 297 mm` | Visible, Border, Cutting Plane, Short Break | **0.6 mm (thick)** | Part contours, section cut planes, borders, local breaks |
| ANSI B / ISO A3 | `11 x 17 in` / `297 x 420 mm` | Hidden, Center, Dimension, Extension, Leader, Hatch | **0.3 mm (thin)** | Internal dashes, axes, callouts, 45 deg section lining |
| ANSI C / ISO A2 | `17 x 22 in` / `420 x 594 mm` | Phantom (long-short-short-long) | **0.3 mm (thin)** | Alternate moving-part positions, adjacent mating outlines |
| ANSI D / ISO A1 | `22 x 34 in` / `594 x 841 mm` | Chain / Stitch | **0.6 mm (thick)** | Surfaces with special local finish/treatment extent |

- **Sheet layout & lettering:** Standard U.S. margin `0.50 in`, bottom-right title block, top-right revision block, and alphanumeric zones (letters `A–D` bottom-to-top, numbers `1–8` left-to-right). Single-stroke Gothic uppercase lettering: **`>= 3 mm` (1/8 in)** for dimensions and notes, **`>= 6 mm` (1/4 in)** for view titles and section labels.
- **Scale invariant:** Always declare explicit plot scale (`1:1`, `1:2`, `2:1`, or `NTS` for schematics). Dimension values ALWAYS state **true full-size part geometry**, never scaled paper measurements.

## Third-Angle Orthographic Projection & Line Precedence (ASME Y14.3)

- **Glass-box alignment:** U.S./ASME default is **Third-Angle Projection** (Top view directly above Front; Right-side view directly right of Front). Always display the Third-Angle Projection symbol in the title block to prevent global-supply-chain mirroring (First-Angle puts Top below Front).
- **Front view selection:** Choose the orientation with the most characteristic profile, longest principal dimension, and fewest hidden lines. Omit redundant views (simple turned shafts need only 1–2 views).
- **Precedence of Lines:** Whenever lines coincide in projection, strictly draw in priority order:
  **`Visible line > Hidden line > Centerline`**
- **Line junction hygiene:** Hidden dashes meet cleanly at corners; leave a small visible gap when a hidden line continues a visible edge. Centerlines extend **~3 mm** beyond feature boundaries with short cross-dashes at circle centers.

## Section & Auxiliary Views (ASME Y14.3)

| Convention | Mandatory Rule | Rationale |
|---|---|---|
| Cutting-plane line & arrows | Thick (`0.6 mm`) with bold sight arrows pointing **away** from the resulting third-angle section view, labeled `A–A`, `B–B` | Unambiguously establishes viewing direction |
| Edges behind the cut | Show **visible** edges behind the cutting plane; **omit hidden lines** in sections unless essential | Keeps the part visually connected without dashed clutter |
| Section hatching | Thin (`0.3 mm`) parallel lines at **45 deg**; switch to **30 deg / 60 deg** or opposite direction for adjacent mating parts | Never align hatching parallel or perpendicular to part outlines |
| **Deliberate unhatched elements** | **NEVER hatch** ribs, webs, spokes, gear teeth, shafts, bolts, nuts, pins, or keys sliced longitudinally | Hatching thin structural ribs tricks reviewers and toolmakers into machining solid blocks |
| Auxiliary views | Project perpendicular to an inclined edge view (normal line of sight) to show **true size and shape**; use **partial auxiliary views** ending at a break line | Eliminates foreshortening error (`cos 15 deg = 0.966`, a 3.4% dimensional error) and background clutter; doubly oblique faces need secondary auxiliaries |

## Dimensioning Spacing, Symbols & Baseline Discipline (ASME Y14.5)

| Rule / Symbol | Exact Quantitative Spec | Verification Check |
|---|---|---|
| First dimension line clearance | **`>= 10 mm` (3/8 in)** from object outline | Prevents text crowding against thick visible edges |
| Parallel dimension line pitch | **`>= 6 mm` (1/4 in)** between stacked lines | Keeps tolerances legible on scaled prints |
| Extension line gap & overshoot | **`1.5 mm` (1/16 in)** gap from edge; **`~3 mm` (1/8 in)** past outermost arrow | Never cross dimension lines; minimize extension crossings |
| Standard feature symbols | `Ø` diameter, `R` radius, `⌴` counterbore, `⌵` countersink, `↧` depth, `×` quantity | Example: `4× Ø2.6 THRU`; place in true-contour view only |
| Contour & zero hidden-line rule | Dimension every feature in its **true-contour view**; **never dimension to hidden lines** | Add a section view instead of attaching dimensions to hidden dashes |
| Zero over-dimensioning | Dimension every feature **once and only once**; omit one segment in a chain or mark overall total as reference `(118.0)` | Closed tolerance chains create uninspectable contradictions |
| Baseline vs. chain stack-up | Chain: `T_total = sum(T_i)`; Baseline from common datum: `T_a-to-b = T_a + T_b` | 4 bosses chained at `25.00 +/-0.05 mm` stack `+/-0.15 mm` end-to-end; baseline from Datum B caps datum error at `+/-0.05 mm` and any boss-to-boss error at `+/-0.10 mm` |

## Troubleshooting
- **Missing projection symbol on international prints:** First-angle exports mirror asymmetric machined housings unless the Third-Angle symbol is locked in the title block.
- **Auto-hatched CAD ribs and shafts:** CAD section tools hatch every closed profile by default; manually exclude lengthwise ribs, webs, and fasteners before release.
- **Dimensioning foreshortened inclined holes:** Measuring a bore on a 15 deg deck in the orthographic top view introduces a 3.4% oval/location error — add a partial primary auxiliary view.

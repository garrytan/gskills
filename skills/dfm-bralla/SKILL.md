---
name: dfm-bralla
version: 1.0.0
description: "Design for Manufacturability (DFM) and Design for Assembly (DFA) engineering audit rules from James Bralla's DFM Handbook (2nd Ed.): single-setup CNC deep pockets and internal corner radii, relaxing cosmetic tolerances, heat-set insert boss sizing and rib sink marks, fastener consolidation, and poka-yoke mistake-proofing features."
triggers:
  - "dfm bralla"
  - "dfm review"
  - "dfa fastener consolidation and poka-yoke"
  - "mistake-proof assembly feature so spacer cannot assemble backwards"
  - "single-setup CNC deep slot blind pocket and internal corner radius"
  - "relax tight tolerances on cosmetic faces for manufacturability"
  - "heat-set insert boss sizing and molded housing sink marks"
tools:
  - read
mutating: false
proactive: on-request
---

# Design for Manufacturability & Assembly Standard (Bralla 2nd Ed.)

**Source authority:** *Design for Manufacturability Handbook, 2nd Edition* (James G. Bralla).

## Composability Contract
- **Standalone mode:** Load directly to audit CAD parts, CNC toolpaths, 3D-printed/molded enclosures, fastener schedules, tolerance-cost trade-offs, and assembly sequences.
- **Composed mode (for hardware blueprint and sourcing workflows):** Provides manufacturing, boss/insert, CNC fillet/wall, DFA fastener, and poka-yoke rules every released blueprint must satisfy.

## Section 1. Core DFM & Tolerance-Cost Laws
1. Minimize part count (Boothroyd-Dewhurst 3-question test: relative motion? different material? service access?).
2. Tolerance-cost law: never tighten beyond standard process capability (±0.10 mm PETG-CF, ±0.05 mm CNC) unless a closed 1D functional stack-up requires it; absorb tight precision with metal rings, shims, or closed-loop stages.
3. Volume-matched process: <500 units -> COTS + 3D-printed composite / 3-axis CNC; 500-5k -> CNC + sheet metal; >10k -> injection molding / die casting.

## Section 2. CNC Machined Parts (6061-T6 / 303 SS / Brass)
1. Internal corner radii R >= 1/3 pocket depth using standard endmill radii (R3.0, R4.0, R6.0 mm).
2. Pocket depth <= 4x tool diameter (target <= 3x).
3. Minimum wall >= 1.5 mm on precision/optical aluminum housings; prefer through-holes over blind tapped holes (<= 4xD).
4. Always state BREAK ALL SHARP EDGES 0.3 mm; account for Type III hard-anodize buildup (+25-50 um) on precision bores/threads.

## Section 3. Polymer, Composite & 3D-Printed Enclosures (PETG-CF / Molded)
1. Uniform walls (>= 2.5-3.5 mm structural PETG-CF); ribs <= 60% wall thickness with >= 1.5 mm root fillets.
2. Brass heat-set insert bosses: Boss OD >= 2.0x insert OD (>= 1.6-2.0 mm radial wall), lead-in chamfer, and blind depth >= insert length + 1.5 mm overflow pocket.
3. Thermal drift isolation: decouple micron-level optical datums from polymer CTE onto metal mounts + shims.

## Section 4. Design for Assembly (DFA) & Poka-Yoke
1. Fastener consolidation: <= 2 screw/hex-key sizes across the entire build (e.g., M2.5 + M3 SHCS); vertical tool clearance >= tool OD + 2 mm.
2. Top-down modular assembly with stepped lips, dowel pins, or asymmetric bolt circles so halves cannot assemble backwards.
3. Reserve explicit cable/right-angle plug clearance bays (>= 20-25 mm) inside verified CAD before freezing dimensions.
4. Exaggerate asymmetry when full symmetry is impossible: never leave parts "almost symmetrical" or rely solely on visual markings; add physical keying/steps so both feeders and human hands orient parts blind.

## Section 5. High-Impact Quantitative Traps (Full-Text Bralla Audit Rules)
1. **Low-Volume Savings Priority Inversion (<500 units):** Optimize strictly in order: (1) Tooling costs, (2) Overhead/setup costs, (3) Labor costs, (4) Material costs dead last. Never commit to hard steel dies or downgrade from free-machining bar stock to save raw material pennies.
2. **Operation Count Tax:** Eliminate secondary reclamping operations before optimizing cutting speeds; every extra setup compounds direct labor, overhead, and datum-shift tolerance error.
3. **Hardened-Die Asymmetry ("Steel-Safe"):** On die-cast or injection-molded tools, underdesign ribs/walls initially and EDM-remove steel to strengthen after first-article testing—never overdesign and force costly, life-limiting die welding.
4. **Die-Casting Skin Window:** Keep die-cast machining allowance strictly between 0.25 mm and 0.50 mm (0.010–0.020 in); deeper cuts breach the chilled fine-grained outer skin into subsurface porosity. Core tapping holes rather than drilling them.
5. **Multicavity Mold Tolerance Tax:** Widen allowable injection-mold tolerances by +5% for every cavity after the first (e.g., ±0.10 mm in 1-cavity -> ±0.15 mm in 10-cavity).
6. **Thread & Finishing Multipliers:** Target **65–75%** nominal cut-tap thread height (toward ~65% in tough/deep alloys cuts tapping torque ~25% with minimal strength loss), and **always** verify finished hole diameter (with drill tolerance) stays inside the thread class's `D1_min..D1_max` minor-diameter limits at every percentage (e.g., 65% can exceed 6H `D1_max` on M10x1.5); on electroplated 60° threads, account for the **4× pitch-diameter multiplier** (5 µm plate shifts pitch diameter 20 µm); explicitly call out *burr-allowable* zones instead of blanket "remove all burrs" notes (which can add up to 50% cost and occasionally reduce fatigue life).

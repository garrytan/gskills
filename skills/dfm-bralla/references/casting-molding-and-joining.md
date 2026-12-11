# Casting, Injection Molding & Assembly/Joining DFM Reference

Comparative casting/molding tolerances, die-casting chilled-skin rules, steel-safe die asymmetry, multicavity tolerance scaling, Boothroyd-Dewhurst DFA, welding, brazing, and adhesive lap-joint physics.

## Casting & Injection Molding Comparison Matrix

| Parameter | Sand Casting | Permanent Mold | High-Pressure Die Casting | Injection Molding |
|---|---|---|---|---|
| Economic volume | 1–1,000+ | 500–20,000 (~20k crossover vs. die cast) | >10,000–20,000 | >5,000–10,000 |
| Typical wall thickness | 3–6 mm | 3–5 mm | **0.75–2.2 mm** (skin-dominant) | 1.0–4.0 mm uniform |
| Draft (exterior / interior) | 1–3 deg / **2x ext** | 1–3 deg / **2–5 deg** | 0.5–2 deg / 1–3 deg | 0.5–1.5 deg/side (+1 deg/0.025 mm texture) |
| Post-machining allowance | 1.5–3.0 mm | 0.8–1.5 mm | **0.25–0.50 mm STRICT CAP** | Avoid (use brass inserts) |
| Max rib / interior wall | `t_int = 0.80 * t_ext` | `<= 1.0 * t` | `<= 1.0 * t` | **`0.40–0.60 * t_wall` (strict <= 60%)** |

### Notes
- **Die-casting chilled-skin law:** Rapid solidification against steel dies creates a dense, fine-grained, low-porosity outer skin **0.38–0.63 mm (0.015–0.025 in)** thick. Specific strength peaks in thin "all-skin" walls (0.75–1.3 mm). Never leave >0.50 mm machining stock on die-cast datum pads — cutting deeper breaches the skin into subsurface gas porosity, causing weak threads, drill wander, and plating pits. Core tapping holes rather than drilling deep through porous bosses.
- **"Steel-safe" hardened-die asymmetry:** Adding material to a cast/molded part removes steel from the hardened die via EDM (fast, preserves die life); removing material from a part forces expensive, crack-prone die welding. Always launch first-article ribs, walls, and snaps on the thin/undersized side ("steel-safe").
- **Permanent-mold metallurgical soundness:** Gravity fill avoids violent air entrapment (used for pressure-tight/structural parts up to ~20,000-piece break-even against die casting). Use inner fillet `R_int >= 1*t` and outer radius `R_ext = 3*t`.
- **Sand-casting thermal balance:** Interior sand cores insulate heat; make interior walls **20% thinner** (`0.80 * t_ext`) and stagger X-intersections to eliminate shrinkage hot spots.
- **Injection-molding proportions:** Hold rib thickness strictly **`<= 60%`** (`0.40–0.60 * t_wall`) to prevent cosmetic sink marks, rib height `<= 3.0 * t_wall`, parallel rib pitch `>= 2 * t_wall`, base radius `0.25–0.40 * t_wall`, hole-to-hole and hole-to-wall spacing `>= 1 * t_wall`, and metal insert embed depth `>= 2 * D_insert` with a smooth unknurled exit shoulder.
- **Multicavity mold tolerance tax:** Widen allowable dimensional tolerances by **+5% per additional cavity** to absorb runner, cooling, and cavity-machining variance:
  `T_N = T_1 * [1 + 0.05 * (N - 1)]`
  Example: `+/-0.10 mm` in a 1-cavity tool expands to `+/-0.135 mm` in an 8-cavity tool (`+/-0.15 mm` in 11 cavities). Keep micron-grade datums out of multicavity polymer tools.
- **Green-ceramic tapped holes:** Firing shrinkage distorts pitch; cap tapped depth in green ceramics at **6 threads** max and use metal inserts for deeper structural joints.

## Design for Assembly (DFA) & Joining Processes

#### Boothroyd-Dewhurst Part-Elimination Razor
Apply **before** automating or optimizing individual components (avoiding the "mechanization illusion"). A separate part survives only if at least one answer is YES:
1. Does it move relative to already-assembled parts during operation?
2. Must it be a different material (or electrically/thermally isolated)?
3. Must it be separate to enable assembly or service disassembly of other required parts?

`E_DFA = (3 * N_min) / t_asm` (where `N_min` = theoretical minimum parts passing the 3 questions, `t_asm` = manual assembly seconds).

- **Feed symmetry:** Make small parts either fully symmetric or **exaggeratedly asymmetric** (keyed flats, offset center of mass, distinct tabs) so vibratory feeders and human hands orient them without visual inspection.
- **Fasteners, rivets & gaskets:** Consolidate to `<= 2` drive sizes with `>= D_tool + 2 mm` Z-axis access; size rivet holes at **5–7% diametral clearance** with clinch-tool room; keep gasket lands **`>= 3 mm` (1/8 in)** wide around bolt holes to stop tearing/blowout.

#### Welding, Brazing & Adhesive Bonding Table

| Joining Process | Quantitative Design Rule | Mechanics & Cost Driver |
|---|---|---|
| **Arc fillet welding** | Prefer **intermittent large fillets** over continuous small fillets for equal strength; avoid convex over-crown | Single-pass deposition time is nearly fixed; excess crown adds cost and notch stress without strength gain |
| **Laser welding** | Up to **10:1 depth-to-width**; prefer **butt joints** over lap joints | Low heat input minimizes distortion on thin stainless shields and hermetic housings |
| **Furnace brazing / soldering** | Capillary gap **0.025–0.20 mm (0.001–0.008 in)**; overlap `L_ov >= 3 * t_min` | Use **self-jigging** (press fits, tabs, gravity seating, swaging) instead of heat-soaking external furnace fixtures |
| **Structural adhesives** | Load strictly in **shear, tension, or compression** — never peel/cleavage; **widen bond width `b`** rather than lengthening overlap `L` | Peak shear stress concentrates at the two ends of a lap joint (`F ∝ b`, diminishing returns in `L`); epoxies reach >40 MPa shear but fail easily in peel |
| **Dissimilar-CTE bonding** | Compute `Delta_L = L * abs(CTE_1 - CTE_2) * Delta_T` | Bonding glass (~9 ppm/°C) to PC/ABS (~65 ppm/°C) across 80 °C shifts `0.31 mm` over 70 mm; use compliant acrylic/silicone VHB, never rigid epoxy |

## Troubleshooting
- **Deep machining on die castings (>0.50 mm):** Breaches the dense chilled skin into gas porosity, causing thread pull-out and pressure leaks.
- **Blind bosses at mold end-of-fill:** Traps compressed air (dieseling/burn marks); relocate bosses to corners or feed via flow-leader ribs.
- **Brazing clearances outside 0.025–0.20 mm:** Oversize gaps lose capillary pull (voids); undersize gaps starve filler or bind at furnace temperature.
- **Rigid epoxy across dissimilar CTEs:** Thermal cycling (`-20 to +60 °C`) shatters glass windows or warps precision substrates.

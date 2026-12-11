# Process Economics, Tolerance-Cost Curves & Machining DFM Reference

Unit-cost break-even equations, low-volume cost prioritization, roughness-vs-tolerance tiers, turning/milling/boring aspect limits, thread engagement, EDM recast allowances, and selective deburring rules.

## Unit Cost, Break-Even Volume & Low-Volume Inversion

| Formula / Principle | Quantitative Rule | Operational Decision |
|---|---|---|
| Total differential unit cost | `C_unit(Q) = C_mat + C_labor + C_perish + C_setup/Q_lot + C_tooling/Q_life` | Never compare direct labor or raw material in isolation; include perishable cutter wear on Ti/Inconel/hardened SS |
| Process break-even volume | `Q_BE = (C_tool,B - C_tool,A) / (C_var,A - C_var,B)` | Amortize special tooling over **3 years** standard, or **1–2 years** for styled/fast-evolving products |
| Low-volume priority (<500–1,000 units) | **1. Tooling NRE -> 2. Overhead (setups, drawings, ECOs, qual) -> 3. Labor -> 4. Material** | Invert high-volume instincts: reuse COTS, stock bar/extrusions, and existing fixtures; speed-to-market = low-volume DFM |
| High-volume priority (>5,000–20,000 units) | **1. Material -> 2. Labor -> 3. Overhead -> 4. Tooling** | Invest in progressive dies, multi-cavity molds, and automated feeders once geometry freezes |
| Idle in-house capacity check | Marginal internal CapEx ≈ 0 vs. external tooling quote | Verify existing machine utilization before buying external tooling even past theoretical `Q_BE` |

#### Worked Check — Billet CNC vs. Die-Cast Break-Even
Billet 6061-T6 housing (`C_tool,A = $800`, `C_var,A = $42/unit`) vs. die-cast + CNC skim (`C_tool,B = $45,000`, `C_var,B = $9/unit`): `Q_BE = ($45,000 - $800) / ($42 - $9) = 1,339 units`. Below ~1,350 lifetime units (or before geometry freezes), CNC billet wins decisively; commit to hard dies only with forecast `>= 2x Q_BE`.

## Surface Finish, Tolerance Tiers & Whitney's Paradox

Cost rises exponentially with finer finish — up to **~45x** moving from `6.3 um` (250 uin) rough machined to `0.05 um` (2 uin) lapped. Match `R_a` strictly to function:

| Functional Surface | Target `R_a` | Tolerance / Purpose |
|---|---|---|
| Clearance surfaces, chased threads | `6.3 um` (`250 uin`) | Non-mating clearance; lowest machining cost |
| Datum faces for tolerances `> 0.025 mm` (`0.001 in`) | `3.2 um` (`125 uin`) | General machined locating pads and commercial fits |
| Datum faces for tolerances `<= 0.025 mm` (`0.001 in`) | `1.6 um` (`63 uin`) | Precision locating planes, bearing seats, sealing lands |
| Sliding seals / optical reference flats | `0.4–0.8 um` (`16–32 uin`) | Apply locally only — never blanket across non-functional faces |

- **Interchangeability (Whitney's) paradox:** Loosening tolerances cuts machining cost within a process, *except* loosening below the interchangeability threshold re-introduces vastly costlier hand fitting, shimming, and selective assembly downstream.
- **Free-machining stock trade-off:** Paying more per kg for free-machining bar (12L14 steel, 2011-T3 Al, 303 SS, C36000 brass — machinability index ~165 vs. ~30 for 4140 steel) cuts cycle time and cutter wear for lower net part cost. **Caution:** leaded alloys (C36000, 12L14) crack during thread rolling, welding, or cold forming — switch to C26000/C44300 or 6061-T4 when downstream forming/rolling is required.

## Machining Geometry, Holes, Threads, Grinding & EDM

| Operation / Feature | Quantitative DFM Limit | Process Physics & Design Action |
|---|---|---|
| Setup consolidation | Minimize reclamping before optimizing feed/speed | Every extra setup adds fixture NRE, handling labor, and datum-shift stack-up; group turned features on one end |
| Turning vs. centerless grinding | `dD_turn = 2 * delta_tool` vs. `dD_centerless = 1 * delta_wheel` | Turning doubles radius error on diameter; centerless grinding controls diameter directly (2x accuracy) |
| Commercial turning / milling | Rough `+/-0.13 mm` (`R_a 1.6–3.1 um`); face milling `+/-0.05 mm` to 100 mm; straddle milling `+/-0.5 mm` | Use standard end-mill radii (R3/R4/R6 mm); design constant-cross-section brackets as sliced extrusions/form-milled bar |
| Pocket corner & slot depth | `R_corner >= H_pocket / 3`; steel slot `H <= 1*D_cutter`; 6061-T6 pocket `<= 3–4*D_cutter` | Keep machined aluminum walls `>= 1.5 mm` to suppress chatter |
| Drilled & bored hole `L/D` | Drill standard `<= 3*D` (practical max `8*D`); blind `<= 3–4*D`; steel boring bar `<= 5*D`; solid carbide boring bar `<= 8*D` | Step deep bores when unavoidable; leave extra drilled depth past reamed/tapped blind holes for chamfer + chips |
| Internal thread height | Target **65–75%** cut-tap height (`D_drill ≈ D_nom - 1.299 * eta * p`; verify minor dia stays within ISO 6H / UN 2B limits) | Cuts tapping torque vs. >80% threads with negligible strength loss; check specified thread-class minor-diameter ceiling before upsizing drill; prefer **rolled threads** on high-volume ductile fasteners |
| Wire EDM kerf / overcut | Wire `0.025–0.30 mm` + overcut `0.09–0.10 mm` rough / `0.0025–0.005 mm` finish | Minimum internal corner radius equals wire radius + overcut; dead-sharp corners are impossible |
| Ram (sinker) EDM | Overcut `0.013–0.50 mm/side` (to 3 mm rough); min `R >= 0.10 mm`; cavity taper **2–20 arc-min/side** | Account for electrode wear and taper on deep narrow cavities |
| EDM recast ("white") layer | Hard, micro-cracked surface **0.0013–0.13 mm** thick | Degrades fatigue life on dies/springs unless removed by skim cuts, lapping, or chemical etch |
| Selective deburring | Blanket "REMOVE ALL BURRS" adds **1–50%** machining cost | Add burr-relief chamfers/undercuts at thread & cross-hole exits; call out *burr-allowable* zones explicitly |

## Troubleshooting
- **Unbalanced flat on centerless-ground shaft:** A single setscrew flat causes the grinding wheel to leave a high lobe opposite the flat; balance flats symmetrically or preserve full cylindrical lands at both ends.
- **Warm aluminum bore inspection:** High CTE (6061-T6 at `~23 ppm/°C`) expands a freshly bored 45 mm housing; gauging warm off the spindle ships an undersize bore at 20 °C.
- **Indiscriminate hand deburring:** Aggressive hand scraping introduces fatigue-initiating nicks and rounds precision locating datums; specify exact edge break (e.g., `0.1–0.3 mm`) only where required.
- **Thread-rolling leaded brass/steel:** C36000 and 12L14 flake and crack under cold roll-forming dies; cut threads or change alloy.

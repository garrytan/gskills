# PCB Laminates, Fabrication, HDI Microvias & Rigid-Flex Reference

Material thermal decomposition tables, drilling/plating/etching limits, vacuum lamination rules, HDI microvia wrap-copper requirements, and IPC-2223 flex/rigid-flex mechanics.

## Base Laminate Selection & Lead-Free Reflow Physics

Below `T_g`, FR-4 Z-axis CTE is `alpha_1 ≈ 45–60 ppm/°C`; above `T_g`, modulus drops sharply and `alpha_2 ≈ 210–300 ppm/°C`. Reflow Z-axis expansion drives plated-through-hole (PTH) barrel fatigue:

`Delta_Z_% = 100 * [alpha_1 * (T_g - 50) + alpha_2 * (260 - T_g)]`

| Laminate Class | `T_g` | `T_d` (5% wt loss) | `T_260` / `T_288` | `Delta_Z (50–260 °C)` | Engineering Verdict |
|---|---|---|---|---|---|
| Legacy dicy-cured high-`T_g` FR-4 | ~175 °C | **290–310 °C** | Short (<15 min) | >3.2% | **Avoid for lead-free:** decomposes and blisters *earlier* at 260 °C than standard 140 °C FR-4 (`T_d ≈ 320 °C`) |
| Phenolic/novolac FR-4 (IPC-4101/126, e.g., 370HR) | `>= 170 °C` | `>= 340 °C` | `>= 60 / >= 15 min` | `<= 3.0%` | **Baseline default** for multilayer lead-free boards |
| Mid-/low-loss phenolic/PPO (e.g., FR408HR, Megtron 4/6) | `>= 170 °C` | `>= 350 °C` | `>= 60 / >= 15 min` | `<= 2.6%` | Multi-Gbps links (>2.5 Gbps): pair with **spread glass (1067/1086/1078)** to suppress 40–80 ps glass-weave skew |

- **700-psi moisture steam-bomb cliff:** Moving from 230 °C SnPb to 260 °C SAC reflow jumps internal water-vapor pressure from **~400 psi to ~700 psi**. Because ENIG/OSP omits HASL's incidental thermal bake, enforce dry-pack storage and pre-assembly baking on thick/high-layer boards.
- **Lamination symmetry & glass stop:** Mirror copper weights, dielectric thicknesses, and glass styles about the center core to hold reflow bow/twist `<= 0.75%` (SMT limit). Use vacuum-assisted hydraulic lamination to evacuate volatiles. Heavy inner copper (`>= 2 oz`) requires high-resin prepreg (`>= 60–70%` resin); tight spread-glass cloths starved of resin suffer **glass stop** (weaves contact before voids fill), creating CAF and delamination paths. Prefer foil outer construction over cap-clad lamination for higher yield.

## Drilling, Electroplating Throwing Power & Subtractive Etch

| Process Metric | Formula / Production Limit | Design Guardrail |
|---|---|---|
| Routing leverage (pad vs. trace) | 55% via-pad diameter cut doubles channel density (~2x leverage of 61% trace-pitch cut) | Shrink via pads / adopt HDI before pushing trace/space below 4/4 mil |
| Mechanical drilling speed & chip load | `RPM = 1000 * V_c / (pi * D_mm)` (`V_c ≈ 150 m/min` on FR-4); flute > `stack + entry + backup + 1.27 mm` | Below `D = 0.35 mm`, max spindle RPM (125k–250k) caps speed; **ban phenolic entry/backup** (smear cannot desmear); lubricated entry/backup cuts drill temp up to 50% |
| Laser drilling | UV-YAG (355 nm) ablates Cu + glass (`<75–100 um`); CO2 (9.3–10.6 um) ablates dielectric through conformal Cu mask | Standard for HDI blind microvias |
| PTH aspect ratio & throwing power | `AR = T_board / D_drill`; `TP = (t_Cu,center / t_Cu,surface) * 100%` | DC acid-Cu: **`AR <= 8:1` (max 10:1)**; Periodic Pulse Reverse (PPR) with agitation reaches `12:1–15:1` (`TP > 85%`). IPC-6012 barrel Cu: Class 2 `>= 20 um avg (18 min)`, Class 3 `>= 25 um (20 min)` |
| Subtractive etch factor (EF) | `EF = t_Cu / u_undercut`, `W_top = W_base - 2*t_Cu / EF` (production `EF = 3:1–4:1`) | Outer foil (0.5 oz = 17.5 um) + 25 um plated Cu = 42.5 um total; allocate **wider space than trace** (e.g., 3.5/4.5 mil) on fine-pitch outer layers; never route 4 mil traces on 2 oz outer Cu (2.5 mil undercut ruins `Z_0`) |

## HDI Microvias & VIPPO Reliability

| HDI Parameter | IPC-2226 / Production Standard | Failure Mode Prevented |
|---|---|---|
| Build-up types | **Type I** (`1+N+1`, cost parity with thru-hole around 6–8L dense I/O); **Type II** (`1+N+1` + buried); **Type III** (`2+N+2` for `<= 0.4 mm` BGAs) | Unnecessary sequential lamination cycles inflate scrap multiplicatively |
| Microvia aspect ratio | `AR_uvia = h_diel / D_drill <= 0.75:1` preferred (**`<= 0.8:1` max**, `1.0:1` ceiling) | Example: `0.10 mm` laser drill requires build-up dielectric `h <= 75–80 um` |
| Wrap copper & fill | **`>= 5 um` wrap Cu** after planarization (IPC-6012 Class 3: `12.5 um / 0.0005 in`); copper-filled VIPPO for `<= 0.5 mm` BGAs | Butt-joint knee cracks; unfilled VIP traps solder voids (ENIG has **25% more** microvia voids than ImAg/OSP) |
| Staggered vs. stacked | Strongly prefer **staggered** over stacked microvias | Stacked microvias concentrate Z-CTE tension at base-to-target-pad interface (latent reflow opens that pass room-temp bare test) |

## Flex & Rigid-Flex Mechanics (IPC-2223)

- **Cubic stiffness law:** `D_flex = E * w * t^3 / 12 ∝ t^3`. Doubling bonded thickness raises stiffness **8x** and doubles outer-fiber strain `eps = y / R`. Bonding 4 flex layers raises stiffness **64x** vs. 4 unbonded layers (`4x`).
- **Dynamic flex stack:** Use polyimide (PI) + **adhesiveless rolled-annealed (RA) copper** (`12–18 um`, grain aligned with bend) on the exact neutral axis — never brittle electrodeposited (ED) copper. Enforce **button plating** (mask electroplated PTH copper off bend zones; skipping button plating cuts flex life from >100k cycles to <500).
- **Static vs. dynamic bend radius (IPC-2223 invariant):**
  - **Static install bends:** **`>= 6x`** total thickness (single-sided), **`>= 12x`** (double-sided), **`>= 24x`** (multilayer flex).
  - **Dynamic rolling-loop (1M-cycle target):** No universal `R/t` certifies fatigue life — require supplier-qualified construction + cycle testing; absent supplier spec, use **`R/t >= 100`** (single-layer adhesiveless RA-Cu on neutral axis, zero vias/planes in bend) as preliminary screening only. Cross-hatched ground applies to static/rigid-flex bends only.
- **Unbonded air gaps & bookbinder bends:** Keep >2 flex layers unbonded with air gaps in bends; lengthen outer arms per **bookbinder** geometry `Delta_L = theta_rad * Delta_r` (~**+250 um/layer** for tight 180 deg folds) to stop inner buckling and outer tearing.
- **Coverlay 22% impedance shift:** Polyimide coverlay + adhesive over a flex microstrip drops `Z_0` by **~22%** and increases propagation delay ~22% (`length_embedded = 0.78 * length_unembedded`) — always model coverlay in the 2D field solver.

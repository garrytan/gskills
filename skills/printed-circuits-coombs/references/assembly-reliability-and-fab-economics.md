# PCB Assembly, Reliability Cliffs & Fabrication Economics Reference

SMT stencil area ratios, lead-free reflow nitrogen windows, SAC alloy tradeoffs, CAF scaling, mirrored-BGA penalties, panel-utilization cost models, multiplicative yield, and RoHS/SPC qualification.

## Stencil Printing, Reflow Metallurgy & Flux / Coating Discipline

| Assembly Domain | Quantitative Spec / Formula | Failure Mode If Violated |
|---|---|---|
| **Stencil area & aspect ratio** (IPC-7525) | `AR_rect = (L*W) / (2*(L+W)*T) >= 0.66`; `AR_circ = D / (4*T) >= 0.66`; `W/T >= 1.5` | For `0.4 mm` BGA (`D = 0.25 mm`), a `0.10 mm` stencil gives `AR = 0.625` (<0.66) -> step down to `0.08 mm` (3 mil) foil (`AR = 0.78`) + **Type 4 paste (20–38 um)**; nano-coating does not change geometric `AR` and requires separate release qualification |
| **Lead-free reflow profile** | SAC305 melts at `217–220 °C`; target `240–250 °C` peak (`260 °C` ceiling), `45–75 s` TAL | Sn63/Pb37 melts at `183 °C`; exceeding 260 °C accelerates delamination and IMC brittleness |
| **Nitrogen reflow `O_2` window** | **`1,000–1,500 ppm O_2`** (never ultra-low `< 100 ppm O_2`) | Ultra-low `O_2` spikes molten solder surface tension so slight pad thermal imbalance flips 0201/0402 passives upright (**tombstoning**) |
| **SAC alloy selection** | **SAC105** (1% Ag): **1.2–1.7x better drop shock**; **SAC305/405** (3–4% Ag): superior **thermal-cycling** fatigue | Pick alloy by dominant field stress (or pair SAC305 with corner underfill on large portable BGAs) |
| **Sn-Bi-Pb 96 °C eutectic trap** | **Zero Pb contamination** allowed in low-temp Sn-Bi (`138 °C`) lines | Trace Pb forms a **`96 °C` ternary Sn-Bi-Pb eutectic** that remelts in service and collapses joints |
| **IMC thickness growth** | Target `1–3 um` (`Cu6Sn5 / Ni3Sn4`); grows as `x = x_0 + sqrt(D*t)` | Exceeding `5–8 um` under multiple reflows or high ambient heat embrittles solder joints |
| **No-clean vs. water-soluble flux** | No-clean activators neutralize *only* at full reflow (>80–150 °C); use fine (`< 1 mm`) cored wire for hand touch-up | Pooled unheated no-clean flux remains acidic/corrosive; unwashed polyglycol water-soluble flux diffuses into FR-4 epoxy and accelerates CAF |
| **Conformal coating surface energy** | Production board surface energy **`>= 40 dynes/cm`**, ionic contamination `< 1.56 ug/cm^2` NaCl eq. (ROSE) | Testing only smooth coupons hides rough-board contamination -> delayed thermal-cycle coating delamination and trapped condensation |

## Field Reliability Cliffs: CAF, Mirrored BGAs & Strain Rate

| Failure Mechanism | Governing Law | Quantitative Mitigation |
|---|---|---|
| **Conductive Anodic Filament (CAF)** | `MTTF_CAF ∝ L^4 / V^2 * f(RH, T)` — copper-hydroxy-chloride **atacamite** (`Cu2(OH)3Cl`) grows anode -> cathode along damaged glass fibers | Susceptibility: **Hole-to-Hole > Hole-to-Line > Line-to-Line**. Halving gap `L` cuts life **16x**; raising gap `1.5x` extends life **5.06x**; doubling `V` cuts life **4x**. Use CAF-resistant phenolic/BT laminate + staggered vias + routed slots on high-voltage rails |
| **BGA DNP thermal shear fatigue** | `Delta_gamma = (DNP * abs(alpha_PCB - alpha_pkg) * Delta_T) / h_solder`; `N_f ∝ (Delta_gamma)^(-1/c)` | Corner balls farthest from neutral point fail first; match PCB/package CTE and minimize stiff board clamping |
| **Mirrored double-sided BGAs** | Back-to-back identical BGAs lock the PCB flat and eliminate bimetallic bending relief | Cuts solder-joint thermal-cycling life by up to **-50%**; offset double-sided BGAs (**quasi-mirror**) or keep large BGAs single-sided |
| **High strain-rate ENIG shock** | Above **`> 5,000 ue/s`** (drop, snap depaneling, harsh ICT), bulk solder stiffens elastically | Load transfers straight into brittle Kirkendall-voided ENIG IMC -> clean pad separation; use V-score router depaneling and strain-gaged fixtures |

## PCB Cost Models, Multiplicative Yield, RoHS & Supplier SPC

| Economic / Quality Lever | Equation / Benchmark | Hidden Cost Cliff |
|---|---|---|
| **Panel-based unit cost** | `C_unit = (C_mat + C_proc,panel / N_up) / Y_FPY`; cost center `= Annual_Overhead / N_annual` | Maximize `N_up` (`>= 75%` utilization on `18 x 24 in` working panel); odd L-shaped boards waste 40–50% panel area — split into rectangular mainboard + targeted FPC! |
| **Multiplicative bare-PCB yield** | `Y_total = prod(Y_i)` across `k` sequential wet/imaging/lamination steps | 20 steps at `99.0%` -> `81.8%` FPY (+22% scrap cost); dropping step yield to `98.5%` crashes FPY to `73.9%`! Keep 3/3 mil strictly inside BGA fanout, then widen traces immediately (defect risk scales with total min-width length and hole count) |
| **Rare process & drill stack adders** | Small drills slash simultaneous drill stack height; nonstandard cores force custom buys | Stacking +/-5% impedance + +/-5% thickness + gold fingers + sequential lamination triggers multiple rare cost-center multipliers |
| **RoHS & halogen-free reality** | EU RoHS restricts **10 substances** in homogeneous materials: **Pb, Cd, Hg, Cr(VI), PBB, PBDE** plus phthalates **DEHP, BBP, DBP, DIBP** (verify material declarations/lab testing; reactive **TBBPA** in FR-4 is not banned by RoHS) | Omitting the 4 phthalates risks noncompliant plasticized parts; reflow survival does not establish chemical compliance, while surviving 3–6 cycles of `260 °C` lead-free reflow is the main thermal-process risk |
| **Resin cost ladder & hybrids** | Std FR-4 (`1x`) -> phenolic high-`T_g/T_d` (`1.15–1.3x`) -> low-loss epoxy/PPE -> BT/PI -> PTFE | Use **hybrid PTFE + FR-4** multilayers for RF outer layers rather than full-stack PTFE |
| **Supplier SPC & FAI** | `C_p = (USL-LSL)/(6*sigma)`; `C_pk = min((USL-mu)/(3*sigma), (mu-LSL)/(3*sigma)) >= 1.33` (target `1.67`) | Prefer a **linked local proto + volume offshore plant**; **AVL approval != part-number qualification** — require first-article cross-sections, TDR, and electrical test on every complex new board or fab transfer |
| **Flex system-cost rule** | Flex costs more per sq in than rigid FR-4; never use flex for flat 2D routing | Use 1 rigid HDI mainboard + targeted 3D/dynamic FPCs (qualified to IPC-6013/IPC-2223) when folding eliminates connectors, harnesses, and extra rigid PCBs |

---
name: shigley-structural-fea
version: 1.0.0
description: "Mechanical structural sizing, durability, and solver-agnostic 3D FEA verification grounded in Shigley's Mechanical Engineering Design and Roark's Formulas: anisotropic 3D-printed polymer (Z-layer) vs. CNC metal properties, beam and plate deflection, buckling, stress concentration, static/handling/drop shock safety factors, Marin/Goodman fatigue life, bolted-joint preload, heat-set insert pull-out tables, and 2nd-order tetrahedral mesh convergence."
triggers:
  - "structural fea check"
  - "beam deflection and bending stress"
  - "heat-set insert pull-out strength"
  - "drop shock safety factor"
  - "marin goodman fatigue calculation"
  - "bolted joint preload and separation"
  - "anisotropic 3d print z-layer yield"
  - "euler column buckling"
  - "3d tetrahedral mesh convergence"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: dfm-bralla
    mode: optional
    sections:
      - "Section 2"
      - "Section 3"
      - "Section 5"
    role: "CNC wall minimums, polymer boss/insert geometry, and tolerance-cost trade-offs"
  - skill: injection-molding-malloy
    mode: optional
    sections:
      - "Section 1"
      - "Section 3"
      - "Section 4"
    role: "polymer creep modulus, rib sizing, and threaded insert retention"
---

# Mechanical Structural Sizing & 3D FEA Verification Standard (Shigley & Roark)

**Source authority:** *Shigley's Mechanical Engineering Design* (Budynas & Nisbett) and *Roark's Formulas for Stress and Strain* (Young, Budynas & Sadegh).

## Composed Skills
- `dfm-bralla` (optional, Sections 2, 3, 5): CNC fillet/wall minimums, polymer boss/insert DFM rules, and tolerance-cost constraints.
- `injection-molding-malloy` (optional, Sections 1, 3, 4): thermoplastic creep modulus, plastic rib ratio (`<= 60%` nominal wall), and molded insert retention.

## Composability Contract
- **Standalone mode:** Load directly before machining, molding, or printing any load-bearing bracket, optical or sensor mount, housing lug, frame arm, tripod boss, or moving stage carrier to verify stiffness, static strength, shock survival, fatigue endurance, fastener preload, insert retention, and 3D FEA convergence.
- **Composed mode (with precision machine, reliability, and DFM workflows):** Supplies quantitative stress, deflection, fatigue, fastener, and converged 3D mesh FEA proof beneath system-level error budgets (`precision-machine-design`) and failure-mode analyses (`reliability-dfmea`).

---

## Section 1. Material Property & Anisotropy Baseline

Never apply isotropic filament datasheet tensile strength to 3D-printed parts loaded across layer lines, and never apply short-term tensile modulus to polymers carrying continuous static loads (creep reduces effective modulus over time and temperature).

| Material Class | Material | Modulus `E` (GPa) | Yield / Limit `S_y` (MPa) | Ultimate `S_ut` (MPa) | Poisson `nu` | Density `rho` (g/cm^3) | Critical Design Caveat |
|---|---|---:|---:|---:|---:|---:|---|
| **CNC Metal** | Al 6061-T6 | 68.9 | 276 | 310 | 0.33 | 2.70 | No true infinite fatigue knee; rate at `5e8` cycles (~96 MPa) |
| **CNC Metal** | Al 7075-T6 | 71.7 | 503 | 572 | 0.33 | 2.81 | Higher notch sensitivity & SCC risk; anodize/alodine |
| **CNC Metal** | 1018 Steel | 205 | 370 | 440 | 0.29 | 7.87 | Endurance knee `S_e' ~= 0.5 * S_ut` |
| **CNC Metal** | 304 / 303 SS | 193 | 215–290 | 505–620 | 0.29 | 8.00 | Work-hardens; lubricate threads to prevent galling |
| **CNC Metal** | Ti-6Al-4V (Gr. 5) | 114 | 880 | 950 | 0.34 | 4.43 | High strength-to-weight; lower modulus than steel |
| **CNC Metal** | C36000 Brass | 97 | 310 | 400 | 0.31 | 8.50 | Free-machining; standard for heat-set inserts |
| **Molded Polymer** | PC-GF20 | 5.5–6.5 | 85–100 | 105–120 | 0.38 | 1.35 | Anisotropic glass flow; derate `E` 30–50% for sustained creep |
| **Molded Polymer** | PA6-GF30 (conditioned) | 5.5–6.5 | 90–115 | 115–135 | 0.38 | 1.36 | Moisture absorption drops dry modulus ~40%; check conditioned state |
| **3D-Printed (FFF)** | PETG-CF (XY / **Z**) | 4.2 (XY) / 2.2 (Z) | 55 (XY) / **35 (Z)** | 60 (XY) / 38 (Z) | 0.36 | 1.30 | Use **conservative Z-layer yield (35 MPa)** for through-layer tension; HDT ~80 C (continuous `<= 65 C`) |
| **3D-Printed (FFF)** | PA-CF (conditioned, XY / **Z**) | 5.0 (XY) / 2.4 (Z) | 60 (XY) / **32 (Z)** | 70 (XY) / 35 (Z) | 0.38 | 1.22 | Conditioned moisture softens nylon; print load paths in XY plane |

---

## Section 2. Analytical Beam, Plate, Buckling & Stress-Concentration Checks

Run closed-form analytical calculations **before** launching any 3D FEA so you have an independent sanity-check baseline.

### Standard Beam Deflection & Bending Stress Formulas

| Load Case (Length `L`, Section Modulus `I/c`, Force `F` or Total UDL `W`) | Max Moment `M_max` | Max Deflection `delta_max` | End / Max Slope `theta_max` |
|---|---|---|---|
| Cantilever, tip load `F` | `F * L` | `F * L^3 / (3 * E * I)` | `F * L^2 / (2 * E * I)` |
| Cantilever, uniform load `W = w*L` | `W * L / 2` | `W * L^3 / (8 * E * I)` | `W * L^2 / (6 * E * I)` |
| Simply supported, center load `F` | `F * L / 4` | `F * L^3 / (48 * E * I)` | `F * L^2 / (16 * E * I)` |
| Fixed-fixed, center load `F` | `F * L / 8` | `F * L^3 / (192 * E * I)` | `0` at ends |
| Fixed-fixed, uniform load `W = w*L` | `W * L / 12` | `W * L^3 / (384 * E * I)` | `0` at ends |

- **Bending & torsion stresses:** Normal bending stress `sigma = M * c / I`; shear stress in rectangular beam `tau_max = 1.5 * V / A`; solid round shaft torsion `tau = T * r / J`, twist `phi = T * L / (G * J)`.
- **Thin-plate scaling:** Plate bending stress scales as `1 / t^2` and deflection scales as `1 / t^3`—increasing wall thickness by 26% halves deflection, and closed-box ribs/webs (`<= 60%` wall thickness on molded plastics) raise `I` dramatically without sink marks.
- **Column buckling:** Compute slenderness ratio `S_r = L / k_g` (`k_g = sqrt(I / A)`) against critical transition `(S_r)_D = sqrt(2 * pi^2 * C * E / S_y)` (end-fixity `C = 0.25` fixed-free, `1.0` pinned-pinned, `2.0` fixed-pinned, `4.0` fixed-fixed). Use Euler `P_cr = C * pi^2 * E * I / L^2` for long columns (`S_r > (S_r)_D`) and Johnson parabolic `P_cr = A * [S_y - (S_y / (2*pi))^2 * (S_r^2 / (C*E))]` for intermediate columns.
- **Stress concentration & failure theory:** Multiply nominal stress at fillets, bolt holes, shoulder steps, and boss roots by geometric factor `K_t` (typically `1.5–3.0`; sharp re-entrant corners spike `K_t > 4`—always add generous fillet radii `r/d >= 0.1–0.2`). Evaluate static safety via **von Mises distortion energy** (`sigma' = sqrt(sigma_1^2 - sigma_1*sigma_2 + sigma_2^2) <= S_y / SF`) for ductile isotropic metals, and **maximum principal stress / Mohr-Coulomb** for brittle materials and anisotropic 3D-printed Z-layer tension.

---

## Section 3. Load Cases, Shock Factors & Fatigue Life (Marin / Goodman)

### Mandatory Multi-Regime Load-Case Matrix

| Load Regime | Typical Acceleration / Condition | Primary Gate | Target Safety Factor (SF) |
|---|---|---|---|
| **1G static alignment / gravity** | Dead weight + operating actuation loads | Deflection & tilt within functional alignment window (e.g., `<= 10 um` for precision optics) | `SF >= 2.0` (metal) / `>= 3.0` (polymer) |
| **3G–5G handling & transport shock** | Normal carrying, vehicle transport, fixture docking | Zero yielding, zero bolted-joint slip, zero insert pull-out | `SF >= 2.0` (metal) / `>= 3.0` (anisotropic Z-layer) |
| **10G–50G drop / impact shock** | Cased drop (10–20G) or uncased hard drop (30–50G+) | Structural survival without fracture or fastener tear-out (include dynamic amplification factor `DAF <= 2` when pulse nears `1 / (2*f_n)`) | `SF >= 1.5–2.0` (metal) / `>= 3.0` (3D-printed Z-layer) |
| **Cyclic operational fatigue** | Repeated actuation, thermal-expansion cycles, vibration | Modified Goodman + Langer first-cycle yield check | `n_f >= 1.5–2.0` |

### High-Cycle Fatigue Sizing (Marin Factors & Modified Goodman)
1. **Endurance limit estimate:** For wrought steels (`S_ut <= 1400 MPa`), `S_e' ~= 0.5 * S_ut` (capped at `700 MPa`). Aluminum alloys have no true horizontal knee; use published `5e8`-cycle fatigue strength.
2. **Marin modifying factors:** `S_e = k_a * k_b * k_c * k_d * k_e * S_e'`, accounting for surface finish (`k_a`: ground ~0.9, machined ~0.75–0.85, as-forged/printed much lower), section size (`k_b`), loading mode (`k_c = 1.0` bending, `0.85` axial, `0.59` torsion), operating temperature (`k_d`), and reliability (`k_e = 1.0` at 50%, `0.897` at 90%, `0.814` at 99%, `0.753` at 99.9%).
3. **Notch fatigue factor:** `K_f = 1 + q * (K_t - 1)` where notch sensitivity `q in [0, 1]` rises with material strength and fillet radius (apply `K_f` to alternating stress `sigma_a`).
4. **Combined fluctuating stress check:** Verify **Modified Goodman** `(sigma_a / S_e) + (sigma_m / S_ut) <= 1 / n_f` (for tensile mean stress `sigma_m >= 0`) AND **Langer first-cycle yield** `(sigma_a + sigma_m) <= S_y / n_y`.

---

## Section 4. Bolted Joints, Preload & Heat-Set Insert Pull-Out

### Metal Bolted-Joint Preload & Separation Checks
- **Preload target:** Size initial bolt preload `F_i = 0.75 * F_p` (reusable joint) or `0.90 * F_p` (permanent joint), where proof load `F_p = A_t * S_p` (Class 8.8 `S_p = 600 MPa`, Class 10.9 `830 MPa`, Class 12.9 `970 MPa`, A2-70 stainless `~450 MPa`).
- **Torque-tension estimate:** `T = K * F_i * d` with nut factor `K ~= 0.20` (dry plain steel), `0.15` (lubricated/threadlocker), `0.22–0.30` (stainless without anti-seize—expect `+/-25%` scatter on torque-only tightening).
- **Joint stiffness fraction:** `C = k_b / (k_b + k_m)` (typically `0.15–0.30` for stiff metal flanges; higher when soft gaskets are trapped). External tensile load `P` splits as `P_b = C * P` into the bolt and `P_m = (1 - C) * P` unloading the joint. Verify **joint separation factor** `n_0 = F_i / [P * (1 - C)] >= 1.2–1.5` and bolt proof factor `n_p = (F_p - F_i) / (C * P)`.
- **Minimum thread engagement:** `>= 1.0 * d` steel bolt in steel, `>= 1.5 * d` in cast iron/brass, `>= 1.5–2.0 * d` in 6061 aluminum (or install stainless helical coil inserts for repeated servicing).

### Conservative Heat-Set Brass Insert Pull-Out Table (Polymer Enclosures)

Always orient load so the mating part clamps **against the flange/boss face** rather than pulling the insert out of its open installation mouth; keep minimum boss wall thickness `>= 1.5–2.0 mm` (or `OD_boss >= 2.0 * OD_insert`) and add `>= 1.0 mm` pilot clearance beneath the insert for displaced polymer flash.

| Thread Size | Typical Standard Insert Length (mm) | Conservative Pull-Out in PETG-CF / ABS (N) | Conservative Pull-Out in PC-GF20 / PA-GF (N) | Minimum Recommended Boss Wall (mm) |
|---|---:|---:|---:|---:|
| **M2** | 3.5–4.0 | 250–300 | 450–550 | 1.4 |
| **M2.5** | 4.0–5.0 | 400–450 | 650–800 | 1.6 |
| **M3** | 4.5–5.7 | 650–700 | 1,000–1,200 | 1.8 |
| **M4** | 6.0–8.1 | 1,000–1,200 | 1,600–2,000 | 2.2 |
| **1/4-20 UNC** | 9.5–12.7 | 1,300–1,400 | 2,200–2,800 | 3.0 |

*Check worst-case shock moment `M_shock` converted into fastener tension `F_pull = M_shock / d_lever` against conservative pull-out with `SF >= 3.0` (or verify empirically via destructive bench pull testing on printed/molded coupons).*

---

## Section 5. Solver-Agnostic 3D Mesh FEA Verification Protocol

Escalate from hand calculations to 3D solid Finite Element Analysis whenever geometry involves compound ribs, eccentric boss moments, thin-wall cutouts, or multi-axis compliance coupling. Any commercial or open-source 3D structural FEA solver supporting quadratic solid elements can execute this protocol:

1. **B-Rep Geometry & Element Selection:**
   - Import exact solid B-Rep geometry (`STEP` or `IGES`; never mesh coarse faceted `STL` meshes unless re-surfaced and validated).
   - Mesh with **2nd-order (10-node quadratic) tetrahedral elements** (or 20-node hexahedra where sweepable). **Never trust 1st-order (4-node linear) tetrahedra in bending**—linear tets suffer severe shear locking and artificially stiffen thin brackets, under-predicting deflection and peak stress.
   - Enforce at least **2 elements across the thinnest load-bearing wall** (`element_size <= wall_thickness / 2`), with local mesh refinement around fillets, holes, and bolt bosses.
2. **Loads, Constraints & Singularity Hygiene:**
   - Never apply concentrated forces to single mesh nodes or zero-area edges, and never rigidly clamp oversized faces that artificially stiffen nearby fillets.
   - Apply fixed/pinned constraints strictly at actual bolt-washer bearing areas or datum pads, and couple off-center payload masses at the true assembly Center of Gravity (CG) via remote-point kinematic/distributing couplings.
   - Treat sharp unfilleted re-entrant corners as artificial stress singularities: either model the real manufactured fillet radius or evaluate linearized membrane + bending stress slightly clear of the non-physical corner node.
3. **Mandatory Verification Gates (Before Calling Any FEA Result Valid):**
   - **Hand-calc sanity check:** Verify order-of-magnitude displacement and nominal stress match Section 2 analytical formulas before trusting contour plots.
   - **Mesh convergence study:** Re-mesh the critical region at `0.5x` element size and confirm peak von Mises stress (away from artificial point singularities) and maximum displacement change by **`<= 5%`**.
   - **Static equilibrium balance:** Confirm total reaction forces and moments balance applied loads within `< 1%`.
   - **Anisotropic check:** For 3D-printed parts, inspect **normal stress component aligned with the print Z-axis (`sigma_zz`)** directly against Z-layer yield (`35 MPa` for PETG-CF) in addition to von Mises stress.

---

## Section 6. Pre-Release Structural Sign-Off Checklist
- [ ] Material properties match actual process & orientation (Z-layer yield for 3D prints, conditioned/creep-derated modulus for polymers).
- [ ] All three mechanical regimes checked: 1G static alignment deflection, 3G–5G handling shock, and 10G+ drop/impact shock (plus Marin/Goodman fatigue for cyclic loads).
- [ ] Bolted-joint preload, separation safety (`n_0 >= 1.2`), thread engagement, and heat-set insert pull-out margins (`SF >= 3.0` in polymers) verified.
- [ ] 3D FEA (when escalated) uses 2nd-order quadratic tetrahedra, `>= 2` elements through wall thickness, realistic washer/CG boundary conditions, `< 1%` reaction balance, and `<= 5%` mesh convergence.
- [ ] Structural report explicitly separates closed-form analytical estimates, converged 3D FEA results, and empirical bench pull-test or load-deflection measurements.

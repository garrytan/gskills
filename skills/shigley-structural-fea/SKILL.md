---
name: shigley-structural-fea
version: 1.0.0
description: "Finite element analysis (FEA), boundary conditions (BCs), buckling, and structural sizing: Euler and Johnson column buckling, BC/contact/2nd-order mesh convergence audit, ductile vs brittle and 3D-printed Z-layer anisotropy, beam and plate deflection, shock safety factors, Marin/Goodman fatigue, bolted-joint preload, and heat-set insert pull-out."
triggers:
  - "finite element analysis boundary conditions"
  - "fea boundary conditions and contact setup"
  - "structural fea check"
  - "euler and johnson column buckling"
  - "beam deflection and bending stress"
  - "ductile vs brittle failure criterion"
  - "anisotropic 3d print z-layer yield"
  - "threaded brass insert pull-out strength"
  - "drop shock safety factor"
  - "marin goodman fatigue calculation"
  - "bolted joint preload and separation"
  - "3d tetrahedral mesh convergence"
  - "fea singularity and rigid clamp audit"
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
failure_modes:
  - id: fea-bc-mesh-audit
    invariant: "Audit FEA boundary conditions, contact, and mesh convergence"
    signals:
      - "finite element"
      - "fea"
      - "boundary conditions"
      - "mesh convergence"
      - "contact"
      - "singularity"
  - id: buckling-deflection
    invariant: "Check Euler/Johnson buckling, bending stress, and deflection"
    signals:
      - "buckling"
      - "deflection"
      - "bending stress"
      - "fatigue"
      - "bolted joint"
      - "safety factor"
  - id: structural-frame-sizing
    invariant: "Size load-bearing struts and joints against yield and buckling"
    signals:
      - "load path"
      - "cantilever"
      - "anisotropic"
      - "tube wall"
      - "strut"
      - "yield stress"
anti_triggers:
  - "buy a *"
  - "amazon review"
  - "under $"
  - "wi-fi mesh"
  - "service mesh"
  - "polygon mesh"
  - "load testing"
  - "finite-state machine"
  - "marketing copy"
  - "product review"
check_profile:
  class: mandatory_check
  label: "FEA and buckling"
  gate_ids:
    - fea.bc_sanity
    - fea.mesh_convergence
---

# Structural Sizing & 3D FEA Standard (Shigley & Roark)

**Source authority:** *Shigley's Mechanical Engineering Design* (Budynas & Nisbett) and *Roark's Formulas for Stress and Strain* (Young, Budynas & Sadegh).

## Composed Skills
- `dfm-bralla` (optional, Sections 2, 3, 5): CNC wall/fillet minimums, polymer boss/insert DFM, and tolerance-cost laws.
- `injection-molding-malloy` (optional, Sections 1, 3, 4): thermoplastic creep modulus, plastic rib ratio (`<= 60%` wall), and insert retention.

## Composability Contract
- **Standalone:** Audit load-bearing brackets, mounts, lugs, arms, and stage carriers for stiffness, shock, fatigue, preload, insert pull-out, and 3D FEA convergence.
- **Composed:** Supplies stress, deflection, fatigue, fastener, and 3D FEA proof beneath `precision-machine-design` and `reliability-dfmea`.

## Section 1. Material Properties, Anisotropy & Thermal Creep Gate
Never apply isotropic filament datasheet strength across FDM/FFF layers, nor short-term modulus to sustained polymer loads.

| Material | `E` (GPa) | `S_y` (MPa) | `S_ut` (MPa) | `nu` | Design Caveat |
|---|---:|---:|---:|---:|---|
| Al 6061-T6 | 68.9 | 276 | 310 | 0.33 | Fatigue at `5e8` cyc (~96 MPa); no flat knee |
| Al 7075-T6 | 71.7 | 503 | 572 | 0.33 | Higher notch sensitivity & SCC; anodize |
| 1018 Steel | 205 | 370 | 440 | 0.29 | Endurance limit `S_e' ~= 0.5*S_ut` |
| 304 / 303 SS | 193 | 215–290 | 505–620 | 0.29 | Lubricate threads against galling |
| Ti-6Al-4V | 114 | 880 | 950 | 0.34 | High `S_y/rho`; lower stiffness than steel |
| PC-GF20 (molded) | 5.5–6.5 | 85–100 | 105–120 | 0.38 | Derate `E` 30–50% for sustained creep |
| PETG-CF (FFF XY/**Z**) | 4.2/2.2 | 55/**35** | 60/38 | 0.36 | Use **`sigma_y,z = 35 MPa`**, `K_t >= 1.6`; HDT ~80 C |
| PA-CF (cond. XY/**Z**) | 5.0/2.4 | 60/**32** | 70/35 | 0.38 | Moisture softens ~40%; print loads in XY |

- **FDM/FFF Creep & Z-Layer Gate:** Evaluate through-layer normal stress against conservative Z-layer tensile yield `sigma_y,z` with **`K_t >= 1.6`** at layer steps/boss roots. Trigger creep derating (or resin upgrade) whenever **`T_op >= HDT - 20 C`**, and never exceed the continuous enclosure ceiling of `HDT - 15 C` (`incropera-thermal-design`).

## Section 2. Analytical Beams, Plates, Buckling & Stress Concentration
Run closed-form checks before 3D FEA as an independent sanity baseline.

| Beam Case (Length `L`, Load `F` or UDL `W`) | `M_max` | `delta_max` | `theta_max` |
|---|---|---|---|
| Cantilever, tip `F` | `F*L` | `F*L^3/(3*E*I)` | `F*L^2/(2*E*I)` |
| Cantilever, UDL `W` | `W*L/2` | `W*L^3/(8*E*I)` | `W*L^2/(6*E*I)` |
| Simply supported, center `F` | `F*L/4` | `F*L^3/(48*E*I)` | `F*L^2/(16*E*I)` |
| Fixed-fixed, center `F` | `F*L/8` | `F*L^3/(192*E*I)` | `F*L^2/(64*E*I)` at `L/4, 3L/4` (`0` at ends) |

- **Stresses & Plates:** `sigma = M*c/I`; rectangular shear `tau_max = 1.5*V/A`; shaft torsion `tau = T*r/J`, `phi = T*L/(G*J)`. Thin-plate stress scales as `1/t^2`, deflection as `1/t^3`; keep molded ribs `<= 60%` wall thickness.
- **Buckling:** Compare `S_r = L/sqrt(I/A)` to `(S_r)_D = sqrt(2*pi^2*C*E/S_y)` (`C = 0.25` fixed-free, `1.0` pinned-pinned, `2.0` fixed-pinned, `4.0` fixed-fixed). Use Euler `P_cr = C*pi^2*E*I/L^2` when `S_r > (S_r)_D`, else Johnson `P_cr = A*[S_y - (S_y/(2*pi))^2 * S_r^2/(C*E)]`.
- **Failure Theory & Notches:** Fillet corners (`r/d >= 0.1–0.2`, avoiding sharp corners `K_t > 4`). Apply **von Mises** (`sigma' <= S_y/SF`) to ductile metals and **max principal stress / Mohr-Coulomb** to brittle ceramics and Z-layer polymer tension.

## Section 3. Load Regimes, Shock Factors & Marin/Goodman Fatigue
1. **1G static alignment:** Deflection/tilt inside alignment window (e.g., `<= 10 um`), `SF >= 2.0` metal / `>= 3.0` polymer.
2. **3G–5G handling shock:** Zero yield, joint slip, or insert pull-out (`SF >= 2.0` metal / `>= 3.0` Z-layer).
3. **10G–50G drop shock:** Survive without fracture/tear-out (unidirectional pulse `DAF <= 2` near `1/(2*f_n)`; use shock-response spectrum (SRS) for reversing pulses where `DAF > 2`; `SF >= 1.5–2.0` metal, `>= 3.0` Z-layer).
4. **Fatigue & Static Yield:** Steel `S_e' ~= 0.5*S_ut` (`<= 700 MPa`); Marin `S_e = k_a*k_b*k_c*k_d*k_e*S_e'` (load `1.0/0.85/0.59`; rel. `0.897`@90%, `0.814`@99%). Apply `K_f = 1 + q*(K_t - 1)` to `sigma_a` and `sigma_m` (`K_fm` on notch yield) in **Modified Goodman** `sigma_a/S_e + sigma_m/S_ut <= 1/n_f` (`sigma_m >= 0`, `n_f >= 1.5–2.0`). For **first-cycle yield** (`K_t` conservative or Shigley `K_f/K_fm` on ductile notch yield), check `sigma_m + sigma_a <= S_yt/n_y` and `|sigma_m - sigma_a| <= S_yc/n_y`.

## Section 4. Bolted Joints, Preload & Heat-Set Insert Pull-Out
- **Preload, Proof & Separation:** Installed `F_i,max <= 0.75*F_p` (reusable) or `0.90*F_p` (permanent; derate nominal `F_i` for `K`/scatter), `F_p = A_t*S_p` (ISO 898-1: 8.8=580 `<= M16` / 600 `> M16`, 10.9=830, 12.9=970 MPa); `T = K*F_i*d` (`K ~= 0.20` dry, `0.15` lubed), `C = k_b/(k_b+k_m)`. Proof at `F_i,max`: `F_i,max + C*P <= F_p` (`n_p = (F_p - F_i,max)/(C*P) >= 1.1–1.2`); separation at retained `F_i,min`: `n_0 = F_i,min/[P*(1-C)] >= 1.2–1.5`; engage `>= 1.0*d` steel, `>= 1.5–2.0*d` Al 6061-T6 (check stripping on softer/other alloys).
- **Conical Head Washer Rule:** **Never place wave or Belleville spring washers under conical countersunk FHCS heads**—conical seats cause bending, preload loss, and unseating. Use flat SHCS/BHCS with spring washers, or threadlocker/locking inserts with FHCS.
- **FDM/FFF Heat-Set Inserts:** Pull against boss flange (never open mouth); surround with **100%-solid modifier cylinder (`OD >= 2.0 * OD_ins`)** and **`>= 0.8 mm` flash pocket**. Check `F_pull = M_shock/d_lever` at `SF >= 3.0`:

| Thread | Length (mm) | PETG-CF or ABS (N) | PC-GF20 or PA-GF (N) | Min Boss Wall (mm) |
|---|---:|---:|---:|---:|
| M2 | 3.5–4.0 | 250–300 | 450–550 | 1.4 |
| M2.5 | 4.0–5.0 | 400–450 | 650–800 | 1.6 |
| M3 | 4.5–5.7 | 650–700 | 1,000–1,200 | 1.8 |
| M4 | 6.4–8.1 | 1,000–1,200 | 1,600–2,000 | 2.2 |
| 1/4-20 UNC | 9.5–12.7 | 1,300–1,400 | 2,200–2,800 | 3.0 |

## Section 5. Solver-Agnostic 3D Finite Element Analysis (FEA)
Escalate to 3D FEA for ribbed, eccentric, or coupled load paths:
1. **Mesh:** Import `STEP`/`IGES`; use **2nd-order (10-node quadratic) tetrahedral elements** (never 1st-order tets—shear locking), **`>= 2` elements across min wall** (`<= wall/2`).
2. **Boundary Conditions (BCs):** Clamp at washer/datum pads; couple remote CG loads via distributing couplings (no point loads/oversized rigid clamps); model fillets or exclude singularities.
3. **Gates:** (a) match Sec 2; (b) **mesh convergence** (`<= 5%` on halved mesh); (c) reaction balance `< 1%`; (d) FDM/FFF: `sigma_zz` vs `sigma_y,z` (`K_t >= 1.6`) and interlayer shear. Optional `ghw >= 0.2.0`: `ghw gate --check fea.bc_sanity|fea.mesh_convergence [--input <path|->] --json` (if absent/older/exit `2`, run (a)–(d) manually).

## Section 6. Pre-Release Structural Sign-Off Checklist
- [ ] Anisotropic properties (`sigma_y,z`, `K_t >= 1.6`, interlayer shear; creep check if `T_op >= HDT - 20 C`, conditioned `E`).
- [ ] 1G alignment, 3G–5G handling, 10G+ drop shock, Marin/Goodman fatigue (`K_f`), and first-cycle yield (`K_t`/`K_fm`) verified.
- [ ] Bolt proof (`F_i,max + C*P <= F_p`) & separation (`F_i,min`); no wave/Belleville washers under FHCS; 100%-solid `OD >= 2.0 * OD_ins` + `>= 0.8 mm` pocket (`SF >= 3.0`).
- [ ] Converged 2nd-order tet 3D FEA (`<= 5%`, `< 1%` eq.) separated from hand calcs and bench pull-test proof.

## Reference Tables
- [Structural FEA, Durability & Thermal Growth](references/structural-fea-durability-and-thermal-growth.md) — CTE bow, kinematic mounts, durability, FEA contact.

## Public Sources
- MIT OCW `2.75` (*Precision Machine Design*, Fall 2001): https://ocw.mit.edu/courses/2-75-precision-machine-design-fall-2001/
- MIT OCW `2.75` Topic 4 (*Errors in Precision Machines*): https://ocw.mit.edu/courses/2-75-precision-machine-design-fall-2001/6587342c5f6ffe66f4da3e4e634891a2_topic4errorsinprecisionmachines.pdf

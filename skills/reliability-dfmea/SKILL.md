---
name: reliability-dfmea
version: 1.0.0
description: "Hardware failure-mode review (DFMEA/PFMEA), fault trees, Weibull B10, and reliability testing: AIAG & VDA 7-step Action Priority (H/M/L), FTA minimal cut sets, reliability block diagrams, physics-of-failure acceleration (Arrhenius, Coffin-Manson, Norris-Landzberg, Peck, Miner), zero-failure qualification sizing, HALT/HASS/ALT screening, and component derating."
triggers:
  - "dfmea action priority"
  - "pfmea failure mode review"
  - "fault tree analysis minimal cut sets"
  - "arrhenius coffin manson acceleration factor"
  - "weibull b10 sample size"
  - "halt hass alt reliability plan"
  - "electronic component derating matrix"
  - "reliability block diagram mtbf"
  - "norris landzberg solder fatigue"
  - "hardware physics of failure life test"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: printed-circuits-coombs
    mode: optional
    sections:
      - "Section 3"
      - "Section 4"
    role: "PCB laminate delamination, CAF, solder finish, and dynamic flex fatigue modes"
  - skill: shigley-structural-fea
    mode: optional
    sections:
      - "Section 2"
      - "Section 3"
      - "Section 4"
    role: "structural safety factors, fatigue endurance limits, and fastener pull-out margins"
  - skill: incropera-thermal-design
    mode: optional
    sections:
      - "Section 1"
      - "Section 4"
      - "Section 5"
    role: "worst-case junction temperatures, heatsink margins, and polymer HDT limits"
  - skill: bms-andrea
    mode: optional
    sections:
      - "Section 1"
      - "Section 3"
    role: "Li-Ion pack fault isolation, cell imbalance, and thermal runaway barriers"
  - skill: dfm-bralla
    mode: optional
    sections:
      - "Section 1"
      - "Section 4"
    role: "assembly poka-yoke, fastener count reduction, and process capability limits"
failure_modes:
  - id: hardware-dfmea-fta
    invariant: "Score DFMEA Action Priority, FTA cut sets, and Weibull B10"
    signals:
      - "dfmea"
      - "pfmea"
      - "fault tree"
      - "weibull"
      - "derating"
      - "physics of failure"
  - id: accelerated-life-test
    invariant: "Compute Arrhenius/Coffin-Manson acceleration and HALT/HASS plan"
    signals:
      - "arrhenius"
      - "coffin-manson"
      - "halt"
      - "hass"
      - "mtbf"
      - "reliability"
anti_triggers:
  - "buy a *"
  - "amazon review"
  - "under $"
  - "sre reliability"
  - "uptime slo"
  - "incident postmortem"
  - "ci reliability"
  - "warranty shopping"
  - "retail review"
  - "marketing copy"
---

# Hardware Reliability, DFMEA & Physics-of-Failure Standard

**Source authority:** AIAG & VDA FMEA Handbook (1st Ed.), IEC 61025 (Fault Tree Analysis), IEC 61649 (Weibull Analysis), JEDEC JEP122 (Failure Mechanisms & Models), and IPC-9701 (Surface Mount Solder Attachment Reliability).

## Composed Skills
- `printed-circuits-coombs` (optional, Sections 3, 4): PCB laminate/finish degradation, CAF failure mechanics, and dynamic flex fatigue rules.
- `shigley-structural-fea` (optional, Sections 2, 3, 4): static shock safety factors, Marin/Goodman mechanical fatigue, and fastener/insert retention margins.
- `incropera-thermal-design` (optional, Sections 1, 4, 5): operating/fault junction temperatures and enclosure polymer ceilings that drive thermal acceleration.
- `bms-andrea` (optional, Sections 1, 3): Li-Ion pack fault trees, protection redundancy, and thermal-runaway prevention.
- `dfm-bralla` (optional, Sections 1, 4): poka-yoke assembly error-proofing and manufacturing variance reduction for PFMEA controls.

## Composability Contract
- **Standalone mode:** Load directly to build a 7-step DFMEA or PFMEA with Action Priority (`H/M/L`), construct top-down Fault Trees (FTA) or Reliability Block Diagrams (RBD), calculate physics-of-failure acceleration factors, size Weibull `B10` and zero-failure qualification tests, structure HALT/HASS/ALT programs, or audit electrical and thermal component derating.
- **Composed mode (with PCB, structural, thermal, BMS, and DFM skills):** Integrates domain-specific stress margins into a unified system risk ledger, ensuring high-severity failure modes are closed by physical design changes before tooling or production release.

---

## Section 1. AIAG & VDA 7-Step DFMEA / PFMEA & Action Priority

Execute DFMEA (design physics) and PFMEA (manufacturing process) in seven linked steps so failure causes trace directly to concrete requirements and verification tests:

1. **Planning & Preparation:** Define system boundaries, mission profile (temperature, humidity, shock, duty cycles, target life), and out-of-scope interfaces.
2. **Structure Analysis:** Build a hierarchical block tree (System -> Subsystem -> Component / Interface) and a boundary/parameter diagram (P-diagram: inputs, noise factors, control factors, error states).
3. **Function Analysis:** Bind every element to measurable functions with quantitative tolerance windows (not vague labels like "works reliably").
4. **Failure Analysis:** Construct strict three-link **Failure Chains**: `Failure Effect (FE)` (system/user impact) <- `Failure Mode (FM)` (how the function fails) <- `Failure Cause (FC)` (root physical mechanism or design flaw—never write a symptom as a cause).
5. **Risk Analysis:** Score **Severity (`S`, 1–10)** on the worst FE, **Occurrence (`O`, 1–10)** against existing *Prevention* controls, and **Detection (`D`, 1–10)** against existing *Detection* controls prior to release/shipment.
6. **Optimization:** Assign **Action Priority (`H / M / L`)**—**never** rank solely by legacy `RPN = S * O * D` multiplication, which dangerously buries safety hazards (e.g., `S=10, O=6, D=1 -> RPN 60` is **High AP**, while a cosmetic nuisance `S=4, O=5, D=5 -> RPN 100` is **Low AP**). Prioritize in strict order: (a) eliminate failure physics by redesign, (b) lower Occurrence via stronger prevention/margin, (c) improve Detection only when redesign is infeasible.
7. **Results Documentation & Closure:** Record revised `S/O/D`, target completion dates, objective verification evidence (test report or converged analysis), and residual risk sign-off.

### Severity, Occurrence & Detection Anchors + Action Priority (AP) Matrix

| Rating | Severity (`S`) — Effect | Occurrence (`O`) — Cause Likelihood | Detection (`D`) — Pre-Release Catch |
|---|---|---|---|
| **9–10** | Safety hazard / regulatory non-compliance (10 = safety; 9 = regulatory) | Extremely high / near-certain (`>= 1 in 20`); unproven new tech | No test or incapable test; cannot detect before field |
| **7–8** | Loss or degradation of primary function (8 = total loss; 7 = degraded) | High (`~1 in 100` to `1 in 50`); recurring historical failure | Late system build test only; low detection confidence |
| **4–6** | Secondary function loss/degradation (5–6) or very objectionable NVH/appearance (4) | Moderate (`~1 in 1,000` to `1 in 400`); known occasional cause | Post-freeze validation testing on prototypes (moderate catch) |
| **2–3** | Moderately or slightly objectionable nuisance / cosmetic defect | Low (`~1 in 100,000` to `1 in 10,000`); strong margin/derating | DFMEA: validated analytical simulation + early bench qualification; PFMEA: automated in-station / end-of-line production inspection or interception only (never prototype bench/simulation) |
| **1** | No discernible effect | Eliminated by physical design impossibility | Failure prevented outright by design/process (poka-yoke / physics) |

*PFMEA Detection rule: the Detection anchors above reflect DFMEA design-verification controls; in PFMEA, Detection (`D`) credits **only production inspection/interception controls** (in-station sensors, SPC/go-no-go gaging, end-of-line screening)—never prototype bench qualification or pre-production simulation.*

| Severity Band | High AP (**Mandatory action or formal justification**) | Medium AP (**Action recommended or justify**) | Low AP (**Optional action / monitor**) |
|---|---|---|---|
| **`S = 9–10`** | `O = 6–10` (all `D`); `O = 4–5` with `D = 2–10`; `O = 2–3` with `D = 7–10` | `O = 4–5` with `D = 1`; `O = 2–3` with `D = 5–6` | `O = 2–3` with `D = 1–4`; `O = 1` (all `D`) |
| **`S = 7–8`** | `O = 8–10` (all `D`); `O = 6–7` with `D = 2–10`; `O = 4–5` with `D = 7–10` | `O = 6–7` with `D = 1`; `O = 4–5` with `D = 1–6`; `O = 2–3` with `D = 5–10` | `O = 2–3` with `D = 1–4`; `O = 1` (all `D`) |
| **`S = 4–6`** | `O = 8–10` with `D = 5–10` | `O = 8–10` with `D = 1–4`; `O = 6–7` with `D = 2–10`; `O = 4–5` with `D = 7–10` | `O = 6–7` with `D = 1`; `O = 4–5` with `D = 1–6`; `O = 1–3` (all `D`) |
| **`S = 2–3`** | *(none)* | `O = 8–10` with `D = 5–10` | `O = 8–10` with `D = 1–4`; `O = 1–7` (all `D`) |
| **`S = 1`** | *(none)* | *(none)* | All `O` and `D` |

---

## Section 2. Fault Tree Analysis (FTA) & Reliability Block Diagrams (RBD)

1. **Top-Down Deductive FTA (IEC 61025):** Start from one undesirable top-level hazard (e.g., thermal runaway, uncommanded actuation, loss of containment) and decompose via Boolean logic gates:
   - **OR gate:** Any single input triggers the hazard. `P_out = 1 - prod(1 - P_i)` holds **only when inputs are statistically independent** (with `~= sum(P_i)` in the rare-event regime); when inputs can be mutually exclusive or dependence is unknown, evaluate the exact joint union probability or use the conservative Boole/union bound `P_out <= sum(P_i)`.
   - **AND gate:** `P_out = prod(P_i)`—valid **only when inputs are truly independent**. Audit every AND gate for **Common-Cause Failures (CCF)**: shared power rail, shared MCU/clock, shared PCB thermal hotspot, shared connector, or same manufacturing lot.
   - **Minimal Cut Sets:** Extract the smallest combinations of basic events that cause the top event. Any **order-1 cut set is a Single-Point Failure (SPF)**—eliminate all SPFs on safety-critical (`S = 9–10`) fault trees.
2. **Reliability Block Diagrams (RBD):**
   - **Series (`n` non-redundant blocks):** `R_sys(t) = prod(R_i(t))` holds **only when block failure events are statistically independent** (giving `lambda_sys = sum(lambda_i)` and `MTBF_sys = 1 / lambda_sys` for constant hazard rates); when dependence is unknown or blocks are negatively correlated, evaluate the joint survival probability or use the conservative union bound `R_sys(t) >= max(0, 1 - sum(1 - R_i(t)))`.
   - **Active parallel redundancy (independent paths only):** `R_sys(t) = 1 - prod(1 - R_i(t))` holds **only when parallel paths are statistically independent**. Never credit redundant modules for shared infrastructure (common power rail, clock, bus, heatsink, or firmware)—factor every shared dependency out as a **series block** (`R_total = R_shared * [1 - prod(1 - R_branch,i)]`) or apply a common-cause beta-factor.
   - **`k`-out-of-`n` identical independent voting blocks:** `R_sys(t) = sum_{i=k}^{n} C(n, i) * R^i * (1 - R)^(n - i)` (also factor out shared voters/rails in series).
   - **Standby redundancy:** Always multiply backup reliability by the **switchover / fault-detection circuit reliability** (`R_switch`); silent dormant failures in standby hardware negate redundancy unless periodically self-tested.
3. **MTBF vs. MTTF vs. `B10` Wear-Out Trap:**
   - **MTBF** (repairable) and **MTTF** (non-repairable) are mean-time metrics (`E[T]`). Under the **exponential (constant-hazard, `beta = 1`)** model `R(t) = exp(-t / MTTF)`, **63.2% (`1 - 1/e`) of units have already failed by `t = MTTF`**! For non-exponential wear-out distributions such as 2-parameter Weibull (`MTTF = eta * Gamma(1 + 1/beta)`), the failure fraction at `t = MTTF` differs (e.g., `54.4%` at `beta = 2`), yet the mean still hides the early tail.
   - **Never quote a 100,000-hour random-failure MTBF to claim a 10-year service life** on wear-out components (cooling fans, aluminum electrolytic capacitors, Li-Ion cells, dynamic flex cables, switches, bearings). Specify **`B10` wear-out life** (time when 10% of population fails) instead.

---

## Section 3. Physics-of-Failure (PoF) Acceleration Models

Always verify temperatures are converted to **Kelvin (`T[K] = T[C] + 273.15`)**, and never push accelerated test stress past a physical phase boundary (solder melting, PCB `T_g`, polymer HDT, electrolyte freezing, or non-representative condensation) that triggers a failure mechanism absent in the field.

| Acceleration Model | Target Failure Mechanism | Governing Formula | Typical Engineering Parameters |
|---|---|---|---|
| **Arrhenius** | Thermal-chemical aging: gate oxide, diffusion, electrolytic dry-out, polymer aging, Li-Ion calendar fade | `AF_T = exp[(E_a / k_B) * (1 / T_use - 1 / T_test)]` (`k_B = 8.617e-5 eV/K`) | `E_a = 0.3–0.5 eV` (corrosion/EM), `0.7 eV` (default IC/general), `0.8–1.0 eV` (dielectric/cap dry-out) |
| **Coffin-Manson (Simple)** | Low-cycle thermomechanical fatigue: solder joints, plated-through-hole vias, wirebonds | `AF_TC = (Delta_T_test / Delta_T_use)^n` | Ductile SnPb `n ~= 1.9`; lead-free SAC305 `n ~= 2.2–2.65`; Cu PTH vias `n ~= 2.5–3.0` |
| **Norris-Landzberg** | Modified solder thermal cycling adding **cycle frequency `f`** and **peak dwell `T_max`** creep | `AF_NL = (Delta_T_t / Delta_T_u)^m * (f_u / f_t)^p * exp[(E_a/k_B)*(1/T_max,u - 1/T_max,t)]` | SnPb: `m=1.9, p=1/3, E_a/k_B=1414 K`; SAC305: `m~=2.3–2.65, p~=0.136, E_a/k_B~=2185 K` |
| **Peck / Hallberg-Peck** | Temperature-humidity corrosion, CAF growth, THB / HAST qualification | `AF_TH = (RH_test / RH_use)^n * exp[(E_a / k_B) * (1 / T_use - 1 / T_test)]` | `n ~= 2.66–3.0`; `E_a ~= 0.79–0.90 eV` (non-condensing regimes only) |
| **Palmgren-Miner Rule** | Cumulative multi-level vibration, shock, or mixed thermal-cycle fatigue damage | `D = sum(n_i / N_i)` | Failure predicted at `D = 1.0`; enforce **conservative design ceiling `D <= 0.7`** |
| **Inverse Power Law** | Voltage dielectric stress (MLCCs, insulation) or mechanical bearing load fatigue | `AF_V = (V_test / V_use)^beta` | MLCC dielectric `beta ~= 2.5–3.0`; ball bearing `L_10 ~ (C/F)^3`, roller `(C/F)^3.33` |

- **Thermal cycling dwell warning:** In Norris-Landzberg solder fatigue, shortening hot/cold dwells too aggressively (`f_test` too high) prevents creep relaxation inside SAC305 solder, artificially inflating apparent test life relative to slow field daily cycles—hold `>= 10–15 min` soak at peak extremes.

---

## Section 4. Weibull Life Modeling, `B10` Life & Zero-Failure Sample Sizing

### 2-Parameter Weibull Distribution & Bathtub Diagnostics
- Reliability function: `R(t) = exp(-(t / eta)^beta)`, cumulative failure `F(t) = 1 - R(t)`, where `eta` is characteristic life (63.2% failed) and `beta` is shape slope.
- `B_p` percentile life: `t_p = eta * [-ln(1 - p)]^(1 / beta)` (for **`B10`** at `p = 0.10`: `t_10 = eta * (0.10536)^(1 / beta)`).

| Weibull Slope `beta` | Bathtub Regime | Physical Signature & Required Action |
|---|---|---|
| **`beta < 1.0`** | Infant mortality (decreasing hazard) | Manufacturing defects, solder voids, ESD damage, poor assembly -> fix process & apply HASS/burn-in screening |
| **`beta ~= 1.0`** | Random constant hazard (useful life) | Unrelated external overstress, random cosmic/surge events -> improve margin, TVS/surge protection, redundancy |
| **`beta > 1.0`** | Wear-out (increasing hazard) | Fatigue `beta ~= 2–4`, bearings/solder `1.5–3`, electrolytic cap dry-out `3–6` -> redesign margin or schedule preventive replacement before `B10` |

### Zero-Failure (Success-Run) Qualification Sample Sizing

To demonstrate target mission reliability `R` (e.g., `R = 0.90` for `B10`) at statistical confidence `C` with **`c = 0` failures** across test-to-mission duration ratio `L_test / L_mission` (with assumed wear-out Weibull shape `beta`), assuming **statistically independent test units sampled across independent production lots / failure opportunities** (if a defect can affect an entire lot, testing `N` units from a single lot does not achieve confidence `C`—sample across multiple independent lots or use a lot-aware confidence bound):

`N = ceil( ln(1 - C) / [ ln(R) * (L_test / L_mission)^beta ] )`

| Target Reliability `R` | Confidence `C` | `N` at `1.0x` Life (any `beta`) | `N` at `1.5x` Life (`beta = 2`) | `N` at `2.0x` Life (`beta = 2`) | `N` at `2.0x` Life (`beta = 3`) |
|---:|---:|---:|---:|---:|---:|
| **90% (`B10`)** | 90% | **22** | 10 | 6 | 3 |
| **90% (`B10`)** | 95% | **29** | 13 | 8 | 4 |
| **95% (`B5`)** | 90% | **45** | 20 | 12 | 6 |
| **95% (`B5`)** | 95% | **59** | 26 | 15 | 8 |
| **99% (`B1`)** | 90% | **230** | 102 | 58 | 29 |

*If `c = 1` failure occurs, zero-failure sizing is invalidated: root-cause the failure, fix the design/process, and restart qualification—or switch to chi-squared / binomial multi-failure bounds requiring dramatically larger `N`.*

---

## Section 5. HALT, HASS, ALT & Component Derating Matrices

### Environmental Stress Testing Taxonomy

| Program | Objective & Sample Size | Stress Envelope | What It Proves (and Does NOT Prove) |
|---|---|---|---|
| **HALT** (Highly Accelerated Life Test) | Discover design weak links early on **3–6 prototypes** | Step-stress cold, hot, rapid thermal ramps (`40–60 C/min`), 6-DOF random vibration, and combined cycles past spec until **Operating Limit** and **Destruct Limit** | Rapidly exposes design margins and latent flaws; **NEVER yields an MTBF or quantitative field-life number** |
| **HASS** (Highly Accelerated Stress Screen) | Catch manufacturing defects on **100% production** (or audit HASA) | Truncated combined thermal + vibe strictly **inside** HALT operating/destruct margins | Must pass **Proof-of-Screen (POS)** first (confirming screen catches seeded defects while consuming `< 5–10%` of product wear-out life) |
| **ALT** (Accelerated Life Test) | Quantitatively prove `B10` life / field reliability | Single controlled stress (Arrhenius, Coffin-Manson, Peck) strictly below phase-change cliffs using valid `AF` | Produces defensible Weibull `B10` and statistical confidence bounds |

### Clean-Room Component Derating Matrix

| Component Class | Stress Parameter | Commercial / Industrial Ceiling | High-Reliability Ceiling | Key Failure Cliff |
|---|---|---|---|---|
| **Resistors (chip/film)** | Power / Voltage / Temp | `<= 60%` rated P; `<= 80%` V | `<= 50%` rated P; `<= 75%` V | Hot-spot drift and sulfurization in open air |
| **MLCC Ceramic Capacitors** | DC Voltage | `<= 50%` rated V (Class II) | `<= 50%` rated V | Voltage accelerates dielectric breakdown (`V^3`) and collapses X7R/X5R effective capacitance |
| **Aluminum Electrolytic Caps** | Voltage / Ripple / Temp | `<= 80%` V; `<= 80%` `I_rms`; `T <= T_max - 20 C` | `<= 75%` V; `<= 75%` `I_rms`; `T <= T_max - 25 C` | Electrolyte dry-out: every **10 C drop roughly doubles lifetime** |
| **Tantalum Caps (MnO2 / Polymer)** | DC Voltage | **MnO2 `<= 50%` V**; Polymer `<= 80%` V | **MnO2 `<= 33–50%` V**; Polymer `<= 75%` V | MnO2 solid tantalum ignites violently on surge if under-derated; limit **inrush current** by enforcing **minimum series impedance** (e.g., `>= 1–3 ohm/V` per vendor surge rating) |
| **Power MOSFETs / IGBTs** | `V_DS` / `I_D` / `T_j` | `<= 80%` `V_DS`; `<= 75%` `I_D`; `T_j <= T_j,max - 20 C` | `<= 75%` `V_DS`; `<= 70%` `I_D`; `T_j <= T_j,max - 25 C` | Avalanche spikes, hot-spot SOA Spirito instability, and bond-wire fatigue |
| **Logic / Analog / SoC ICs** | Junction Temp `T_j` | `<= T_j,max - 15 C` | `<= T_j,max - 25 C` | Electromigration, TDDB, and thermal runaway |
| **Connectors & Relays** | Current / Mating Cycles | `<= 75%` rated I; `>= 2x` cycle margin | `<= 70%` rated I; `>= 3x` cycle margin | Contact fretting oxidation and spring relaxation |
| **Mechanical / Structural** | Static SF / Cyclic Fatigue | `SF >= 2.0` metal, `>= 3.0` printed Z-layer | `SF >= 2.5–3.0`; Miner `D <= 0.7` | Brittle fracture, creep, and bolt loosening |

---

## Section 6. Pre-Release Reliability & DFMEA Sign-Off Checklist
- [ ] 7-step DFMEA complete with strict `Effect <- Mode <- Cause` chains; all **High AP** items closed by physical redesign or verified prevention controls (never hidden by raw RPN averages).
- [ ] Top-level safety hazards (`S = 9–10`) backed by Fault Tree Analysis with **zero order-1 Single-Point Failures** and audited against common-cause failures.
- [ ] Wear-out components (fans, electrolytics, Li-Ion packs, dynamic flexes, bearings, solder joints) sized by **`B10` life** via validated PoF models (Arrhenius, Norris-Landzberg, Peck, Miner `D <= 0.7`), never random-failure MTBF.
- [ ] Qualification sample size computed from zero-failure Weibull success-run formula (`N >= 22` for `B10` @ 90% confidence at `1x` mission life, or justified extended-duration `beta`).
- [ ] HALT completed on early prototypes for margin discovery (separate from quantitative ALT), HASS Proof-of-Screen verified if screening production, and full BOM passes component derating matrix.

---
name: precision-machine-design
version: 1.0.0
description: "Mechanism review, structural load paths, precision stages, and error budgets: 4x4 HTM 21-error budgets, Abbe and Bryan offset elimination, thermal loops and diffusivity, Maxwell kinematic couplings vs elastic averaging, linear guideway walking ratios, flexures, rolling/fluid bearings, dynamic actuator-sensor matching, Hertzian contact, Dither Paradox, and 180-degree reversal calibration."
triggers:
  - "mechanism review structural load paths"
  - "precision machine structural loop"
  - "htm error budget"
  - "abbe error calculation"
  - "maxwell kinematic coupling"
  - "parallel flexure sizing"
  - "linear guideway walking ratio"
  - "180 degree reversal calibration"
  - "hertzian contact subsurface shear"
  - "thermal gradient structural loop"
  - "exact constraint vs elastic averaging"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: technical-drawing-giesecke
    mode: optional
    sections:
      - "§4"
      - "§5"
    role: "GD&T datum schemes, ISO fits, and surface texture callouts"
  - skill: shigley-structural-fea
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 5"
    role: "beam deflection, stress concentration, and 3D structural FEA"
  - skill: dfm-bralla
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 5"
    role: "CNC manufacturability, tolerance-cost trade-offs, and precision datums"
failure_modes:
  - id: structural-loop-error
    invariant: "Audit structural load paths, Abbe offsets, and HTM error budget"
    signals:
      - "mechanism"
      - "load path"
      - "structural loop"
      - "abbe"
      - "error budget"
      - "flexure"
  - id: kinematic-coupling
    invariant: "Check kinematic coupling contact stress and walking ratio"
    signals:
      - "kinematic coupling"
      - "guideway"
      - "hertzian"
      - "thermal loop"
      - "exact constraint"
      - "bearing"
anti_triggers:
  - "buy a *"
  - "amazon review"
  - "under $"
  - "slo error budget"
  - "latency budget"
  - "precision/recall"
  - "compiler optimization"
  - "interior furniture"
  - "marketing copy"
  - "software architecture"
---

# Precision Machine Design Standard (Alexander H. Slocum)

**Source authority:** *Precision Machine Design* (Alexander H. Slocum, Prentice Hall, 1992).

## Composed Skills
- `technical-drawing-giesecke` (optional, §4, §5): GD&T datum schemes, ISO 286 fits, and surface-texture callouts for precision parts.
- `shigley-structural-fea` (optional, Sections 1, 2, 5): analytical beam/plate deflection, stress-concentration sizing, and 3D mesh FEA verification.
- `dfm-bralla` (optional, Sections 1, 2, 5): CNC pocket/wall manufacturability, tolerance-cost laws, and single-setup datum strategy.

## Composability Contract
- **Standalone mode:** Load directly when building 4x4 Homogeneous Transformation Matrix (HTM) error budgets, eliminating Abbe or Bryan errors, sizing structural and thermal loops, selecting kinematic couplings or elastic averaging, designing linear guideways, rolling/hydrostatic/aerostatic bearings, flexures, precision actuators, sensors, or 180-degree reversal calibration rigs.
- **Composed mode (with structural, drafting, and DFM workflows):** Owns deterministic error budgeting, exact constraint geometry, thermal-gradient management, bearing preload architecture, dynamic actuator-sensor matching, and calibration separation; delegates general stress/FEA verification to `shigley-structural-fea`, formal print GD&T to `technical-drawing-giesecke`, and machining economics to `dfm-bralla`.

---

## Section 1. Error Budgets, HTMs & Abbe Compliance
1. **Determinism Before Accuracy:** Treat every micron of machine error as having an identifiable physical cause. Achieve **repeatability** before chasing absolute accuracy: repeatable systematic errors can be shimmed or software-mapped, whereas random errors require real-time closed-loop control. Specify metrology and servo feedback resolution at least **10x finer** than target mechanical resolution.
2. **21-Error Cartesian HTM Model:** Chain every mechanical link from the base reference datum to the functional tool or optical point as a sequential product of 4x4 Homogeneous Transformation Matrices. A 3-axis Cartesian machine carries 21 geometric errors (3 translations and 3 rotations per axis, plus 3 inter-axis squareness errors). Compute sensitivity gains by perturbing translational errors with a small length step (e.g., `~0.1%` of axis travel) and rotational errors with an independent small angular step in radians (e.g., `1e-5` to `1e-4 rad`, never a length value), verifying convergence by halving each step. Use small-angle linearized error matrices only when the omitted cosine error `L * (1 - cos(theta)) ~= L * theta^2 / 2` and second-order cross-terms stay well below the error allocation (e.g., at `0.5 deg` over `100 mm`, `L*theta^2/2 = 3.81 um`, already exceeding submicron budgets); otherwise use exact trigonometric rotation matrices.
3. **Abbe & Bryan Principles:** Place every measurement scale and drive line collinear with the functional line of action. Any perpendicular offset `L_Abbe` multiplies angular pitch, yaw, or roll error `eps_theta` into linear error `delta_Abbe = L_Abbe * sin(eps_theta) ~= L_Abbe * eps_theta`. By the Bryan principle, straightness reference datums must also pass through the functional point.
4. **Cantilever Slope-Matching Rule (33% Abbe Trap):** When lumping a cantilevered bracket or stage arm as a rigid bar on a rotational spring for Abbe tilt estimates under tip force `F` (root moment `M = F*L`), match **endpoint slope** (`theta = F*L^2 / (2*E*I)`) with rotational spring stiffness `K_theta = M / theta = 2*E*I / L` (`N*m/rad`, giving equivalent tip-force stiffness `2*E*I / L^3`), never tip deflection (`3*E*I / L^3`). Matching tip deflection understates angular tilt and every downstream Abbe error by **33.3%**.
5. **Deterministic, Hysteresis & Random Error Combination:** Track three sub-budgets separately: signed **systematic** errors (repeatable, `E_sys = sum(e_sys)`), unsigned **hysteresis** errors (`E_hyst = sum(|e_hyst|)`), and independent 1-sigma **random** errors (convert uniform peak-to-valley catalog specs via `e_rand = e_PV / sqrt(12) ~= e_PV / 3.464`, or `+/-2 sigma` Gaussian P-V via `e_PV / 4`). Propagate **both interval endpoints** `[E_sys - E_unc, E_sys + E_unc]` with magnitude `|E_sys| + E_unc`, where conservative `4-sigma` uncertainty is `E_unc,cons = E_hyst + 4*sum(e_rand)` and RSS `4-sigma` uncertainty is `E_unc,RSS = E_hyst + 4*sqrt(sum(e_rand^2))` (midpoint for nominal sizing). Treat `+/-4 sigma` Gaussian intervals as **probabilistic coverage** (~63 ppm tail per contributor), **not** hard physical bounds—enforce true physical upper/lower bounds (or explicit tail-risk ppm) for hard travel stops, clearances, and apertures. Never place correlated thermal soak or bimetallic warp into the RSS term.
6. **Series Loop Compliance & Constant Stiffness:** Sum structural loop compliances in series (`1/K_tot = sum(1/K_i)`) and upgrade the single softest element first (typically bearings or bolted joints). On extending finishing axes (quills, grinding spindles), design for **constant stiffness** across the travel rather than peak retracted stiffness to avoid position-dependent taper.

## Section 2. Structural Loops, Thermal Gradients & Materials
1. **Short, Closed, Symmetric Loops:** Keep the load path between workpiece/reference and tool/sensor as short, symmetric, and closed-section (box or tube, never an open C-frame) as packaging permits. Place high-torque clamps and mounts at least **3 to 5 characteristic wall thicknesses** away from precision datums (Saint-Venant decay).
2. **Conductivity & Diffusivity Beat Low CTE Under Heat Flux:** Under uniform ambient temperature soak (`delta_L = alpha * L * delta_T`), low-CTE materials (Invar, Zerodur, SiC) dominate. Under localized internal heat flux `q"`, thermal gradients bend beams with curvature `kappa = (alpha / K) * q"` and tilt `theta = alpha * delta_T_grad * L / h`. High thermal diffusivity `D_th = K / (rho * C_p)` equilibrates gradients rapidly: normalized thermal gradient bending scales from hollow steel `1.80` and granite `1.00` down to alumina `0.60`, hollow aluminum `0.25`, and solid aluminum `< 0.10`. Pair high-diffusivity aluminum frames with low-CTE metrology scales pinned at **one end only** on compliant low-shear adhesive tape.
3. **Spindle Cooling & Dimensional Stability:** Never cool only the outer housing of a high-speed preloaded rolling-element spindle: contracting the outer race while friction expands the inner race causes preload runaway and spindle seizure. Cool the inner race directly via temperature-controlled oil mist or shaft coolant. Keep static working stress below **10–20% of yield** for long-term micro-creep stability, and apply mold release when grouting heavy machine bases so floor expansion does not warp the bed.
4. **Engineered Damping Beats Bulk Material Swaps:** Intrinsic metal damping is tiny (`zeta ~ 2e-4 to 2e-3`, resonant amplification `A_r = 1 / (2*zeta) ~ 250 to 2500`). Switching from aluminum to cast iron barely moves resonance; instead add constrained-layer viscoelastic shear dampers, joint micro-slip damping, tuned mass dampers, or granular/sand damping (which raises `zeta` to `0.04–0.10`, dropping `A_r` to `5–12.5` and cutting 5% settling time `t_s ~= 3 / (zeta * omega_n)` by an order of magnitude).
5. **Precision Bolted Joints:** Keep cantilevered bedded length `>= 1.5x` overhang, flange thickness `1–2 * D_B`, recessed thread start `0.25 * D_B` below the mating face (prevents raised crater burrs from lifting the joint), usable thread engagement `<= 2 * D_B`, maximum tapped hardness `<= RC 30`, and static bolt stress `< 10–25%` of yield. Machine **3-point relief pads** under precision flanges and tighten inside-out while vibration-annealing so bolt preload does not bow the mating datum.

## Section 3. Kinematic Couplings, Guideways, Bearings & Flexures
1. **Exact Constraint vs. Elastic Averaging:** Support precision subassemblies on **3 points** for footprints `<= 4 m^2` to eliminate forced geometric congruence (a 1 um coplanarity error on a 4-point mount can warp an optic 10x more than gravity sag). Above `4 m^2`, use multipoint supports spaced 500–1000 mm, or use deliberate **elastic averaging** across `N` compliant contacts (error averages down as `~1/sqrt(N)`, stiffness scales with `N`).
2. **Maxwell 3-Groove Kinematic Couplings:** Constrain 6 DOF with 3 balls in 3 radial V-grooves spaced 120 degrees apart (45-degree contact angle for balanced axial/radial stiffness, groove bisectors intersecting at centroid). Pair **silicon nitride (Si3N4) balls** with hardened steel grooves (`Ra <= 0.3 um`) and **light grease**: lubricated Si3N4-on-steel avoids fretting corrosion and settles in 10–20 s to `~0.30 um` (3-sigma) after ~50 wear-in cycles, whereas solvent-cleaned dry contacts lock tangential friction and creep for hours to `~1.40 um`, and dry steel-on-steel frets to `~10 um` within hundreds of cycles.
3. **Linear Guideway Aspect Ratio (Anti-Walking):** Maintain carriage bearing spacing ratio `L / W >= 2:1` ideal (`1.6:1` golden rectangle acceptable, `1:1` hard floor) relative to the drive axis, or use synchronized dual drives. An off-axis drive offset `d` with friction `mu` binds outright whenever `L <= 2 * mu * d`. Place the drive force through the center of friction and stiffness.
4. **Rolling-Element Bearings & Fit Sensitivity:** Size preload so operating load swings stay `<= 10%` of preload stress without thermal runaway. Fatigue life scales steeply with load: ball bearings `L_10 ~ (C/F)^3`, roller bearings default to ISO 281 `L_10 ~ (C/F)^(10/3)` (use `p = 4` only when a manufacturer specifies a matched `p=4` rating model). A mere **10 um loose spindle cone fit** destroys roughly **48% of radial stiffness**—control rotary datum fits tightly. Hybrid Si3N4 rolling elements cut heat 30–50% and raise DN speed limits ~3x. Avoid recirculating ball guides on nanometer stages (entry/exit ball recirculation creates submicron orthogonal vibration); use crossed-roller, flexure, or fluid-film bearings instead.
5. **Flexural Bearings:** For strokes `<= +/-1 to 2 mm`, parallel-blade and notch flexures deliver zero friction, zero backlash, and infinite resolution. For a symmetric 2-blade parallel flexure (`L, b, t, E`): `K_x = 2*E*b*t^3 / L^3`, `sigma_max = 3*E*t*delta_x / L^2`, and parasitic arc shortening `delta_y ~= 3*delta_x^2 / (5*L)`. Use folded/compound parallel flexures to cancel parasitic axial drop, treat `<= 20–30%` of yield as an initial screening bound only—verify actual alternating and mean stresses (Marin/Goodman) against the alloy's S-N curve at target cycles `N_req` (aluminum alloys such as 6061-T6 have no flat endurance knee)—and isolate asymmetric heat sources away from thin flexure blades.
6. **Hydrostatic & Aerostatic Bearings:** Laminar hydrostatic flow scales as the cube of gap `Q ~ delta_P * h^3 / mu`: verify keeper-rail stiffness under pocket pressure (a 2x gap growth causes an 8x flow and pumping-heat surge) or adopt self-compensating opposed-gap pads. In aerostatic (air) bearings, keep pocket volume `< 1/20` (5%) of land clearance volume—or use inherently compensated orifices or porous graphite pads—to prevent self-excited **pneumatic hammer**.

## Section 4. Actuators, Sensors, Hertzian Contact & Metrology
1. **Sensor Bandwidth & Moving-Axis Averaging:** Never operate precision measurement or feedback sensors near their `-3 dB` cutoff (`-3 dB` equals a **29.3% (~30%) amplitude error**). For **1% amplitude accuracy**, stay below the **`-0.087 dB`** frequency (`f <= 0.142 * f_-3dB` for first-order roll-off). Improving resolution by `N` via averaging on a moving axis requires **`N^3` faster sampling** (`N^2` for noise reduction times `N` for motion window). Mount accelerometers and gyros rigidly—never on soft elastomer foam.
2. **Dynamic Matching & Servo Tick Budget:** Size structural stiffness `K`, sample rate `f_servo = 1 / tau_servo`, and DAC bit depth `N` together: mechanical period `tau_mech = 2*pi*sqrt(M/K)`; sample at `f_servo >= 10–20 * f_bw` (well above closed-loop bandwidth and relevant modes, with anti-aliasing filter and phase-margin verification including ZOH/compute latency). Compute physical DAC LSB force step from **full command span** `F_span = F_max - F_min` (`2*F_max` for symmetric bipolar stages): `delta_F_LSB = F_span / 2^N` (static displacement `delta_F_LSB / K <= delta_K`, per-tick drift `delta_M = 0.5 * (delta_F_LSB / M) * tau_servo^2`), kept separate from verified bandwidth-limited dither averaging. Match rotary transmissions with `n_opt = sqrt(J_load / J_motor)`, dynamic margins `P_motor >= 2 * P_load` and `PR_motor = T^2 / J_motor >= 4 * PR_load`, **and** always verify duty-cycle/holding RMS torque `T_rms <= T_cont(omega, T_amb)` against the motor thermal curve (stationary holding delivers 0 W mechanical power while dissipating `I^2*R`).
3. **Actuators, Leadscrews & Couplings:** Under heavy axial loads, rotary motor + leadscrew delivers higher reflected stiffness `(2*pi/lead)^2` and lower heat at the stage than direct linear motors; engage an **integer number of thread turns** in the nut to minimize orthogonal noise moments, fully constrain the linear rail, and **simply support** the screw (never over-constrain both). Ironless NdFeB voice coils eliminate cogging and slash `I^2*R` coil heating on compact stages. Treat commercial high-stroke piezo stacks (`d > 50 pC/N`, `K > 100`) as hysteretic ferroelectrics (10–15% hysteresis): always close a position loop and preload strictly in compression. Position flexible shaft couplings at the rotor center of percussion `L = I_cr / (M * l)` to isolate radial vibration without sacrificing torsional stiffness; jet-pipe hydraulic servovalves resist pilot-stage plugging better than nozzle-flapper designs, but **never** replace an independently verified load-holding mechanism (pilot check/counterbalance valve or fail-safe brake) on suspended or safety-critical axes; pair motor-side velocity feedback with load-side position feedback (dual-sensor PIDPID) across compliant transmissions.
4. **Decoupled Metrology Frames & Dual Read Heads:** Mount precision scales and interferometers on a kinematically supported, zero-load metrology frame isolated from structural clamping loads. Averaging two 180-degree optical read heads cancels code-disk eccentricity on a direct-mount shaft, but **never** cancels eccentricity `e` across an upstream flexible shaft coupling (`eps_theta ~= (e / r_c) * sin(theta)`).
5. **Hertzian Contact, Dither Paradox & 180-Degree Reversal:** For a sphere of radius `R` loaded by `F` onto a flat with equivalent modulus `E_e = [(1 - nu_1^2)/E_1 + (1 - nu_2^2)/E_2]^(-1)`: contact radius `a = (3*F*R / (4*E_e))^(1/3)`, peak pressure `q_max = 3*F / (2*pi*a^2)`, and maximum shear for `nu = 0.3` occurs **below the surface** at `tau_max ~= 0.310 * q_max`, depth `z ~= 0.481 * a` (point contact) or `tau_max ~= 0.300 * q_max`, `z ~= 0.786 * b` (line contact). Harden bearing surfaces to at least `2–3x z` to prevent eggshell spalling. Under the **Dither Paradox**, averaging `N` digitized samples yields `1/sqrt(N)` gain only when random noise `sigma_noise >= 0.5–1.0 LSB`; over-cleaning noise below 1 LSB stalls quantization gain. Choose **coprime** rotary scanner-facet and motor-pole counts to prevent reboot phase-lock shifts. Build calibration rigs **5–10x more accurate** than target tolerance, run stationary cap tests (disabling integral servo hold on friction axes to avoid limit cycling), and apply **180-degree reversal** to separate machine and artifact errors: for **straightedges**, flip the straightedge 180 deg and reverse indicator sign (`E_mach = (M_1 + M_2)/2`, `E_art = (M_1 - M_2)/2`); for **Donaldson spindle/ball reversal**, rotate the master ball 180 deg relative to the spindle **and** relocate the probe 180 deg around the axis with aligned radial sign at identical spindle angle `theta` (flipping the ball alone fails to cancel even-harmonic/2-lobed roundness).

## Section 5. Pre-Freeze Precision Design Audit Checklist
- [ ] 4x4 HTM error budget built with slope-matched cantilevers (`K_theta = 2*E*I / L`), explicit Abbe lever arms, small-angle `L*theta^2/2` bound checked, and interval-propagated systematic/hysteresis/random sub-budgets.
- [ ] Thermal gradient analysis checked (high-diffusivity loop or symmetric isolation, single-end-pinned scales, direct inner-race spindle cooling, zero asymmetric heat near flexures).
- [ ] Exact 3-point constraint (`<= 4 m^2`, greased Si3N4 kinematic couplings) or deliberate elastic averaging verified with zero accidental 4-point overconstraint.
- [ ] Spindle fits interference-controlled (zero 10 um loose cone fits), linear guideway ratio `>= 1.6:1` (target `2:1`), and non-contact bearing `h^3` / `V_pocket < V_land/20` stability verified.
- [ ] Sensor bandwidth kept below `-0.087 dB` for 1% error, resolution `>= 10x` target, dither `>= 0.5–1.0 LSB`, rigid mounts, and 5–10x 180-degree reversal calibration path defined.

## Reference Tables
- [Error Budgets & HTM Reference](references/error-budgets-and-htm.md) — 4x4 HTM matrices, 21-error breakdown, Abbe/slope-matching tables, error combination laws, and thermal gradient equations.
- [Structural Loops & Materials Reference](references/structural-loops-and-materials.md) — Precision material property matrix (`E/rho`, `K`, `D_th`, `alpha`, gradient bend), structural damping benchmarks, bolted-joint sizing, and vibration isolation.
- [Bearings, Flexures & Kinematic Mounts Reference](references/bearings-flexures-and-kinematic-mounts.md) — Exact constraint vs. elastic averaging matrix, Maxwell coupling material/lube data, linear guide anti-bind, rolling preload, flexure equations, and fluid-film limits.
- [Actuators, Sensors & Metrology Reference](references/actuators-sensors-and-metrology.md) — Sensor bandwidth/averaging tables, servo dynamic matching equations, actuator selection matrix, Hertzian subsurface shear, Dither Paradox, and 180-degree reversal calibration.

# Structural FEA, Durability Margins & Thermal Growth Reference

Clean-room lookup tables for CTE thermal expansion, bimetallic/polymer-to-alloy mismatch stress, kinematic vs. overconstrained thermal mounting, durability margin gates, and 3D FEA mesh/contact verification.

## 1. Linear CTE Thermal Growth (`Delta_L = alpha * L * Delta_T`)

Unconstrained linear expansion scales with material CTE `alpha`, span `L`, and temperature excursion `Delta_T`. Fully constraining uniaxial growth develops elastic thermal stress `sigma_th = E * alpha * Delta_T`.

| Material | CTE `alpha` (`ppm/C`) | Modulus `E` (GPa) | `Delta_L` per `100 mm` (`40 C`) | Constrained `sigma_th` (`40 C`) | Thermal Design Caveat |
|---|---:|---:|---:|---:|---|
| Fused Silica (`SiO2`) | `0.55` | 73 | `2.2 um` | 1.6 MPa | Ultra-low CTE optics; isolate from metal clamps |
| Invar 36 | `1.2–1.6` | 141 | `5–6 um` | 7–9 MPa | Metering frames; heavy and costly |
| Ti-6Al-4V | `8.6` | 114 | `34.4 um` | 39 MPa | Close match to glass/ceramics; low `k` |
| 1018 Steel | `11.5–12.0` | 205 | `46–48 um` | 94–98 MPa | Half the CTE of aluminum—check steel-on-Al bolts |
| 304 Stainless | `17.0–17.3` | 193 | `68–69 um` | 131–134 MPa | Higher CTE than carbon steel; low thermal conductivity |
| Al 6061-T6 / 7075-T6 | `23.4–23.6` | 69–72 | `94 um` | 65–68 MPa | High diffusivity `D_th`; 2x CTE of steel rails |
| FR-4 PCB (XY / Z) | `14–17 / 50–70` | 18–24 | `56–68 um` (XY) | 10–16 MPa | Z-axis CTE jumps sharply above `T_g` |
| PC-GF20 (molded) | `25–35` | 5.5–6.5 | `100–140 um` | 6–9 MPa | Fiber orientation creates flow vs. cross-flow CTE delta |
| PETG-CF (FFF XY / Z) | `30–50 / 60–80` | 4.2 / 2.2 | `120–200 um` (XY) | 5–8 MPa (XY) | Cross-layer Z growth is ~2x XY; creep near `HDT - 20 C` |
| ABS (unfilled) | `75–95` | 2.0–2.4 | `300–380 um` | 6–9 MPa | 3–4x Al CTE; rigid pinning warps housings and cracks bosses |

## 2. Bimetallic & Polymer-to-Alloy Differential Expansion Stress

| Mechanism | Governing Formula | Failure Mode & Mitigation |
|---|---|---|
| **Free differential stroke** | `Delta_L_diff = (alpha_2 - alpha_1) * L * Delta_T` | Bolt-hole interference, optical decenter, and guide binding |
| **Restrained parallel bars** | `sigma_1 = (alpha_2 - alpha_1) * Delta_T / [1/E_1 + A_1/(A_2 * E_2)]`, `sigma_2 = -(A_1/A_2) * sigma_1` | Compliant polymer (`E_2*A_2 << E_1*A_1`) takes `sigma_2 ~= -E_2 * (alpha_2 - alpha_1) * Delta_T` (compressive on heating when `alpha_2 > alpha_1`, tensile on cooling) |
| **Bimetallic bow (Timoshenko)** | `kappa = 6*(alpha_2 - alpha_1)*Delta_T*(1+m)^2 / [h*(3*(1+m)^2 + (1+m*n)*(m^2 + 1/(m*n)))]` (`m = t_1/t_2`, `n = E_1/E_2`, `h = t_1+t_2`) | Mid-span bow `delta ~= kappa * L^2 / 8` tilts lenses/sensors; avoid asymmetric bonded metal-polymer laminates |
| **Bolt thermal preload shift** | `Delta_F_i = (alpha_m - alpha_b) * Delta_T * L_grip / (1/k_b + 1/k_m)` | Evaluate `F_i(T)` at **both** hot and cold endpoints: if `alpha_m > alpha_b` (steel bolt in Al/polymer), cold lowers `F_i,min` and hot raises `F_i,max`; if `alpha_b > alpha_m` (steel bolt in Invar/ceramic), signs reverse (hot lowers `F_i,min`, cold raises `F_i,max`) |

## 3. Kinematic vs. Overconstrained Thermal Mounting

| Mounting Topology | Thermal DOF Behavior | Operational Guidance |
|---|---|---|
| **Datum pin + radial slots** | Pins thermal center; slots align radially | Clearance `>= abs(Delta_L_diff) + tol_stack + 0.1 mm` **plus** sliding shoulder bushing / low-friction clamp so joint can slip |
| **3-point Maxwell kinematic** | 6 deterministic contacts aimed at thermal center | Zero thermal stress; repeatable alignment center across `Delta_T` |
| **3 radial blade flexures** | Radially compliant; stiff axially/rotationally | Ideal for optical mounts and dissimilar-CTE stages |
| **Elastomer / Belleville stack** | Absorbs differential Z-thickness growth | Prevents PCB/polymer boss crush under hot soak |
| **Rigid 4-bolt clamp (avoid)** | Overconstrained across dissimilar CTEs | Traps growth -> housing bow, guideway bind, cracked bosses |

## 4. Structural Durability Margin & Failure Gates

| Regime / Mechanism | Governing Check | Minimum Margin Gate |
|---|---|---|
| **1G static alignment** | Beam/plate hand calc + FEA displacement/tilt | `SF >= 2.0` metal, `>= 3.0` polymer; within spec |
| **3G–5G handling shock** | Static-equivalent yield, slip, insert pull-out | `SF >= 2.0` metal, `>= 3.0` Z-layer; zero slip |
| **10G–50G drop shock** | Single unidirectional pulse `DAF <= 2`; reversing or repeated/rebound pulses require SRS/time-history (`DAF > 2`) | `SF >= 1.5–2.0` metal, `>= 3.0` Z-layer; zero tear-out |
| **High-cycle fatigue** | Marin `S_e`, **`K_f = 1 + q*(K_t - 1)`** on `sigma_a, sigma_m` (`K_fm` on notch yield); Goodman `sigma_a/S_e + sigma_m/S_ut <= 1/n_f` | `n_f >= 1.5–2.0` (`sigma_m >= 0`); Al at `5e8` cycles |
| **First-cycle notch yield** | Geometric **`K_t`** (or resolved local stress, never `K_f`): `sigma_m + sigma_a <= S_yt/n_y`, `abs(sigma_m - sigma_a) <= S_yc/n_y` | `n_y >= 1.5–2.0` ductile; max principal / Mohr-Coulomb brittle |
| **Polymer creep & HDT** | Derate sustained `E` by `30–50%`; check creep at `T_op >= HDT - 20 C` | Continuous ceiling `T_op <= HDT - 15 C` |
| **Bolts & inserts** | Proof at `F_i,max` (`F_i,max + C*P <= F_p`); separation at `F_i,min` (`n_0 = F_i,min/[P*(1-C)]`); `F_pull = M_shock/d_lever` | `n_p >= 1.1–1.2`, `n_0 >= 1.2–1.5`; insert `SF >= 3.0` (100%-solid `OD >= 2.0*OD_ins`, `>= 0.8 mm` pocket); no wave/Belleville washers under FHCS |

## 5. 3D FEA Mesh, Contact & Verification Gates

| Gate | Requirement | Common Failure Mode |
|---|---|---|
| **Element order & density** | **2nd-order (10-node quadratic) tets**; `>= 2` elements across min wall (`h_e <= t_min/2`) | 1st-order tets shear-lock in bending, understating stress/deflection |
| **BCs & remote loads** | Constrain washer/datum pads only; couple remote CG via kinematic/distributing links | Point-node loads or rigid full-face clamps distort stiffness |
| **Contact & thermal load** | Frictional contact (`mu`) + bolt preload + thermal strain step on dissimilar CTEs | Bonded-only models hide flange gapping, slip, and thermal bind |
| **Convergence & balance** | Halved local mesh shifts peak stress/disp **`<= 5%`**; reaction imbalance **`< 1%`** | Single coarse mesh or singularity treated as converged |
| **Singularities & FDM** | Model real fillets or exclude sharp corners; check `sigma_zz` (`K_t >= 1.6`) **and** `sqrt(tau_xz^2 + tau_yz^2)` | Infinite corner stress or omitted interlayer shear |

### Worked Check (Polymer-to-Aluminum Thermal Mounting)
- A `120 mm` PETG-CF housing (`alpha ~= 40 ppm/C`, `E_xy = 4.2 GPa` in-plane XY; or `60 ppm/C`, `E_z = 2.2 GPa` if side-printed with Z along the span) on Al 6061 (`alpha = 23.6 ppm/C`) across `Delta_T = +40 C` expands `0.079 mm` XY (`0.175 mm` Z-span); rigid restraint induces compressive `-2.8 MPa` XY (`-3.2 MPa` Z-span).
- Pinning one datum hole and slotting opposite holes (`>= 0.25–0.30 mm` radial clearance) avoids shank binding, but does **not** overcome static clamp friction (`mu * F_i`): pair slots with a sliding shoulder bushing / PTFE-Belleville stack (or verified breakaway force `< F_thermal`) or radial flexures to relieve stress and bow.

## Public Sources
- MIT OpenCourseWare `2.75` (*Precision Machine Design*, Fall 2001): https://ocw.mit.edu/courses/2-75-precision-machine-design-fall-2001/
- MIT OpenCourseWare `2.75` Topic 4 (*Understanding and Modeling Errors in Precision Machines*): https://ocw.mit.edu/courses/2-75-precision-machine-design-fall-2001/6587342c5f6ffe66f4da3e4e634891a2_topic4errorsinprecisionmachines.pdf

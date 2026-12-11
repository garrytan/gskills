# Structural Loops, Materials, Damping & Bolted Joints Reference

Distilled clean-room material matrices, damping benchmarks, precision joint rules, and support guidelines for stiffness- and stability-critical structures.

## 1. Precision Structural Material Selection Matrix (20 C)

Select by dominant physics: minimize `alpha` for uniform ambient soak, minimize `alpha / K` and maximize `D_th` for localized heat flux, and maximize `E / rho` for agile high-natural-frequency moving stages.

| Material | `E` (GPa) | `rho` (Mg/m^3) | `E / rho` | `K` (W/m*C) | `D_th` (10^-6 m^2/s) | `alpha` (um/m*C) | Normalized Gradient Bend (Granite = 1.00) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Al 6061-T651** | 68 | 2.70 | 25.2 | **167** | **69** | 23.6 | **<0.10 (solid) / 0.25 (hollow)** |
| **1018 Steel** | 200 | 7.90 | 25.3 | 60 | 16 | 11.7 | 1.80 (hollow) |
| **303 Stainless** | 193 | 8.00 | 24.1 | 16.2 | 4.1 | 17.2 | — |
| **Cast Iron (Cl. 40)** | 120 | 7.30 | 16.4 | 52 | 17 | 11.0 | — |
| **Invar 36** | 150 | 8.00 | 18.8 | 11 | 2.7 | **0.8** | — |
| **Granite** | 19 | 2.60 | 7.3 | 1.6 | 0.8 | 6.0 | 1.00 |
| **Polymer Concrete** | 45 | 2.45 | 18.4 | 0.8–1.9 | 0.27–0.63 | 14.0 | High hot-spot warp |
| **Zerodur** | 91 | 2.53 | 36.0 | 1.64 | 0.8 | **0.05** | — |
| **Alumina (96%)** | 303 | 3.72 | 81.5 | 27.4 | 8.4 | 8.2 | 0.60 (cored) |
| **Silicon Carbide (SiC)** | **393** | 3.10 | **126.8** | **125** | ~55 | **4.3** | Very low |

- **Why aluminum beats steel in bending at equal mass:** Both have `E / rho ~= 25`, but aluminum's `2.9x` lower density allows thicker walls and taller closed sections (`I ~ h^3`), raising bending stiffness and natural frequency `omega_n = sqrt(K/M)` for the same mass.
- **Dimensional stability stress ceiling:** Keep sustained static working stress `<= 10–20%` of yield to prevent micro-creep drift; specify inert ceramics/Zerodur when `0.01–0.1 ppm/yr` long-term stability is required.
- **Polymer-concrete thermal trap:** Very low conductivity (`0.8–1.9 W/(m*C)`) traps localized motor/drive heat while CTE mismatch against steel rails (`11.7`) and epoxy grout (`~40`) induces bimetallic bow. Apply mold release when grouting heavy beds so floor slab movement does not warp the frame.

---

## 2. Structural Damping & Resonant Amplification Benchmarks

For light damping (`zeta << 1`), steady-state resonant amplification is `A_r ~= 1 / (2 * zeta)` and 5% impulse settling time is `t_s ~= 3 / (zeta * omega_n)`.

| Structure / Damping Mechanism | Typical Damping Ratio `zeta` | Resonant Amplification `A_r` | Relative Impact |
|---|---:|---:|---|
| Bare Al 6063-T6 / 6061 | `2.5e-4 – 2.5e-3` | `2,000 – 200` | Rings violently on step/impulse excitation |
| Bare Mild Steel | `4.5e-4 – 7.0e-4` | `1,110 – 714` | Negligible gain over aluminum |
| Gray Cast Iron | `6.0e-4 – 1.5e-3` | `833 – 333` | Modest bulk gain; still `>300x` resonance |
| Polymer Concrete | `~3.5e-3` | `~143` | Better than iron, poor thermal diffusivity |
| Constrained-Layer Viscoelastic Shear | `0.02 – 0.08` | `25 – 6.3` | **10–40x** peak reduction & faster settling |
| Granular / Loose Sand Cavity (50% wt on Al) | `0.04 – 0.10` | `12.5 – 5.1` | **40–100x** damping boost over bare beam |

- **Practical takeaway:** Never chase bulk metal swaps to silence ringing; engineer damping at high-strain regions (constrained-layer shear patches, tuned mass dampers, bolted micro-slip joints, or filled cavities) and verify dynamically—bulk damping varies strongly with strain amplitude and frequency.

---

## 3. Precision Structural Loops & Bolted-Joint Rules

### Structural Loop Geometry
- **Closed box over open C-frame:** Closed hollow sections deliver 50–500x higher torsional rigidity than open channels of similar mass.
- **Constant stiffness across stroke:** On extending spindles or quills, match stiffness across travel so deflection stays uniform instead of creating taper error.
- **Saint-Venant keepout:** Keep precision optical/bearing mounting datums at least **3–5 characteristic wall thicknesses** away from high-preload clamps, mounting feet, or strap/tripod bosses.

### Precision Bolted-Joint Design Table

| Joint Parameter | Quantitative Rule | Failure Mode Prevented |
|---|---|---|
| Cantilever bedded length | `>= 1.5x` cantilevered overhang | Root rocking and flange lift-off |
| Flange thickness | `1.0 – 2.0 * D_B` (bolt diameter) | Local cone-of-influence bending & uneven contact |
| Thread start recess | Counterbore `0.25 * D_B` below mating face | Raised tap-entry burr lifting mating datum |
| Effective thread engagement | `<= 2.0 * D_B` (first `<1 * D_B` carries most load) | Diminishing return + pitch-error stress concentration |
| Maximum tapped hardness | `<= RC 30` | Tap breakage and brittle thread flaking |
| Static bolt stress cap | `< 10 – 25%` of bolt yield (precision datums) | Long-term preload relaxation and joint creep |
| Mating face flatness / relief | Machine **3-point relief pads**; finish plateaus near `0.1 um Ra` | Bolt preload bowing flat optical or rail flanges |
| Tightening sequence | Inside-out in stages while vibration-annealing | Trapped shear stress and post-assembly micro-slip |

---

## 4. Support Systems & Vibration Isolation

- **3-Point Kinematic Base Support (`<= 4 m^2`):** Prevents floor twist or outer-enclosure racking from warping the precision loop. Above `4 m^2`, support on multipoint adjustable mounts spaced `500–1,000 mm`.
- **Passive Vibration Isolation Transmissibility:** For a damped single-DOF isolator with frequency ratio `r = f_disturb / f_iso` and damping ratio `zeta`, transmissibility is `T(r, zeta) = sqrt([1 + (2*zeta*r)^2] / [(1 - r^2)^2 + (2*zeta*r)^2])`. Attenuation (`T < 1`) begins only above `r > sqrt(2)`. Even undamped (`zeta = 0`), `r = 3` transmits `1 / (3^2 - 1) = 12.5%` (87.5% isolation, not `> 90%`); achieving `> 90%` isolation (`T < 0.10`) requires `r > sqrt(11) ~= 3.32` undamped and higher `r` once real mount damping `zeta > 0` is included (e.g., `r >= 4.5–5` at `zeta = 0.1`). Always solve `T(r, zeta)` using the actual mount damping ratio at the target disturbance frequency, and verify isolator resonance does not couple into servo bandwidth.

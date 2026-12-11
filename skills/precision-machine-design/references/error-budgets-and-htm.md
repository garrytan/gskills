# Error Budgets & Homogeneous Transformation Matrices (HTM) Reference

Distilled clean-room formulas, sensitivity matrices, and error-combination tables for precision multi-axis machines and optical assemblies.

## 1. 4x4 Homogeneous Transformation Matrix (HTM) Framework

Model every link from base reference frame `R` to functional point `N` as a sequential product of 4x4 transformation matrices:

```text
R_T_N = (0_T_1) * (1_T_2) * ... * (N-1_T_N)
```

For small angular errors (`<= ~1 deg`, where `sin(eps) ~= eps` and `cos(eps) ~= 1`), each axis or interface error matrix `E_err` packs 3 translational errors (`delta_x, delta_y, delta_z`) and 3 rotational errors (`eps_x, eps_y, eps_z`):

```text
        [  1     -eps_z   eps_y   delta_x ]
E_err = [  eps_z  1      -eps_x   delta_y ]
        [ -eps_y  eps_x   1       delta_z ]
        [  0      0       0       1       ]
```

### 21-Error Cartesian Machine Breakdown (3 Linear Axes)

| Axis / Pair | Translational Errors (3/axis) | Rotational Errors (3/axis) | Inter-Axis Errors | Subtotal |
|---|---|---|---|---:|
| X-axis | Positioning `delta_x(x)`, straightness `delta_y(x)`, `delta_z(x)` | Roll `eps_x(x)`, pitch `eps_y(x)`, yaw `eps_z(x)` | — | 6 |
| Y-axis | Positioning `delta_y(y)`, straightness `delta_x(y)`, `delta_z(y)` | Pitch `eps_x(y)`, roll `eps_y(y)`, yaw `eps_z(y)` | — | 6 |
| Z-axis | Positioning `delta_z(z)`, straightness `delta_x(z)`, `delta_y(z)` | Pitch `eps_x(z)`, yaw `eps_y(z)`, roll `eps_z(z)` | — | 6 |
| Orthogonality | — | — | Squareness `S_xy`, `S_xz`, `S_yz` | 3 |
| **Total** | **9 linear** | **9 angular** | **3 squareness** | **21** |

- **Numerical sensitivity gains:** Perturb each error source independently by `0.1%` of characteristic machine span to compute partial derivatives cleanly without floating-point cancellation.
- **Small-angle linearization cliff:** At `theta = 1 deg (17.5 mrad)`, cosine error `1 - cos(theta) = 152 ppm`; at `theta = 3 deg (52.4 mrad)`, cosine error jumps to `1,370 ppm` (`13.7 um` per `10 mm` lever arm) and finite rotations no longer commute. Switch to exact trigonometric rotation matrices above `~1 deg`.

---

## 2. Abbe Principle, Bryan Principle & Cantilever Slope Lumping

| Principle / Trap | Governing Formula | Operational Impact |
|---|---|---|
| **Abbe offset error** | `delta_Abbe = L_Abbe * sin(eps_theta) ~= L_Abbe * eps_theta` | Every `100 urad` (`20.6 arc-sec`) pitch error across a `50 mm` offset creates `5.0 um` linear positioning error. |
| **Bryan straightness** | Reference straightness datum collinear with functional line | Offsetting a straightedge lateral to the work point couples yaw error into straightness. |
| **Cantilever slope lumping** | Match slope `K_ang = 2*E*I / L^2` (tip force `F`) | Matching tip deflection `3*E*I / L^3` sets apparent slope `theta_app = (2/3)*theta_true`, underestimating angular and Abbe error by **33.3%**. |
| **Series structural compliance** | `1 / K_tot = sum(1 / K_i)` | Stiffening a rigid bed cannot rescue a soft bolted interface or under-preloaded bearing. |

---

## 3. Error Classification & Combination Matrix

Separate every contributor into its physical statistical class before summing:

| Error Class | Physical Examples | Compensable? | Combination Rule |
|---|---|---|---|
| **Systematic (`e_sys`)** | Leadscrew pitch bias, gravity sag, uniform thermal soak, bimetallic warp | Yes (shimming, calibration map) | Signed linear sum: `sum(e_i,sys)` |
| **Hysteresis (`e_hyst`)** | Backlash, bearing friction reversal, micro-slip, ferroelectric piezo lag | Partially (approach from one side) | Unsigned linear sum: `sum(|e_i,hyst|)` |
| **Random (`e_rand`, 1-sigma)** | Spindle asynchronous runout, bearing roughness noise, floor vibration, ADC jitter | Only via real-time closed-loop | `4 * sum(e_rand)` (worst) vs `4 * sqrt(sum(e_rand^2))` (best RSS) |

### Peak-to-Valley to 1-Sigma Conversion & Design Bounds

- **Catalog P-V conversion:** Convert uniform or unspecified peak-to-valley error `e_PV` to equivalent 1-sigma random error as `e_rand = e_PV / K_PV` (standard conservative default `K_PV = 4`, covering 99.9937% at `+/-4 sigma`; use `K_PV = 2*sqrt(3) ~= 3.46` for strict rectangular distributions).
- **Worst-case total:** `E_worst = sum(e_sys) + sum(e_hyst) + 4 * sum(e_rand)`.
- **Best-case RSS total:** `E_best = sum(e_sys) + sum(e_hyst) + 4 * sqrt(sum(e_rand^2))`.
- **Realistic design estimate:** `E_design = 0.5 * (E_worst + E_best)`.
- **Critical trap:** Never place correlated errors (ambient temperature soak, shared power-supply heating, bimetallic frame bow) inside the RSS square root—correlated sources add linearly as systematic terms.

---

## 4. Uniform Thermal Soak vs. Thermal Gradient Bending

| Thermal Regime | Governing Relation | Design Lever |
|---|---|---|
| **Uniform ambient soak** | `delta_L = alpha * L * delta_T` | Minimize CTE `alpha` (Invar, Zerodur, SiC), use symmetric metering geometry, or pin reference scales at one end. |
| **Transverse thermal gradient** | `kappa = alpha * delta_T_grad / h`, `theta = alpha * delta_T_grad * L / h` | Under fixed heat flux `q"`, `delta_T_grad = q" * h / K`, so `kappa = (alpha / K) * q"`. Minimize `alpha / K` and maximize diffusivity `D_th = K / (rho * C_p)`. |
| **Equilibration time constant** | `tau_th ~ L_c^2 / D_th` | High-diffusivity aluminum (`D_th = 69e-6 m^2/s`) equilibrates ~85x faster than granite (`0.8e-6 m^2/s`). |
| **Spindle differential preload** | Outer-only cooling shrinks outer race while inner race heats | Directly cool the inner race (oil mist / shaft cooling); housing-only chilling risks preload runaway and seizure. |

### Quick Worked Check (Optomechanical Alignment Stage)

- A `45 mm` long, `5 mm` thick Al 6061 bridge (`alpha = 23.6 um/(m*C)`, `K = 167 W/(m*C)`) sees a `2.0 C` front-to-back gradient:
  `theta = 23.6e-6 * 2.0 * (45 / 5) = 424.8 urad (1.46 arc-min)`.
- Across a `36 mm` optical aperture/field span, that gradient introduces `+/-7.6 um` edge-to-edge defocus.
- Yet under identical heat flux `q"`, granite (`alpha = 6.0`, `K = 1.6`) exhibits `(6.0/1.6) / (23.6/167) = 26.5x` higher curvature ratio `alpha / K` than solid aluminum, demonstrating why conductivity dominates under localized heat sources.

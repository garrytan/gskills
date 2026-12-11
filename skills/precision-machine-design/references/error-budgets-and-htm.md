# Error Budgets & Homogeneous Transformation Matrices (HTM) Reference

Distilled clean-room formulas, sensitivity matrices, and error-combination tables for precision multi-axis machines and optical assemblies.

## 1. 4x4 Homogeneous Transformation Matrix (HTM) Framework

Model every link from base reference frame `R` to functional point `N` as a sequential product of 4x4 transformation matrices:

```text
R_T_N = (0_T_1) * (1_T_2) * ... * (N-1_T_N)
```

For small angular errors where omitted cosine error `L * (1 - cos(eps)) ~= L * eps^2 / 2` stays well below the error allocation, each axis or interface error matrix `E_err` packs 3 translational errors (`delta_x, delta_y, delta_z`) and 3 rotational errors (`eps_x, eps_y, eps_z`):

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

- **Numerical sensitivity gains:** Perturb translational errors independently with a small length step (e.g., `~0.1%` of axis travel or characteristic span) and rotational errors with an independent small angular step in radians (`1e-5` to `1e-4 rad`, never a length value), verifying partial-derivative convergence by halving each step.
- **Small-angle linearization cliff:** Bound the omitted second-order displacement `L * (1 - cos(theta)) ~= L * theta^2 / 2` directly against the error budget: at `0.5 deg (8.73 mrad)`, cosine error is `38.1 ppm` (`3.81 um` over a `100 mm` span—already fatal to a submicron budget), and at `1 deg (17.5 mrad)` it reaches `152 ppm` (`15.2 um` per `100 mm`). Use exact trigonometric rotation matrices whenever `L * theta^2 / 2` is non-negligible.

---

## 2. Abbe Principle, Bryan Principle & Cantilever Slope Lumping

| Principle / Trap | Governing Formula | Operational Impact |
|---|---|---|
| **Abbe offset error** | `delta_Abbe = L_Abbe * sin(eps_theta) ~= L_Abbe * eps_theta` | Every `100 urad` (`20.6 arc-sec`) pitch error across a `50 mm` offset creates `5.0 um` linear positioning error. |
| **Bryan straightness** | Reference straightness datum collinear with functional line | Offsetting a straightedge lateral to the work point couples yaw error into straightness. |
| **Cantilever slope lumping** | Rotational spring `K_theta = M / theta = 2*E*I / L` (`N*m/rad`, root moment `M = F*L`; equivalent tip stiffness `2*E*I / L^3`) | Matching tip deflection `3*E*I / L^3` sets apparent slope `theta_app = (2/3)*theta_true`, underestimating angular and Abbe error by **33.3%**. |
| **Series structural compliance** | `1 / K_tot = sum(1 / K_i)` | Stiffening a rigid bed cannot rescue a soft bolted interface or under-preloaded bearing. |

---

## 3. Error Classification & Combination Matrix

Separate every contributor into its physical statistical class before summing:

| Error Class | Physical Examples | Compensable? | Combination Rule |
|---|---|---|---|
| **Systematic (`e_sys`)** | Leadscrew pitch bias, gravity sag, uniform thermal soak, bimetallic warp | Yes (shimming, calibration map) | Signed linear sum: `sum(e_i,sys)` |
| **Hysteresis (`e_hyst`)** | Backlash, bearing friction reversal, micro-slip, ferroelectric piezo lag | Partially (approach from one side) | Unsigned linear sum: `sum(abs(e_i,hyst))` |
| **Random (`e_rand`, 1-sigma)** | Spindle asynchronous runout, bearing roughness noise, floor vibration, ADC jitter | Only via real-time closed-loop | `4 * sum(e_rand)` (conservative 4-sigma) vs `4 * sqrt(sum(e_rand^2))` (RSS 4-sigma) |

### Peak-to-Valley to 1-Sigma Conversion & Probabilistic vs. Physical Bounds

- **Catalog P-V conversion:** Convert full-width peak-to-valley error `e_PV` to 1-sigma random error as `e_rand = e_PV / K_PV`: use `K_PV = sqrt(12) ~= 3.464` for uniform (rectangular) distributions, `K_PV = 4` for `+/-2 sigma` (95.45%) Gaussian specs, and `K_PV = 6` for `+/-3 sigma` (99.73%) Gaussian specs.
- **Interval propagation (signed bias + unsigned uncertainty):** Let `E_sys = sum(e_sys)` (signed), `E_unc,cons = sum(|e_hyst|) + 4 * sum(e_rand)`, and `E_unc,RSS = sum(|e_hyst|) + 4 * sqrt(sum(e_rand^2))`. Propagate **both interval endpoints** `[E_sys - E_unc, E_sys + E_unc]` so a negative bias never cancels unsigned uncertainty: conservative `4-sigma` magnitude is `|E_sys| + E_unc,cons`, RSS `4-sigma` magnitude is `|E_sys| + E_unc,RSS`, and nominal sizing magnitude is `|E_sys| + 0.5 * (E_unc,cons + E_unc,RSS)`.
- **Probabilistic coverage vs. hard physical bounds:** A Gaussian `+/-4 sigma` interval is **probabilistic** (~63 ppm tail exceedance per contributor), **not** an absolute physical worst-case bound. For hard physical limits (travel stops, mechanical clearances, collision envelopes, optical apertures), use true bounded physical limits (or specify an explicit allowable tail-risk ppm budget).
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

## Public Sources
- MIT OpenCourseWare `2.75` (*Precision Machine Design*, Fall 2001): https://ocw.mit.edu/courses/2-75-precision-machine-design-fall-2001/
- MIT OpenCourseWare `2.75` Topic 4 (*Understanding and Modeling Errors in Precision Machines*): https://ocw.mit.edu/courses/2-75-precision-machine-design-fall-2001/6587342c5f6ffe66f4da3e4e634891a2_topic4errorsinprecisionmachines.pdf

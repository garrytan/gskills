# Actuators, Sensors, Hertzian Contact & Metrology Calibration Reference

Distilled clean-room tables for precision feedback bandwidth, servo dynamic matching, actuator selection, Hertzian contact limits, digitization dither, and 180-degree reversal calibration.

## 1. Sensor Bandwidth, Resolution & Moving-Axis Averaging

| Rule / Metric | Formula / Spec | Consequence if Ignored |
|---|---|---|
| **-3 dB bandwidth trap** | `-3 dB = 0.707x` amplitude (**29.3% error**) | Treating sensor `f_-3dB` as usable precision bandwidth causes ~30% dynamic measurement error. |
| **1% accuracy bandwidth** | `-0.087 dB = 0.99x` amplitude (`f <= 0.142 * f_-3dB` for 1st-order) | Precision dynamic tracking requires operating ~7x below first-order `-3 dB` cutoff. |
| **Servo sensor resolution** | `Res_sensor <= Res_target / 10` | Coarser feedback induces quantization limit cycling inside digital servo loops. |
| **Moving-axis averaging** | `N`-fold resolution gain requires `N^3` faster sampling | `N^2` samples for `sqrt(N^2) = N` noise reduction times `N` for `1/N` motion window. |
| **Direct-mount dual 180-deg heads** | Average two heads 180 deg apart on code disk | Cancels disk eccentricity on direct-mount shaft, but **never** cancels flexible-coupling eccentricity `eps_theta ~= (e / r_c) * sin(theta)`. |
| **Accelerometer mounting** | Rigid metal stud or hard epoxy | Soft elastomer/foam mounts insert an unmodeled low-pass filter that phase-shifts control loops. |

### Precision Sensor Quick Comparison
- **Capacitive (guard-ring):** `C = eps * A / g`; sub-nanometer resolution over short gaps (`10–500 um`), non-contact, sensitive to dielectric humidity/oil contamination.
- **Hall effect (bipolar slide-by):** Compact, zero-contact linear feedback for short-stroke voice-coil stages; requires thermal drift compensation and ferrous shielding.
- **Optical encoders & heterodyne laser interferometry:** Beating two orthogonally polarized laser frequencies (~20 MHz split) stretches effective wavelength for intensity-immune phase counting and sub-nanometer calibration; correct air refractive index for temperature, pressure, and humidity.

---

## 2. Dynamic Matching & Digital Servo Tick Budget

Size stage mass `M`, loop stiffness `K`, actuator peak force `F_max`, DAC bits `N`, allowable quantization displacement `delta_K` (`[m]`), and servo loop period `tau_servo = 1 / f_servo` jointly:

| Parameter | Governing Equation | Design Gate |
|---|---|---|
| Mechanical period | `tau_mech = 2 * pi * sqrt(M / K)` | Sets natural mechanical response timescale (`f_n = 1 / tau_mech`) |
| Servo sample rate | `f_servo >= 10–20 * f_bw` (with anti-aliasing filter) | Never sample at bare Nyquist (`tau_mech / 2` can sample zero-crossings); check phase margin including ZOH `tau_servo/2` + compute latency and structural modes |
| Physical DAC LSB force step | `delta_F_LSB = F_max / 2^N` | Actual constant-command output jump between adjacent DAC codes; keep separate from bandwidth-limited dither averaging (`delta_F_eff = delta_F_LSB / sqrt(N_avg)` only with verified active dither >= 1 LSB) |
| Open-loop per-tick drift | `delta_M = 0.5 * (delta_F_LSB / M) * tau_servo^2` | Keep `delta_M` well below target repeatability |
| Static stiffness floor | `K >= delta_F_LSB / delta_K = F_max / (2^N * delta_K)` (`[N/m]`) | Holds constant-command quantization step within `delta_K`; with verified dither averaging over `tau_mech / (2*tau_servo)` ticks, `K >= [F_max * sqrt(tau_servo) / (2^N * sqrt(pi) * M^(1/4) * delta_K)]^(4/3)` (`[N/m]`) |
| Optimal gear/screw ratio | `n_opt = sqrt(J_load / J_motor)` | Maximizes acceleration efficiency; 1/3-1/3-1/3 trapezoidal profile reaches 89% of ideal parabolic efficiency |
| Motor power & power rate | `P_motor >= 2 * P_load`; `PR_motor = T^2 / J_motor >= 4 * PR_load` | Guarantees torque margin without thermal saturation |

---

## 3. Actuator & Transmission Selection Matrix

| Actuator / Transmission | Best Regime | Key Precision Rules & Failure Cliffs |
|---|---|---|
| **Rotary motor + leadscrew/ballscrew** | High axial thrust (hundreds of N), medium stroke | Reflected stiffness scales as `(2*pi/lead)^2`; for `lead < r`, axial shaft compression exceeds torsional windup by `>= 10x`. Engage **integer thread turns** in nut to cut orthogonal noise moments; fully constrain linear rail and **simply support** screw. |
| **Voice-coil actuator (VCM)** | `+/-0.5 – 10 mm` stroke, zero cogging/friction | Force `F = B * L * i`; use **NdFeB magnets** to slash coil `I^2*R` thermal drift into nearby flexures. |
| **Piezoelectric / ferroelectric stack** | Sub-nm resolution, high axial stiffness, short stroke | Commercial high-stroke stacks (`d > 50 pC/N`, `K > 100`) have **10–15% hysteresis & creep**—always run closed-loop and preload strictly in **compression** (tension shatters ceramic). |
| **Flexible shaft couplings** | Rotary motor-to-screw / encoder isolation | Locate pivot at rotor **center of percussion** `L = I_cr / (M * l)` to block radial motor vibration while keeping torsional stiffness. |
| **Hydraulic servovalves** | Ultra-high force / heavy machine axes | **Jet-pipe** pilots resist particulate clogging better than nozzle-flapper pilots, but pilot type alone does **not** establish main-spool fault position or stop leakage under suspended loads—always add an independently verified load-holding mechanism (pilot check/counterbalance valve or fail-safe mechanical brake) for safety-critical axes. |
| **Dual-sensor PIDPID control** | Compliant transmissions / wire flexures | Inner motor-side velocity loop damps resonance; outer load-side encoder loop holds nanometer DC stiffness. |

---

## 4. Hertzian Contact Stress & Subsurface Shear

For a sphere of radius `R` pressed with force `F` onto a flat plate (equivalent modulus `E_e = [(1 - nu_1^2)/E_1 + (1 - nu_2^2)/E_2]^(-1)`):

| Contact Quantity | Point Contact (Sphere on Flat) | Line Contact (Cylinder on Flat, half-width `b`) |
|---|---|---|
| Contact half-width / radius | `a = (3 * F * R / (4 * E_e))^(1/3)` | `b = sqrt(4 * F * R / (pi * L * E_e))` |
| Peak contact pressure | `q_max = 3 * F / (2 * pi * a^2)` | `q_max = 2 * F / (pi * b * L)` |
| Elastic approach | `delta = a^2 / R` | Depends on finite body geometry |
| **Max subsurface shear (`nu = 0.3`)** | **`tau_max ~= 0.310 * q_max` at depth `z ~= 0.481 * a`** | **`tau_max ~= 0.300 * q_max` at depth `z ~= 0.786 * b`** |

- **Eggshell spalling trap:** Peak shear sits *beneath* the surface, and worst stress develops in the flatter body. Case-hardening or coating depth must exceed **`2–3x z`**; thin hard anodize or plating (`< 20 um`) over soft aluminum cracks under contact loads.

---

## 5. Dither Paradox, Coprime Ratios & 180-Degree Reversal Calibration

- **Dither Paradox:** Averaging `N` digitized samples reduces quantization noise by `1 / sqrt(N)` **only if** uncorrelated analog noise satisfies `sigma_noise >= 0.5 – 1.0 LSB`. If analog noise is scrubbed far below 1 LSB, all `N` readings lock into one digital bin with zero resolution gain; inject controlled dither before the ADC when sub-LSB averaging is required.
- **Coprime rotary counts:** Never match optical scanner-facet or encoder-sector count as an integer multiple/divisor of synchronous motor pole count (reboot phase-lock shifts calibration). Use **coprime** counts (e.g., 5 facets on a 4-pole motor) so velocity ripple averages cleanly.
- **5–10x calibration ratio:** Build factory metrology/calibration benches **5–10x more accurate** than the target machine tolerance, mounted on an unloaded metrology frame.
- **Stationary cap test:** Log zero-motion sensor drift over time to isolate electronics and thermal noise from motion error; disable digital integral servo hold on friction axes during static metrology to stop stick-slip limit cycling.
- **180-degree reversal (straightedge & Donaldson spindle reversal):** Measure the artifact at `0 deg` (`M_1(x) = E_mach(x) + E_art(x)`) and flipped `180 deg` (`M_2(x) = E_mach(x) - E_art(x)`). Provided the machine is repeatable and thermally stable between runs:
  `E_mach(x) = (M_1(x) + M_2(x)) / 2`, and `E_art(x) = (M_1(x) - M_2(x)) / 2`.

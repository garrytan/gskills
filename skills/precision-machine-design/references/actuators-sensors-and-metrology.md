# Actuators, Sensors, Hertzian Contact & Metrology Calibration Reference

Distilled clean-room tables for feedback bandwidth, servo dynamic matching, actuators, Hertzian contact, dither, and 180-degree reversal calibration.

## 1. Sensor Bandwidth, Resolution & Moving-Axis Averaging

| Rule / Metric | Formula / Spec | Consequence if Ignored |
|---|---|---|
| **-3 dB bandwidth trap** | `-3 dB = 0.707x` amplitude (**29.3% error**) | Treating `f_-3dB` as usable precision bandwidth causes ~30% dynamic error. |
| **1% accuracy bandwidth** | `-0.087 dB = 0.99x` (`f <= 0.142 * f_-3dB`, 1st-order) | Precision dynamic tracking requires operating ~7x below 1st-order `-3 dB` cutoff. |
| **Servo sensor resolution** | `Res_sensor <= Res_target / 10` | Coarser feedback induces quantization limit cycling in digital servos. |
| **Moving-axis averaging** | `N`-fold resolution gain needs `N^3` faster sampling | `N^2` samples for `1/N` noise reduction times `N` for `1/N` motion window. |
| **Direct-mount dual 180-deg heads** | Average two heads 180 deg apart on code disk | Cancels disk eccentricity on direct-mount shaft, **never** flexible-coupling eccentricity `eps_theta ~= (e / r_c) * sin(theta)`. |
| **Accelerometer mounting** | Rigid metal stud or hard epoxy | Elastomer/foam mounts insert an unmodeled low-pass filter that phase-shifts loops. |

### Precision Sensor Quick Comparison
- **Capacitive (guard-ring):** `C = eps * A / g`; sub-nm resolution over `10–500 um` gaps, non-contact, sensitive to dielectric humidity/oil.
- **Hall effect (bipolar slide-by):** Compact non-contact feedback for short voice-coil stages; needs thermal drift compensation and ferrous shielding.
- **Optical encoders & heterodyne laser interferometry:** Beating two orthogonally polarized frequencies (~20 MHz split) gives intensity-immune phase counting and sub-nm calibration; compensate air refractive index for temperature, pressure, and humidity.

---

## 2. Dynamic Matching & Digital Servo Tick Budget

Size stage mass `M`, loop stiffness `K`, full DAC command force span `F_span = F_max - F_min` (`2*F_max` for symmetric bipolar `[-F_max, +F_max]` stages; `F_max` for unipolar `[0, F_max]`), DAC bits `N`, allowable quantization displacement `delta_K` (`[m]`), and servo period `tau_servo = 1 / f_servo` jointly:

| Parameter | Governing Equation | Design Gate |
|---|---|---|
| Mechanical period | `tau_mech = 2 * pi * sqrt(M / K)` | Sets natural mechanical response timescale (`f_n = 1 / tau_mech`) |
| Servo sample rate | `f_servo >= 10–20 * f_bw` (with anti-aliasing filter) | Never sample at bare Nyquist (`tau_mech / 2` can sample zero-crossings); check phase margin with ZOH `tau_servo/2`, compute latency, and structural modes |
| Physical DAC LSB force step | `delta_F_LSB = F_span / 2^N` | Constant-command step between adjacent DAC codes from full span `F_max - F_min` (e.g., `[-10, +10] N` on 8-bit gives `20/256 = 0.078 N`); keep separate from dither averaging (`delta_F_LSB / sqrt(N_avg)` only with active dither `>= 1 LSB`) |
| Open-loop per-tick drift | `delta_M = 0.5 * (delta_F_LSB / M) * tau_servo^2` | Keep `delta_M` well below target repeatability |
| Static stiffness floor | `K >= delta_F_LSB / delta_K = F_span / (2^N * delta_K)` (`[N/m]`) | Holds constant-command step within `delta_K`; with verified dither over `tau_mech / (2*tau_servo)` ticks, `K >= [F_span * sqrt(tau_servo) / (2^N * sqrt(pi) * M^(1/4) * delta_K)]^(4/3)` (`[N/m]`) |
| Optimal gear/screw ratio | `n_opt = sqrt(J_load / J_motor)` | Maximizes acceleration efficiency; 1/3-1/3-1/3 trapezoidal profile reaches 89% of parabolic |
| Dynamic & thermal motor check | `P_motor >= 2*P_load`; `PR_motor = T^2/J_motor >= 4*PR_load`; **`T_rms <= T_cont(omega, T_amb)`** | Power and peak power-rate ratios size dynamic margin, **not** thermal survival (a stationary holding axis outputs 0 W mechanical power while dissipating `I^2*R`); always verify duty-cycle RMS torque against the continuous thermal curve |

---

## 3. Actuator & Transmission Selection Matrix

| Actuator / Transmission | Best Regime | Key Precision Rules & Failure Cliffs |
|---|---|---|
| **Rotary motor + leadscrew/ballscrew** | High axial thrust (hundreds of N), medium stroke | Reflected stiffness scales as `(2*pi/lead)^2`; for `lead < r`, axial shaft compression beats torsional windup by `>= 10x`. Engage **integer thread turns** in nut; fully constrain rail and **simply support** screw. |
| **Voice-coil actuator (VCM)** | `+/-0.5 – 10 mm` stroke, zero cogging/friction | `F = B * L * i`; use **NdFeB magnets** to slash `I^2*R` thermal drift into nearby flexures. |
| **Piezo / ferroelectric stack** | Sub-nm resolution, high stiffness, short stroke | Commercial high-stroke stacks (`d > 50 pC/N`, `K > 100`) have **10–15% hysteresis & creep**—run closed-loop and preload strictly in **compression**. |
| **Flexible shaft couplings** | Motor-to-screw / encoder isolation | Locate pivot at rotor **center of percussion** `L = I_cr / (M * l)` to block radial vibration while keeping torsional stiffness. |
| **Hydraulic servovalves** | Ultra-high force / heavy axes | **Jet-pipe** pilots resist particulate clogging better than nozzle-flapper pilots, but pilot type alone never ensures main-spool fault position or zero leakage—add an independently verified load-holding mechanism (pilot check/counterbalance valve or fail-safe brake) on suspended/safety axes. |
| **Dual-sensor PIDPID** | Compliant transmissions / wire flexures | Inner motor-side velocity loop damps resonance; outer load-side encoder holds nm DC stiffness. |

---

## 4. Hertzian Contact Stress & Subsurface Shear

Sphere of radius `R` loaded by `F` onto a flat (`E_e = [(1 - nu_1^2)/E_1 + (1 - nu_2^2)/E_2]^(-1)`):

| Contact Quantity | Point Contact (Sphere on Flat) | Line Contact (Cylinder on Flat, half-width `b`) |
|---|---|---|
| Contact half-width / radius | `a = (3 * F * R / (4 * E_e))^(1/3)` | `b = sqrt(4 * F * R / (pi * L * E_e))` |
| Peak contact pressure | `q_max = 3 * F / (2 * pi * a^2)` | `q_max = 2 * F / (pi * b * L)` |
| Elastic approach | `delta = a^2 / R` | Depends on finite body geometry |
| **Max subsurface shear (`nu = 0.3`)** | **`tau_max ~= 0.310 * q_max` at `z ~= 0.481 * a`** | **`tau_max ~= 0.300 * q_max` at `z ~= 0.786 * b`** |

- **Eggshell spalling trap:** Peak shear lies *subsurface*, worst in the flatter body. Case-hardening/coating depth must exceed **`2–3x z`**; thin hard anodize/plating (`< 20 um`) over soft aluminum cracks under contact load.

---

## 5. Dither Paradox, Coprime Ratios & 180-Degree Reversal Calibration

- **Dither Paradox:** Averaging `N` samples cuts quantization noise by `1 / sqrt(N)` **only when** uncorrelated analog noise satisfies `sigma_noise >= 0.5 – 1.0 LSB`; below 1 LSB, readings lock into one bin—inject pre-ADC dither when sub-LSB averaging is needed.
- **Coprime rotary counts:** Use **coprime** scanner-facet and motor-pole counts (e.g., 5 facets on 4 poles) so velocity ripple averages out without reboot phase-lock shifts.
- **5–10x calibration & cap test:** Build calibration rigs **5–10x more accurate** than target tolerance on an unloaded metrology frame; run stationary cap tests (disabling integral hold on friction axes to avoid stick-slip limit cycling).
- **Straightedge 180-deg reversal:** Measure at `0 deg` (`M_1(x) = E_mach(x) + E_art(x)`), then flip straightedge `180 deg` around its longitudinal axis and reverse indicator sign/orientation so artifact error flips sign while machine error keeps sign (`M_2(x) = E_mach(x) - E_art(x)`), yielding `E_mach = (M_1 + M_2)/2` and `E_art = (M_1 - M_2)/2`.
- **Donaldson spindle/ball reversal:** Rotating a master ball `180 deg` alone fails to separate even harmonics (2-lobed roundness repeats after `180 deg`). Rotate the ball `180 deg` relative to the spindle **and** relocate the probe `180 deg` around the axis with aligned radial sign convention, registered at identical spindle angle `theta`: `E_spindle(theta) = (M_1(theta) + M_2(theta))/2` and `E_ball(theta) = (M_1(theta) - M_2(theta))/2`.

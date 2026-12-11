# Autofocus Bracketing, Sharpness Metrics & Dark-Noise Gates

Quantitative lookup tables and pass/fail gates for image-side focus bracketing, noise-floored Tenengrad sharpness scoring, parabolic peak fitting, low-light SNR regression checks, and thermoelectric cooler (TEC) die-cooling runaway prevention.

## Image-Side Depth-of-Focus & DOF/4 Focus Step Sizing

Using circle of least confusion `delta ~= 2.0 * p` for pixel pitch `p`, total image-side depth of focus is `DOF_img = 2 * F * delta = 4 * F * p` (`+- F * delta` about best focus). To sample the MTF peak without skipping the true maximum and feed an accurate 3-point parabolic fit, cap fine focus step size at **`step_z <= DOF_img / 4`** (`= F * p` for `delta = 2p`, cross-checked against wave-optical `DOF_wave = 4 * lambda * F^2` on fast lenses).

| Lens `F`-Number | `DOF_img / 4` (`p = 1.85 um`) | `DOF_img / 4` (`p = 2.40 um`) | `DOF_img / 4` (`p = 3.75 um`) | Wave-Optical `DOF_wave` (`550 nm`) | Practical Fine-Step Cap |
| --- | --- | --- | --- | --- | --- |
| `f/1.4` | `2.59 um` (`<= 2.6 um`) | `3.36 um` | `5.25 um` | `4.31 um` (`DOF_wave/4 = 1.08 um`) | **`<= 2.6 um`** (`<= 1.1-2.6 um` for fine-pitch / diffraction-tight alignment) |
| `f/2.0` | `3.70 um` | `4.80 um` | `7.50 um` | `8.80 um` | `<= 3.7 um` (or `<= F * p`) |
| `f/2.8` | `5.18 um` | `6.72 um` | `10.50 um` | `17.25 um` | `<= 5.2 um` (or `<= F * p`) |
| `f/4.0` | `7.40 um` | `9.60 um` | `15.00 um` | `35.20 um` | `<= 7.4 um` (or `<= F * p`) |
| `f/5.6` | `10.36 um` | `13.44 um` | `21.00 um` | `68.99 um` | `<= 10.4 um` (or `<= F * p`) |

- **Coarse-to-fine unidirectional sweep:** Bracket the peak coarsely at `1.0-1.5 x DOF_img`, then sweep unidirectionally at `step_z <= DOF_img / 4` across `>= +- 2 x DOF_img` (`N = ceil(span / step_z) + 1 >= 17` samples; more for smaller steps or wider spans) to eliminate actuator backlash.
- **Exposure lock:** Freeze shutter time, analog/digital gain, and illumination across the entire Z-sweep; AE/AGC drift distorts gradient magnitude and biases the focus peak.

## Noise-Floored Tenengrad Sharpness Metric & Hot-Pixel Prefilter

Uncored squared gradients lock onto hot pixels and read/shot noise on low-contrast targets. Enforce this two-stage pipeline on linear green RAW or linear luma inside the focus ROI:

1. **`3x3` Hot-Pixel Median Prefilter (Mandatory):** Run a `3x3` median filter before Sobel convolution so isolated hot pixels or RTS telegraph defects cannot create massive false squared gradients.
2. **`24 * sigma^2` Tenengrad Noise-Floor Coring:** For `3x3` Sobel kernels `S_x = [[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]]` and `S_y = S_x^T`, each kernel's sum of squared weights is `1+4+1+1+4+1 = 12`. Zero-mean i.i.d. noise of pixel variance `sigma^2` therefore contributes exact expected squared-gradient energy `E[G_x^2 + G_y^2]_noise = (12 + 12) * sigma^2 = 24 * sigma^2`:

```text
T(z) = (1 / N_roi) * sum_{(x,y) in ROI} max(0, G_x(x,y)^2 + G_y(x,y)^2 - k * 24 * sigma^2)
```

| Metric Stage | Parameter / Setting | Engineering Rule |
| --- | --- | --- |
| Input plane | Linear RAW green (Gr/Gb) or linear luma | Never score gamma-encoded or sharpened ISP frames (non-linear lift amplifies shadow noise) |
| Impulse filter | `3x3` median prefilter | Mandatory prior to Sobel gradients to reject single-pixel thermal/RTS defects |
| Noise variance (`sigma^2`) | Measured from Optical Black (OB) / dark frames or flat patch at active gain | Match DN units to the focus ROI; pre-median `sigma` gives a conservative upper-bound floor (or re-measure post-median) |
| Coring floor (`k * 24 * sigma^2`) | `k = 1` removes mean noise energy; `k = 2-3` cuts random tail spikes | Minimum `24 * sigma^2` coring keeps defocused dark frames near zero |

## Parabolic Peak Fit, Contrast Gate & Low-Light SNR Regression

| Acceptance Gate | Formula / Threshold | Reject Condition & Diagnostic Meaning |
| --- | --- | --- |
| 3-point parabolic peak fit | Around discrete peak `(z_0, y_0)` with uniform neighbors `(z_0 - h, y_-)`, `(z_0 + h, y_+)`: `delta_z = 0.5 * h * (y_- - y_+) / (y_- - 2*y_0 + y_+)`, `z_best = z_0 + delta_z` | Reject if peak is on sweep boundary, `(y_- - 2*y_0 + y_+) >= 0` (non-concave), or `abs(delta_z) > 0.5 * h` |
| Peak-to-tail contrast gate | **`T_peak / max(T_tail, eps_floor) >= 2.0`** (peak vs defocused bracket tail after `3x3` median + `24 * sigma^2` coring) | Reject AF lock if `< 2.0x` — indicates flat ROI, clipping/underexposure, sweep too narrow to hit defocus tail, or vibration |
| `4x` low-light noise/SNR regression check | Compare baseline irradiance vs `4x` lower light (`-2 EV`) or `4x` shorter exposure, input-referred to electrons via PTC: `SNR = N_sig / sqrt(n_read^2 + N_sig + (PRNU * N_sig)^2)` | Shot-limited SNR drops `2x` (`-6 dB`) per `4x` light drop; read-noise-limited SNR drops up to `4x` (`-12 dB`). Fail build if read noise, temporal variance, HDR dual-gain crossover knee, or low-light SNR regresses beyond budget |

## TEC Cooling Budget & Dark-Current Doubling Collapse Guard

Silicon dark current doubles every **`6-8 C`** (`I_dark(T) = I_0 * 2^((T_die - T_0) / T_d)`, `E_a ~= 0.6 eV`). A `+24 C` die rise multiplies dark current `8x-16x`, elevating dark shot noise `sqrt(I_dark * t_exp)` and hot-pixel density.

Thermoelectric cooling couples hot and cold sides (**`T_amb -> T_hot -> T_die`**):

```text
Q_hot = Q_cold + P_tec = Q_sensor + Q_parasitic + V_tec * I_tec
T_hot = T_amb + Q_hot * R_th,hs-amb
T_die = T_hot - Delta_T_tec(I_tec, Q_cold) + Q_sensor * R_th,die-cold
```

| Thermal Parameter | Safe Operating Bound | Collapse Mode if Violated |
| --- | --- | --- |
| TEC drive current (`I_tec`) | Cap at `<= 0.65-0.75 * I_max` (never drive into `I_max` saturation) | `I^2 R` Joule heat surges while `COP` drops; `T_hot` climbs faster than `Delta_T_tec`, so more current **warms** `T_die` |
| Hot-side heatsink (`R_th,hs-amb`) | Size for worst-case `Q_hot` at peak `T_amb` (e.g. `40 C`) keeping `T_hot` below TEC limit | Undersized sink drives positive `T_hot -> T_die` runaway and dark-current doubling collapse |
| Closed-loop thermal guard | Log `T_hot`, `T_die`, `I_tec`, and `dT_die / dI_tec`; fold back current if `T_hot > T_hot_max` or `dT_die / dI_tec >= 0` | Uncapped PID winds up to 100% duty during saturation and overheats the die |
| Dew-point floor | Hold `T_die` strictly above cavity dew point unless hermetically sealed with dry purge/desiccant | Condensation fogs cover glass/microlenses and corrodes wire bonds |
| Soak verification gate | 30-min steady-state soak at peak ambient logging `T_hot`, `T_die`, dark current (`e-/s`), and hot-pixel count | Fail if `T_die` climbs post-soak, or dark current exceeds characterized `2^(Delta_T / T_d)` + tolerance (track stricter product caps separately) |

## Troubleshooting

| Observed Symptom | Primary Root Cause | Corrective Action |
| --- | --- | --- |
| AF locks randomly on dark/flat scene | Missing `3x3` median prefilter or un-cored Tenengrad noise floor | Enable `3x3` median + `>= 24 * sigma^2` coring and `>= 2x` peak-to-tail gate |
| Best-focus Z drifts between runs | Bidirectional backlash or `step_z > DOF/4` skipping peak | Sweep unidirectionally at `step_z <= DOF/4` (`<= 2.6 um` at `f/1.4`) + 3-point parabolic fit |
| Noisy or skewed sharpness curve | AE/AGC active during Z-sweep or clipped ROI highlights | Freeze exposure/gain before sweep; keep target below linear saturation |
| Low-light SNR regresses in `4x` check | Elevated read noise, stripe FPN, or HDR dual-gain crossover dip | Re-run PTC at matched gain, inspect OB dark rows for clock/DC-DC coupling, verify gain ratio |
| Dark current rises as TEC duty increases | TEC over-driven past `I_opt` into `T_hot -> T_die` thermal collapse | Cap `I_tec <= 0.7 * I_max`, lower `R_th,hs-amb`, add `T_hot` current-foldback guard |

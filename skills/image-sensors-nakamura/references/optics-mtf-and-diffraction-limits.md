# Optics MTF, Diffraction Limits & Slanted-Edge Testing Reference

Clean-room lookup tables for modulation transfer function (MTF), incoherent system MTF cascading, Airy/Rayleigh diffraction cutoffs, sensor Nyquist matching, and ISO 12233 slanted-edge testing gates.

## 1. Modulation Transfer Function (MTF) & System Cascading

Image contrast (modulation) of a sinusoidal spatial target is `M = (I_max - I_min) / (I_max + I_min)`, and `MTF(f) = M_image(f) / M_object(f)` across spatial frequency `f` (typically `lp/mm` at the sensor plane, or `cycles/pixel`).

- **Cascaded linear incoherent system:**
  ```text
  MTF_sys(f) = MTF_lens(f) * MTF_sensor(f) * MTF_olpf(f) * MTF_motion(f)
  ```
- **Weakest-link & aberration caveats:** Every cascaded stage multiplies contrast strictly downward (values `<= 1`). Do **not** multiply `MTF_diff * MTF_aberration` as separate factors—diffraction and lens aberrations combine coherently inside the optical pupil PSF/OTF, with `MTF_diff(f)` forming the strict physical upper envelope.

## 2. Airy Disk, Rayleigh Criterion & Diffraction Cutoff (`f_c`)

For an ideal aberration-free circular aperture at wavelength `lambda` and working f-number `f/#` (`N`):

- **Airy first-dark-ring radius:** `r_Airy = 1.22 * lambda * (f/#)` (diameter `d_Airy = 2.44 * lambda * (f/#) ~= 1.34 * (f/#) [um]` at `550 nm`).
- **Incoherent cutoff frequency:** `f_c = 1 / (lambda * f/#)` (`lp/mm` with `lambda` in mm; `1,818 / (f/#)` at `550 nm`).
- **Ideal diffraction MTF:** `MTF_diff(nu) = (2/pi) * [arccos(nu) - nu * sqrt(1 - nu^2)]` for normalized frequency `nu = f / f_c` (`0 <= nu <= 1`).
- **Rayleigh resolution limit:** `f_R = 1 / (1.22 * lambda * f/#)` (`nu = 0.820`), where `MTF_diff ~= 0.0894` (`8.94%` contrast).

| Working `f/#` | `d_Airy` at `550 nm` (`um`) | Cutoff `f_c` (`lp/mm`) | Half Cutoff `0.5*f_c` (`MTF = 39.1%`) | Rayleigh `f_R` (`MTF = 8.94%`) |
|---|---:|---:|---:|---:|
| `f/1.4` | `1.88 um` | `1,299 lp/mm` | `649 lp/mm` | `1,065 lp/mm` |
| `f/2.0` | `2.68 um` | `909 lp/mm` | `455 lp/mm` | `745 lp/mm` |
| `f/2.8` | `3.76 um` | `649 lp/mm` | `325 lp/mm` | `532 lp/mm` |
| `f/4.0` | `5.37 um` | `455 lp/mm` | `227 lp/mm` | `373 lp/mm` |
| `f/5.6` | `7.52 um` | `325 lp/mm` | `162 lp/mm` | `266 lp/mm` |
| `f/8.0` | `10.74 um` | `227 lp/mm` | `114 lp/mm` | `186 lp/mm` |
| `f/11` | `14.76 um` | `165 lp/mm` | `83 lp/mm` | `135 lp/mm` |
| `f/16` | `21.47 um` | `114 lp/mm` | `57 lp/mm` | `93 lp/mm` |

## 3. Sensor Nyquist Sampling Limit & Lens-to-Sensor Matching

- **Nyquist frequency:** `f_Nyq = 1 / (2 * p)` (`500 / p_um [lp/mm]`, where `p` is pixel pitch).
- **Pixel-aperture MTF:** A square active pixel of width `w` imposes `MTF_pixel(f) = abs(sin(pi * w * f) / (pi * w * f))`. At 100% fill (`w = p`), `MTF_pixel(f_Nyq) = 2/pi ~= 0.637` (monochrome); Bayer CFA demosaicing further reduces effective R/B sampling bandwidth.

| Pixel Pitch `p` | Nyquist `f_Nyq` (`lp/mm`) | `f/#` for `f_c = 2*f_Nyq` (`MTF_diff = 39%` at `f_Nyq`) | Diffraction Wall `F_diff = 2*p/(1.22*lambda)` (`550 nm`) | Matching Guidance |
|---|---:|---:|---:|---|
| `1.40 um` | `357.1` | `f/2.5` | `f/4.2` | Needs fast low-aberration optics; use ND/shutter over small apertures |
| `2.00 um` | `250.0` | `f/3.6` | `f/6.0` | Avoid stopping past `f/5.6` for peak resolution |
| `2.40 um` | `208.3` | `f/4.4` | `f/7.2` | Sweet spot typically `f/2.8–f/5.6`; diffraction dominates at `f/8+` |
| `3.75 um` | `133.3` | `f/6.8` | `f/11.2` | Balances diffraction tolerance with full-well capacity |
| `5.50 um` | `90.9` | `f/10.0` | `f/16.4` | Forgiving of moderate apertures; verify corner sagittal/tangential split |
| `9.00 um` | `55.6` | `f/16.4` | `f/26.8` | Sensor-limited on most lenses; watch aliasing without OLPF |

- **Matching acceptance gates:** Target usable system contrast **`>= 20–30%` at `0.5 * f_Nyq`** (and `>= 10–20%` at `f_Nyq` for machine-vision metrology). Inspect **sagittal (S) vs. tangential (T)** curves across center, `0.5`, `0.7`, and `0.9` image height: wide S/T divergence signals astigmatism or field curvature even when center MTF looks high.

## 4. Slanted-Edge MTF (ISO 12233 SFR) Test Methodology & Pitfalls

| Test Parameter | Valid Operating Window | Pitfall / Failure Mode |
|---|---|---|
| **Edge tilt angle** | **`4–7 deg`** (nominal `5 deg`) | `0 / 45 / 90 deg` locks phase sampling and fails super-resolved ESF binning |
| **Target contrast ratio** | Moderate **`4:1` to `8:1`** (ISO 12233:2014+ nominal `4:1`) | `> 9:1` breaches the `10–90%` linear window; `100:1` clips ADC/OECF or triggers sharpening |
| **Linearity & ISP state** | Raw linear / OECF-linearized; **sharpening & NR OFF** | Gamma encoding or unsharp masking inflates MTF above `1.0` (invalid) |
| **ROI size & uniformity** | `>= 60–100 px` across x `>= 80–120 px` along edge; `< 5%` light gradient | Narrow ROI truncates PSF tails; uneven lighting tilts ESF baseline |
| **Exposure & SNR floor** | Dark/light levels inside **`10–90%`** linear full scale; **SNR `>= 30–40 dB`** | Low SNR adds a white-noise floor that artificially inflates high-`f` MTF (average frames if needed) |
| **Glare, focus & vibration** | Matte light-trap baffle; through-focus sweep at **`<= DOF/4`** steps; rigid mount | Veiling glare compresses low-`f` contrast; single-shot focus misses true MTF peak |

### Worked Check (`2.4 um` Sensor at `550 nm`: `f/4` vs. `f/8`)
- Sensor Nyquist is `f_Nyq = 1 / (2 * 0.0024) = 208.3 lp/mm`, with `MTF_pixel(f_Nyq) = 0.637`.
- At **`f/4`**: `f_c = 1 / (0.00055 * 4) = 454.5 lp/mm` -> `nu = 208.3 / 454.5 = 0.458` -> `MTF_diff = 0.438`. Even with an ideal lens, `MTF_sys <= 0.438 * 0.637 = 0.279` (`27.9%` at Nyquist).
- Stopping down to **`f/8`**: `f_c = 227.3 lp/mm` -> `nu = 0.917` -> `MTF_diff = 0.029` -> `MTF_sys <= 0.029 * 0.637 = 0.018` (`1.8%`, completely diffraction-blurred despite a sharper geometric DOF).

## Public Sources
- Edmund Optics (*Introduction to Modulation Transfer Function*): https://www.edmundoptics.com/knowledge-center/application-notes/optics/introduction-to-modulation-transfer-function/
- Edmund Optics (*Resolution and MTF Testing*): https://www.edmundoptics.com/knowledge-center/application-notes/imaging/resolution-and-mtf-testing/

---
name: image-sensors-nakamura
version: 1.0.0
description: "Camera optics, CMOS/CCD sensor physics, CRA and microlens matching, PTC lab characterization, colorimetry, canonical ISP pipeline order, and ADC/HDR headroom rules from Nakamura's Image Sensors and Signal Processing for Digital Still Cameras. Optionally composes art-of-electronics."
triggers:
  - "cmos image sensor selection"
  - "photon transfer curve characterization"
  - "isp pipeline ordering"
  - "cra microlens matching"
  - "camera diffraction and depth of focus"
  - "sensor dynamic range and prnu"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: art-of-electronics
    mode: optional
    sections:
      - "Section 1"
    role: "quiet analog sensor rails, LDO/LC filtering, and input protection"
---

# Digital Image Sensor & ISP Engineering Standard (Nakamura, Ed.)

**Source authority:** *Image Sensors and Signal Processing for Digital Still Cameras* (Junichi Nakamura, Ed., CRC Press / Taylor & Francis, 2006).

## Composed Skills
- `art-of-electronics` (optional, Section 1): quiet analog sensor rails, LDO/LC filtering, decoupling, and power-budget headroom.

## Composability Contract
- **Standalone mode:** Load directly for camera sensor selection, lens-to-sensor CRA/diffraction budgeting, 4T CMOS vs. CCD readout architecture, lab sensor characterization (PTC, 60°C dark current, smear, stripe FPN), colorimetry/CCM design, ISP pipeline ordering, AFE/ADC bit-depth sizing, and ISO 12232/12233/14524/15739 quality audits.
- **Companion mode (with optical camera and blueprint workflows):** Governs optical stackup (cover glass + IR-cut thickness, FFD tolerance), sensor selection & BSI/DCG callouts, MIPI CSI-2 bandwidth/isolation rules, and ISP/AFE power-noise budgets.

## Section 1. Imaging Optics, Diffraction & Telecentricity
1. **Diffraction Wall (Avoid Small Apertures on Small Pitch):** Airy disk first-dark-ring radius is `r = 1.22 λ F` (diameter `≈ 1.34 F [µm]` at 550 nm; Rayleigh limit = 8.94% MTF). Once pixel pitch shrinks toward `5–6 × λ` (~2–3.7 µm), stopping down past `F_diff ≈ 2p / (1.22 λ)` softens even a perfect lens. Control bright-light exposure by raising shutter speed or inserting an ND filter instead of stopping down the iris.
2. **Depth-of-Focus Collapse:** Set circle of least confusion `δ ≈ 2.0–2.4 × p`; image-side depth of focus is `Δ = ±F·δ` (dropping to 12–20 µm on compact sensors at F2.8, ~1/6 of 35-mm film). Hold flange focal distance (FFD) and sensor tilt within `Δ`.
3. **Telecentric Exit Pupil & Fast-Lens CRA Matching:** Digital microlenses and birefringent OLPFs are angle-sensitive. Match sensor peripheral microlens shift to the lens's maximum Chief Ray Angle (CRA) across 70–100% diagonal image height, require **BSI** for fast lenses (`f/0.95–f/1.4`, where marginal ray half-angle hits 31.7° at center), and keep total cover-glass + IR-cut thickness `≤ 0.8–1.1 mm` for short-flange rangefinder glass.
4. **OLPF & Target MTF Band:** Birefringent split distance `S = t·(n_e² − n_o²)/(2 n_e n_o)`. Optimize lens MTF aggressively in **30–80% of sensor Nyquist** (`f_N = 1/(2p)`); stopping down fixes spherical/coma/astigmatism/field-curvature/axial-CA but never fixes distortion or lateral CA.
5. **Distinguish Aliasing vs. Lateral CA Without Equipment:** Sensor aliasing tint appears uniformly across the frame including center and shifts hue with edge phase; lateral CA grows radially toward corners and vanishes on edges whose extension line passes through the lens center.

## Section 2. Photodetector Physics, Noise Ceilings & CMOS Architecture
1. **Fundamental SNR & Dynamic Range Equations:**
   - `DR = 20 log10(N_sat / n_read) [dB]`
   - `SNR(N_sig) = 20 log10(N_sig / sqrt(n_read² + N_sig + (PRNU · N_sig)²))`
   - **1% PRNU Hard Wall:** Because PRNU scales linearly with signal while shot noise scales as `sqrt(N_sig)`, 1% linear PRNU caps maximum single-shot SNR at **40 dB** regardless of full-well capacity.
2. **On-Chip Antireflection & Photon Budget:** The bare `SiO2/Si` boundary (`n = 1.45` vs. `3–5`) reflects **20–30%+** of visible light; require an on-chip AR stack (`SiO2/Si3N4/SiO2`, ~30% sensitivity gain). Remember Fossum's 90% photon-loss tax: only ~1 in 10 photons entering a Bayer camera lens becomes a collected photoelectron.
3. **4T Pinned Photodiode + True CDS Is Mandatory:** Reject 3T pixels (uncorrectable `kTC` reset noise ~28 e⁻ and soft-reset image lag). Use a **4T p⁺-pinned photodiode** (`M_TX` + FD): resetting FD first, sampling `V_RST`, then transferring 100% of PD charge cancels both pixel FPN and `kTC` noise (`< 10 e⁻`, `< 1.5–3 e⁻` on modern DCG BSI) while valence-band pinning slashes surface dark current by `~10^7×` (to `~50 pA/cm²` at 60°C).
4. **Column-Parallel CMOS Stripe-Noise Budget:** Correlated row/column stripe noise is **4–5× more visible** than random pixel noise (visible as soon as stripe p–p ≈ pixel RMS). Keep residual column FPN `≤ 20–40%` of pixel temporal noise, isolate analog pixel rails (`V_AA`) on ultra-low-noise LDOs (`< 10 µVrms`) away from MIPI/digital clocks, and drive rows from both sides to kill RC shading.
5. **Power & Shutter Selection:** X–Y addressed CMOS decouples power from die area (2–10× lower power than CCD). For stills-first portable cameras, keep a high-DR 4T BSI DCG rolling-shutter sensor paired with a mechanical shutter or fast-readout (`< 15 ms`) stacked sensor—do not trade 2–3 stops of DR for global shutter unless zero-skew motion/flash sync is mandatory.

## Section 3. Sensor Lab Evaluation & Characterization Protocol
1. **Input-Refer Everything to Electrons via Photon Transfer (PTC):** Never compare sensors in Volts or DN. Subtract two uniform illuminated frames (divide std dev by `sqrt(2)` to cancel FPN), subtract dark variance in quadrature, and regress shot-noise variance against mean signal; the slope is the exact conversion factor `ζ [unit/e⁻]`.
2. **Linear Saturation Exposure (Not Full Saturation):** Measure usable dynamic range up to **linear saturation exposure** (maximum exposure staying within e.g. `±5%` linearity) and the **minimum** pixel saturation across the die—not mean flat saturation.
3. **60°C Worst-Case Dark Current & Defect Screening:** Dark current doubles every **6–8°C** (`E_a ≈ 0.6 eV`). Always characterize average dark current, DSNU, and white-blemish clusters at **60°C die temperature**; screen out contiguous/adjacent defects (which break interpolation).
4. **Evaluation Hygiene & Standards:** Capture raw dummy + Optical Black (OB) rows with all on-board processing disabled; median-filter hot pixels before row/column averaging for stripe FPN; hunt clock/DC-DC "flying-in" noise on a black target at max ISO across temperatures. Benchmark finished cameras against **ISO 12232** (SOS/REI for camera sets; ISO noise speed at S/N=40 + saturation/noise ratio for raw sensors), **ISO 12233** (slanted-edge SFR), **ISO 14524** (circular OECF), and **ISO 15739** (unweighted DSC noise).

## Section 4. Colorimetry, Canonical ISP Pipeline & ADC Headroom
1. **Mandatory IR-Cut & Non-Linear CCM Calibration:** Silicon responds to ~1100 nm; always fit a sharp IR-cut filter (~650–680 nm). Never optimize a 3×3 CCM purely by linear least-squares XYZ error (degrades shadows because lightness scales as `Y^(1/3)`), and never calibrate against 3/4-ink printed charts (overfits to printer colorants). Enforce CCM row sums = 1 to preserve neutral grays.
2. **Scene-Referred vs. Output-Referred Split (ISO 22028-1):** Keep colorimetric characterization + white balance in **scene-referred** linear space; isolate subjective **color rendering** (memory color, contrast, preferred skin/foliage) into a dedicated stage producing **output-referred** sRGB / Display-P3.
3. **Canonical ISP Order:**
   1. OB black-level subtraction + defect-pixel replacement
   2. Per-channel 2D/radial Lens Shading Correction (`1/cos^n θ`, `n ≈ 3–5`) for R/Gr/Gb/B independently
   3. Linear White Balance (or pre-ADC pixel-rate analog PGA WB to equalize quantization across R/G/B)
   4. Green-guided directional Demosaicing (avoid naive bilinear, which injects cyclic pattern noise)
   5. 3×3 CCM + highlight **Chroma Clipping** (desaturate when 1–2 channels clip to prevent magenta/cyan casts)
   6. Tone Curve / Gamma encoding (`γ ≈ 0.45`)
   7. RGB → YCbCr, chroma/luma NR, luminance-only Unsharp Masking, distortion correction, and compression / RAW bypass
4. **ADC Bit-Depth Headroom (>10× Digital Gamma Lift):** Because digital gamma amplifies shadows by `>10×` relative to highlights, matching a linear ADC to sensor DR (e.g., 10-bit for 60 dB) causes shadow banding and color blotches (and `-2 EV` underexposure in 8-bit Exif collapses to 6-bit). Require **12-bit minimum** for consumer stills and **14–16-bit linear ADC** (with `DNL ≤ ±0.5 LSB`, `INL ≤ ±1 LSB`) for pro shadow recovery and HDR.
5. **Hardware Partitioning & MIPI Bandwidth:** Hardwired pixel-rate ASIC pipelines (27–100 MHz) beat 500 MHz–GHz DSPs in energy per picture; use a hybrid SoC (hardwired front-end ISP + programmable DSP/NPU + clean RAW12/RAW14 bypass). Size MIPI CSI-2 links by `Bitrate = W × H × B × fps × (1.10–1.20)`.

## Reference Tables
- [Optics MTF, Diffraction Limits & Slanted-Edge Testing](references/optics-mtf-and-diffraction-limits.md) — system MTF cascading, Airy/Rayleigh diffraction cutoff, pixel Nyquist matching, and ISO 12233 slanted-edge gates (see also [Autofocus & Dark-Noise Gates](references/hdr-autofocus-and-sensor-noise-gates.md)).

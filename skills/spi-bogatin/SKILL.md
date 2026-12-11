---
name: spi-bogatin
version: 1.0.0
description: "High-speed PCB signal and power integrity rules from Eric Bogatin's Signal and Power Integrity — Simplified (3rd Ed.): rise-time bandwidth budgeting, source series termination for round-trip reflections and ringing, dielectric vs copper insertion-loss budget, via stub backdrill ceilings, NEXT/FEXT crosstalk, S-parameters, and FDTIM PDN decoupling."
triggers:
  - "signal integrity review"
  - "bogatin rules of thumb"
  - "dielectric loss vs copper loss insertion-loss budget"
  - "source series termination from line impedance and driver resistance"
  - "via stub backdrill ceiling"
  - "pdn anti-resonance decoupling"
  - "next and fext crosstalk"
  - "s-parameter tdr diagnostics"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: printed-circuits-coombs
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
    role: "high-Tg symmetric stack-up and controlled-impedance fab baseline"
  - skill: emc-engineering-ott
    mode: optional
    sections:
      - "Mandatory Physical Invariants (Hard Gates)"
    role: "return-path integrity, PDN, and ESD bonding invariants"
---

# Signal & Power Integrity Design Standard (Eric Bogatin, 3rd Ed.)

**Source authority:** *Signal and Power Integrity — Simplified* (Eric Bogatin, 3rd Edition, Prentice Hall, 2018).

## Composed Skills
- `printed-circuits-coombs` (optional, Sections 1–2): high-Tg symmetric stack-up and controlled-impedance fab baseline.
- `emc-engineering-ott` (optional, Mandatory Physical Invariants): return-path continuity, mixed-signal placement, PDN, and ESD bonding invariants.

## Composability Contract
- **Standalone mode:** Load directly for high-speed PCB stack-up design, rise-time/bandwidth budgeting, return-path audits, termination and via-stub sizing, lossy FR4 vs. low-Df laminate selection, NEXT/FEXT crosstalk mitigation, differential-pair routing and skew budgets, S-parameter diagnostics, and FDTIM PDN decoupling design.
- **Companion mode (with PCB layout and hardware blueprint workflows):** Governs high-speed stack-up tables, controlled-impedance callouts, via-spacing/backdrill rules, differential-pair termination schematics, and PDN decoupling/plane-cavity BOM and layout notes.

## Section 1. Bandwidth, Rise Time & Verification Discipline
1. **Rule #0 (Slowest Legal Rise Time):** Always use the longest rise time your timing budget permits. SI/PI/EMC failures scale with edge rate (`dV/dt`, `dI/dt`), not clock frequency; interconnects stop being transparent above `F_clock ≈ 100 MHz` or `RT < 1 ns`.
2. **Bogatin's Rule #9:** Never perform a simulation or lab measurement without first anticipating the result using a rule of thumb. Any mismatch is a mandatory stop-and-diagnose signal before proceeding.
3. **Bandwidth Budgeting:** Signal bandwidth `BW [GHz] ≈ 0.35 / RT [ns]` (or conservative `BW ≈ 5 × F_clock` if RT is unknown). Keep interconnect and oscilloscope bandwidth `≥ 2 × BW_signal` (`RT_interconnect < 0.5 × RT_signal`) to hold rise-time degradation under 10%.
4. **EMI Harmonic Floor:** Every odd harmonic up to `BW ≈ 0.35 / RT` contributes equally to common-mode EMI (`1/f` decay × `f` radiation efficiency = constant); suppress trace ringing and control edge rate first.
5. **SPICE Impedance Sweep Trick:** Drive any network with a `1 A` AC current source; the resulting voltage magnitude/phase in Volts equals `Z(ω)` in Ohms directly.

## Section 2. Return Paths, Inductance & Via Geometry
1. **Forget Ground — Think Return Path:** Every signal is a loop of signal conductor + adjacent return plane bridged by displacement current at the moving edge (`v ≈ 6 in/ns` in FR4; electron drift is ~1 cm/sec). Never route high-speed traces across reference-plane splits; keep return-plane width `≥ 3 × w` (within 1% of infinite plane).
2. **Adjacent Plane Hijack:** A signal trace always couples primarily to its immediately adjacent plane regardless of that plane's DC voltage. When a signal via switches between same-voltage reference planes, place an adjacent return via; when switching between different-voltage planes, rely on thin plane-to-plane dielectric spacing (discrete caps fail above ~1 GHz due to ≥0.5 nH ESL).
3. **Opposite vs. Same-Current Via Spacing Rule:** Partial mutual inductance drops below 10% when spacing exceeds length (`s > Len`). Space **same-direction** vias (PWR-PWR or GND-GND) `s ≥ Len` to prevent additive mutual L; pack **opposite-direction** vias (PWR-GND or SIG-RET) `s << Len` to cancel loop fields and cut ground bounce >50%.
4. **Plane & Wire Inductance Quick Numbers:** Wire/via partial self-L `≈ 25 nH/in` (`~1 nH/mm`). Plane-pair sheet loop inductance `L_sq = 32 pH/mil × h_mils` (independent of square size), multiplied ~4× by via point-contact spreading inductance; a via antipad field with 50% open area raises plane loop L by ~50%.

## Section 3. Transmission Lines, Reflections & Discontinuities
1. **50 Ω FR4 Invariants:** `C_L ≈ 3.3–3.5 pF/in`, `L_L ≈ 8.3 nH/in`, `TD ≈ 170 ps/in`; microstrip `h ≈ w/2`, stripline `b ≈ 2w`. Account for solder mask lowering microstrip `Z_0` by ~2 Ω/mil (up to +20% `C_L`).
2. **When to Terminate & Stub Ceiling:** Terminate whenever `TD > 0.20 × RT`, simplifying in FR4 to `Len_max [in] ≈ RT [ns]` for unterminated traces, neck-downs, and stubs. Keep impedance tolerance within `±10%` to hold reflection noise `< 5%`.
3. **Source-Series Termination (Point-to-Point):** Use `R_series = Z_0 − R_source` right at the driver; expect a half-amplitude shelf at the source lasting `2 × TD` (never place mid-line receivers near the driver).
4. **Discontinuity & Compensation Budgets (50 Ω):**
   - Max mid-line capacitive discontinuity: `C_max [pF] < 4 × RT [ns]`; delay adder `ΔTD ≈ 25 ps/pF`.
   - Max mid-line inductive discontinuity: `L_max [nH] < 10 × RT [ns]`; delay adder `ΔTD ≈ 10 ps/nH` (axial resistor ~10 nH usable to ~1 ns RT; SMT 0603 ~2 nH usable to ~0.2 ns RT).
   - **90° Corners:** Not an EMI source; sole discontinuity is `C_corner ≈ 2 fF × w_mils` (negligible until ~3 ps RT).
   - **Inductive Compensation:** Counter unavoidable series inductance `L_1` by adding `C_1 = L_1 / Z_0^2` split equally (`C_1 / 2` on each side) to emulate a 50 Ω segment.
   - **Quarter-Wave Via Stub Ceiling:** Keep unused via stubs `Len_stub < 300 / BR [Gbps]` mils (e.g., `< 60 mils` at 5 Gbps); otherwise backdrill, use blind/microvias, or route top-to-bottom.

## Section 4. Lossy Lines, Crosstalk & Differential Pairs
1. **Lossy-Line Wall (~1 GHz on FR4):** Only *frequency-dependent* loss (skin-effect `∝ √f`, dielectric `∝ f`) degrades rise time (~10 ps/in in FR4) and causes ISI. Dielectric attenuation (`α_diel ≈ 2.3 × f_GHz × Df × √Dk` dB/in, ~0.1 dB/in/GHz in FR4) is **independent of trace geometry**—above ~1 GHz, widening traces stops helping; switch to lower-Df laminate. Budget ~10 dB raw channel loss, ~15 dB with CTLE, up to ~35 dB with CTLE+FFE+DFE.
2. **Crosstalk (NEXT vs. FEXT):**
   - **NEXT** saturates at `L_sat = 0.5 × v × RT` (~0.3 in for 100 ps RT in FR4) and is independent of RT and length past `L_sat`. Use `≥ 2W` spacing for `< 5%` NEXT and `≥ 3W` for `< 1%` NEXT (making room for a guard trace already achieves `3W` spacing).
   - **FEXT** exists only from dielectric inhomogeneity: route sensitive high-speed buses on internal **stripline** layers for zero FEXT.
3. **Differential Pairs & Common-Mode EMI:**
   - On PCBs, each differential leg returns through the **reference plane** beneath it (not its partner trace) unless plane distance `h ≥ 2 × pair span`.
   - Keep intra-pair skew `< 20% UI` (`ΔL < 0.2 × v / BR`; `< 240 mils` at 5 Gbps, `< 120 mils` at 10 Gbps).
   - Use tight coupling (`s = w`) for density/cost/connectors; use loose coupling (`s ≥ 2w–3w`) above 10 Gbps for ~30% wider traces and lower conductor loss.
   - Just **3 µA** of common-mode current at 100 MHz on a 1 m external cable fails FCC Class B: eliminate asymmetries, use Pi/Tee or on-die `V_tt` termination to terminate common mode, bond cable shields 360° to chassis, and add common-mode chokes.
4. **S-Parameter Quick Checks:** Standardize odd-left/even-right ports (`1→2`, `3→4`) at 50 Ω. Return loss must exceed `−10 dB` before denting lossless `S_21` by 0.5 dB; mine `S_11`/TDR for impedance discontinuities, `S_DD21` for via-stub notches, and `S_CD21` for mode conversion.

## Section 5. Power Distribution Network (FDTIM PDN Design)
1. **Target Impedance:** Size PDN impedance ceiling `Z_target = (V_rail × ripple_fraction) / I_transient_max` across the full frequency band from DC (VRM) through bulk caps, board planes, MLCCs, package, to on-die capacitance.
2. **Planes Are Inductance Highways, Not Capacitors:** FR4 plane capacitance (`~100 pF/in²` at 10 mils) is 4 orders of magnitude too small to decouple an ASIC. Pack power/ground planes closely (`2–4 mils`) to minimize loop inductance, not to harvest capacitance.
3. **An MLCC Is an Inductor with a DC Block:** Above self-resonance, all same-package MLCCs have identical impedance set 100% by **mounting loop ESL** (typically ~2 nH; target `< 1 nH` via short wide traces, via-in-pad, and planes near the top surface). Size parallel count by `N_caps = L_loop_single / L_target`.
4. **Control Peaks, Ignore Dips:** Self-resonant dips are irrelevant; **parallel anti-resonant peaks** between dissimilar cap values or between MLCC ESL and plane capacitance cause rail collapse. Use controlled ESR damping and SPICE impedance sweeps to keep every peak below `Z_target`. Never trust "it boots with caps removed" as a PDN test—failures trigger only when workload `dI/dt` excites a peak frequency.

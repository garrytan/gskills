# Power Supplies, Voltage References, Oscillators & PLL Clocking Reference

Quantitative design equations, stability criteria, thermal/SOA checks, and jitter budgets for linear/LDO regulators, switching converters, references, quartz oscillators, and PLLs.

## Linear Regulators, LDO Stability & Thermal / SOA

| Topic | Equation / Window | Practical Rule |
|---|---|---|
| Adjustable 3-terminal (LM317 class) | `V_out = 1.25*(1 + R2/R1) + I_adj*R2` (`I_adj ≈ 50 uA`) | Size `R1` for the part's guaranteed `I_min` (`<= 120 ohm` for LM317 `10 mA` max, `<= 240 ohm` for LM117 `5 mA` max, or add a dedicated load); bypass ADJ with **10 uF** for ~80 dB 120 Hz PSRR |
| Linear protection diodes | `D1` (1N4004, OUT->IN) for `C_out >= 25 uF`; `D2` (1N4004, ADJ->OUT) with `C_adj` | `D1` discharges `C_out` when **`V_in` falls/shorts faster than `V_out`**; `D2` discharges `C_adj` when **`V_out` is shorted** |
| Dropout classes | NPN Darlington (78xx/317): `1.5–2.5 V`; quasi-LDO: `~1 V`; PNP/PMOS LDO: `0.05–0.5 V` | Always verify dropout at the **input ripple valley** or battery end-of-discharge voltage |
| LDO output-cap ESR stability | Legacy PNP LDOs need ESR inside window (e.g., `0.1–10 ohm`); ceramic-stable LDOs need min effective `C` | Low-ESR MLCC (~5 mohm) makes legacy LDOs oscillate at 100 kHz–1 MHz; account for DC-bias derating on ceramic-stable LDOs |
| PSRR roll-off vs. frequency | 60–80 dB at 120 Hz, falling `~20 dB/dec` past loop BW -> only **20–40 dB at 1–2 MHz** | Pre-filter switcher rails with ferrite/LC or capacitance multiplier ahead of quiet analog LDOs; current-reference LDOs (LT3042 class) prevent output noise scaling with `V_out` |
| Linear power & thermal network | `P_D = (V_in - V_out)*I_load + V_in*I_q`; `T_J = T_A + P_D*(theta_JC + theta_CS + theta_SA)` | Keep `T_J <= 0.8 * T_J,max` (<=110 °C for 125–150 °C silicon); 1 sq in of 2 oz Cu + vias cuts DPAK `theta_JA` from ~90 to ~40 °C/W |
| Unregulated bulk & hold-up | `dV_pp ≈ I_load / (2 * f_line * C)`; hold-up `t = C * dV / I` | Peak diode charging pulses are 5–10x DC load; size transformer VA at `1.5–1.8x` DC watts |
| Fault protection | SCR crowbar trips fuse on regulator short; foldback cuts short-circuit current inside SOA | Check bipolar **second breakdown** SOA at full `V_in`; note foldback can latch at startup into constant-current/capacitive loads |

## Switching Converter Topologies (Ideal CCM)

| Topology | Ideal Conversion Ratio | Inductor / Current Profile | Control & Layout Guardrail |
|---|---|---|---|
| **Buck** | `V_out = D * V_in` | `dI_L = (V_in - V_out)*D / (f*L)`; pulsed input, continuous output | Tight input-cap + high/low FET hot loop; place low-ESR MLCCs right at `V_in`/GND |
| **Boost** | `V_out = V_in / (1 - D)` | Continuous input, pulsed output (high output-cap RMS stress) | Right-half-plane (RHP) zero limits loop bandwidth; output diode + cap form the hot loop |
| **Inverting buck-boost** | `V_out = -V_in * D / (1 - D)` | Pulsed input and pulsed output | High switch voltage stress `V_in + abs(V_out)`; RHP zero present in CCM |
| **Flyback (isolated)** | `V_out = V_in * (N_s/N_p) * D / (1 - D)` | Coupled-inductor air gap stores `0.5 * L_p * I_pk^2` per cycle | Requires RCD/TVS clamp snubber for leakage-inductance spike; optoisolated feedback for offline galvanic safety |
| **Charge pump** | `+2x`, `-1x`, `+1.5x` (tens of mA) | Inductorless; `R_out ∝ 1 / (f * C)` | Injects switching ripple into quiet rails if unfiltered |

- **Control & DCM:** Current-mode control gives cycle-by-cycle limiting and single-pole response, but **needs slope compensation above `D = 50%`** against subharmonic oscillation. Light-load PFM/burst shifts ripple into audio bands — force PWM/CCM or follow with a low-noise LDO (two-stage switcher >85% eff + analog LDO).

#### Hot-Plug & Inrush Verification (Non-Tautological)

| Check / Gate | Quantitative Rule | Automatic FAIL Trap |
|---|---|---|
| Stimulus injection | Apply a **`<= 100 ns`** step at the input connector **upstream of `L_cable`** | Any SPICE/bench test masking ringing behind a DC-divider peak or slow supply (**automatic FAIL**) |
| Unloaded ringing window | Hold downstream eFuse / load switch **OFF during `0..200 us`** | Any SPICE/bench test masking cable ringing behind a pre-connected load (**automatic FAIL**) |
| Input RC snubber damper | Add parallel damping branch with **`C_d >= 4 * C_in`** and **`R_d ≈ sqrt(L / C_in)`** (e.g., high-ESR electrolytic/tantalum or discrete `R_d + C_d`) | Bare low-ESR MLCCs ring to ~2x `V_in` on hot-plug |
| Boundary TVS clamp | Place a **connector-side TVS** directly at the cable/board boundary ahead of the input stage | Relying on downstream regulator abs-max without a boundary clamp fails cable-disconnect/hot-plug surges |

#### Voltage References

| Reference Type | Typical `V_ref` / Drift | Best Use & Caution |
|---|---|---|
| Temperature-compensated Zener | `5.6–6.2 V` (tunneling cancels avalanche) | Shunt resistor must still supply min `I_Z` at max load current |
| Buried (subsurface) Zener | `6.9–7.1 V`, lowest noise & sub-ppm/°C | Metrology-grade ADCs/DACs (needs >7–10 V supply headroom) |
| Bandgap (`V_BE + K*V_T`) | `1.22–1.25 V`, `5–50 ppm/°C` | Standard 3-terminal series reference for 12–16-bit embedded systems |
| JFET pinch-off / floating-gate | `2.048–5.0 V`, low drift at micropower | Battery-powered precision telemetry |

## Oscillators, Quartz Crystals, PLLs & Clock Jitter

| Circuit / Metric | Formula | Engineering Guardrail |
|---|---|---|
| 555 astable / monostable | `t_hi = 0.693*(R_A+R_B)*C`, `t_lo = 0.693*R_B*C`, `f = 1.44/((R_A+2*R_B)*C)`, `t_w = 1.1*R*C` | Classic bipolar NE555 pulls **100–400 mA** shoot-through spikes per edge; use CMOS (LMC/TLC/ICM7555) for quiet or battery boards |
| Wien-bridge sine oscillator | `f_0 = 1 / (2*pi*R*C)`, required gain `G = 1 + R_f/R_g = 3` | Barkhausen `abs(A*beta) = 1`, `0 deg`; use soft AGC (JFET/thermistor/soft diode) for <0.01% THD |
| Pierce crystal load capacitors | `C_L = (C1*C2)/(C1+C2) + C_stray` (`C_stray ≈ 2–5 pF`) | Symmetric caps: `C1 = C2 = 2*(C_L - C_stray)` using C0G/NP0; always use **unbuffered** inverter (`74HCU04`), never buffered `74HC04` |
| Crystal startup & drive | Negative resistance `abs(R_neg) >= 5 * ESR`; `P_xtal = I_rms^2 * ESR` | Keep `P_xtal` below rating (10–100 uW for small SMD crystals) with series `R_s` to avoid aging/fracture |
| Type-II PFD/CP 2nd-order PLL | `omega_n = sqrt((I_cp * K_VCO) / (2*pi * N * C1))`, `zeta = omega_n * R1 * C1 / 2` | Target `zeta = 0.7–1.0` (45–60 deg PM), `C2 ≈ C1/10` ripple cap, loop BW `f_BW <= f_ref / 10` |
| PLL phase-noise transfer | Inside `f_BW`: reference noise scaled by `+20 log10(N)` dB; outside `f_BW`: VCO noise | Set `f_BW` near crossover of scaled reference noise and free-running VCO noise |
| Jitter-limited ADC SNR | `SNR_jitter = -20 log10(2*pi * f_in * t_j,rms)` | Supply ripple on clock/VCO rails converts directly into phase jitter — feed clocks from dedicated LDO |
| DDS output frequency | `f_out = (M / 2^N) * f_clk` | N-bit phase accumulator; follow DAC with reconstruction lowpass |

#### Worked Check — Pierce Crystal & ADC Jitter
1. Crystal spec `C_L = 12 pF` with `C_stray = 3 pF` -> `C1 = C2 = 2*(12 - 3) = 18 pF` C0G caps.
2. Sampling a `100 MHz` IF sinusoid with `t_j,rms = 1 ps` limits SNR to `-20 log10(2*pi * 1e8 * 1e-12) = 64.0 dB` (~10.3 ENOB regardless of ADC bit depth).

## Troubleshooting
- **Probing crystal pins with 10x passive probe (~12 pF):** Detunes or stalls oscillation; measure on a buffered clock output or use a `< 1 pF` active FET probe.
- **RC monostables (555/74HC123) on noisy signals:** Drift with cap tolerance and retrigger on EMI glitches; use a crystal + synchronous digital counter whenever a system clock exists.
- **Buffered inverter in Pierce oscillator:** 3-stage gain excites 3rd/5th overtone oscillation or overdrives the quartz blank.
- **Battery check unloaded:** Open-circuit voltage hides internal resistance `R_bat`; measure terminal voltage under real peak pulse load to verify `V_oc - I_peak*R_bat > UVLO`.

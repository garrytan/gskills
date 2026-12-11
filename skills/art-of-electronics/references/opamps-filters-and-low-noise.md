# Op-Amps, Active Filters, Low-Noise Design & Photodiode TIAs Reference

Precision op-amp error budgets, capacitive-load stability, Sallen-Key active filter sizing, fundamental noise-floor equations, amplifier noise matching, and transimpedance amplifier (TIA) stabilization.

## Op-Amp Core Equations & Error Budgets

| Parameter / Topology | Formula | Design Constraint |
|---|---|---|
| Inverting / noninverting gain | `G = -R2/R1` (noise gain `1+R2/R1`); `G = 1 + R2/R1` | Loop gain `>= 10` (20 dB) at `f_max`: require `f_T >= 10 * G_noise * f_max` |
| Closed-loop & full-power BW | `f_-3dB = f_T / G_noise`; `f_FP = SR / (2*pi*V_pk)` | 0.01% settling takes `~9.2 * tau` (single-pole) plus slew time |
| Difference-amp CMRR | `CMRR ≈ (1 + G) / (4 * eps)` (`eps` = resistor tolerance) | 1% resistors at `G = 1` yield only **34 dB**; 0.1% yield **54 dB**; use laser-trimmed INA ICs (80–130 dB) |
| 3-op-amp INA gain | `G = 1 + 2 * R_F / R_G` | Internal nodes swing `V_CM +/- G*V_diff/2`; check datasheet diamond plot at high gain |
| Input-referred error budget | `V_err = V_OS + I_B*(R_s+ - R_s-) + (dV_OS/dT)*dT + V_CM/CMRR + dV_S/PSRR + e_n,pp` | Match `R_s+` and `R_s-` **only** for uncompensated bipolar inputs (hurts CMOS/JFET and bias-cancelled inputs!) |
| CMOS/JFET `I_B` temperature scaling | Doubles roughly every **10 °C** | `1 pA` at 25 °C becomes `~64–100 pA` at 85 °C (`6.4 mV` across `100 Mohm`) |
| Capacitive-load stabilization | Output `R_o` + `C_L` adds pole at `1 / (2*pi*R_o*C_L)` | Isolate with `R_iso = 20–100 ohm` outside loop, or in-loop `C_f` feedback before `R_iso` with DC feedback after |
| Bare differentiator fix | Raw `C_in` + `R_f` adds 90 deg loop lag and peaks noise | Add small input series `R_in` and feedback `C_f` to cap high-frequency gain |

### Notes
- **RRIO crossover distortion:** Rail-to-rail input stages switch between parallel n/p input pairs ~1.0–1.5 V below `V+`, causing up to mV offset jumps and THD spikes. Keep `V_CM` within one pair (inverting stage fixes `V_CM`) or use zero-crossover charge-pump inputs.
- **Auto-zero / chopper amplifiers:** Achieve `V_OS < 5 uV` and negligible `1/f` noise, but inject nA switching spikes into high-Z sources (causing mV ripple at `f_chop` that aliases into ADCs) and suffer millisecond overload recovery.
- **Input-before-power latch-up:** Driving an op-amp input past `+V_S + 0.7 V` or `-V_S - 0.7 V` while rails are unpowered can trigger destructive latch-up; clamp exposed sensor inputs with Schottky diodes plus series current-limiting resistors.
- **Composite loops:** Pair a low-`V_OS` precision op-amp with a wideband fast op-amp inside one feedback loop when no single IC meets both DC accuracy and bandwidth.

## Active Filters (VCVS / Sallen-Key) & Domain Boundaries

| Filter Technology | Useful Frequency Range | Key Design Rules |
|---|---|---|
| Active RC (op-amp) | **DC (0 Hz) to ~100 kHz** | Unity-gain equal-R Sallen-Key: pole frequency `f_0 = 1 / (2*pi*R*sqrt(C1*C2))`, `Q = 0.5*sqrt(C1/C2)` (`f_-3dB = f_0` at Butterworth `Q = 0.707` with `C1/C2 = 2`; equal-C gives `Q = 0.5`, `-6.02 dB` at `f_0`, `f_-3dB = 0.644*f_0`) |
| Passive LC | **~100 Hz to ~300 MHz** | Too bulky below ~100 Hz; winding/stray parasitics dominate above ~300 MHz |
| Switched-capacitor IC | Audio / sub-100 kHz tunable | Always follow with a passive RC lowpass to strip **10–25 mV** of clock feedthrough |

- **GBW margin for active filters:** Require op-amp `GBW >= 100 * Q * f_0` to hold accurate pole locations on high-Q stages.
- **Sallen-Key HF feedthrough:** Stopband attenuation leaks back up at high frequency because op-amp `Z_out` rises past `f_T`; add a passive RC pole ahead of an ADC.
- **Anti-aliasing response choice:** Use **Bessel** (linear phase, minimal overshoot) or **Butterworth** (maximally flat) for step/pulse/encoder signals; avoid Chebyshev ripple on step-like waveforms.

## Fundamental Noise Sources & Optimal Noise Matching

| Noise Mechanism | Equation | Quantitative Anchor (290–300 K) |
|---|---|---|
| Johnson (thermal) resistor | `e_n = sqrt(4*k*T*R)`, `i_n = sqrt(4*k*T/R)` | `1 kohm = 4.0 nV/rtHz`, `10 kohm = 12.8 nV/rtHz`, `1 Mohm = 128 nV/rtHz` |
| Shot noise (DC barrier current) | `i_n,shot = sqrt(2 * q * I)` (`q = 1.60e-19 C`) | `1 mA -> 17.9 pA/rtHz`; `1 uA -> 0.566 pA/rtHz` |
| Total input-referred density | `e_tot = sqrt(4*k*T*R_s + e_n^2 + (i_n*R_s)^2)` | Uncorrelated sources always add in quadrature (RSS) |
| Optimal noise resistance | `R_n = e_n / i_n` | Noise figure `NF = 10 log10(1 + (e_n^2 + (i_n*R_s)^2)/(4*k*T*R_s))` is minimized at `R_s = R_n` |
| Equivalent noise bandwidth (ENBW) | 1-pole LPF: `1.57 * f_3dB`; 2-pole Butterworth: `1.11 * f_3dB` | Peak-to-peak Gaussian noise `≈ 6.0–6.6 * V_rms` |
| BJT voltage & current noise | `e_n = sqrt(4*k*T*(r_bb' + r_e/2))`, `i_n = sqrt(2*q*I_B)` | Tune `I_C` so `R_n ≈ R_s` |

#### Amplifier Input Stage Selection Matrix

| Source Impedance `R_s` | Winning Input Stage | Typical `e_n` / `i_n` / `1/f` Corner | Notes |
|---|---|---|---|
| `< 100 ohm` | Step-up signal transformer (`R_eff = n^2 * R_s`) or `N` paralleled BJTs | `e_n / sqrt(N)`, `i_n * sqrt(N)` | Paralleling trades lower `e_n` for higher `i_n` and `C_in` |
| `100 ohm – 10 kohm` | Low-`r_bb'` BJT (e.g., LT1028 / AD797 / MAT12 class) | `0.8–1.5 nV/rtHz`, `1–2 pA/rtHz`, low `1/f` | Fails badly above ~20 kohm because `i_n * R_s` dominates |
| `10 kohm – 100 Mohm` | JFET (e.g., LSK170 / OPA827 / ADA4817 class) | `1–5 nV/rtHz`, `fA/rtHz`, `10–100 Hz` `1/f` | Best broadband low-frequency choice for medium/high-Z sensors |
| `> 100 kohm` (wideband or chopped) | CMOS / auto-zero | `fA/rtHz`, high `1–100 kHz` unchopped `1/f` | Chopped for DC precision; unchopped CMOS noisy at audio/sub-kHz |

## Photodiode Transimpedance Amplifiers (TIA) & Quiet Rails

Let `C_tot = C_pd + C_in,diff + C_in,cm + C_stray`. Without feedback capacitance `C_f`, the feedback pole `f_z = 1 / (2*pi*R_f*C_tot)` causes loop gain to cross unity at `-40 dB/dec` and oscillate.

| TIA Design Quantity | Equation | Mitigation / Sizing Rule |
|---|---|---|
| Optimal `C_f` (`Q = 0.707`, ~65 deg PM) | `C_f = sqrt(C_tot / (pi*R_f*f_T))` (for `C_f << C_tot`) | Accounts for 0603 resistor stray `C_p ≈ 0.15–0.3 pF` (`10 Mohm` self-rolls off at 50–100 kHz) |
| Closed-loop `-3 dB` bandwidth | `f_-3dB ≈ sqrt(f_T / (2*pi*R_f*C_tot))` | Clear ground copper under summing node and add driven guard ring to cut `C_stray` |
| Equivalent input current noise | `i_eq(f) = sqrt(4kT/R_f + i_n^2 + 2q*I_dark + (e_n/R_f)^2 + (2*pi*f*e_n*C_tot)^2)` | `e_n*C` noise rises `+20 dB/dec` above `f_z`; integrated noise scales as **`f_BW^(3/2)`**! |
| Large-`C_pd` neutralization | Reverse-bias photodiode (cuts `C_pd` 3–10x; raises `I_dark`, doubling every 7–10 °C) | Add discrete JFET cascode or active bootstrap so `dV_pd ≈ 0` and `C_pd` draws negligible AC current |
| Quiet rail & narrowband recovery | Capacitance multiplier: emitter follower + base RC (`C_eff = beta * C`, >60 dB audio/kHz rejection, ~1 V headroom) | Lock-in synchronous demodulation above `f_c,1/f` collapses ENBW to `~1/(4*tau)` |

## Troubleshooting
- **No post-TIA lowpass before ADC:** Rising `+20 dB/dec` `e_n*C` noise aliases from out-of-band straight into baseband.
- **Noisy switcher bias on photodiode cathode:** Ripple couples directly into the summing node via `I = C_pd * dV/dt`; heavily RC-filter the bias rail.
- **Uncompensated TIA looks like DC offset:** Violent MHz oscillation often reads as a steady offset error on a slow multimeter — always inspect with an oscilloscope.
- **Phase reversal on overdrive:** Exceeding negative `V_CM` on legacy JFET/bipolar op-amps flips output polarity and latches closed-loop servos to the rail.

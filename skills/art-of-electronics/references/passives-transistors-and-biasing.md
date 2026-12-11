# Passives, Discrete Transistors & Power MOSFET Biasing Reference

Quantitative lookup tables, small-signal equations, and failure thresholds for linear networks, non-ideal passive components, BJT/JFET biasing, and power MOSFET switching.

## Linear Networks, Decibels & Reactive Passives

| Quantity | Formula | Practical Design Rule |
|---|---|---|
| Thévenin voltage divider | `V_th = V_in * R2 / (R1 + R2)`, `R_th = (R1 * R2) / (R1 + R2)` | Keep `R_th <= R_load / 10` (<10% droop) or `<= R_load / 100` (<1% error) |
| Power / voltage decibels | `dB_P = 10 log10(P2/P1)`, `dB_V = 20 log10(V2/V1)` | `+3 dB = 2x P` (`1.414x V`); `+6 dB = 2x V`; `0 dBm = 1 mW` (`0.224 V_rms` in `50 ohm`) |
| Sinusoid RMS | `V_rms = V_pk / sqrt(2) = V_pp / (2*sqrt(2))` | Always check peak swing against rail headroom, not RMS |
| RC step & 10-90% rise | `tau = R * C`, `t_r = 2.2 * R * C` | Single-pole corner `f_3dB = 1 / (2*pi*R*C)`, `-20 dB/dec`, `+/-45 deg` |
| Integrator / differentiator | LPF integrates when `f >> f_3dB`; HPF differentiates when `f << f_3dB` | Buffer cascaded RC stages or scale stage 2 impedance `>= 10x` stage 1 |
| Diode small-signal `r_d` | `r_d = V_T / I_D ≈ 25 mV / I_D` (at 25 °C) | Si `V_f ≈ 0.6–0.7 V`; Schottky `0.2–0.4 V` (higher reverse leakage at heat) |
| Rectifier peak-to-peak ripple | `dV_pp ≈ I_load / (f_ripple * C)` | `f_ripple = 2 * f_line` (full-wave) or `f_line` (half-wave) |
| Inductive flyback decay | `t_decay ≈ L * I_0 / V_clamp` | Anti-parallel diode clamps at `V_f`; add series Zener `V_Z` for fast release |
| LC resonance & damping | `f_0 = 1 / (2*pi*sqrt(L*C))`, `Q = (1/R) * sqrt(L/C)` | Damp rail LC filters with `R_d ≈ sqrt(L/C)` in series with parallel `>= 4C` bulk cap |
| Transformer impedance reflection | `V2/V1 = N2/N1`, `Z1 = (N1/N2)^2 * Z2` | Turns ratio squared scales reflected load impedance |

### Notes
- **Capacitor dielectrics:** Class-II MLCCs (X5R/X7R/Y5V) lose 30–80% capacitance under DC bias and exhibit piezoelectric microphonics that convert board vibration into mV noise; use **C0G/NP0** or film capacitors in filters, timing networks, and precision analog paths. Derate SMT resistors to `<= 50%` rated power and check package working-voltage limits (0402 parts often cap at 50 V).
- **Inductors:** Core saturation (`I_sat`) collapses inductance abruptly; above self-resonant frequency (SRF) winding capacitance dominates and the part behaves capacitively.
- **High-frequency skin effect:** At MHz–GHz frequencies, AC wire resistance climbs steeply on thick solid conductors; use litz/braided wire or controlled-impedance PCB traces on RF paths.
- **Mechanical contacts & dry circuits:** Contacts bounce 1–20 ms (up to 50 ms on large switches) and silver-plated contacts oxidize at microamp/millivolt dry-circuit levels; specify gold-plated contacts or adequate wetting current.

## BJT & JFET Small-Signal Biasing

| Parameter / Stage | Equation | Engineering Guardrail |
|---|---|---|
| BJT intrinsic emitter `r_e` | `r_e = V_T / I_C ≈ 25.3 ohm / I_C[mA]` (25 °C) | `g_m = 1 / r_e ≈ 40 mS/mA`; `dV_BE/dT ≈ -2.1 mV/°C` |
| Degenerated CE voltage gain | `G_v = -R_C / (R_E + r_e)` | Set `R_E >= 10 * r_e` (`V_E >= 1 V`) so gain ignores 50–500x `h_FE` spread |
| Stiff base voltage divider | `I_div >= 10 * I_B = 10 * I_C / beta_min` | Keeps `R_th <= 0.1 * beta_min * R_E` for temperature-stable Q-point |
| Emitter follower Z | `Z_in ≈ beta * (R_E + r_e)`, `Z_out ≈ r_e + R_src / beta` | Add 10–100 ohm base stopper to suppress VHF parasitic oscillation |
| Forced-beta BJT switch | `I_B >= I_C / 10` to `I_C / 20` | Guarantees `V_CE(sat) ≈ 0.05–0.2 V`; add Schottky Baker clamp above 50 kHz |
| Current mirror mismatch | `I_C2 / I_C1 = exp(dV_BE / V_T)` | `18 mV` `V_BE` offset causes a 2x current error; use monolithic duals + `0.2–0.5 V` `R_E` |
| Differential pair | `G_v = R_C / (2 * (r_e + R_E))`, `CMRR ≈ g_m * r_tail` | High-impedance tail current source drives CMRR |
| Miller input capacitance | `C_in,Miller = C_ob * (1 + abs(G_v))` | Breaks high-frequency pole `1 / (2*pi*R_src*C_in)`; defeat with a **cascode** |
| JFET quadratic law | `I_D = I_DSS * (1 - V_GS/V_P)^2`, `g_m = 2*sqrt(I_D*I_DSS)/abs(V_P)` | `I_DSS` varies 3–10x and `V_P` 2–4x; self-bias with `R_S` or current tail, never fixed `V_GS` |
| CMOS analog switch error | `dV_err = Q_inj / C_hold` | `Q_inj = 1–50 pC` creates sample-and-hold pedestals; `R_on` varies with signal voltage |

## Power MOSFET Switching & Linear-Mode SOA

| Metric | Formula / Spec | Design Threshold |
|---|---|---|
| Conduction loss | `P_cond = I_D,rms^2 * R_DS(on)(T_J)` | `R_DS(on)` rises **1.6–2.0x** from 25 °C to 125 °C; budget hot resistance |
| Switching transition & overlap loss | `t_sw ≈ Q_g / I_gate`, `P_sw ≈ 0.5 * V_DS * I_D * (t_r + t_f) * f_sw` | Driven by total gate charge `Q_g` (especially Miller plateau `Q_gd`), not `C_iss` |
| Gate driver power | `P_gate = Q_g * V_GS * f_sw` | Dedicated driver needed above ~20 kHz or `Q_g > 15 nC` |
| Logic-level drive gate | Datasheet `R_DS(on)` guaranteed at `V_GS <= 2.5 V` (for 3.3 V MCU) | Never size from `V_GS(th)` (specified at 250 uA only!) |
| Gate protection & damping | Series `R_G = 10–47 ohm` at pin + `10–100 kohm` `R_GS` pulldown | Keep `V_GS` (including switching transients) inside the selected MOSFET's datasheet `+V_GS,max` / `-V_GS,max` (often `+/-8 V` or `+/-12 V` on low-V parts, `+/-20 V` on standard FETs); low `R_G,off` blocks `dV/dt` Miller turn-on |
| Linear-mode Spirito SOA | Below Zero-Temperature-Coefficient (ZTC), `dV_GS(th)/dT = -2 to -6 mV/°C` | Hot trench cells hog current and short below DC thermal rating; require verified DC/10 ms linear SOA curve |

#### Worked Check — Power MOSFET Switching Budget
A 24 V, 4 A buck switch (`Q_g = 25 nC` at `V_GS = 10 V`) driven at `I_gate = 0.5 A` and `f_sw = 200 kHz`: `t_r ≈ t_f ≈ 25 nC / 0.5 A = 50 ns`; overlap loss `P_sw ≈ 0.5 * 24 * 4 * 100 ns * 200 kHz = 0.96 W`; gate drive power `P_gate = 25 nC * 10 V * 200 kHz = 50 mW`.

## Troubleshooting
- **Undamped LC rail filter:** `10 uH + 10 uF` MLCC resonates at 15.9 kHz with `Q > 20`, ringing violently on load steps; damp with `R_d ≈ sqrt(L/C) = 1 ohm` in series with a parallel `>= 40 uF` electrolytic/tantalum.
- **Unclamped DC coil vs. AC coil:** Missing flyback diode on a DC solenoid generates >100 V to 1000 V inductive spikes; never put a diode across an **AC coil** (shorts half-cycles) — use a series RC snubber (e.g., `100 ohm + 0.05 uF` for small line coils).
- **Standard 10 V MOSFET on 3.3 V GPIO:** Sits in high-resistance linear region and overheats immediately unless `R_DS(on)` is guaranteed at `V_GS <= 2.5 V`.
- **Trench MOSFET in slow linear hot-swap:** Spirito negative-tempco instability below ZTC destroys high-density trench FETs inside nominal DC wattage; pick planar linear-rated FETs or shorten ramp time.
- **JFET impact ionization at high `V_DG`:** Above `V_DG ≈ 5–10 V`, JFET gate current jumps exponentially from pA to nA; cascode the drain to hold `V_DG <= 3–5 V`.
- **Paralleling BJTs without ballasting:** Negative `V_BE` tempco causes current hogging and thermal runaway; add emitter ballast resistors dropping `>= 0.2–0.5 V` (saturated MOSFETs share via positive `R_DS(on)` tempco, but linear-mode MOSFETs still need source ballasting).

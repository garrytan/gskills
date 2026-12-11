# Digital Logic Interfacing, Mixed-Signal Peripherals & Bench Debug Reference

Cross-family logic thresholds, metastability MTBF, CMOS power/pathology diagnostics, comparator/audio/DAC/LCD interfacing, fusing, and bench measurement loading rules.

## Logic Families, Noise Margins & Sequential Timing

| Parameter | Equation / Spec | Interfacing & Timing Rule |
|---|---|---|
| Static noise margins | `NM_H = V_OH,min - V_IH,min`; `NM_L = V_IL,max - V_OL,max` | Evaluate at actual load current (`V_OL = I_OL * R_on`, CMOS `R_on ≈ 10–50 ohm`) |
| CMOS vs. TTL thresholds | Pure CMOS (HC/AC): `V_IH = 0.7*V_DD`, `V_IL = 0.3*V_DD`; TTL / "T" CMOS (HCT/ACT/LVT): fixed `2.0 V / 0.8 V` | 3.3 V LVCMOS (`V_OH ≈ 3.1 V`) drives 5 V **HCT** safely, but **fails** 5 V HC (`V_IH = 3.5 V`) |
| TTL asymmetric pulldowns | TTL `I_IL ≈ 400 uA` vs. `I_IH ≈ 20 uA` | TTL pulldowns must be **100 ohm – 1 kohm** (vs. 10 kohm pullups); prefer active-low pullups |
| Open-drain pull-up bounds | `R_min = (V_DD - V_OL,max) / I_OL`; `R_max = t_r / (0.8473 * C_bus)` | I2C rise time is 30–70% (`0.847*RC`); never feed slow open-drain edges to non-Schmitt clocks |
| Synchronous setup & hold | `t_cq + t_logic + t_su <= T_clk - t_skew`; `t_cq,min + t_logic,min >= t_hold + t_skew` | Use one clock + synchronous enables; never gate clocks or decode ripple-counter outputs (runt glitches) |
| Metastability MTBF | `MTBF = exp(t_r / tau) / (T_0 * f_clk * f_data)` | Fast CMOS `tau ≈ 10–200 ps`; use 2-FF (3-FF above 200 MHz) sync for single bits; Gray code, handshake, or async FIFO for multi-bit buses |
| Micropower CMOS dynamic power | `P_dyn = (C_L + C_pd) * V_DD^2 * f` | Halving `V_DD` cuts dynamic power 4x; static pull-up held low burns `V_DD^2 / R` (4.7 kohm at 3.3 V = 2.3 mW!) |

#### Logic Pathology Triage Matrix

| Symptom | Root Cause | Fix |
|---|---|---|
| Random state, high idle current (mA), nearby analog noise | Floating unused CMOS input hovering mid-rail (both FETs ON) or slow RC edge into non-Schmitt gate | Tie every unused input; add bus-hold or pulls on tri-state buses; buffer slow edges with Schmitt triggers |
| Double-clocking / false edge counts | Slow or ringing clock edge crossing threshold multiple times, or ground bounce (`V = L*di/dt`) on wide simultaneous bus switches | Short ground return, local `0.01–1 uF` decoupling right across `V_CC`/GND pins, series source damping, Schmitt input |
| Back-powered rail or destructive CMOS latch-up | Signal > `V_DD + 0.5 V` driving unpowered chip through upper ESD clamp diode (>10–100 mA fires parasitic SCR) | Use `I_off`-rated / 5 V-tolerant buffers, series current-limiting resistors, and enforced power sequencing |
| Corrupted boot state | Slow/noisy supply ramp leaves flip-flops undefined | Add dedicated reset supervisor IC with **140–200 ms** post-threshold hold delay |
| Bus contention spikes | Overlapping tri-state enables or two totem-pole outputs tied together | Enforce non-overlapping enable decode; use open-drain or tri-state buffers on shared lines |

#### Architecture Selection: Discrete Glue vs. CPLD/FPGA vs. MCU
- **MCU:** Sequential control, protocols, math, us–ms timing, field updates.
- **CPLD / Flash FPGA / SRAM FPGA:** Parallel deterministic ns timing, wide pipelines, high-speed LVDS/MIPI bridging (CPLDs/flash FPGAs are instant-on; SRAM FPGAs need config flash and sequenced rails).
- **Single-gate "little logic":** Hardware-enforced safety interlocks, reset gating, and level translation that must be deterministic before firmware boots.

## Comparators, Audio, DACs, Displays & Protection

| Subsystem | Hard Engineering Rule | Failure Mode Prevented |
|---|---|---|
| **Comparators vs. op-amps** | Dedicated comparators omit internal frequency-stabilization poles to maximize switching speed; use **open-loop or positive feedback (hysteresis)** only, plus pull-up (`R_pullup < R_load`) on open-collector outputs | Oscillation under negative feedback; slow chatter on noisy thresholds without hysteresis |
| **Audio voltage bridging** | Size `Z_load >= 10 * Z_source` between analog/audio stages; use logarithmic (audio-taper) pots for human volume/dimming | Matching `Z_load = Z_source` wastes 6 dB voltage and distorts non-RF stages |
| **DAC architecture (>4 bits)** | Use **R/2R ladders** (only `R` and `2R`, constant virtual-ground current) over binary-weighted resistors; drive multiplying DAC `V_ref` from sensor excitation | Exponential resistor spread above 4 bits; supply-drift error in non-ratiometric sensors |
| **Bare LCD segment drive** | Drive with **25–200 Hz AC squarewave** (XOR in-phase = OFF, 180 deg out-of-phase = ON) | DC bias permanently degrades liquid-crystal electrochemistry |
| **Nonvolatile config memory** | Hide behind a **serial bus** (I2C/SPI) rather than parallel address/data buses | Runaway CPU bus writes corrupting stored calibration/config tables |
| **Actuator & motor drive** | PWM H-bridge (never resistive linear throttling) with four-quadrant recirculation / snubber / bidirectional TVS and isolated power ground return | Thermal waste, reverse-diode shorting on reversing motors, motor-current ground bounce into logic |
| **Individual hot-wire fusing** | Put dedicated fuse in the **hot (line)** lead — never neutral; match **AC line-voltage and breaking-capacity (interrupting) ratings** to prospective fault current, then size from time-current curve for inrush & conductor protection (~1.25–1.5x nominal steady) | Undersized breaking capacity sustains an arc on mains faults; relying on a 15 A wall breaker lets a 0.1 A -> 10 A fault multiply `I^2 R` heating **10,000x** |
| **AC inductive snubbers** | Clamp DC coils with reverse flyback diode; clamp **AC coils** with series **RC snubber** (e.g., `100 ohm + 0.05 uF`) | Anti-parallel diode shorts every alternate AC half-cycle |

## Instrument Loading, Probing & Bench Safety

| Bench Check | Quantitative Standard | Diagnostic Interpretation |
|---|---|---|
| **20x instrument loading rule** | Voltmeter `R_vm >= 20 * R_th`; ammeter `R_am <= R_th / 20` | Keeps measurement loading error **< 5%**; for higher-Z dividers, mathematically back out meter input resistance (typically 10 Mohm DMM) |
| **Oscilloscope probing** | Compensated 10x probe with short ground spring; AC coupling at high vertical gain for mV rail ripple | Long alligator ground leads (~100 nH) ring at 30–80 MHz and fake switcher noise |
| **50 ohm coax TDR check** | Launch fast edge into 50 ohm coax terminated by unknown load | Inverted reflection -> `Z_load < Z_0`; non-inverted reflection -> `Z_load > Z_0` |
| **Mechanical switch debounce** | Contacts bounce 1–20 ms (up to 50 ms on large switches) | SPDT + SR latch, asymmetric RC + Schmitt trigger (SPST), or timed firmware sampling + 2-FF sync |
| **ESD vs. mains hazard** | Static discharge (e.g., 2 kV, ~1.6 nC, ~8 ns) punctures thin MOSFET gate oxide; stiff 120/240 V AC mains (>100 mA across wet skin) is lethal | Enforce wrist-strap/mat ESD grounding on bare CMOS/MOSFET boards; use isolation transformer + hot-side fusing on offline supplies |

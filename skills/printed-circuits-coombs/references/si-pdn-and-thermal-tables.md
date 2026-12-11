# PCB Signal Integrity, PDN, IPC-2152 Current & Thermal Reference

Controlled impedance sizing, crosstalk spacing, PDN anti-resonance traps, IPC-2152 internal/external cooling physics, thermal-via array resistance equations, and PTH fatigue reliability.

## Stack-Up Impedance, Copper Roughness & PDN Return Paths

| SI / EMI Parameter | Quantitative Rule / Equation | Key Mechanism & Cliff |
|---|---|---|
| Characteristic impedance levers | Widening `W` or thickening `T` lowers `Z_0`; thicker dielectric `H` or lower `D_k` raises `Z_0` | Quick FR-4 microstrip ballpark: **`W / H ≈ 2:1` for `50 ohm`** (e.g., 7 mil trace over 3.5 mil dielectric) |
| Critical transmission-line length | `TEL = T_r * v_p` (`v_p ≈ 5.8–6.0 in/ns` FR-4); `L_crit <= TEL / 6 ≈ T_r[ns]` (inches); `Gamma = (Z2-Z1)/(Z2+Z1)` | A `0.5 ns` edge becomes a transmission line at `L >= 12.7 mm` (0.5 in); simulate all clocks, strobes, and `<5 ns` edges |
| Crosstalk mitigation | Capacitive coupling drops **quadratically** with plane height `H`; hold `H <= 4 mil` and edge spacing **`>= 3*H`** (or `>= 6–7 mil`) | Halving saturated parallel run length (e.g., 12 in -> 6 in) does **not** cut peak NEXT/FEXT — move closer to the reference plane instead; symmetric stripline beats microstrip |
| Via & conductor loss | Unoptimized thru-via burns **0.5–1.0 dB** at multi-Gbps; optimized (blind/backdrilled, small pad, large antipad, adjacent GND vias) **`< 0.25 dB`** | Below the resistive/dielectric crossover frequency, **widening the trace** cuts more loss than buying lower-`D_f` laminate |
| Copper roughness `D_f` jump | Aggressive innerlayer oxide-alternative micro-etch pushes `R_z` past skin depth (`2.1 um` at 1 GHz) | Roughening alone raised measured 1 GHz apparent `D_f` by **+24%** (0.021 -> 0.026); specify low-profile RTF/HVLP foil >1 GHz |
| PDN anti-resonance & ripple | Target PDN ripple **`<= 5%`** via tightly coupled PWR/GND plane pairs + equal-value MLCCs / controlled-ESR damping | Blindly pairing disparate values (e.g., **100 nF + 1 nF**) forms a parallel LC anti-resonant peak near ~120 MHz that excites 10–60 MHz clock harmonics |
| 377-ohm RF escape & grounding | Unbroken solid reference plane under every high-speed net; single-point GND only `< 100 kHz–1 MHz`, **multi-point GND `> 1 MHz`** | Once return-path impedance across a plane split exceeds **377 ohm** (free-space wave impedance), AC return current escapes as radiated EMI |

## Current Carrying Capacity: IPC-2152 vs. Legacy IPC-2221

- **Internal traces run slightly cooler, not hotter:** Legacy IPC-2221 (1956) never tested internal conductors and arbitrarily halved the external chart. IPC-2152 proves internal traces run slightly cooler because FR-4/polyimide (`k ≈ 0.354 W/m·K`) conducts heat **13.6x better** than still air (`0.026 W/m·K`).
- **Thin-board thermal penalty:** Thinner PCBs spread less heat — a 1 A, 8.8 mil, 1 oz trace rises `10.0 °C` on a `1.78 mm` (0.070 in) board vs. **`12.1 °C`** on `1.50 mm` (0.059 in) and **`13.3 °C`** (+33%) on `0.97 mm` (0.038 in).
- **Planes & parallel traces:** Nearby copper planes strongly suppress `Delta_T`; for tightly spaced parallel power traces, sum **both** total current and total cross-sectional copper area before looking up temperature rise.
- **Arrhenius lifetime heuristic:** Every `+10 °C` continuous operating rise cuts component/dielectric lifetime roughly in half.

## PCB Heat Sinking, Thermal Moat Trap & Thermal Via Arrays

A well-designed PCB dissipates **60–95%** of SMT package heat. Never size junction temperatures solely from JEDEC datasheet `theta_JA` — real board layout shifts `theta_JA` by **`>= 2x`**.

| Thermal Parameter | Equation / Benchmark | Design Action & Trap |
|---|---|---|
| **Thermal moat trap** | `k_Cu ≈ 386–389 W/m·K` vs. `k_FR4 ≈ 0.35 W/m·K` -> **1 mm of FR-4 = 1,000 mm of Cu** thermal resistance | A 0.25 mm isolation slot cut around a 7x7 mm IC raised package temperature by **+33 °C**! Never cut moats in thermal/ground planes near hot parts |
| Single-trace heat spreading | Effective radial spreading saturates past **~15 mm** along an isolated trace | Use continuous solid planes for spreading, not narrow fingers |
| Single thermal via resistance | `R_via = L_via / (k_Cu * pi * (D_drill * t_plate - t_plate^2))`; array `R_array = R_via / N` | Baseline via (`D = 0.30 mm`, `t_plate = 25 um`, `L = 0.38 mm`): **`R_via = 45 °C/W`**; 4x4 array (1.0–1.2 mm pitch) gives **`2.8 °C/W`** |
| Thin barrel plating cliff | If barrel copper thins from `25 um` to `15 um`, `R_via` jumps **+62%** (45 -> **73 °C/W**) | Verify barrel thickness by *parallel polishing* (not cross-sectioning alone); connect thermal vias with **solid copper — never thermal-relief spokes**; plug/cap vias to stop solder wicking |
| Effective in-plane conductivity | `k_eff,in-plane = (sum k_i * t_i) / t_total` | A 1.57 mm FR-4 board with one 1 oz (36 um) solid Cu plane has `k_eff = 8.9 W/m·K`; four 1 oz planes in a 1.2 mm board reach `~46.6 W/m·K` |
| Radiation, chassis & shields | Solder mask emissivity **`eps = 0.85–0.95`** vs. bare Cu `0.1–0.3` | Couple saturated boards to metal chassis via **plated thermal mounting screws** (~10% cooling boost) or silicone gap pads; perforate RF cans (`< lambda/10`) and bridge top-of-package heat to the lid with a gap pad |
| Thermal modeling accuracy | Compact thermal models + CFD: **`+/-5%`** vs. 2-resistor `theta_JC/theta_JB`: `+/-20%` | Disable naive CFD copper-coverage "smearing" across plane cutouts (hides real thermal bottlenecks) |

#### Worked Check — 4 W SoC Thermal Via Array
A 4 W SoC QFN sits over a 4x4 array (`N = 16`) of `0.30 mm` filled thermal vias (`t_plate = 25 um`, `L = 0.38 mm` to L3 GND plane): `A_Cu = pi*(0.30*0.025 - 0.025^2) = 0.0216 mm^2` -> `R_via = 0.38 / (0.389 * 0.0216) = 45.2 °C/W` -> `R_array = 2.83 °C/W` -> `Delta_T_vias = 11.3 °C` (jumping to `18.3 °C` if barrel Cu drops to `15 um`!).

## PTH Thermal-Cycle Fatigue Reliability
Cyclic Z-axis FR-4 expansion strains electroplated copper barrels (`eps_f ≈ 0.30`, `S_y ≈ 25 ksi`, `E_Cu ≈ 12 Mpsi`, strain factor `K_d ≈ 1.6`). Barrel plating quality factor `K_Q` (5 marginal vs. 10 superior) dominates thermal-cycle life per IPC-TR-579 / Coffin-Manson models — qualify high-aspect-ratio boards via **IST (Interconnect Stress Test) / HATS** and two-parameter Weibull life fitting.

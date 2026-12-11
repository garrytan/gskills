# Near-Field EMI Probing & Electromagnetic Shielding Reference

Quantitative electromagnetic shielding equations, skin-depth tables, aperture/slot leakage bounds, waveguide-beyond-cutoff vents, board-level shield cans, and pre-compliance bench triage workflows.

## Wave Impedance & Field Boundaries

The near-field / far-field boundary lies at `r = lambda / (2 * pi) ≈ 0.159 * lambda` (`47.7 mm` at `1 GHz`, `477 mm` at `100 MHz`, `4.77 m` at `10 MHz`).

| Regime & Source | Wave Impedance `Z_w = abs(E)/abs(H)` | Falloff | Shielding Strategy |
|---|---|---|---|
| **Far field** (`r > lambda/(2*pi)`) | **`377 ohm`** (`sqrt(mu_0/eps_0)`) | `1/r` (-20 dB/dec) | Balanced reflection + absorption; aperture control dominates >30 MHz |
| **Near-field E-field** (high-V / low-I: CMOS nodes, stubs, switch drains) | **`Z_w >> 377 ohm`** (`1/(2*pi*f*eps_0*r)`) | `1/r^3` to `1/r^2` | High reflection `R_E` with thin Cu/Al foil; **must ground shield** or it radiates as a floating patch |
| **Near-field H-field** (high-I / low-V: SMPS hot loops, coils, motors) | **`Z_w << 377 ohm`** (`2*pi*f*mu_0*r`) | `1/r^3` | Low-`f` reflection `R_H` collapses! Use **absorption `A`** (thick metal), high-`mu_r` shunting (steel/mu-metal), or shrink source loop area |

## Shielding Effectiveness (`SE = R + A + B`) & Skin Depth

Solid-barrier shielding in dB: `SE = R + A + B` (`B` is negative for thin low-Z H-shields when `A < 15 dB`, negligible when `A >= 15 dB`).

| Term | Formula (`sigma_r` rel. Cu, `mu_r` rel. vacuum, `t` in mm, `r` in m) | Engineering Takeaway |
|---|---|---|
| **Skin depth `delta`** | `delta = 1 / sqrt(pi*f*mu_0*mu_r*sigma)` (`Cu: 66.1 mm / sqrt(f_Hz)`) | Each skin depth adds `8.686 dB` absorption |
| **Absorption `A`** | `A_dB = 8.686*(t/delta) = 131.4 * t_mm * sqrt(f_MHz * mu_r * sigma_r)` | Wave-impedance independent; grows with `sqrt(f)`, `t`, and `sqrt(mu_r)` |
| **Plane-wave `R_p`** | `R_p ≈ 168 + 10 log10(sigma_r / (mu_r * f_Hz))` dB | High conductivity (Cu/Al) wins; falls 10 dB/dec with `f` |
| **Near-field E `R_E`** | `R_E ≈ 322 + 10 log10(sigma_r / (mu_r * f_Hz^3 * r_m^2))` dB | Thin grounded metal reflects low-`f` E-fields strongly |
| **Near-field H `R_H`** | `R_H ≈ 14.6 + 10 log10(f_Hz * r_m^2 * sigma_r / mu_r)` dB | Often <10 dB below 100 kHz; low-`f` H-fields pass right through thin Al |
| **Multi-reflection `B`** | `B_dB = 20 log10(abs(1 - exp(-2*t/delta)))` | Include only when `t < 1.7*delta` (`A < 15 dB`) |

| Material | `sigma_r` | `mu_r` (1 kHz) | `delta` 10 kHz | `delta` 1 MHz | `delta` 100 MHz | `delta` 1 GHz | Primary Role |
|---|---:|---:|---:|---:|---:|---:|---|
| **Copper (Cu)** | 1.00 | 1 | 0.66 mm | 66 um | 6.6 um | 2.1 um | HF E/plane-wave shields, PCB planes |
| **Aluminum (6061)** | 0.43 | 1 | 1.01 mm | 101 um | 10.1 um | 3.2 um | Enclosures (>100 kHz); conductive seams required |
| **Brass / Ni-Silver** | 0.25 / 0.06 | 1 | 1.32 / 2.7 mm | 132 / 270 um | 13 / 27 um | 4.2 / 8.5 um | Solderable board-level RF cans (>10 MHz) |
| **Cold-Rolled Steel** | 0.10 | ~200–1000 | ~0.07–0.15 mm | ~10–20 um* | ~20 um* | ~6.6 um* | Low-`f` H-field absorption (`mu_r` rolls off >100 kHz) |
| **304 Stainless** | 0.024 | ~1 | 4.3 mm | 430 um | 43 um | 13.5 um | Poor low-`f` H-shield; HF seams if low contact Z |
| **Mu-Metal (80% Ni)** | 0.03 | 20k–50k | ~0.02 mm | Drops | Not RF | Not RF | 50/60 Hz–10 kHz H-shunt; shock/saturation sensitive |

*Steel `mu_r` drops toward 1 at MHz–GHz and saturates under high flux.*

## Aperture Slot Leakage, Honeycomb Vents & Shield Cans

Above ~10 MHz, **slots, seams, and cutouts** — not wall thickness — govern shielding effectiveness.

| Structure | Formula / Limit | Practical Construction Rule |
|---|---|---|
| **Single slot / seam** | `SE_slot ≈ 20 log10(lambda / (2 * L_max))` (`L_max < lambda/2`) | Governed by **longest dimension `L_max`**, NOT area! A 150 mm painted seam is a `0 dB` slot antenna at 1 GHz |
| **`lambda/20` seam pitch** | `L_max <= lambda/20` -> `SE >= 20 dB`; `lambda/50` -> `28 dB` | At 1 GHz (`lambda = 300 mm`), space fasteners/fingers **`<= 15 mm`** (or continuous conductive elastomer / BeCu fingers) |
| **`N` equal apertures** | `SE_N ≈ SE_1 - 10 log10(N)` (worst-case in-phase `-20 log10(N)`) | Many small holes beat one wide slot of equal airflow area |
| **Honeycomb vent** | Cutoff `f_c = c/(2*w)` (rect) or `c/(1.706*d)` (circ); `SE_wg = 27.3*(t/w)*sqrt(1-(f/f_c)^2)` or `32*(t/d)*sqrt(1-(f/f_c)^2)` dB | Size `t/w` at max `f` (at `f_c/3`, rect `t/w=3` gives ~77 dB ideal before seams; `t/w>=3.2` >80 dB) |
| **Board shield can** | Continuous solder perimeter + GND via fence at **`<= lambda_g/20`** (`<= 5–7 mm` @ 1 GHz FR-4, `<= 2–3 mm` @ 3–5 GHz) | Check cavity resonance `f_110 = (c/2)*sqrt((1/a)^2 + (1/b)^2)` (50x50 mm -> 4.24 GHz); line with RF absorber if harmonics overlap |

- **Insulating finish trap:** Type II/III anodize and powder coat are insulators; mask mating flanges and specify bare Al or conductive chromate conversion (MIL-DTL-5541 Class 3) under EMI gaskets and ground screws.

#### Frequency-Specific Ferrite & Shield Seam Bonding

| Control | Mandatory Engineering Rule | Invalid / Failing Practice |
|---|---|---|
| Ferrite `abs(Z)` citation | Always quote ferrite bead impedance **`abs(Z)` at actual noise frequency** | Citing 100 MHz datasheet headline impedance for kHz–low-MHz noise |
| Single-turn Type 43 | Grant **zero attenuation credit below `10 MHz`** for single-turn Type 43 beads | Counting a single-turn Type 43 clip/bead toward SMPS fundamental (<5 MHz) suppression |
| Sub-5 MHz suppression | Require **multi-turn Type 31** ferrites or a **common-mode choke** below **`5 MHz`** | Relying on single-pass HF ferrites in the 150 kHz–5 MHz conducted/H-field band |
| Seam & shell bonding | Bond **foil seams** and **360-degree connector shells** continuously to chassis | Pigtailing shield drains to star GND (kills HF shielding >10 MHz) |
| Practical SE derating | Derate real enclosure/foil shielding effectiveness to **`35–50 dB`** | Claiming theoretical solid-metal 100+ dB without verified seam/aperture closure |

## H-Loop, E-Stub & Common-Mode Clamp EMI Triage

| Tool | Senses | Bench Triage Technique |
|---|---|---|
| **H-loop probe** | High-`dI/dt` current loops (SMPS switches, inductors, split returns) | **Directional:** max pickup aligned with trace loop; rotate 90 deg to null and pinpoint exact aggressor |
| **E-stub probe** | High-`dV/dt` voltage nodes (switch drains, clock pins, seams, floating lids) | Non-directional tip; scan shield seams, display cutouts, and floating heatsinks |
| **CM RF current clamp** | Common-mode `I_CM` on I/O & power cables (**#1 cause of 30–300 MHz fails**) | Clamp whole cable bundle (DM cancels); slide to locate standing-wave max. **Just 5–15 uA** of `I_CM` on a 1 m cable fails FCC Class B / CISPR 32 3 m limits (`40–43.5 dBuV/m`)! |

- **Spectrum analyzer setup:** CISPR/FCC RBW `9 kHz` (150 kHz–30 MHz conducted), `120 kHz` (30 MHz–1 GHz), `1 MHz` (>1 GHz). Sweep with **Peak** detector first (`Peak >= QP`), then re-check top spurs with **Quasi-Peak** (or Average >1 GHz). Always capture an **EUT-OFF ambient baseline** and toggle the 10 dB input attenuator to verify the front end is not compressing (fake harmonics).
- **1 m-to-3 m / 10 m scaling:** Far-field distance scaling is `20 log10(d2/d1)` (**`-9.5 dB`** from 1 m to 3 m; **`-10.5 dB`** from 3 m to 10 m). Below ~50 MHz at 1 m (`r < lambda/(2*pi)`), near-field `1/r^2`–`1/r^3` roll-off makes 1 m readings pessimistic, while missing chamber ground-plane reflection can add up to **`+6 dB`** at an accredited OATS/SAC. Hold **6–10 dB** pre-compliance margin before booking chamber time.

## Troubleshooting
- **Floating heatsink or ungrounded shield lid:** Capacitively couples die `dV/dt` into a monopole antenna; bond to PCB GND at corners (`<= lambda/20`).
- **Cable shield pigtails:** A 25 mm pigtail (~20 nH) ruins shielding >10 MHz; terminate 360 deg circumferentially to chassis at entry.
- **Quiet board, noisy cables:** Clean board near-field scans still fail 3 m tests if `>15 uA` CM current leaks onto unchoked USB/power leads.

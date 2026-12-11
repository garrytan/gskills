# PCB Surface Finishes, Solder Mask & Electrical Test Reference

Surface-finish selection matrix, ENIG/ENEPIG black-pad gold ceilings, tin-whisker barriers, LPI solder-mask dam geometry, IPC-9252 bare-board Kelvin testing, and loaded-board DFT/ICT strain limits.

## Surface Finish Selection Matrix & Failure Cliffs

| Finish | Thickness Spec | Shelf Life | Fine-Pitch (`<= 0.5 mm`) & RF | Primary Failure Cliff |
|---|---|---|---|---|
| **ENIG** (IPC-4552) | Ni `3–6 um` (`118–236 uin`); Au `0.05–0.10 um` (`2.0–4.0 uin`) | `> 12 mo` | Excellent coplanarity; slight RF skin loss in ferromagnetic Ni | **Hard cap `Au <= 4.0 uin`!** Longer galvanic bath dwell hyper-corrodes Ni-P grain boundaries into brittle **black pad**; brittle fracture above `5,000 ue/s` strain rate |
| **ENEPIG** | Ni `3–6 um`; Pd `0.05–0.15 um` (4–5% P); **Au `<= 2.8 uin` (`0.07 um`)** | `> 12 mo` | Universal: soldering + Au/Al wirebond + contact pads | Over-specifying Au corrodes Ni *through* porous Pd |
| **OSP** | `0.2–0.5 um` organic coat | `3–6 mo` | Flattest, cheapest fine-pitch, **best HF/RF loss** (zero Ni), zero pre-reflow IMC | Degrades after 2+ lead-free reflows; poor ICT probe contact |
| **ImAg** (Immersion Ag) | `0.15–0.40 um` Ag | `6–12 mo` | Very flat, low HF loss, **25% fewer VIPPO voids** than ENIG | Sulfur tarnishing; "champagne" linear microvoids at IMC if bath/thickness drifts |
| **ImSn** (Immersion Sn) | `0.8–1.2 um` Sn | `3–6 mo` | Flat, press-fit friendly | Pure Sn over Cu grows **tin whiskers** from compressive Cu->Sn IMC diffusion — mandate a **nonporous nickel barrier** under pure tin |
| **LF-HASL** | `2.5–25 um` Sn-Cu / SAC | `> 12 mo` | **Unsuitable for `<= 0.5 mm` BGA/QFN/sensors** | Uneven solder domes (HiP opens, optical tilt), pre-grown `Cu6Sn5` IMC, copper dissolution, thin-board warp |

- **Why thicker ENIG gold fails:** Immersion gold deposits by galvanic displacement (`2 Au+ + Ni -> 2 Au + Ni2+`). Specifying "5–8 uin Au for extra reliability" extends acidic bath immersion, corroding phosphorus-rich Ni grain boundaries so BGA joints pass X-ray inspection and then snap clean off at the Ni interface during ICT or drop shock.

## LPI Solder Mask Dams, NSMD vs. SMD & Optical Outgassing

| Solder Mask Rule | Quantitative Limit | Engineering Impact |
|---|---|---|
| Minimum solder-mask dam ("web") | **`>= 0.075–0.10 mm` (3.0–4.0 mil)** physical web between pads (IPC-SM-840 Class T/H) | Narrower dams wash out during development and let solder bridge fine-pitch leads; gang-open mask windows on `0.4 mm` QFN/QFP if remaining dam falls `< 0.075 mm` |
| Dark / matte-black solder mask | Require **`>= 0.10 mm`** web and qualified LDI UV exposure | Dark pigments absorb UV cure energy, undercutting dams unless exposure dose is tuned |
| NSMD vs. SMD BGA pads | Default **NSMD** (mask opening `+0.05–0.075 mm`/side larger than Cu pad) | NSMD improves thermal-cycling fatigue life (solder wraps pad sides); reserve SMD for extreme drop-shock pad-cratering zones |
| RF & sealed-optics impact | LPI mask (`D_k ≈ 3.3–3.8`, `D_f ≈ 0.02–0.03`) lowers outer microstrip `Z_0` by `~2–4 ohm` | Adds loss >5 GHz; inside sealed optical cavities, specify low-outgassing mask (ASTM E595 `TML <= 1.0%`, `CVCM <= 0.1%`) so volatiles do not fog lenses/sensors |

#### Worked Check — Fine-Pitch QFN Mask Dam
For a `0.50 mm` pitch QFN with `0.25 mm` copper pads (`0.25 mm` copper gap) and `0.05 mm` mask expansion per side: `W_dam = 0.25 - 2*(0.05) = 0.15 mm >= 0.075 mm` (PASS). At `0.40 mm` pitch with `0.22 mm` pads (`0.18 mm` gap), `0.05 mm` expansion leaves `0.08 mm` (borderline) — tighten to `0.038 mm` LDI expansion or gang-open the mask window.

## Bare-Board Electrical Test (IPC-9252) & Loaded-Board DFT / ICT

| Test Stage / Method | Standard / Threshold | Critical Blind Spot & Mitigation |
|---|---|---|
| Bare-board continuity & isolation | Continuity **before** isolation: `R_cont <= 5–50 ohm` (length-dependent); `R_iso >= 10–100 Mohm` at **100–250 V DC** | High-resistance leakage catches ionic/moisture contamination before it grows into CAF shorts; fast **`log2(N)`** adjacency algorithms miss distributed parallel leakage — require **full isolation** where SIR is critical |
| **4-wire Kelvin microvia test** | Separates force (`I`) and sense (`V`) probes to eliminate `0.5–2 ohm` contact resistance, resolving **1–10 mohm** | Standard 2-wire continuity (10 ohm threshold) **cannot detect a cracked 50–80 mohm HDI microvia** that passes bare test and opens during reflow |
| Fixture strategy & TDR | **Flying probe** for EVT/low volume (zero NRE); **clamshell / universal grid** post-freeze | Include **TDR impedance coupons** on every production panel (`+/-10%` std, `+/-7%` tight) |
| Loaded-board DFT pads | **`>= 0.8 mm` (31 mil)** test pads on **`>= 1.27 mm`** pitch on every rail, bus, clock, and reset | Place on bottom side for single-sided ICT; avoid probing component pins directly |
| SMT inspection stack | **SPI** (catches ~60% of SMT defects upstream) + **AOI** + **AXI (X-ray)** | AXI mandatory for hidden BGA/QFN/LGA balls and thermal-pad voiding (`<= 25%` target) |
| **ICT & depaneling PCB strain** | Cap board flexure at **`<= 500 ue`** (IPC/JEDEC-9704) and keep strain rate `< 5,000 ue/s` | Unsupported pogo-pin force under BGAs snaps brittle ENIG IMC joints and craters pads; add support pins opposite probe clusters |

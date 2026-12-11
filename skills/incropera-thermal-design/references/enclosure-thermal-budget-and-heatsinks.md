# Enclosure Thermal Budget, Heatsinks & Semiconductor Thermal Metrics Reference

Clean-room lookup tables, airflow and heatsink sizing equations, polymer HDT margins, and board-level semiconductor junction metrics (`Psi_JT` / `Psi_JB` vs. JEDEC `R_theta_JA`).

## 1. Enclosure Thermal Budget & Altitude Derating

Sum every internal and external heat source across **nominal continuous**, **peak burst**, and **fault / uncapped** states: `Q_total = sum(Q_i)`.

| Heat Source | Steady-State Loss Relation | Common Budgeting Trap |
|---|---|---|
| **Compute SoC / FPGA / ASIC** | `Q_soc = P_sustained` (configured PL1/cTDP + memory/PHY rails) | Using bare nameplate TDP when sustained power limits run higher |
| **Switching DC-DC Converter** | `Q_conv = P_out * (1/eta - 1)` | Evaluating at datasheet peak `eta` instead of actual load/line `eta` |
| **Linear Regulator / LDO** | `Q_ldo = (V_in - V_out) * I_load + V_in * I_q` | Ignoring worst-case high-line `V_in,max` |
| **Thermoelectric Cooler (TEC)** | `Q_hot = Q_cold + V * I` | Forgetting hot-side rejection is `2.5–4x` cold-side load at low COP |
| **Motor / Coil / Actuator** | `Q_coil = I_rms^2 * R_20 * [1 + 0.00393 * (T - 20)]` | Omitting copper resistance rise (+16% at +40 C) |
| **Li-Ion Battery & Solar** | `Q_bat = I_rms^2 * R_int + Q_bal`; `Q_sol = alpha_s * G * A_proj` | Ignoring 2x EOL cell `R_int` or `600–1,000 W/m^2` outdoor solar load |

### Ambient Classes & Altitude Air-Density Derating

| Operating Environment / Elevation | Design `T_amb` or Air Density `rho` | Airflow Mass Factor |
|---|---|---|
| Bench / lab ambient (sea level) | `T_amb = 25 C`, `rho = 1.18 kg/m^3` | `1.00x` baseline CFM |
| Indoor enclosed / rack ambient | `T_amb = 40 C` | Size `Delta_T_air` from `40 C`, not `25 C` |
| Industrial / sunlit enclosure | `T_amb = 50–60 C` | Add solar absorption on exposed dark walls |
| Altitude `1,500 m` (25 C air) | `rho ~= 0.98–0.99 kg/m^3` (-17%, constant-T pressure-altitude) | Scale required CFM by **`1.20x`** |
| Altitude `3,000 m` (25 C air) | `rho ~= 0.82–0.84 kg/m^3` (-29 to -31%, constant-T pressure-altitude) | Scale required CFM by **`1.40–1.44x`** |

## 2. Forced-Convection Airflow (`CFM`) & Fan Impedance Derating

Bulk air temperature rise follows `Delta_T_air = Q_total / (rho * c_p * V_dot)`. For sea-level dry air at `25 C` (`rho * c_p = 1,186 W/(m^3/s*K)`):

```text
V_dot [m^3/s] = Q_total [W] / (1,186 * Delta_T_air [C])
V_dot [CFM]   = 1.787 * Q_total [W] / Delta_T_air [C]   (scale by 1.18 / rho_alt at altitude)
```

| Enclosure Flow Restriction | Realistic Delivered / Free-Air CFM | Design & Verification Gate |
|---|---|---|
| Open chassis / low-restriction vents | **`0.50–0.75`** of catalog free-air CFM | Minimum derating even with wide grilles and clear plenum |
| Filtered / grilled electronics box | **`0.40–0.60`** of catalog free-air CFM | Standard initial screening factor for compact boxes |
| Dense fin stack / loaded dust filter | **`< 0.40`** of catalog free-air CFM | Must intersect fan P-Q curve with loaded-filter impedance or measure flow |

- **Vent & recirculation rules:** Maintain net **free open area** `>= 1.2–1.5x` fan swept area (slotted/hex grilles offer ~50–70% open fraction), physically separate exhaust from intake, and align heatsink fins parallel to airflow.

## 3. Polymer HDT vs. Continuous Ceiling (`>= 15 C` Safety Margin)

Keep continuous internal air and polymer mount temperatures at least **`15 C` below Heat Deflection Temperature (HDT)** (and below `T_g` for amorphous resins) as an initial ceiling, and trigger creep/stress-relaxation verification whenever **`T_op >= HDT - 20 C`**.

| Polymer Grade | Typical HDT (0.45 / 1.8 MPa) | Continuous Ceiling `T_int,max` | Sustained-Load Caveat |
|---|---|---|---|
| **PLA / PLA+** | ~55–60 C | `<= 40–45 C` | Softens rapidly; reject for enclosed power electronics |
| **PETG-CF** | ~80 C | **`<= 65 C`** | Boss/insert creep and datum drift above 65 C |
| **ABS** | ~85–95 C | `<= 70 C` | Warps near power stages and battery packs |
| **PC / ABS** | ~105–115 C | `<= 85–90 C` | Verify creep under sustained screw preload |
| **PC-GF20** | ~135–145 C | `<= 115–120 C` | Check glass-fiber anisotropy and warp |
| **PA6-GF30** | ~190–200 C | `<= 130–150 C` | Long-term thermal oxidative aging limits continuous use |

## 4. Heatsink Thermal Resistance (`R_theta_sa`), Fin Spacing & TIM

For a single isolated device on a dedicated heatsink (inlet air `T_air = T_amb + Delta_T_air` inside an enclosure, or `T_amb` externally): `R_theta_sa <= (T_j,allow - T_air) / Q - R_theta_jc - R_TIM`, with `R_TIM = BLT / (k_TIM * A) + R_contact`. On a shared sink (`Q_total = sum(Q_k)`): `T_hs = T_air + Q_total * R_theta_sa` and `T_j,i = T_hs + Q_i * (R_theta_jc,i + R_TIM,i)`.

| Heatsink Parameter | Natural Convection | Forced Convection (Ducted) | Engineering Rule |
|---|---|---|---|
| **Fin spacing `S`** | `6–12 mm` (`S_opt ~= 2.71 * L * Ra_L^(-1/4)`) | `2–5 mm` | Tighter natural fins choke boundary layers; always shroud forced fins |
| **Fin orientation** | **Vertical** mandatory | Parallel to fan airflow | Horizontal natural fins lose `25–35%` rejection |
| **Fin efficiency `eta_f`** | `tanh(m*L_c)/(m*L_c)`, `m = sqrt(2*h/(k*t))` | Same with forced `h` | Thicken base before lengthening tall thin fins |
| **Surface finish** | Anodize / matte coat (`epsilon >= 0.80`) | Helpful backup on fan stall | Bare shiny Al (`epsilon ~= 0.05–0.10`) kills radiation |

## 5. Semiconductor Package Thermal Metrics (`Psi_JT` / `Psi_JB` vs. `R_theta_JA`)

Distinguish **true 1D thermal resistances (`R_theta`)** from **board-level characterization parameters (`Psi`)** (defined against total package dissipation `P` when heat splits across board, leads, and top):

| Metric | Governing Relation | Physical Scope & Pitfall |
|---|---|---|
| **`R_theta_JA`** | `(T_j - T_a) / P` on JEDEC 1s0p/2s2p coupon | Relative package comparison only; **do NOT predict real system `T_j`** on compact multi-device PCBs from JEDEC coupon `R_theta_JA` |
| **`R_theta_JC,top/bot`** | `T_j = T_case + Q_face * R_theta_JC` | True 1D resistance when a heatsink or cold plate extracts nearly all heat through that single face |
| **`R_theta_JB`** | JEDEC ring cold plate (`JESD51-8`) | True 1D junction-to-board path when board dominates cooling |
| **`Psi_JT`** | **`T_j = T_top + P_total * Psi_JT`** | Best on-board `T_j` estimate from top-center case temperature (`36–40 AWG` TC, wire dia. `<= 0.13 mm` / `>= 36 AWG`, or calibrated matte IR); far less board-dependent than `R_theta_JA` |
| **`Psi_JB`** | **`T_j = T_board + P_total * Psi_JB`** | Best on-board `T_j` estimate when package top is obstructed; measure `T_board` on copper/solder `<= 1 mm` from package edge |

- **Junction derating gates:** `T_j <= T_j_max - 15 C` (commercial logic/analog/compute ICs), `<= T_j_max - 20 C` (commercial power MOSFETs/IGBTs), and `<= T_j_max - 25 C` (high-reliability industrial).

### Worked Check (15 W Enclosed Module)
- `T_amb = 40 C`, PETG-CF `T_int,max = 65 C` -> target `Delta_T_air = 15 C` (`55 C` air): `V_dot = 1.787 * 15 / 15 = 1.79 CFM`; at `0.50` derating pick `>= 3.6 CFM` free-air fan (`>= 4.5 CFM` filtered at `0.40`) and verify P-Q.
- 5 W MOSFET (`T_j,allow = 130 C`, `R_theta_jc = 1.8`, `R_TIM = 0.7 C/W`) in `55 C` air: `R_theta_sa <= (130 - 55)/5 - 2.5 = 12.5 C/W`.
- 2.0 W board IC with `Psi_JT = 1.2 C/W`, `T_top = 88 C`: `T_j = 88 + 2.0 * 1.2 = 90.4 C`.

## Public Sources
- Texas Instruments `SLVA462` (*Understanding Thermal Dissipation and Design of a Heatsink*): https://www.ti.com/lit/an/slva462/slva462.pdf
- Texas Instruments `SPRA953D` (*Semiconductor and IC Package Thermal Metrics*): https://www.ti.com/lit/an/spra953d/spra953d.pdf

---
name: incropera-thermal-design
version: 1.0.0
description: "Electronics and enclosure thermal dissipation engineering grounded in Incropera & DeWitt: system TDP and converter loss accounting (SoCs, DC-DC, TECs, actuators), conduction/convection/radiation thermal resistance networks, forced-convection airflow sizing with 40-60% fan impedance derating, heatsink fin spacing and TIM bond-line sizing, transient thermal capacitance, polymer HDT/creep ceilings, and semiconductor T_j junction margins."
triggers:
  - "enclosure thermal sizing"
  - "forced convection airflow cfm"
  - "heatsink fin spacing"
  - "polymer hdt creep ceiling"
  - "semiconductor junction thermal resistance"
  - "fan grille impedance derating"
  - "thermoelectric tec hot side dissipation"
  - "natural convection sealed enclosure"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: printed-circuits-coombs
    mode: optional
    sections:
      - "Section 2"
    role: "PCB copper thermal spreading, thermal via arrays, and trace current dissipation"
  - skill: bms-andrea
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
    role: "Li-Ion pack thermal limits, balancing dissipation, and inter-cell thermal delta"
  - skill: injection-molding-malloy
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
    role: "thermoplastic HDT, continuous thermal rating, and creep derating"
---

# Thermal & Power-Dissipation Design Standard (Incropera & DeWitt)

**Source authority:** *Fundamentals of Heat and Mass Transfer* (Incropera, DeWitt, Bergman & Lavine).

## Composed Skills
- `printed-circuits-coombs` (optional, Section 2): PCB copper-plane thermal spreading, thermal via arrays, and trace dissipation rise.
- `bms-andrea` (optional, Sections 1, 2): Li-Ion cell thermal limits, passive balancing dissipation, and inter-cell `Delta_T` caps.
- `injection-molding-malloy` (optional, Sections 1, 2): polymer Heat Deflection Threshold (HDT), thermal expansion, and elevated-thermal creep derating.

## Composability Contract
- **Standalone mode:** Load directly for any enclosed electronics, compute module, power-conversion, thermoelectric cooler (TEC), actuator, or battery assembly dissipating substantial internal power (typically `> 5–10 W`, or lower in sealed polymer boxes) to size thermal resistance networks, airflow, heatsinks, thermal interface materials (TIMs), polymer HDT margins, and semiconductor `T_j` junction ceilings.
- **Composed mode (with PCB, BMS, enclosure, and reliability workflows):** Owns system thermal accounting, convective/radiative cooling architecture, heatsink and fan sizing, and steady-state/transient `T_j` and HDT ceilings feeding Arrhenius models in `reliability-dfmea`.

---

## Section 1. Complete System Thermal Accounting & Operating Envelopes

Account for **every** internal and external dissipation source across three states: **nominal continuous**, **peak burst**, and **uncapped fault / blocked-vent**.

| Dissipation Source | Power-Loss Formula | Common Omission Trap |
|---|---|---|
| **Compute SoC / FPGA / ASIC** | `Q_soc = P_sustained` (enforced PL1 / configured cTDP ceiling or measured steady worst case) and `P_burst` (short bounded transient `<< tau_th`) | Treating bare nameplate TDP as steady dissipation when sustained package-power limits exceed nominal TDP, or omitting co-located memory/PHY/auxiliary rails |
| **Switching DC-DC Converter** | `Q_conv = P_out * (1 / eta - 1)` | Evaluating at datasheet peak efficiency instead of actual light-load or full-load efficiency |
| **Linear Regulator / LDO** | `Q_ldo = (V_in - V_out) * I_load` | Ignoring worst-case high-line input voltage `V_in,max` |
| **Thermoelectric Cooler (TEC)** | `Q_hot = Q_cold + P_elec` (`P_elec = V * I`) | Forgetting that at low COP (`0.3–0.6`), hot-side rejection is **2.5–4x** the pumped cold-side load |
| **Motor / Solenoid / Voice Coil** | `Q_coil = I_rms^2 * R_coil(T)` | Neglecting copper resistance rising **+0.393%/C** (+16% at +40 C rise), causing thermal runaway |
| **Li-Ion Pack Internal Loss** | `Q_pack = I_rms^2 * R_int + Q_balance` | Ignoring higher cell `R_int` at EOL (2x BOL) and passive balance resistor dissipation |
| **Solar / External Radiation** | `Q_solar = alpha_solar * G_solar * A_proj` | Outdoor dark housings absorb `600–1,000 W/m^2` direct irradiance before internal power turns on |

- **Ambient & altitude derating:** Design against realistic worst-case `T_amb` (e.g., `25 C` bench, `40 C` indoor enclosed, `50–60 C` industrial/sunlit) and derate airflow mass rate at altitude: sea-level air density `1.18 kg/m^3` drops by **~17% at 1,500 m** (`0.98 kg/m^3`) and **~29% at 3,000 m** (`0.84 kg/m^3`), raising forced-convection `Delta_T` proportionally.

---

## Section 2. Conduction, Convection & Radiation Thermal Resistance Networks

Model steady-state thermal paths with thermal Ohm's law (`Delta_T = Q * R_th`), combining series layers by addition. Combine outer-housing convection and radiation as one parallel resistance `1 / R_par = 1 / R_conv + 1 / R_rad` **only when air and radiant surroundings share one sink temperature (`T_air == T_surr`)**; when `T_surr != T_air` (e.g., cool air facing a hot wall or cold sky), keep separate sink branches `Q_net = (T_s - T_air)/R_conv + (T_s - T_surr)/R_rad` (equivalently `R_par` to conductance-weighted sink `T_eq = R_par * (T_air/R_conv + T_surr/R_rad)`):

- **1D Conduction & Spreading:** `R_cond = L / (k * A)`. When a small source (`r_in`) spreads into a larger plate (`r_out`, thickness `t`): use semi-infinite constriction `R_spread,thick ~= (1 - r_in/r_out) / (sqrt(pi) * k * sqrt(A_source))` **only for thick plates (`t >= r_out`)**; for thin sheets/brackets conducting laterally to a cooled perimeter (`t << r_out`), radial resistance scales inversely with thickness as **`R_radial = ln(r_out / r_in) / (2 * pi * k * t)`** (and for finite-thickness convective spreaders, use Lee/Song/Yovanovich spreading with Biot number `Bi = h*t/k`).
- **Convection:** `R_conv = 1 / (h * A_s)`.
- **Linearized Radiation:** `R_rad = 1 / (h_rad * A_s)`, with `h_rad = epsilon * sigma * (T_s + T_surr) * (T_s^2 + T_surr^2)` (`sigma = 5.67e-8 W/(m^2*K^4)`, Kelvin; near 50 C with `epsilon = 0.9`, `h_rad ~= 6–7 W/(m^2*K)`—often **equal to or greater than** natural convection).

### Clean-Room Thermal Property & Convection Coefficient Lookup Table

| Category | Medium / Material | Typical Value | Design Note |
|---|---|---|---|
| **Convection `h`** | Natural convection, still air | `3 – 10 W/(m^2*K)` | Use `5–6 W/(m^2*K)` conservative baseline on vertical walls; upward-facing plates beat downward-facing |
| **Convection `h`** | Forced air (1–5 m/s ducted) | `15 – 100 W/(m^2*K)` | Scales roughly as `v^0.5` (laminar) to `v^0.8` (turbulent) |
| **Convection `h`** | Liquid cold plate (glycol/coolant) | `500 – 5,000 W/(m^2*K)` | Required when flux exceeds `> 50–100 W/cm^2` or airflow volume is unavailable |
| **Conductivity `k`** | Copper / Al 6063 / Al 6061 | `390 / 200 / 167 W/(m*K)` | Al 6063 extrusions conduct 20% better than 6061 machined blocks |
| **Conductivity `k`** | Magnesium AZ91 / 304 Stainless | `51–72 / 15–16 W/(m*K)` | Stainless is a poor spreader—never rely on SS brackets as thermal shunts |
| **Conductivity `k`** | FR-4 PCB (through-plane / in-plane) | `0.3 / 15–35 W/(m*K)` | `15–35 W/(m*K)` requires **continuous multi-layer Cu planes** (2–4+ oz total); plane cutouts revert locally to `~0.3–0.5 W/(m*K)` laminate—compute `k_eff` from actual stackup copper coverage and stitch thermal vias |
| **Conductivity `k`** | Silicone gap pads / thermal grease | `1–12 / 1–8 W/(m*K)` | Thin bond-line grease beats thick high-`k` gap pad in total `R_TIM` |
| **Conductivity `k`** | Polymers (ABS, PETG-CF, PC-GF) | `0.20 – 0.50 W/(m*K)` | Polymer enclosures insulate; route dissipation out via metal plates or ducted airflow |
| **Emissivity `epsilon`** | Bare polished Al / Anodized or painted | `0.05–0.10 / 0.80–0.95` | **Bare shiny metal kills radiative rejection** in natural-convection boxes; anodize or coat matte (any color works in IR) |

---

## Section 3. Forced-Convection Enclosure Airflow & Fan Impedance Derating

1. **Bulk Airflow Energy Balance:**
   `Delta_T_air = Q_total / (rho * c_p * V_dot)`
   Using standard dry air at 25 C (`rho = 1.18 kg/m^3`, `c_p = 1,005 J/(kg*K)`):
   `V_dot [m^3/s] = Q_total [W] / (1,186 * Delta_T_air [K])`
   Sea-level shortcut (25 C dry air, `rho*c_p = 1,186 W/(m^3/s*K)`): **`V_dot [CFM] ~= 1.79 * Q_total [W] / Delta_T_air [C]`** (exact `1.787`; scale required CFM upward by `1.18 / rho_alt` at elevation).
2. **Fan Impedance Derating & P-Q Verification:**
   Never size cooling on free-air catalog CFM. Grilles, dust filters, finger guards, fin stacks, and plenum turns impose quadratic flow impedance (`Delta_P ~ V_dot^2`). Use **40–60% of free-air CFM only as an initial screening estimate**—restrictive ducts or dust-loaded filters can push actual operating flow **below 40%** (even near stall). Before sign-off, intersect the fan P-Q curve with worst-case (loaded-filter) system impedance or verify delivered airflow experimentally.
3. **Intake, Exhaust & Bypass Hygiene:**
   - Size intake and exhaust **free open area** `>= 1.2–1.5x` fan swept area (slotted/hex grilles typically give 50–70% open area—verify net open area, not gross outline).
   - Separate intake and exhaust ports so hot exhaust cannot recirculate into the intake; place highest-TDP parts downstream or on parallel airflow branches, and align heatsink fins parallel to flow.
   - Orient natural-convection heatsink fins **vertically** (`Nu ~ Ra^(1/4)` laminar, `Ra^(1/3)` turbulent); horizontal orientation cuts natural-convection rejection by **25–35%**.

---

## Section 4. Heatsink Fin Sizing, TIM Interfaces & Transient Thermal Mass

1. **Fin Spacing & Air Bypass:**
   - **Natural convection:** Overly tight fins choke overlapping thermal boundary layers. Optimal vertical isothermal fin spacing is `S_opt ~= 2.71 * L * Ra_L^(-1/4)` (typically **6–12 mm** for 50–100 mm tall vertical fins in ambient air).
   - **Forced convection:** Fin gaps narrow to **2–5 mm**, but always shroud fin tips and sides closely; unshrouded gaps allow low-resistance bypass around the heatsink, collapsing effective `h`.
   - Verify fin efficiency `eta_f = tanh(m*L_c) / (m*L_c)` where `m = sqrt(2*h / (k*t_fin))`; thick bases prevent lateral spreading bottlenecks, and excessively tall thin fins yield diminishing returns.
2. **Thermal Interface Materials (TIM):**
   `R_TIM = BLT / (k_TIM * A) + R_contact`. Bond-line thickness (BLT) dominates: `0.1 mm` of `3 W/(m*K)` grease beats `2.0 mm` of `10 W/(m*K)` pad. When using compliant gap pads to bridge PCB tolerances, calculate compression force (`20–30%` deflection) and verify it does not bow the PCB or overstress BGA solder joints.
3. **Transient Lumped Capacitance (Single-Pulse vs. Periodic Bursts):**
   When Biot number `Bi = h * L_c / k < 0.1`, internal gradients stay small and thermal time constant `tau_th = m * c_p * R_th` governs evolution from initial state `T_0`: `T(t) = T_inf + (T_0 - T_inf)*exp(-t / tau_th) + (Q*R_th)*[1 - exp(-t / tau_th)]`. Never apply a cold-start (`T_0 = T_inf`) step to repeated pulses; for periodic bursts alternating between active `Q_on` (`t_on`) and idle `Q_idle` (`t_off`, `Q_on >= Q_idle`), add the idle equilibrium rise and apply the pulse factor to `Q_on - Q_idle`: `Delta_T_peak = Q_idle*R_th + (Q_on - Q_idle)*R_th * [1 - exp(-t_on / tau_th)] / [1 - exp(-(t_on + t_off) / tau_th)]` (reduces to `Q_on*R_th*[...]` only when `Q_idle = 0`; Al/Cu slugs, `c_p = 900 / 385 J/(kg*K)`, buffer bursts only when cool-down time is sufficient).

---

## Section 5. Polymer HDT/Creep Ceilings & Semiconductor Junction Gates

### Polymer Enclosure Continuous Thermal Ceilings

Maintain at least **`15 C` margin below Heat Deflection Temperature (HDT)** (and below glass transition `T_g` for amorphous resins) as an **initial thermal screening limit**. Because HDT is a short-duration deflection test—not a multi-year preload-retention proof—verify sustained-load threaded inserts, snap-fits, and precision datums against grade-specific **creep / stress-relaxation data** at actual stress, temperature, and service life (or upgrade to metal backing / creep-resistant resin).

| Enclosure Material | Typical HDT (0.45 / 1.8 MPa) | Continuous Internal Ceiling `T_int,max` | Thermal Failure Cliff |
|---|---|---|---|
| **PLA / PLA+** | ~55–60 C | `<= 40–45 C` | Softens in mild electronics dissipation; avoid for enclosed power gear |
| **PETG-CF** | ~80 C | **`<= 65 C`** | Insert creep and alignment shim drift above 65 C |
| **ABS** | ~85–95 C | `<= 70 C` | Distortion near high-power regulators and battery packs |
| **PC / ABS Blend** | ~105–115 C | `<= 85–90 C` | Standard consumer electronics housing tier |
| **PC-GF20** | ~135–145 C | `<= 115–120 C` | Good structural stiffness; check glass-fiber thermal warp |
| **PA6-GF30** | ~190–200 C | `<= 130–150 C` | Long-term thermal oxidative aging caps continuous use below short-term HDT |

- **Uncapped fault gate:** Flag any operating mode (such as an uncapped TEC or stalled fan) that drives internal air or mount `T_int` past the polymer ceiling; require either unobstructed direct exhaust ducting or a hardware/firmware thermal power cap.

### Semiconductor Junction & Touch-Surface Gates
- **Junction margin:** Verify `T_j = T_local_amb + Q_part * R_theta_JA` (board-cooled), `T_j = T_case + Q_part * Psi_JT` (direct case probe), or for heatsink-mounted parts **`T_hs = T_amb + Q_total * R_hs`** and **`T_j,i = T_hs + Q_i * (R_theta_JC,i + R_TIM,i)`** (using **total shared heatsink heat `Q_total = sum(Q_k)`**, reducing to `T_amb + Q_part*(R_theta_JC + R_TIM + R_hs)` only for a single isolated device on a dedicated sink). Enforce **`T_j <= T_j_max - 15 C`** for commercial logic/analog/compute ICs, **`T_j <= T_j_max - 20 C`** for commercial power MOSFETs/IGBTs, and **`<= T_j_max - 25 C`** for high-reliability industrial gear (aligned with `reliability-dfmea` Section 5). Never rely blindly on JEDEC 1-inch-square still-air `R_theta_JA` when multiple dissipating devices share a compact PCB.
- **Touch-surface ergonomics (IEC 62368-1 / ASTM C1055):** For sustained handheld or touchable external surfaces, cap outer wall `T_surf` around **`<= 43–48 C`** on bare/anodized metal and **`<= 48–55 C`** on low-conductivity plastic (tighter for prolonged skin grip).

---

## Section 6. Pre-Freeze Thermal Verification & Test Protocol
- [ ] Full dissipation summed across nominal, peak burst, and fault/uncapped modes (including TEC hot-side `Q_cold + P_elec`, converter losses, and motor `I^2*R` thermal coefficient).
- [ ] Forced-convection airflow screened with 40–60% fan CFM derating and altitude air-density factor, verified by fan P-Q vs. worst-case (loaded-filter) impedance curve or measured flow, with net vent open area `>= 1.2–1.5x` fan area.
- [ ] Heatsink fin orientation (vertical for natural convection), fin spacing, shrouding, surface emissivity (`epsilon >= 0.8`), and TIM bond-line/PCB compression force checked.
- [ ] Polymer internal ceiling maintains `>= 15 C` margin below HDT (e.g., `<= 65 C` for PETG-CF) and semiconductor junctions satisfy derating (`T_j <= T_j_max - 15 C` commercial logic/compute ICs; `T_j <= T_j_max - 20 C` commercial power MOSFETs/IGBTs; `-25 C` high-reliability, per `reliability-dfmea` Section 5).
- [ ] Thermal report explicitly separates 1D resistance-network calculations, 3D CFD simulations, and steady-state thermocouple / IR-thermography soak measurements (emissivity-calibrated on matte tape targets, never bare shiny metal).

## Reference Tables
- [Enclosure Thermal Budget, Heatsinks & Package Metrics](references/enclosure-thermal-budget-and-heatsinks.md) — dissipation summing, forced-air CFM & fan impedance derating (`0.50–0.75` open / `0.40–0.60` filtered), polymer HDT ceilings (`>= 15 C` margin), heatsink `R_theta_sa` & fin spacing, and `Psi_JT` / `Psi_JB` vs. JEDEC `R_theta_JA`.

## Public Sources
- Texas Instruments `SLVA462` (*Understanding Thermal Dissipation and Design of a Heatsink*): https://www.ti.com/lit/an/slva462/slva462.pdf
- Texas Instruments `SPRA953D` (*Semiconductor and IC Package Thermal Metrics*): https://www.ti.com/lit/an/spra953d/spra953d.pdf

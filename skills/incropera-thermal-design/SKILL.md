---
name: incropera-thermal-design
version: 1.0.0
description: "Electronics and enclosure heat-transfer engineering grounded in Incropera & DeWitt: full system heat budgets (SoCs, converters, TECs, actuators), conduction/convection/radiation thermal resistance networks, forced-convection airflow sizing with 40-60% fan impedance derating, heatsink fin spacing and TIM bond-line budgets, transient thermal capacitance, polymer HDT/creep ceilings, and semiconductor junction-temperature gates."
triggers:
  - "enclosure thermal budget"
  - "forced convection airflow sizing"
  - "heatsink fin spacing calculation"
  - "polymer hdt thermal margin"
  - "junction temperature thermal resistance"
  - "fan cfm grille impedance derating"
  - "tec hot side heat dissipation"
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
    role: "PCB copper thermal spreading, thermal via arrays, and trace current heating"
  - skill: bms-andrea
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
    role: "Li-Ion pack thermal limits, balancing heat load, and cell temperature delta"
  - skill: injection-molding-malloy
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
    role: "thermoplastic HDT, continuous-use temperature, and creep derating"
---

# Thermal & Heat-Dissipation Design Standard (Incropera & DeWitt)

**Source authority:** *Fundamentals of Heat and Mass Transfer* (Incropera, DeWitt, Bergman & Lavine).

## Composed Skills
- `printed-circuits-coombs` (optional, Section 2): PCB copper-plane thermal spreading, thermal via arrays, and trace temperature rise.
- `bms-andrea` (optional, Sections 1, 2): Li-Ion cell safe operating temperatures, passive balancing heat dissipation, and inter-cell thermal delta limits.
- `injection-molding-malloy` (optional, Sections 1, 2): polymer Heat Deflection Temperature (HDT), thermal expansion, and elevated-temperature creep derating.

## Composability Contract
- **Standalone mode:** Load directly for any enclosed electronics, compute module, power-conversion, thermoelectric cooler (TEC), actuator, or battery assembly dissipating substantial internal heat (typically `> 5–10 W`, or lower in sealed polymer boxes) to size thermal resistance networks, airflow, heatsinks, thermal interface materials (TIMs), polymer HDT margins, and semiconductor junction temperatures.
- **Composed mode (with PCB, BMS, enclosure, and reliability workflows):** Owns system heat budgets, convective/radiative cooling architecture, heatsink and fan sizing, and steady-state/transient temperature ceilings that feed thermal acceleration life models in `reliability-dfmea`.

---

## Section 1. Complete System Heat Budget & Operating Envelopes

Account for **every** internal and external heat source across three states: **nominal continuous**, **peak burst**, and **uncapped fault / blocked-vent**.

| Heat Source | Power-Loss Formula | Common Omission Trap |
|---|---|---|
| **Compute SoC / FPGA / ASIC** | `Q_soc = P_TDP` (steady) or `P_burst` (transient) | Omitting memory, PHY, and auxiliary rail loads co-located on the module |
| **Switching DC-DC Converter** | `Q_conv = P_out * (1 / eta - 1)` | Evaluating at datasheet peak efficiency instead of actual light-load or full-load efficiency |
| **Linear Regulator / LDO** | `Q_ldo = (V_in - V_out) * I_load` | Ignoring worst-case high-line input voltage `V_in,max` |
| **Thermoelectric Cooler (TEC)** | `Q_hot = Q_cold + P_elec` (`P_elec = V * I`) | Forgetting that at low COP (`0.3–0.6`), hot-side heat is **2.5–4x** the pumped cold-side load |
| **Motor / Solenoid / Voice Coil** | `Q_coil = I_rms^2 * R_coil(T)` | Neglecting copper resistance rising **+0.393%/C** (+16% at +40 C rise), causing thermal runaway |
| **Li-Ion Pack Internal Loss** | `Q_pack = I_rms^2 * R_int + Q_balance` | Ignoring higher cell `R_int` at cold start or end-of-life (2x BOL) and passive balance resistor heat |
| **Solar / External Radiation** | `Q_solar = alpha_solar * G_solar * A_proj` | Outdoor dark housings absorb `600–1,000 W/m^2` direct sun load even before internal power turns on |

- **Ambient & altitude derating:** Design against realistic worst-case ambient `T_amb` (e.g., `25 C` bench, `40 C` indoor enclosed, `50–60 C` industrial/sunlit) and derate air mass flow at altitude: sea-level air density `1.18 kg/m^3` drops by **~17% at 1,500 m** (`0.98 kg/m^3`) and **~29% at 3,000 m** (`0.84 kg/m^3`), raising forced-convection temperature rise proportionally.

---

## Section 2. Conduction, Convection & Radiation Thermal Resistance Networks

Model steady-state heat paths with thermal Ohm's law (`Delta_T = Q * R_th`), combining series layers by addition and parallel paths (e.g., convection + radiation from an outer housing) via `1 / R_par = 1 / R_conv + 1 / R_rad`:

- **1D Conduction:** `R_cond = L / (k * A)`. When a small die/package sits on a larger thin metal spreader, add **spreading resistance** (`R_spread ~= (1 - sqrt(A_source/A_plate)) / (sqrt(pi) * k * sqrt(A_source))` first-order check)—thin sheet metal spreads poorly over long lateral spans.
- **Convection:** `R_conv = 1 / (h * A_s)`.
- **Linearized Radiation:** `R_rad = 1 / (h_rad * A_s)`, with `h_rad = epsilon * sigma * (T_s + T_surr) * (T_s^2 + T_surr^2)` (`sigma = 5.67e-8 W/(m^2*K^4)`, temperatures in Kelvin; near 50 C with `epsilon = 0.9`, `h_rad ~= 6–7 W/(m^2*K)`—often **equal to or greater than** natural convection!).

### Clean-Room Thermal Property & Heat-Transfer Coefficient Lookup Table

| Category | Medium / Material | Typical Value | Design Note |
|---|---|---|---|
| **Convection `h`** | Natural convection, still air | `3 – 10 W/(m^2*K)` | Use `5–6 W/(m^2*K)` conservative baseline on vertical walls; upward-facing hot plates beat downward-facing |
| **Convection `h`** | Forced air (1–5 m/s ducted) | `15 – 100 W/(m^2*K)` | Scales roughly as `v^0.5` (laminar) to `v^0.8` (turbulent) |
| **Convection `h`** | Liquid cold plate (water/glycol) | `500 – 5,000 W/(m^2*K)` | Required when flux exceeds `> 50–100 W/cm^2` or air volume is unavailable |
| **Conductivity `k`** | Copper / Al 6063 / Al 6061 | `390 / 200 / 167 W/(m*K)` | Al 6063 extrusions conduct 20% better than 6061 machined blocks |
| **Conductivity `k`** | Magnesium AZ91 / 304 Stainless | `51–72 / 15–16 W/(m*K)` | Stainless is a poor heat spreader—never rely on SS brackets as thermal shunts |
| **Conductivity `k`** | FR-4 PCB (through-plane / in-plane) | `0.3 / 15–35 W/(m*K)` | FR-4 resin insulates Z-axis; stitch thermal vias under power pads to inner Cu planes |
| **Conductivity `k`** | Silicone gap pads / thermal grease | `1–12 / 1–8 W/(m*K)` | Thin bond-line grease beats thick high-`k` gap pad in total `R_TIM` |
| **Conductivity `k`** | Polymers (ABS, PETG-CF, PC-GF) | `0.20 – 0.50 W/(m*K)` | Polymer enclosures trap heat; route hot paths out via metal plates or ducted airflow |
| **Emissivity `epsilon`** | Bare polished Al / Anodized or painted | `0.05–0.10 / 0.80–0.95` | **Bare shiny metal kills radiative cooling** in natural-convection enclosures; anodize or coat matte (any color works at IR wavelengths) |

---

## Section 3. Forced-Convection Enclosure Airflow & Fan Impedance Derating

1. **Bulk Airflow Energy Balance:**
   `Delta_T_air = Q_total / (rho * c_p * V_dot)`
   Using standard dry air at 25 C (`rho = 1.18 kg/m^3`, `c_p = 1,005 J/(kg*K)`):
   `V_dot [m^3/s] = Q_total [W] / (1,186 * Delta_T_air [K])`
   Practical engineering shortcut at sea level: **`V_dot [CFM] ~= 1.76 * Q_total [W] / Delta_T_air [C]`** (scale required CFM upward by `1.18 / rho_alt` at high altitude).
2. **Mandatory Fan CFM Derating (40–60% Rule):**
   Never size cooling on free-air catalog CFM. Grilles, dust filters, finger guards, fin stacks, and 90-degree plenum turns impose quadratic flow impedance (`Delta_P ~ V_dot^2`). **Always derate free-air catalog CFM by 40–60%** (use 40–60% of free-air rating as effective flow) unless an unobstructed direct exhaust duct and intersecting fan P-Q vs. system impedance curve prove higher operating point.
3. **Intake, Exhaust & Bypass Hygiene:**
   - Size intake and exhaust **free open area** `>= 1.2–1.5x` fan swept area (perforated slots/hex meshes typically give 50–70% open area—check net open area, not gross grille outline!).
   - Separate intake and exhaust ports so hot exhaust cannot short-circuit back into the intake; place hottest components downstream or on parallel airflow branches, and align heatsink fins parallel to airflow direction.
   - Orient natural-convection heatsink fins **vertically** (`Nu ~ Ra^(1/4)` laminar, `Ra^(1/3)` turbulent); horizontal orientation cuts natural-convection heat rejection by **25–35%**.

---

## Section 4. Heatsink Fin Sizing, TIM Interfaces & Transient Thermal Mass

1. **Fin Spacing & Air Bypass:**
   - **Natural convection:** Too-tight fins choke overlapping thermal boundary layers. Optimal vertical isothermal fin spacing is `S_opt ~= 2.71 * L * Ra_L^(-1/4)` (typically **6–12 mm** for 50–100 mm tall vertical fins in ambient air).
   - **Forced convection:** Fin gaps narrow to **2–5 mm**, but always shroud the fin tips and sides closely; unshrouded gaps allow low-resistance air bypass around the heatsink, collapsing effective `h`.
   - Verify fin efficiency `eta_f = tanh(m*L_c) / (m*L_c)` where `m = sqrt(2*h / (k*t_fin))`; thick bases prevent lateral spreading bottlenecks, and excessively tall thin fins yield diminishing returns.
2. **Thermal Interface Materials (TIM):**
   `R_TIM = BLT / (k_TIM * A) + R_contact`. Bond-line thickness (BLT) dominates: `0.1 mm` of `3 W/(m*K)` grease has lower resistance than `2.0 mm` of `10 W/(m*K)` pad. When using compliant gap pads to bridge tolerances over PCBs, calculate compression force (`20–30%` deflection) and verify it does not bow the PCB or overstress BGA solder joints.
3. **Transient Lumped Capacitance (Burst-Mode Duty Cycles):**
   When Biot number `Bi = h * L_c / k < 0.1`, internal temperature gradients are small and thermal time constant `tau_th = m * c_p * R_th` governs warm-up: `T(t) = T_inf + (Q*R_th) * [1 - exp(-t / tau_th)]`. Short high-power bursts (`t_burst << tau_th`) can be absorbed by a modest aluminum/copper thermal slug (`c_p,Al = 900 J/(kg*K)`, `c_p,Cu = 385 J/(kg*K)`) without sizing the heatsink for continuous peak power.

---

## Section 5. Polymer HDT/Creep Ceilings & Semiconductor Junction Gates

### Polymer Enclosure Continuous Temperature Ceilings

Maintain at least **`15 C` margin below Heat Deflection Temperature (HDT)** (and below glass transition `T_g` for amorphous resins) so threaded inserts, snap-fits, and precision datums do not creep under load.

| Enclosure Material | Typical HDT (0.45 / 1.8 MPa) | Continuous Internal Ceiling `T_int,max` | Thermal Failure Cliff |
|---|---|---|---|
| **PLA / PLA+** | ~55–60 C | `<= 40–45 C` | Softens in warm cars or mild electronics heat; avoid for enclosed power gear |
| **PETG-CF** | ~80 C | **`<= 65 C`** | Insert creep and optical/alignment shim drift above 65 C |
| **ABS** | ~85–95 C | `<= 70 C` | Distortion near high-power regulators and battery packs |
| **PC / ABS Blend** | ~105–115 C | `<= 85–90 C` | Standard consumer electronics housing tier |
| **PC-GF20** | ~135–145 C | `<= 115–120 C` | Good structural stiffness; check glass-fiber thermal warp |
| **PA6-GF30** | ~190–200 C | `<= 130–150 C` | Long-term thermal oxidative aging caps continuous use below short-term HDT |

- **Uncapped fault gate:** Flag any operating mode (such as an uncapped TEC or stalled fan) that drives internal air or mount temperature past the polymer ceiling; require either unobstructed direct exhaust ducting or a hardware/firmware thermal power cap.

### Semiconductor Junction & Human Touch-Temperature Gates
- **Junction temperature:** Verify `T_j = T_local_amb + Q_part * R_theta_JA` (for board-cooled parts) or `T_j = T_case + Q_part * Psi_JT` (preferred when case temperature is measured directly) or `T_j = T_amb + Q_part * (R_theta_JC + R_TIM + R_hs)` (for heatsink-mounted parts). Enforce **`T_j <= T_j_max - 15 C`** (and `<= T_j_max - 25 C` for high-reliability industrial designs). Never rely blindly on JEDEC 1-inch-square still-air `R_theta_JA` when multiple hot components share one cramped PCB.
- **Touch-temperature ergonomics (IEC 62368-1 / ASTM C1055):** For sustained handheld or touchable external surfaces, cap outer wall temperatures around **`<= 43–48 C`** on bare/anodized metal and **`<= 48–55 C`** on low-conductivity plastic (tighter for prolonged skin grip).

---

## Section 6. Pre-Freeze Thermal Verification & Test Protocol
- [ ] Full heat budget summed across nominal, peak burst, and fault/uncapped modes (including TEC hot-side `Q_cold + P_elec`, converter losses, and motor `I^2*R` temperature coefficient).
- [ ] Forced-convection airflow sized with **40–60% free-air fan CFM derating** and altitude air-density factor, with net vent open area `>= 1.2–1.5x` fan area.
- [ ] Heatsink fin orientation (vertical for natural convection), fin spacing, shrouding, surface emissivity (`epsilon >= 0.8`), and TIM bond-line/PCB compression force checked.
- [ ] Polymer internal ceiling maintains `>= 15 C` margin below HDT (e.g., `<= 65 C` for PETG-CF) and every power/compute semiconductor satisfies `T_j <= T_j_max - 15 C`.
- [ ] Thermal report explicitly separates 1D resistance-network calculations, 3D CFD simulations, and steady-state thermocouple / IR-thermography soak measurements (emissivity-calibrated on matte tape targets, never bare shiny metal!).

---
name: bms-andrea
version: 1.0.0
description: "Li-Ion battery management system (BMS) selection, balancing, SOC/SOH estimation, contactor and precharge sizing, pack topology, EMI routing, and commissioning rules distilled from Davide Andrea's Battery Management Systems for Large Lithium-Ion Battery Packs. Usable standalone or alongside hardware blueprint workflows."
triggers:
  - "li-ion bms design"
  - "battery pack topology"
  - "precharge resistor sizing"
  - "cell balancing current"
  - "dc contactor selection"
  - "bms fault bus architecture"
tools:
  - read
mutating: false
proactive: on-request
---

# Large Li-Ion Battery Management System Design Standard (Davide Andrea)

**Source authority:** *Battery Management Systems for Large Lithium-Ion Battery Packs* (Davide Andrea, Artech House, 2010).

## Composability Contract
- **Standalone mode:** Load directly for Li-Ion pack architecture (`xPyS` vs. parallel strings), BMS topology/ASIC selection, passive/active balancing and redistribution sizing, current sensing, contactor/precharge calculations, charger/inverter interfacing, EMI wire routing, and live commissioning audits.
- **Companion mode (with hardware blueprint workflows):** Governs battery pack electrical schematics, cell-tap harness rules, HV/LV isolation boundaries, contactor/precharge BOM sizing, thermal/balancing budgets, and mechanical fastening callouts.

## Section 1. Pack Topology, Resistance & Safe Operating Area
1. **Parallel Cells First, Never Parallel Strings:** Wire cells directly in parallel into blocks before wiring blocks in series (e.g., 4S4P, not 4×4S1P). Always verify voltage matching (typically `< 50 mV` delta, or equalize through a current-limiting resistor first) before connecting cells in parallel to avoid uncontrolled inrush currents. Parallel-cell lattices cut BMS hardware by N× and let healthy neighbors prop up a weak cell; parallel strings focus the entire pack voltage drop onto one high-resistance cell until it crashes or reverses polarity.
2. **Never Use Datasheet 1-kHz AC Impedance as DC Resistance:** Manufacturer 1-kHz AC specs measure a fast ~1 ms branch that underestimates voltage sag, I²R heating, and aging. Measure dynamic DC resistance via `R = (V1 - V2) / (I2 - I1)` using simultaneous cell-voltage and pack-current sampling.
3. **IR-Compensated OCV Cutoffs (With Hard Cell Limits):** Track dynamic DC resistance and apply IR compensation (`OCV = V_term + I * R`, charging `I < 0`) to avoid stranding usable capacity behind overly conservative terminal cutoffs under brief load pulses—while ALWAYS enforcing the cell manufacturer's absolute minimum and maximum terminal-voltage limits independently of IR compensation or delay timers (the theoretical `0.5 * V_OCV` maximum-power-transfer floor is NOT a safe Li-Ion operating floor).
4. **Separate Continuous vs. Peak SOA Limits:** Enforce 4 independent current limits (continuous charge, peak charge, continuous discharge, peak discharge): check absolute peak charge and peak discharge limits independently with an immediate fault trip whenever `|I| > I_peak` (never masked by the integrator), and use a zero-clamped excess-current integrator (`E(t) = max(0, E(t - dt) + ((|I| - I_cont)/(I_peak - I_cont)) * dt)`, tripping when `E > K` so idle time below `I_cont` never accumulates negative credit below `0`; verify both immediate over-peak trip and overload-integrator trip after extended idle) solely for permitted excursions between `I_cont` and `I_peak`, alongside bounded transient filtering/IR compensation within the cell datasheet's hard absolute voltage limits.
5. **Pack-Voltage Ceiling Check:** Enforce pack-level max voltage separately when downstream components (e.g., 400 V inverter on a 100S LiPo pack) have lower ratings than `N * V_cell_max`.

## Section 2. Balancing, Redistribution & Thermal Control
1. **Top Balance Always:** Top balancing typically recovers more usable pack capacity than bottom balancing in mismatched or aged packs (exact gain depends on capacity spread and chemistry), avoids simultaneous pack-wide resistance spikes and voltage collapse near empty, and confines emergency limp-home override damage to only the weakest cells.
2. **Size Balancing for Delta Self-Discharge Only:** Pack drift over time depends solely on `I_leak_max - I_leak_min` (not resistance or capacity mismatch). Pre-balance all cells in parallel to identical OCV (~1 day settle) before assembly, then size maintenance current: `I_bal = (I_leak_max - I_leak_min) / Balance_Time_Fraction` (rules of thumb: 10 mA for 10 kWh backup; 100 mA for 100 kWh backup or 10 kWh EV; 1 A for >100 kWh daily-cycled packs).
3. **Passive vs. Active Balancing Rule:** Choose passive balancing (~$1/cell, 0 mW standby) for maintenance regimes; active balancing (~$10/cell, ~50 mW/cell standby) often burns more standby heat than passive resistors. Buy active balancing only for transfer speed when charging windows are short or frequent gross balancing is required—and prefer SOC-history balancing (2–5× effective current multiplier) before adding active hardware.
4. **No Unresonant Switched-Capacitor Balancers:** Switching a capacitor directly across cells dissipates resistive energy proportional to `ΔV²` (efficiency degrades with voltage difference and transfer current collapses near small `ΔV`, regardless of MOSFET Rds(on)). Use resonant (series inductor) or current-source (inductor/flyback) topologies instead.
5. **20-Minute Redistribution Crossover:** Size dynamic redistribution converters at `P = P_load_avg * Delta_C / N_series`. At ~$1/W converter vs. ~$0.30/Wh cells (and even more strongly at modern ~$0.10/Wh cells), if pack discharge duration is under 20 minutes, adding extra cells is cheaper than building redistribution electronics.
6. **Fan Cooling Rule (Hot-Ambient Trap):** Fans only equalize pack temperature toward ambient; never run fans when ambient exceeds pack temperature, as forced air actively heats a cool, thermally massive pack.

## Section 3. BMS Hardware, Measurement & Fail-Safe Protection
1. **Voltage ADC Sizing (5 V full scale):** 100 mV (6-bit) for end-of-charge/discharge cutoffs only; 50 mV for top balancing; 10 mV (9-bit) for knee OCV-to-SOC; 1 mV (12-bit) for mid-plateau OCV-to-SOC.
2. **Mandatory Large-Pack ASIC & Cell-Board Specs:** Voltage accuracy <25 mV (3–15 mV for OCV SOC); quiescent drain ≤30 μA standby (≤10 μA good, 1 mA unacceptable) and ≤300 μA operating; ≥1 temp sensor per 6 cells; dedicated balancing pins separate from voltage-sense pins; external balancing FET support; separate HVL and LVL limit outputs (never a single combined OOB line).
3. **Fail-Safe Fault Bus Architecture:** Never wire cell-powered fault outputs as parallel pull-to-fault switches or unpowered mechanical normally-closed (NC) relays that fail closed when power is lost—a dead or stalled monitor must never appear healthy. Use an **actively driven, liveness-supervised failsafe series loop** with separate HVL/LVL loops: prefer a continuous heartbeat/watchdog pulse chain across every node (AC-coupled or retriggerable-watchdog gated so any static high or low fault opens the loop), or if using normally-open solid-state/opto switches held closed while healthy, gate each switch through an independent hardware watchdog/liveness timer that opens the switch whenever the monitor stops sampling or updating. Verify both that removing power from any single monitor AND that halting/stalling a powered monitor immediately open the loop and inhibit operation.
4. **Never Span a Mid-Pack Disconnect:** Do not bridge a mid-pack fuse, contactor, or service disconnect with non-isolated cell boards or inductor-based cell-to-cell balancers; opening under load reflects full pack voltage with reversed polarity across the spanning electronics.
5. **Current Sensing & Hybrid SOC:** Use Kelvin-wired shunts with chopper-stabilized op-amps (zero sensor offset, best for coulomb counting) or isolated Hall sensors with periodic zero-current tare calibration (e.g., inverter-off zeroing). Fuse coulomb counting in the flat mid-band with IR-compensated OCV recalibration at the steep top/bottom knees; never rely on SOC for hardware protection.
6. **Inductive Kickback & Contact Wetting:** Protect open-drain relay/contactor drivers with a TVS diode (not a capacitor or catch diode to the BMS rail). Add input capacitance on low-current digital inputs driven by power-rated mechanical switches to provide contact-wetting pulses.

## Section 4. Switching, Precharge, Chargers & Inverters
1. **Polarized DC Contactors:** Always use DC-rated contactors (never AC) and orient the "+" terminal so the dominant, inductive load current enters "+"—reversing polarity pushes the opening arc away from the magnetic quenching blade into unprotected internals. Size continuous carry rating for thermal RMS duty current and worst-case ambient; verify DC breaking rating covers emergency under-load fault interruption.
2. **Precharge Sizing Equations:** Size precharge resistor from load capacitance `C` and settle time `T_pre ≈ 5 * R * C` => `R = T_pre / (5 * C)`; pulse energy `E = 0.5 * C * V^2`; peak power `P_peak = V^2 / R`. Use sturdy wire-wound resistors verified for pulse overload. Size the precharge relay for full pack DC voltage and DC fault-interruption duty (or protect the precharge branch with a dedicated DC-rated fuse/interrupter so a stalled precharge or downstream short can be cleared safely).
3. **No Contactor Between Battery and On-Board Charger:** Control on-board chargers via isolated low-voltage signals, CAN bus, or AC-side SSR/relay—never a DC contactor (avoids output-cap inrush, load-dump damage, and 12 V aux drain). Use a DC charge contactor only for unmated off-board DC ports.
4. **Exact-Voltage CCCV Harmony:** Set CCCV charger constant voltage to `V_charger_CV = N_series * V_cell_top_cutoff` to enable automatic 3-stage CC → cyclic balance → CV top-off without a data link.
5. **Asymmetric Inverter Disables:** Wire two separate disable lines (forward-power disable and regen disable) on regenerative inverters so the BMS can block regen on a full/cold pack without killing propulsion. Analog DCL throttle scaling works only on 3-wire resistive pots, never Hall-effect throttles.

## Section 5. Mechanical Assembly, EMI Wiring & Commissioning
1. **Shop Safety & Fastening Stack-Up:** Goggles + insulated gloves above 40 V; never place metal tools on a plane above live cells; maintain a 10-second ignition drill. Clamp prismatic/pouch cells with rigid end plates and metal strapping before full charge; insulate conductive pouch seams. Never clamp plastic inside a high-current fastener stack (creep → arcing → thermal runaway); place BMS ring terminals between bolt head and bus bar (never between cell terminal and bus bar); use flat + split washers (SEMS), calibrated torque, and anti-oxide paste on aluminum studs.
2. **Parallel Block Tap Rule:** Tap the BMS sense wire onto the *same* cell where the inter-block power bus connects so a broken parallel link cannot blind the BMS to loaded cells.
3. **Opposite HV vs. LV EMI Wire Routing:** Route HV inter-cell-board comm wires tightly *alongside* power conductors (never coiled around them) and *away* from chassis ground (maximizes common-mode capacitive coupling). Route LV ground-referenced comm cables (twisted shielded pair, shield grounded at one end, hi-pot tested) *away* from power cables and *close* to chassis ground. Filter data/CAN lines with ferrites and bypass caps; do not waste effort filtering main load cables.
4. **Live Commissioning & Nuisance Cutout Rule:** Never test-drive or deploy a pack until both charge cutoff and discharge cutoff are empirically proven under live monitoring (including limit-forcing by temporarily lowering max cell voltage). When pulse-load low-voltage cutouts occur, fix pack impedance (more parallel cells, lower-R cells, lower peak load) rather than "killing the messenger" by lowering LVC or adding delay.

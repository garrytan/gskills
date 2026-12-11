---
name: art-of-electronics
version: 1.0.0
description: "Practical electronics and circuit schematic audit rules from Horowitz & Hill's The Art of Electronics (3rd Ed.): rail peak current power budgets and regulator headroom, IC bypass and bulk decoupling, reverse-polarity input protection, shared ground return drop, 5V-to-3.3V back-powering and SPI contention, high-impedance analog bias return and ADC sampling buffers, I2C pull-ups, and pushbutton debounce circuits."
triggers:
  - "art of electronics"
  - "art of electronics workflow"
  - "circuit schematic rail power budget and regulator headroom"
  - "5V to 3.3V back-powering interface and SPI contention"
  - "IC bypass capacitor decoupling and reverse-polarity protection"
  - "high-impedance analog bias return and ADC divider buffer"
  - "pushbutton switch debounce circuit and i2c pull-up"
tools:
  - read
mutating: false
proactive: on-request
---

# Practical Electronics & Interconnect Design Standard (Horowitz & Hill 3rd Ed.)

**Source authority:** *The Art of Electronics, 3rd Edition* (Paul Horowitz & Winfield Hill).

## Composability Contract
- **Standalone mode:** Load directly for power-supply design, decoupling/grounding reviews, I2C/SPI/GPIO interfacing, switch debouncing, ESD/reverse-polarity protection, and low-noise sensor analog design.
- **Composed mode (for PCB layout, EMC review, and hardware blueprint workflows):** Governs electrical schematic sheets, power-budget tables, connector pinouts, pull-up/bus-capacitance checks, and input-protection notes.

## Section 1. Power Distribution, Budgets & Protection
1. Explicit Power Budget Table: sum nominal and peak current/wattage per rail and verify >= 30% thermal/supply headroom (target >= 2x peak draw for USB-C PD / battery supplies).
2. Decoupling: bulk storage (10-100 uF) at power entry + local 0.1 uF X7R ceramic bypass caps right at every IC power pin with minimal return loop area.
3. Protection: reverse-polarity protection (P-MOSFET ideal diode/Schottky), TVS surge/ESD diodes, PTC/eFuse overcurrent protection; flyback diodes across unidirectionally driven inductive loads (relays, solenoids, single-ended drivers), and the driver's four-quadrant recirculation path / RC snubber / bidirectional TVS for reversible H-bridge motor drives (never a unidirectional diode across a reversing motor).
4. Quiet Sensor Rails: isolate low-noise imaging/analog rails (e.g., image sensors or precision ADCs) from noisy digital/SMPS rails via ferrite/LC + low-noise LDO.

## Section 2. Grounding & Signal Integrity
1. Continuous solid ground plane for high-speed digital/SoM boards; avoid ground loops between external supplies, USB hosts, and chassis.
2. Logic-level safety: verify voltage domains (1.8V / 3.3V / 5V) on every header pin (e.g., 3.3V non-5V-tolerant SoM expansion headers); never cross domains without a level shifter.

## Section 3. Bus Interfacing & Switch Conditioning
1. I2C / Qwiic Daisy-Chain Check: open-drain SDA/SCL pull-ups must satisfy BOTH sink-current and rise-time bounds — `R_min = (VDD - VOL) / IOL` (typically `R_eq >= 1.1k` at 3.3V for `<= 3 mA` sink) AND `R_max = t_r / (0.8473 * C_bus)` (e.g., Fast-mode 400 kHz requires `t_r <= 300 ns`, so a 4.7k pull-up violates rise time above ~75 pF even when `C_bus < 400 pF`). Verify parallel `R_eq` across all daisy-chained breakouts lies within `[R_min, R_max]`.
2. Mechanical Switches: contacts bounce 1-20 ms; always specify active-low pull-up (10k or internal), hardware RC (10k + 0.1 uF) or explicit firmware debounce, plus ESD protection on exposed button pins.
3. High-Speed Ports (USB 3.0 / DP / MIPI): place < 0.5 pF TVS ESD arrays near connectors and maintain impedance-controlled differential routing.

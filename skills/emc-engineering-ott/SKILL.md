---
name: emc-engineering-ott
version: 1.0.0
description: "Field-measured EMC, EMI, grounding, shielding, PDN decoupling, ESD, and mixed-signal PCB layout principles distilled from Henry Ott's Electromagnetic Compatibility Engineering (Wiley, 2009). Separates mandatory physical invariants from evidence-selected review heuristics, and optionally composes printed-circuits-coombs and art-of-electronics."
triggers:
  - "emc pcb review"
  - "emi grounding and shielding"
  - "ground plane return path"
  - "pdn target impedance"
  - "esd chassis bonding"
  - "pre-compliance emi triage"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: printed-circuits-coombs
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 4"
    role: "symmetric stack-up, impedance, and dynamic flex baseline"
  - skill: art-of-electronics
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
    role: "decoupling, grounding, and connector ESD baseline"
---

# EMC Engineering — Henry W. Ott

**Source authority:** *Electromagnetic Compatibility Engineering* (Henry W. Ott, Wiley, 2009).

Every EMI problem has three elements: **source, coupling path, receptor** — break any one and the problem disappears. Grounding and filtering choices must match signal frequency, chassis topology, and safety rules.

## Composed Skills
- `printed-circuits-coombs` (optional, Sections 1, 2, 4): symmetric stack-up, controlled impedance, and dynamic flex baseline.
- `art-of-electronics` (optional, Sections 1, 2): decoupling, grounding, and connector ESD baseline.

## Mandatory Physical Invariants (Hard Gates)
1. **Uninterrupted Return Paths:** Never route high-speed signals or clocks across a ground-plane split. Keep continuous solid reference planes adjacent to high-speed layers; add stitching capacitors whenever a signal transitions to a power-plane reference (e.g., L3 next to L4 PWR).
2. **Mixed-Signal Partitioning by Placement:** Use ONE continuous ground plane and partition analog sensor front-end from digital/clock/switching circuits by physical placement — never by cutting slots under high-speed traces.
3. **Interface-Specific Impedance & Channel Budgets:** Match differential impedance (e.g., 100 ohm MIPI/SLVS-EC, 90 ohm USB 3.0) and intra-pair skew to the specific interface specification and fab stack-up field solver.
4. **PDN Impedance & Stability:** Decouple ICs locally with low-inductance paths (short parallel vias, equal-value MLCCs paired with controlled-ESR bulk damping rather than unverified mixed capacitance decades that create parallel anti-resonance impedance peaks) and verify PDN target impedance (`Z_target = dV/dI`) and regulator loop stability.
5. **Low-Inductance ESD Return Path:** Place ESD/TVS protection immediately at external I/O connectors (trace inductance ~15 nH/in generates hundreds of volts during fast ESD edges) and bond PCB ground to metal chassis at the I/O zone with multiple low-inductance contacts (not a single long pigtail).

## Evidence-Selected Review Heuristics (Verify — Do Not Mandate Blindly)
6. **Stack-Up & Routing Rules of Thumb:** 6-layer S/G/S/P/G/S, 3-W spacing, 20-H power-plane pullback, <= 5 mil length matching, <= 2 symmetrical vias, and > 5 mm clock-to-analog keepout are strong starting heuristics — approve final geometry against field-solver crosstalk/skew budgets and vendor guidelines.
7. **Optional Filters & Common-Mode Chokes:** USB 3.0 / MIPI common-mode chokes, analog ferrite beads, and power-entry pi-filters are evidence-selected components (NOT universal mandates). Always verify insertion loss, common-mode conversion, LC resonance damping, DC bias derating, and eye-diagram margin before adding them.
8. **Flex Cable Shielding (Dynamic vs. Static):** On a dynamic 1-layer rolling-loop flex (1M-cycle target), do NOT add a bonded shield film that ruins flex life — use coplanar G-S-S-G ground traces, keep length < 50 mm, and evaluate a connector-side CM choke. Use 360-deg both-ends grounded shield films on static flex cables only.
9. **Pre-Compliance Diagnostic Triage:** Probe with near-field H/E probes across SMPS (100 kHz-30 MHz), clock harmonics (50 MHz-1 GHz), and high-speed serial lanes (> 500 MHz).

## Reference Tables
- [Ferrite EMI Suppression & Public Sources](references/ferrite-suppression-and-public-sources.md) — Fair-Rite Type 31/43 selection, resistive crossover, DC-bias derating, multi-turn SRF, and cable placement (see also [Near-Field EMI & Shielding](references/near-field-emi-and-shielding.md)).

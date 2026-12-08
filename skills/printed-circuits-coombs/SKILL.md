---
name: printed-circuits-coombs
version: 1.0.0
description: |
  PCB materials, symmetric stack-up, controlled impedance, IPC-2152 current
  capacity, thermal vias, HDI/BGA fanout, surface finishes, rigid-flex dynamic
  cables, and fab-package standards distilled from Coombs & Holden's Printed
  Circuits Handbook (7th Ed.). Composable: usable standalone for PCB design and
  DFM reviews, or composed by kicad-atopile-pcb, emc-engineering-ott, and
  engineering-blueprint-pdf.
triggers:
  - "pcb stack-up design"
  - "controlled impedance table"
  - "ipc-2152 trace width"
  - "pcb surface finish enig"
  - "dynamic flex bend radius"
  - "pcb fabrication package"
tools:
  - read
mutating: false
proactive: on-request
---

# Printed Circuit Board Engineering & Fabrication Standard (Coombs & Holden 7th Ed.)

**Source authority:** *Printed Circuits Handbook, 7th Edition* (Clyde F. Coombs Jr. & Happy Holden).

## Composability Contract
- **Standalone mode:** Load directly for PCB stack-up design, high-Tg material selection, impedance tables, BGA/HDI fanout, moving-sensor FPC/rigid-flex design, and fab/assembly release packages.
- **Composed mode (for `kicad-atopile-pcb`, `emc-engineering-ott`, and `engineering-blueprint-pdf`):** Governs PCB fabrication drawings, stack-up tables, impedance callouts, rigid-flex bend specs, and production board readiness gates.

## Section 1. Base Materials & Symmetric Stack-Up
1. High-Tg Lead-Free FR-4: default to Tg >= 170C, Td >= 340C (e.g., Isola 370HR / FR408HR) for SoM carriers and dense mixed-signal PCBs.
2. Symmetric Stack-Up: mirror dielectrics and copper weights across the center core to prevent reflow bow/twist; place a solid GND/PWR reference plane immediately adjacent to every high-speed signal layer.

## Section 2. Impedance, Current Capacity & Thermal Design
1. Controlled Impedance Table (mandatory on fab drawing): 90 ohm diff (USB 3.0), 100 ohm diff (MIPI-CSI/DSI, DisplayPort, Ethernet), 50 ohm single-ended, +/-10% std or +/-7% tight.
2. Current Capacity (IPC-2152): size power traces/planes for <= 10-20C temp rise; use 2 oz copper or stitched planes for >3A rails.
3. Thermal Vias: stitched via arrays (0.25-0.30 mm drill on 0.8-1.0 mm pitch) under hot SoCs/regulators/sensor pads; VIPPO for fine-pitch BGAs.

## Section 3. Fabrication DFM, Finishes & Reliability
1. Guardrails: trace/space >= 4/4 mil (0.10 mm) unless fine-pitch BGA forces 3/3 mil; PTH aspect ratio <= 8:1 (max 10:1); >= 0.075-0.10 mm solder-mask dam between pads.
2. Surface Finish: ENIG for fine-pitch BGA/QFN/image sensors (flatness + shelf life); avoid HASL on <0.5 mm pitch.
3. IPC Class & Fab Package: IPC-6012 Class 2 (commercial/pro) or Class 3 (mission-critical) and IPC-A-610 assembly; deliver IPC-2581 or ODB++ (or RS-274X Gerbers + Excellon drill + IPC-356 netlist + fab drawing).

## Section 4. Dynamic Flex & Rigid-Flex (Moving-Sensor FPCs)
1. Polyimide (PI) + adhesiveless rolled-annealed (RA) copper for dynamic flexing (never ED copper).
- **Bend radius:** Static `>= 10x` total thickness (`>= 6x` single-layer one-time install bend only). Dynamic rolling-loop (1M-cycle target): no universal `R/t` ratio certifies fatigue life — require supplier-qualified construction + cycle test for a `MEASURED` claim; absent supplier spec, use `R/t >= 100` (single-layer adhesiveless RA-Cu on neutral axis, no vias/planes in bend) as preliminary screening only. Cross-hatched ground applies to static/rigid-flex bends only.

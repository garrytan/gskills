---
name: engineering-blueprint-pdf
version: 1.0.0
description: "Generate print-ready ASME Y14.5 / ISO 128 mechanical and hardware engineering blueprint PDFs from real CAD geometry (STEP/CadQuery) and spec.json, with assembly views, BOM balloons, section cutaways, and ELI10 callouts."
triggers:
  - "engineering blueprint pdf"
  - "cad shop drawing sheet set"
  - "dimensioned manufacturing PDF"
  - "assembly view with numbered balloons"
  - "hardware release drawing PDF from STEP"
  - "section cutaway CAD blueprint PDF"
  - "asme y14.5 shop drawing set"
  - "tolerance stack-up blueprint"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
composes:
  - skill: technical-drawing-giesecke
    mode: required
    sections:
      - "§1"
      - "§2"
      - "§3"
      - "§4"
      - "§5"
      - "§6"
      - "§7"
    role: "ASME Y14.5/ISO 128 drafting, projection, sectioning, GD&T, and release checklist"
  - skill: dfm-bralla
    mode: required
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 3"
      - "Section 4"
    role: "DFM/DFA, CNC, enclosure bosses, fastener consolidation, and poka-yoke"
  - skill: art-of-electronics
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 3"
    role: "electrical schematic sheets, power budgets, decoupling, and bus math"
  - skill: printed-circuits-coombs
    mode: optional
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 3"
      - "Section 4"
    role: "PCB stack-up, impedance, IPC-2152 thermal, and dynamic flex fabrication"
  - skill: emc-engineering-ott
    mode: optional
    sections:
      - "Mandatory Physical Invariants (Hard Gates)"
    role: "board-level EMC invariants and pre-compliance heuristics"
  - skill: hardware-supply-chain
    mode: optional
    sections:
      - "1"
      - "2"
      - "3"
    role: "live BOM SKU, stock, datasheet, and make-vs-buy verification"
---

# Engineering Blueprint PDF — Hard Drafting Standard

## Composed Skills
- Required: `technical-drawing-giesecke` (§1–§7), `dfm-bralla` (Sections 1–4).
- Optional: `art-of-electronics`, `printed-circuits-coombs`, `emc-engineering-ott`, `hardware-supply-chain`; companions `kicad-atopile-pcb`, `blender-cad-render`, `parametric-cad-prototype`, `bms-andrea`, `spi-bogatin`, `image-sensors-nakamura`, `embedded-systems-white`, `injection-molding-malloy`.

Owns the **CAD-to-board blueprint PDF pipeline**: B-Rep 2D export (STEP/CadQuery), cutaways, electrical/PCB sheets, `spec.json` linting, ELI10 layer, and visual review. Ask once before the first paid `visual-design-eval`, then fix and review again until nothing serious is open. Stop earlier only when the user says so, when something only they can decide or provide is missing, or when the next round has nothing left to change. Then deliver the best version and say what is still open.

## Board-Level Extension (Sheets 4 & 5)
Hardware with custom/integrated electronics MUST include:
1. **Electrical & Interconnect (`art-of-electronics` + IEEE 315):** Unique refdes (`A#/U#/J#/F#/D#/R#/C#/S#/M#`), heavy power paths, single-point GND; rail **Power Budget Table** (nominal + peak W/load, converter efficiency, source rating, `>= 30%` headroom; flag any failing mode); I2C/Qwiic `R_min = (VDD - VOL)/IOL`, `R_max = tr/(0.8473*Cb)`, `R_min <= R_eq <= R_max`, jumper-cut, domain safety, debounce, TVS ESD, eFuse/PTC.
2. **PCB, EMC & Dynamic Flex (`printed-circuits-coombs` + `emc-engineering-ott`):** Ott invariants (#1–5) + evidence-selected heuristics (#6–9). **Symmetric Stack-Up** (layers, copper weight, dielectric, `Tg >= 170C`, bow/twist `<= 0.75%`, adjacent solid reference planes), **Impedance** (`90 ohm` differential USB 3.0, `100 ohm` differential MIPI/SLVS-EC/DP, `50 ohm` SE, TDR coupon), **IPC-2152 Thermal & Fab** (high-current trace widths, thermal-via pitch, VIPPO, `ENIG`, `IPC-6012 Class 2`), and **Dynamic Flex (FPC)** listing every layer (Cu, PI, coverlay, adhesive) summing to exact thickness (no cross-hatched GND on 1L flex; dynamic `R_bend >= 100x` t, static IPC-2223 `>= 6x` 1L / `>= 12x` 2L / `>= 24x` multilayer, perpendicular routing, ZIF stiffeners, cycle qual).
3. **Connector & Harness Spec:** **Connector Schedule** (MPN, pins, pin-1 key, V/A, cycles, AWG/pitch), pin-by-pin **Signal-Integrity Map** (power, GND returns, domain, ESD), and **Mated Plug-Bay Clearance** (plug + `>= 5x` cable OD bend radius, strain-relief and ZIF-stiffener clearances in CAD).
4. **Tooling & Pre-Render Linter (`lint_report.json`):** `kicad-atopile-pcb` (DRC `--exit-code-violations`, Gerbers/IPC-2581, STEP collision), `hardware-supply-chain` (authorized DigiKey/Mouser SKU, stock, price, lead time, datasheet/STEP before CAD freeze), `blender-cad-render` (headless Cycles CPU, `use_denoising=False` without OIDN). Assert: B-Rep aspect `< 1%`, zero collisions, `100%` BOM balloons with roles, symmetric copper, exact flex thickness/bend ratio, `>= 30%` power headroom, voltage margin, I2C `R_min <= R_eq <= R_max`, connector derating, and moving-stage blocking force `>= 1.5x` worst-case vertical payload.

## 8 Ironclad Rules

1. **White-Paper ASME/ISO Drafting Only.** Pure white (`#FFFFFF`), black lineweights per `technical-drawing-giesecke` §1 (`0.6 mm` thick / `0.3 mm` thin, `>= 2:1` ratio), <= 1 muted accent (`#B91C1C` or `#1D4ED8`); zero dark backgrounds, SaaS KPI cards, or pitch-deck copy.
2. **Sheet Frame & Title Block.** Outer/inner border, zones (`A-D`, `1-8`), **Third-Angle Projection** symbol, top-right **Revision Table**, bottom-right **Title Block** (Project, Sheet, Dwg No., Rev, Scale, Units, General Tolerances, Sheet X of Y).
3. **Real CAD Projections Only.** Export orthographic views (Front/Top/Right) and **Section A-A** (45° ANSI hatching, cutting-plane arrows) from CadQuery/STEP/STL at uniform scale (`1:2`, `1:1`), `< 1%` aspect error, with **Datums `[A]/[B]/[C]`** and GD&T frames.
4. **Single Buildable `spec.json`.** Every dimension, mass, fastener, SKU, and cost comes from one validated `spec.json`; fail on BOM sum mismatch, orphan balloons, or mixed revisions.
5. **70% Drawing / 30% Notes.** Drawings, schematics, and tables occupy `>= 70%` of sheet area; place prose in frameless numbered `NOTES:`.
6. **Pin-Accurate Schematics & BOM Balloons.** Vector schematics with pin numbers/bus labels; tie numbered circular **BOM balloons** 1:1 to BOM/fastener schedules with role-first labels.
7. **1D Tolerance Stack-Up & Evidence Tags.** Add a 1D stack-up diagram + table with shim/adjustment closure whenever functional precision beats process tolerance. Tag claims `CAD-CHECKED`, `SIMULATED`, `CALCULATED`, or `MEASURED`; render via `pdftoppm` and run the visual review above.
8. **ELI10 Plain-English Reader Layer.** Keep full ASME Y14.5 / IEEE 315 precision plus: **"HOW THIS WORKS"** box (1–3 plain sentences, no unexplained acronyms), **"JARGON DECODER"** strip (4–7 plain words per acronym), and **role-first labels** beside balloons (`(7) FOCUS MOTOR STAGE`, `D1 SURGE PROTECTOR`).

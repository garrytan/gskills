---
name: engineering-blueprint-pdf
version: 1.0.0
description: "Generate print-ready ASME Y14.5 / ISO 128 mechanical and hardware engineering blueprint PDFs from real CAD geometry (STEP/CadQuery) and spec.json, with assembly views, numbered BOM balloons, scaled detail sheets, section cutaways, and ELI10 reader callouts. Composes technical-drawing-giesecke and dfm-bralla (required) plus art-of-electronics, printed-circuits-coombs, emc-engineering-ott, and hardware-supply-chain (optional)."
triggers:
  - "engineering blueprint pdf"
  - "dimensioned manufacturing PDF"
  - "assembly view with numbered balloons"
  - "scaled detail sheet and release drawing PDF from STEP"
  - "blueprint sheet cutting through boss for counterbore depth"
  - "monochrome shop drawing PDF"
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
- `technical-drawing-giesecke` (required, §1–§7): ASME Y14.5/ISO 128 drafting, GD&T, schematics, balloons, ELI10 decoder, pre-release gates.
- `dfm-bralla` (required, Sections 1–4): CNC, bosses, fasteners, poka-yoke, cable bays.
- `art-of-electronics` (optional, Sections 1–3): power budgets, decoupling, I2C pull-ups, ESD.
- `printed-circuits-coombs` (optional, Sections 1–4): stack-ups, impedance, IPC-2152 thermal, flex.
- `emc-engineering-ott` (optional, Mandatory Physical Invariants): return paths, PDN, ESD bonding.
- `hardware-supply-chain` (optional, Sections 1–3): live BOM SKU, stock, datasheet/STEP.

**Optional Companions:** `kicad-atopile-pcb`, `blender-cad-render`, `parametric-cad-prototype`, `bms-andrea`, `spi-bogatin`, `image-sensors-nakamura`, `embedded-systems-white`, `injection-molding-malloy`.

Owns the **mechanical-to-board-level CAD blueprint PDF pipeline**: B-Rep 2D projection from STEP/CadQuery, section cutaways, electrical/PCB fab sheets, `spec.json` linting, ELI10 reader layer, and bounded visual review (**at most 2 review rounds** — stop on `SHIP` or plateau; ask the user once before the first paid `visual-design-eval` call).

## Board-Level Blueprint Extension (Sheets 4 & 5)
Hardware packets with custom/integrated electronics MUST extend to board level:
1. **Electrical & Interconnect (`art-of-electronics` + IEEE 315):** Unique refdes (`A#/U#/J#/F#/D#/R#/C#/S#/M#`), heavy power paths, single-point GND, rail **Power Budget Table** (`>= 30%` headroom), I2C `R_min <= R_eq <= R_max`, domain safety, debounce, TVS ESD, eFuse/PTC.
2. **PCB, EMC & Dynamic Flex (`printed-circuits-coombs` + `emc-engineering-ott`):** Enforce Ott invariants (#1–5) and evidence-selected heuristics (#6–9). **Symmetric Stack-Up** (`Tg >= 170C`, bow/twist `<= 0.75%`, adjacent solid reference planes), **Controlled-Impedance** (`90 ohm` USB 3.0, `100 ohm` MIPI/SLVS-EC/DP, `50 ohm` SE, TDR coupon), **IPC-2152 Thermal & Fab** (VIPPO, `ENIG`, `IPC-6012 Class 2`), and **Dynamic Flex (FPC)** exact layer sum (no cross-hatched GND on 1L flex; dynamic `R_bend >= 100x` t, static IPC-2223 `>= 6x` 1L / `>= 12x` 2L / `>= 24x` multilayer, perpendicular routing, ZIF stiffeners, cycle qual).
3. **Connector & Harness Spec:** **Connector Schedule** (MPN, pins, pin-1 key, V/A, cycles, AWG/pitch), pin-by-pin **Signal-Integrity Map** (power, GND returns, domain, ESD), and **Mated Plug-Bay Clearance** (plug + `>= 5x` cable OD bend radius in CAD).
4. **Production Tooling & Pre-Render Linter (`lint_report.json`):** Use `kicad-atopile-pcb` (DRC `--exit-code-violations`, Gerbers/IPC-2581, STEP collision), `hardware-supply-chain` (live SKU/stock/datasheet before CAD freeze), and `blender-cad-render` (headless Cycles CPU, `use_denoising=False` without OIDN). Assert: B-Rep aspect ratio `< 1%`, zero collisions, `100%` BOM balloons with roles, symmetric PCB copper, exact flex thickness/bend ratio, `>= 30%` power headroom, voltage margin, I2C `R_eq`, connector derating, and moving-stage blocking force `>= 1.5x` worst-case vertical payload.

## 8 Ironclad Rules (Non-Negotiable)

1. **White-Paper ASME/ISO Drafting Only.** Pure white (`#FFFFFF`), black lineweights per `technical-drawing-giesecke` §1 (`>= 2:1` ratio, monochrome-legible), at most one muted accent (`#B91C1C` or `#1D4ED8`); zero dark cards.
2. **Mandatory Sheet Frame & Title Block.** Outer/inner border, zones (`A-D`, `1-8`), **Third-Angle Projection** symbol, top-right **Revision Table**, bottom-right **Engineering Title Block** (Project, Sheet, Dwg No., Rev, Scale, Units, General Tolerances, Sheet X of Y).
3. **Real CAD Projections Only.** Export orthographic views (Front/Top/Right) and **Section A-A** from CadQuery/STEP/STL at uniform scale (`1:2`, `1:1`), `< 1%` aspect error, with **Datums `[A]/[B]/[C]`** and GD&T frames.
4. **Single Buildable `spec.json`.** Every dimension, mass, fastener, SKU, and cost comes from one validated `spec.json`; fail on BOM sum mismatch, orphan balloons, or mixed revisions.
5. **70% Drawing / 30% Notes.** Drawings, schematics, and tables occupy `>= 70%` of sheet area; keep prose in compact frameless numbered `NOTES:`.
6. **Pin-Accurate Schematics & BOM Balloons.** Vector schematics with pin numbers and bus labels; tie numbered circular **BOM balloons** 1:1 to BOM/fastener schedules with role-first labels.
7. **1D Tolerance Stack-Up & Evidence Tags.** Add a 1D stack-up diagram + table showing shim/adjustment closure whenever functional precision beats process tolerance. Tag claims `CAD-CHECKED`, `SIMULATED`, `CALCULATED`, or `MEASURED`; render all pages with `pdftoppm` and run the bounded visual review above.
8. **ELI10 Plain-English Reader Layer.** Keep full ASME Y14.5 / IEEE 315 precision while staying readable without hunting acronyms:
   - **"HOW THIS WORKS" box on every sheet (1–3 plain sentences, no unexplained acronyms):** what the sheet shows, the problem it solves, and how it works.
   - **"JARGON DECODER" strip on every sheet:** define each abbreviation in 4–7 plain words (`Datum A = reference face`, `SHCS = hex bolt`, `TDR = impedance check`, `COTS = off-the-shelf`).
   - **Role-first part labels beside balloons:** pair BOM numbers with roles (`(7) FOCUS MOTOR STAGE`, `D1 SURGE PROTECTOR`).

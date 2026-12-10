---
name: engineering-blueprint-pdf
version: 1.0.0
description: "Generate print-ready, ASME Y14.5 / ISO 128 mechanical and hardware engineering blueprint drawings from real CAD geometry and a single-source-of-truth spec, with ELI10 reader callouts. Composes technical-drawing-giesecke and dfm-bralla (required) plus art-of-electronics, printed-circuits-coombs, emc-engineering-ott, and hardware-supply-chain (optional)."
triggers:
  - "engineering blueprint pdf"
  - "cad shop drawing sheet set"
  - "asme y14.5 shop drawing set"
  - "hardware release drawing set"
  - "section view cad blueprint"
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
- `technical-drawing-giesecke` (required, §1–§7): ASME Y14.5/ISO 128 drafting, GD&T, schematics, plain-English balloons, ELI10 decoder, pre-release gates.
- `dfm-bralla` (required, Sections 1–4): CNC, enclosure bosses, fastener consolidation, poka-yoke, cable bays.
- `art-of-electronics` (optional, Sections 1–3): power budgets, decoupling, voltage domains, I2C pull-ups, ESD.
- `printed-circuits-coombs` (optional, Sections 1–4): stack-ups, impedance, IPC-2152 thermal, fab notes, dynamic flex.
- `emc-engineering-ott` (optional, Mandatory Physical Invariants): return paths, placement, PDN, ESD bonding.
- `hardware-supply-chain` (optional, Sections 1–3): live BOM SKU, stock, datasheet/STEP, make-vs-buy.

**Optional Companions:** `kicad-atopile-pcb`, `blender-cad-render`, `parametric-cad-prototype`, `bms-andrea`, `spi-bogatin`, `image-sensors-nakamura`, `embedded-systems-white`, `injection-molding-malloy`.

Owns the **mechanical-to-board-level blueprint pipeline**: B-Rep 2D vector export, section cutaways, electrical/PCB fab sheets, single-source spec linting, ELI10 reader layer, and visual review.

- **Bounded Visual Review Bar:** Cap visual review iterations at **at most 2 review rounds** — stop as soon as visual review returns `SHIP` (or after 2 rounds / no-progress plateau, reporting remaining defects or bench-measurement gates). Ask the user once before the first paid `visual-design-eval` call.

## Board-Level Blueprint Extension (Sheets 4 & 5)
Hardware packets with custom or integrated electronics MUST extend down to board level:
1. **System Electrical & Interconnect Sheet (`art-of-electronics` + IEEE 315):**
   - IEEE 315 schematic with unique refdes (`A#`, `U#`, `J#`, `F#`, `D#`, `R#`, `C#`, `S#`, `M#`), heavy power paths, and single-point ground callout.
   - Rail-by-rail **Power Budget Table** (nominal + peak W per load, converter efficiency, source rating, asserted `>= 30%` headroom; flag any failing mode).
   - Bus math: I2C/Qwiic `R_min = (VDD - VOL)/IOL` and `R_max = tr/(0.8473*Cb)`, jumper-cut callouts, voltage-domain safety, debounce, TVS ESD, and eFuse/PTC entry protection.
2. **Board-Level PCB, EMC & Dynamic Flex Sheet (`printed-circuits-coombs` + `emc-engineering-ott`):**
   - Enforce Ott mandatory physical invariants (#1–5) and verify evidence-selected heuristics (#6–9) rather than mandating blindly.
   - **Mirror-symmetric Stack-Up Table** (layers, copper weight, dielectric, `Tg >= 170C`, bow/twist `<= 0.75%`, adjacent solid reference planes), **Controlled-Impedance Table** (`90 ohm diff` USB 3.0, `100 ohm diff` MIPI/SLVS-EC/DP, `50 ohm SE`, TDR coupon), and **IPC-2152 Thermal & Fab Notes** (high-current widths, thermal via pitch/VIPPO, `ENIG`, `IPC-6012 Class 2`).
   - **Dynamic Flex (FPC) Rolling-Loop Drawing:** list every layer (Cu, PI, coverlay, adhesive) summing to exact total thickness; never claim a cross-hatched GND plane on a 1-layer flex; assert dynamic `R_bend >= 100x` thickness for screening (static install per IPC-2223: `>= 6x` single-sided, `>= 12x` double-sided, `>= 24x` multilayer), perpendicular routing, ZIF stiffeners, and supplier cycle qualification.
3. **Connector, Pinout & Harness Spec:**
   - **Connector Schedule Table:** MPN/family, pin count, pin-1 keying, voltage/current and mating-cycle ratings, AWG or flex pitch for every `J#`/`P#`.
   - **Pinout & Signal-Integrity Map:** pin-by-pin table (power, adjacent GND returns, voltage domain, ESD placement).
   - **Mated Plug-Bay Clearance:** model and assert mated plug body + `>= 5x` cable OD bend radius in CAD, with strain-relief/ZIF stiffener callouts.
4. **Production Tooling Upgrades:**
   - Use `kicad-atopile-pcb` for production boards, DRC (`--exit-code-violations`), Gerbers/IPC-2581, and vendored 3D STEP collision checks.
   - Run `hardware-supply-chain` (Exa, direct fetch, authorized DigiKey/Mouser APIs) to live-verify every BOM SKU, price, stock/lead time, and datasheet/STEP BEFORE locking CAD or releasing a BOM.
   - Use `blender-cad-render` (headless Cycles CPU, `use_denoising=False` when OIDN is absent) for true-geometry 3D exploded visual guides.
5. **Single-Source Pre-Render Linter (`lint_report.json`):**
   - Assert B-Rep aspect ratio `< 1%`, zero-collision clearances (including mated plug bays), `100%` BOM balloon coverage with plain-English role labels, symmetric PCB copper weights, exact flex thickness sum and dynamic `R_bend / t_flex >= 100` (static per IPC-2223: `>= 6x` 1L, `>= 12x` 2L, `>= 24x` multilayer), `>= 30%` power headroom, supply-voltage max margin, I2C `R_min <= R_eq <= R_max`, connector derating, and moving-stage blocking force `>= 1.5x` worst-case vertical payload weight.

## 8 Ironclad Rules (Non-Negotiable)

1. **White-Paper ASME/ISO Drafting Only — Never Dark-Mode Web Cards.**
   Pure white paper (`#FFFFFF`), crisp black lineweights per `technical-drawing-giesecke` §1 (`0.6 mm` thick / `0.3 mm` thin, `>= 2:1` ratio), at most one muted technical accent (`#B91C1C` or `#1D4ED8`) for cutting planes/datums. Zero dark backgrounds, SaaS KPI cards, or pitch-deck copy.

2. **Mandatory Sheet Frame, Zones, Projection Symbol & Title Block.**
   Every sheet includes outer/inner border, alphanumeric zones (`A-D`, `1-8`), **Third-Angle Projection** symbol, top-right **Revision History Table**, and bottom-right **Engineering Title Block** (Project, Sheet Title, Drawing No., Rev, Scale, Units, General Tolerances, Sheet X of Y).

3. **Real CAD Projections Only — Zero Cartoon Geometry.**
   Export orthographic views (Front, Top, Right) and **Section A-A** (45° ANSI hatching, cutting-plane arrows) directly from CadQuery/STEP/STL geometry at a declared uniform scale (`1:2`, `1:1`), asserting `< 1%` aspect-ratio error, with **Datums `[A]`, `[B]`, `[C]`** and GD&T frames.

4. **One Release, One Buildable Configuration (`spec.json`).**
   Every dimension, mass, fastener, SKU, and cost comes from one validated `spec.json`. Fail the build if BOM cost/mass sums mismatch, any balloon is orphaned, or two revisions mix.

5. **70% Drawing / 30% Notes Ratio & Zero Half-Empty Cards.**
   Drawings, sections, schematics, and tables occupy `>= 70%` of usable sheet area; place prose in compact frameless numbered `NOTES:` blocks.

6. **Pin-Accurate Schematics & BOM Balloons Over Bullet Points.**
   Draw vector interconnect schematics with exact connector types, pin numbers, and bus labels. Tie every assembly view's numbered circular **BOM balloons** 1:1 to the BOM and fastener schedule with role-first labels.

7. **Explicit 1D Tolerance Stack-Up & Honest Evidence Tags.**
   Whenever functional precision beats process tolerance (e.g., `±3.57 um` focus on a `±0.10 mm` 3D print), add a 1D stack-up diagram + table showing the shim/adjustment closure. Tag claims `CAD-CHECKED`, `SIMULATED`, `CALCULATED`, or `MEASURED`. Render all pages with `pdftoppm`, inspect visually, and (after asking the user once before the first paid call) run at most 2 rounds of independent multi-family vision review (`visual-design-eval`), stopping on `SHIP` or plateau with remaining findings reported.

8. **ELI10 Plain-English Reader Layer.**
   Keep full machinist/fab precision AND make every sheet immediately readable to a smart layperson without hunting acronyms:
   - **"HOW THIS WORKS" box on every sheet (1–3 plain sentences, zero unexplained acronyms):** Explain what the sheet shows, the problem it solves, and how it works (e.g., *"A motorized rail slides the sensor 6 mm so any manual lens can autofocus"*).
   - **"JARGON DECODER" strip on every sheet:** Define each sheet abbreviation in 4–7 everyday words (e.g., `Datum A = reference face`, `FFD = lens-to-sensor gap`, `SHCS/FHCS = hex bolts`, `TVS/OVP = surge protectors`, `TDR = impedance check`, `COTS = off-the-shelf`, `PETG-CF = carbon-fiber print`, `CoC/DOF = sharpness zone`).
   - **Role-first part labels beside balloons & blocks:** State what the part does beside its BOM number (`(7) FOCUS MOTOR STAGE`, `(10) SPACER SHIMS`, `D1 SURGE PROTECTOR`).
   - **Never dumb down tolerances:** Keep every ASME Y14.5 datum, GD&T frame, IEEE 315 symbol, and SI/PI spec intact.

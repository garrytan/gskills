---
name: engineering-blueprint-pdf
version: 1.0.0
description: |
  Generate print-ready, ASME Y14.5 / ISO 128 engineering blueprint PDFs from
  real CAD geometry and a single-source-of-truth parameter spec. Composes
  technical-drawing-giesecke and dfm-bralla (required) plus art-of-electronics,
  printed-circuits-coombs, emc-engineering-ott, and hardware-supply-chain
  (optional). Never dark-mode web cards or cartoon SVGs.
triggers:
  - "engineering blueprint pdf"
  - "generate cad shop drawing pdf"
  - "asme y14.5 blueprint packet"
  - "hardware release drawing set"
  - "section view cad blueprint"
  - "tolerance stack-up blueprint"
tools:
  - exec
  - read
  - write
mutating: false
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
Load the required standards automatically and pull optional domain standards whenever the packet includes electronics, PCBs, EMC constraints, or live BOM sourcing — never duplicate their normative rules here:
- `technical-drawing-giesecke` (required, §1–§7): ASME Y14.1/Y14.2/Y14.3/Y14.5-2018 lineweights, third-angle alignment, section hatching, unhatched ribs/fasteners, dimension spacing, fits/GD&T, threads, IEEE 315 schematics, plain-English balloon labels, and pre-release checking.
- `dfm-bralla` (required, Sections 1–4): DFM/DFA audit, CNC fillets/walls, polymer/composite brass heat-set insert boss ratios, fastener consolidation, poka-yoke alignment, and cable-clearance bays.
- `art-of-electronics` (optional, Sections 1–3): explicit power-budget table, decoupling/grounding, logic-level safety, I2C/Qwiic pull-up and bus-capacitance math, switch debounce, and ESD protection.
- `printed-circuits-coombs` (optional, Sections 1–4): symmetric high-Tg FR-4 stack-ups, controlled impedance tables, IPC-2152 thermal/current sizing, ENIG + IPC-6012 fab packages, and RA-copper dynamic flex qualification.
- `emc-engineering-ott` (optional, Mandatory Physical Invariants): board-level return-path integrity, mixed-signal placement partitioning, PDN impedance, ESD chassis bonding, and evidence-selected heuristics.
- `hardware-supply-chain` (optional, Sections 1–3): live BOM SKU, stock, lead-time, datasheet/STEP verification, and make-vs-buy staging.

## Optional Companion Workflows (On Demand)
- `kicad-atopile-pcb`: code-first production PCB builds (`ato` 0.2.x + `kicad-cli` 9.x DRC/ERC, Gerber/IPC-2581 fab outputs, and 3D STEP collision verification).
- `blender-cad-render`: headless Blender Cycles CPU studio renders for true-geometry 3D shaded exploded assembly visual guides.
- `bms-andrea`: Li-Ion battery pack architecture, contactor/precharge sizing, fail-safe fault bus, and HV/LV EMI routing when the assembly carries a traction or storage battery pack.

This skill (`engineering-blueprint-pdf`) owns the **full-stack mechanical-to-board-level blueprint pipeline**: CAD-to-PDF B-Rep 2D vector export, true B-Rep section cutaways, electrical/interconnect schematics, board-level PCB fabrication/stack-up/impedance/dynamic-flex drawings, single-source spec linter (mechanical + electrical + PCB), and multi-model visual review.

- **9.0+ Iteration Bar:** Always push towards `>= 9.0 / 10` given the information available — keep iterating on every fixable CAD, schematic, tolerance, and drafting defect automatically until the visual review panel reaches `>= 9.0` or only genuine physical-hardware / bench-measurement gates remain.

## Board-Level Blueprint Extension (Sheet 4 & Sheet 5 Standard)
Every hardware release packet that includes custom or integrated electronics MUST extend down to the board level:
1. **System Electrical & Interconnect Sheet (via `art-of-electronics` + IEEE 315):**
   - IEEE 315 block/schematic with unique reference designators (`A#`, `U#`, `J#`, `F#`, `D#`, `R#`, `C#`, `S#`, `M#`), heavy power paths, and single-point ground callout.
   - Explicit rail-by-rail **Power Budget Table** (nominal + peak W per load, converter efficiency, source rating, asserted `>= 30%` headroom — explicitly flagging any mode that fails).
   - Bus & Interface Math: I2C/Qwiic parallel pull-up `R_min = (VDD - VOL)/IOL`, `R_max = tr/(0.8473*Cb)`, exact jumper-cut callouts, voltage-domain safety (e.g., non-5V-tolerant 3.3V headers), switch RC + firmware debounce, TVS ESD, and eFuse/PTC entry protection.
2. **Board-Level PCB, EMC & Dynamic Flex Fabrication Sheet (via `printed-circuits-coombs` + `emc-engineering-ott`):**
   - **EMC/EMI Gate (per `emc-engineering-ott`):** Enforce mandatory physical invariants (#1–5: uninterrupted return planes, placement-partitioned mixed-signal ground, interface impedance/skew budgets, PDN target impedance, low-inductance connector ESD bonding) and explicitly verify evidence-selected heuristics (#6–9: 3-W/20-H, diff-pair length/via budgets, CM chokes/ferrites, flex shielding) rather than mandating blindly.
   - **Mirror-symmetric Stack-Up Table** (layer count, function, copper weight, dielectric thickness, material `Tg >= 170C`, bow/twist `<= 0.75%`, solid GND/PWR planes adjacent to every high-speed layer).
   - **Controlled-Impedance Table** (mandatory on fab drawing: e.g., `90 ohm diff` USB 3.0, `100 ohm diff` MIPI CSI-2 / SLVS-EC / DP, `50 ohm SE`, layer/reference pair, TDR coupon requirement).
   - **IPC-2152 Copper/Thermal & Fab Notes:** trace width for high-current rails, thermal via array pitch & VIPPO under sensor LGA/FPGA BGA, `ENIG` surface finish, `IPC-6012 Class 2 / IPC-A-600 Class 2`.
   - **Moving-Subsystem Dynamic Flex (FPC) Spec & Scaled Rolling-Loop Drawing:** declare every material layer (Cu, polyimide, coverlay, adhesive) so total thickness equals their exact sum; match layer count to reference-plane geometry (never claim a separate cross-hatched GND plane on a 1-layer flex); assert dynamic rolling-loop `R_bend >= 100x` total thickness for preliminary 1M-cycle screening (10x is static-only); specify perpendicular trace routing, ZIF stiffeners, and supplier cycle-life qualification gate.
3. **Connector, Pinout & Harness Spec (Mandatory on Electrical / Board Sheets):**
   - **Connector Schedule Table:** Every external and board-to-board connector (`J#`, `P#`) MUST list exact MPN/family (e.g., Molex/JST-SH Qwiic, USB-C 24-pin, Hirose/Molex BTB, FPC ZIF, 5.5x2.1 barrel), pin count, pin-1 orientation/keying, current/voltage rating, mating cycle rating, and wire gauge (AWG) or flex pitch.
   - **Pinout & Signal-Integrity Map:** Explicit pin-by-pin table for every multi-pin header/cable (power, GND return adjacent to high-speed/clock pairs, voltage domain, ESD diode placement).
   - **Mechanical Mating & Plug-Bay Clearance:** Model and assert the mated plug body + minimum cable bend radius (typically `>= 5x` cable OD) inside the enclosure CAD — never just the bare PCB receptacle. Include strain-relief / latching / ZIF stiffener callouts.
4. **Production Tooling Upgrades (when installed on host):**
   - Prefer `kicad-atopile-pcb` (`ato --non-interactive build` + `kicad-cli pcb drc --schematic-parity --all-track-errors --exit-code-violations --severity-error` + `kicad-cli pcb export step --no-dnp` with vendored 3D models) over hand-drawn SVGs for production boards, Gerbers, and 3D PCB-to-CAD collision verification.
   - Run `hardware-supply-chain` (Exa search, direct vendor fetch, and authorized DigiKey/Mouser APIs) to live-verify every BOM SKU, price, stock/lead time, and optical/mechanical datasheet dimension BEFORE locking CAD or releasing a BOM.
   - Prefer `blender-cad-render` (`blender -b --factory-startup --python-exit-code 1` with `use_denoising=False` on headless builds without OIDN) over AI illustration for true-geometry 3D shaded exploded assembly visual guide sheets.
5. **Single-Source-of-Truth Pre-Render Linter (Mechanical + Electrical + Board + Connectors):**
   - Assert B-Rep projection aspect ratio `< 1%`, zero-collision clearances (including mated connector/plug bays), `100%` BOM balloon coverage with plain-English part labels (per `technical-drawing-giesecke` §7), mirror-symmetric PCB copper weights across paired layers, exact flex layer-sum thickness and dynamic `R_bend / t_flex >= 100` (static `>= 10`), `>= 30%` power headroom, verified supply-voltage max margin on every powered board, I2C `R_min <= R_eq <= R_max` (including host-side pull-ups), connector current/voltage derating, and moving-stage blocking force `>= 1.5x` worst-case vertical payload weight, emitting `lint_report.json` alongside the PDF.

Render every blueprint sheet to PNG and run an independent multi-family vision review before release.

## 7 Ironclad Rules (Non-Negotiable)

1. **White-Paper ASME/ISO Drafting Only — Never Dark-Mode Web Cards.**
   - Pure white paper (`#FFFFFF`), crisp black technical lineweights following `technical-drawing-giesecke` §1 (`0.6 mm` visible/border/cutting-plane thick lines and `0.3 mm` hidden/dimension/extension/hatch thin lines, maintaining at least a 2:1 thick-to-thin ratio), and at most one muted technical accent color (`#B91C1C` or `#1D4ED8`) for cutting planes and datums.
   - Never use dark backgrounds, rounded SaaS dashboard boxes, KPI cards, marketing copy, or pitch-deck unit economics on shop drawing sheets.

2. **Mandatory ASME Y14.5 / ISO 128 Sheet Frame, Zones, Projection Symbol & Title Block.**
   - Every sheet MUST include: outer/inner border frame, alphanumeric reference grid zones (`A-D` vertical, `1-8` horizontal), a **Third-Angle Projection** symbol, a top-right **Revision History Table**, and a bottom-right **Engineering Title Block** (Project, Sheet Title, Drawing No., Revision, Scale, Units, General Tolerances, Sheet X of Y).

3. **Real CAD Projections Only — Zero Cartoon Geometry.**
   - Generate orthographic views (Front, Top, Right) and **Section A-A** (through the primary functional axis with 45-degree ANSI material hatching and cutting-plane arrows) directly from the actual CadQuery/STEP/STL geometry at a **declared uniform scale** (e.g., `1:2` or `1:1`).
   - Automatically assert drawn aspect ratio matches stated dimensions within `1%`.
   - Include explicit **Datums `[A]`, `[B]`, `[C]`** and GD&T feature control frames on critical interfaces.

4. **One Release, One Buildable Configuration (Single-Source-of-Truth Spec).**
   - Every dimension, mass, fastener, part number, and cost MUST come from one validated JSON/Python dictionary (`spec.json`).
   - Run an automated pre-render linter that **fails the build** if: BOM sum != total cost, sub-part masses != total mass, any balloon number does not resolve to a BOM row, or two revisions (e.g., v0.1 vs v1) are mixed on the same drawing.

5. **70% Drawing / 30% Notes Ratio & Zero Half-Empty Cards.**
   - Drawings, cross-sections, schematics, and tables occupy `>=70%` of usable sheet area. Put prose in compact, frameless numbered `NOTES:` blocks.

6. **Pin-Accurate Schematics & BOM Balloons Over Bullet Points.**
   - Never describe electrical wiring only in bullet points. Draw a vector interconnect schematic with exact connector types, header pin numbers (e.g., SoM expansion header pins 1/3/5/6/7), and bus labels.
   - Every assembly view MUST carry numbered circular **BOM balloons** tied 1:1 to the BOM table and fastener schedule, accompanied by plain-English part names per `technical-drawing-giesecke` §7.

7. **Explicit 1D Tolerance Stack-Up & Honest Evidence Tags.**
   - Whenever a functional requirement is tighter than the manufacturing process (e.g., `±3.57 um` focus on a `±0.10 mm` 3D print), include a formal **1D Tolerance Stack-Up diagram + arithmetic table** showing the shim/adjustment mechanism that closes the loop.
   - Tag every performance claim explicitly as `CAD-CHECKED`, `SIMULATED`, `CALCULATED`, or `MEASURED`.
   - Always render every page with `pdftoppm`, inspect visually, and run an independent multi-family vision review (for example via `visual-design-eval`) before marking a major blueprint packet released.

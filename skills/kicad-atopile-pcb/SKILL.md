---
name: kicad-atopile-pcb
version: 1.0.0
description: "Code-first PCB and schematic engineering using atopile 0.2.x (ato) and headless KiCad 9 (kicad-cli). Covers --non-interactive builds, --exit-code-violations DRC/ERC, IPC-356/IPC-2581 fab outputs, and verified 3D STEP round-tripping. Composes art-of-electronics, printed-circuits-coombs, emc-engineering-ott, and optionally hardware-supply-chain."
triggers:
  - "atopile pcb build"
  - "kicad cli drc and erc"
  - "code-first pcb pipeline"
  - "export kicad gerbers and ipc2581"
  - "kicad step 3d collision check"
  - "ato build netlist and bom"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
composes:
  - skill: art-of-electronics
    mode: required
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 3"
    role: "power budgets, decoupling, grounding, and bus interfacing"
  - skill: printed-circuits-coombs
    mode: required
    sections:
      - "Section 1"
      - "Section 2"
      - "Section 3"
    role: "stack-up, controlled impedance, thermal, and fab package rules"
  - skill: emc-engineering-ott
    mode: required
    sections:
      - "Mandatory Physical Invariants (Hard Gates)"
    role: "return-path integrity, mixed-signal partitioning, PDN, and ESD bonding"
  - skill: hardware-supply-chain
    mode: optional
    sections:
      - "1"
      - "3"
    role: "live MPN, stock, and distributor BOM verification"
---

# Code-First PCB & Schematic Pipeline (atopile 0.2.x + KiCad 9)

## Composed Skills
- `art-of-electronics` (required, Sections 1–3): power budgets, decoupling, grounding, and bus interfacing.
- `printed-circuits-coombs` (required, Sections 1–3): stack-up, controlled impedance, thermal vias, and fab package rules.
- `emc-engineering-ott` (required, Mandatory Physical Invariants): return-path integrity, mixed-signal partitioning, PDN stability, and ESD bonding.
- `hardware-supply-chain` (optional, Sections 1 & 3): live MPN, stock, and distributor BOM verification.

## Version & Binary Gates (verify before running)
- KiCad CLI: KiCad 9.x (`kicad-cli`) — verify with: `kicad-cli version`
- atopile: `ato` 0.2.x (on `PATH` or active project virtual environment) — verify with: `ato --version`
- **VERSION GATE:** This skill targets `ato` 0.2.x (e.g., 0.2.69). If `ato --version` reports `>= 0.3`, stop and load an `ato` 0.3+ workflow instead.

## Step 1 — Architecture-First .ato Authoring (ato 0.2.x)
1. Name `.ato` modules by functional role (`PowerEntry`, `UsbPdSink`, `Buck15V`, `Buck12V`, `SensorBridge`).
2. Install and use 0.2.x generics: `ato --non-interactive install generics`; import `Power`, `I2C`, etc. from `generics/interfaces.ato`. (`ElectricPower` and `ElectricLogic` are 0.3+ names and do not exist in 0.2.x.)
3. Encode electrical constraints as `assert` statements with units/tolerances; pin the 0.2.x compiler and dependency versions in `ato.yaml`.
4. Apply the composed domain skills (`art-of-electronics`, `printed-circuits-coombs`, `emc-engineering-ott`) before freezing interfaces or stack-up.

## Step 2 — Non-Interactive Build, Layout Gate & DRC/ERC (CRITICAL)
- ALWAYS pass `--non-interactive` (bare `ato build` prompts to install the KiCad plugin and exits 1 without a TTY):
  `ato --non-interactive build -t all`
- **REALITY CHECK:** `ato` 0.2.x outputs netlist (`.net`), BOM, designator-map, assertions-report, and mfg-data — it does NOT output a `.kicad_sch` and does NOT auto-place or auto-route a `.kicad_pcb`.
- **LAYOUT GATE:** Netlist-to-layout sync and routing require a maintained `.kicad_pcb` (or human KiCad pcbnew step). If `layout/default/*.kicad_pcb` is unrouted, report `BLOCKED-ON-LAYOUT` and NEVER export fabrication files from it.
- NEVER trust a bare `kicad-cli` exit code (`sch erc` and `pcb drc` exit 0 by default even with violations). ALWAYS pass `--exit-code-violations`:
  - For KiCad-native schematics only: `kicad-cli sch erc --exit-code-violations --severity-error --format json -o erc.json <board>.kicad_sch`
  - For KiCad-native schematic+PCB projects: `kicad-cli pcb drc --schematic-parity --all-track-errors --exit-code-violations --severity-error --format json -o drc.json <board>.kicad_pcb`
  - For `ato` 0.2.x PCBs (no `.kicad_sch`): omit `--schematic-parity` from `pcb drc` and verify netlist parity against the generated `.net` / `ato` layout sync.
  - Log warnings separately (`--severity-warning`) so missing-library warnings do not mask real errors.

## Step 3 — Fabrication Outputs & Verified 3D Mechanical Round-Trip
- Fab package (reconcile BOM <-> CPL <-> population; exclude DNP; verify MPN/supplier fields and bottom-side rotation):
  ```bash
  set -euo pipefail
  mkdir -p fab/releases
  rel=$(mktemp -d fab/releases/rel.XXXXXX)
  tmp_link="fab/.current.${rel##*.}"
  trap 'rm -rf "$rel" "$tmp_link"' ERR
  mkdir -p "$rel/gerbers"
  kicad-cli pcb export gerbers --board-plot-params --use-drill-file-origin -o "$rel/gerbers/" <board>.kicad_pcb
  kicad-cli pcb export drill --drill-origin plot --excellon-separate-th --generate-map -o "$rel/gerbers/" <board>.kicad_pcb
  kicad-cli pcb export pos --format csv --units mm --side both --exclude-dnp --use-drill-file-origin -o "$rel/pos.csv" <board>.kicad_pcb
  kicad-cli pcb export ipcd356 -o "$rel/<board>.d356" <board>.kicad_pcb
  kicad-cli pcb export ipc2581 -o "$rel/<board>.xml" <board>.kicad_pcb
  # Enforce non-empty board deliverables before atomically switching fab/current (add In*_Cu / Paste / SilkS patterns for the board's stackup):
  for req in "$rel/pos.csv" "$rel/<board>.d356" "$rel/<board>.xml"; do test -s "$req"; done
  for pat in '*-Edge_Cuts.*' '*-F_Cu.*' '*-B_Cu.*' '*-F_Mask.*' '*-B_Mask.*' '*.drl'; do
    find "$rel/gerbers" -maxdepth 1 -type f -name "$pat" -size +0c | grep -q .
  done
  ln -s "releases/$(basename "$rel")" "$tmp_link"
  python3 -c 'import os,sys; os.replace(sys.argv[1], sys.argv[2])' "$tmp_link" fab/current
  trap - ERR
  ```
  (BOM comes from the `ato` BOM target for `ato` projects, or `kicad-cli sch export bom --exclude-dnp` for KiCad-native schematics.)
- **3D Mechanical Round-Trip (NO vacuous bare-board passes):**
  ```bash
  kicad-cli pcb export step --subst-models --no-dnp --force -o fab/<board>.step <board>.kicad_pcb
  ```
  Keep `--subst-models` enabled so valid footprints referencing `.wrl` models substitute matching installed `.step` files (or require explicit `.step` references if substitution is disabled). If `kicad-packages3d` is not installed (`KICAD9_3DMODEL_DIR` unset), vendor missing per-part STEP models into `${KIPRJMOD}/3d/`. On **every** STEP export (whether system 3D libraries are installed or not), verify every populated non-DNP footprint resolves a 3D model (or carries an explicit low-profile exemption) at the expected placement, assert exported STEP solid count `>= 1 + populated footprints with models`, and run true 3D enclosure/component clearance checks in CadQuery. A bare-board STEP is a FAILED collision check, not a pass.

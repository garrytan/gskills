# GD&T, Limits & Fits, Tolerance Stack-Up & Surface Texture Reference

ASME Y14.5-2018 Feature Control Frame rules, 3-2-1 datum reference frames, +57% cylindrical positional zones, MMC/LMC virtual condition math, ISO 286-1 metric fits, and ASME Y14.36 surface texture.

## Limits, Fits & Basic Hole System (ISO 286-1 / ANSI B4.1–B4.2)

- **Allowance definition:** `Allowance = Min_Hole - Max_Shaft` (positive = minimum clearance; negative = maximum interference).
  - **Clearance fit:** `Min_Hole > Max_Shaft` (always loose).
  - **Interference fit:** `Max_Hole < Min_Shaft` (always press/shrink).
  - **Transition fit:** Tolerance zones overlap (either tight clearance or light press).
- **Default to Basic Hole System (`H`):** Standard drills, reamers, broaches, and plug gages produce fixed hole sizes while shafts are easily turned/ground to any tolerance class. Switch to **Basic Shaft (`h`)** only when mounting multiple hubs onto commercial ground shafting.

| ISO 286-1 Fit | Fit Class | Typical Precision Hardware Application |
|---|---|---|
| `H11/c11` | Loose running | Hinges, latches, dusty/thermal-swing pivot pins |
| `H9/d9` | Free running | Plungers, button shafts, general rotating bearings |
| `H8/f7` | Close running | Precision guide sleeves, moderate-speed lubricated journals |
| `H7/g6` | Sliding locating | Precision guide rods, close-clearance optical/instrument barrels |
| `H7/h6` | Snug locational clearance | Removable locating flanges, hand-assembled alignment dowels |
| `H7/k6` | Transition | Light-press locating pins and keyed couplings |
| `H7/p6` / `H7/s6` | Locational / medium interference | Permanent stainless dowel pins pressed into aluminum/steel housings |
| `H7/u6` | Force / shrink fit | Permanent heavy-duty interference hubs (verify hoop stress) |

## Rule #1, 3-2-1 Datum Simulators & Forbidden Letters (ASME Y14.5-2018)

- **Feature of Size (FOS) & Rule #1 (Envelope Principle):** A cylindrical/spherical surface or opposed parallel plane pair with a direct size dimension must have **perfect form at MMC** — no actual element may breach the Actual Mating Envelope (AME). As a shaft shrinks or hole grows away from MMC, allowed form error increases up to size tolerance. On thin-walled molded/sheet parts that bow freely after ejection, add the **Free State `Ⓕ`** modifier or define restrained inspection clamping force.
- **3-2-1 Datum Reference Frame (DRF):** Inspection establishes the theoretical DRF using precision inverse **datum feature simulators** (granite surface plates, expanding mandrels, gage pins per ASME Y14.43) — never imperfect raw surfaces:
  - **Primary `[A]`** (plane, >=3 high points): locks **3 DoF** (`Tz, Rx, Ry`).
  - **Secondary `[B]`** (perpendicular plane/axis, >=2 points): locks **2 DoF** (`Ty, Rz`).
  - **Tertiary `[C]`** (anti-rotation pin/face, >=1 point): locks **1 DoF** (`Tx`).
- **Datum hygiene:** Never use `I, O, Q` (look like 1/0) or `X, Y, Z` (coordinate axes) as datum letters. Use **datum targets** (points, lines, areas) on warped castings and moldings.

## Cylindrical True Position (+57% Yield), MMC Bonus & Virtual Condition

Feature Control Frame syntax: `[ Symbol | Ø Tolerance (Ⓜ/Ⓛ) | A | B | C ]` with locating dimensions enclosed in **Basic Dimension** boxes `[25.00]`.

| Formula / Rule | Equation | Practical Impact |
|---|---|---|
| **+57.1% circular zone advantage** | Square `+/-t` diagonal `D = 2*sqrt(2)*t`; area gain `(pi/4 * D^2) / (2t)^2 - 1 = pi/2 - 1 = +57.1%` | Replaces `+/-X / +/-Y` square zones with cylindrical `⌖ Ø` for identical worst-case radial error at 57% wider acceptable area |
| **RFS default vs. MMC bonus** | No modifier = **RFS / RMB** (ASME Y14.5 default). With `Ⓜ`: Hole `Bonus = Actual - MMC`; Pin `Bonus = MMC - Actual` | Keep precision coaxial/optical datums **RFS/RMB** (never add `Ⓜ` to an alignment bore where datum shift ruins concentricity) |
| **Virtual Condition (VC)** | Hole: `VC = MMC_hole - T_geo`; Pin: `VC = MMC_pin + T_geo` | Guaranteed worst-case assembly boundary for mating-clearance verification |
| **Floating & fixed fastener formulas** | Floating (clearance holes both parts): `T_pos = H_MMC - F_MMC`; Fixed (one tapped): `T_1 + T_2 = H_MMC - F_MMC` | Directly derives positional tolerance from screw and hole MMC |
| **Basic angle + orientation** | Replace `+/-deg` (expanding wedge: `50 mm * tan 0.5 deg = 0.436 mm`!) with boxed basic `[90°]` + `⊥` / `∠` | Parallel-plane zone holds uniform error across the full span; audit implied 90 deg corners against loose title-block angular notes |

#### Worked Check — Floating-Fastener Bolt Circle
Four M2.5 clearance holes `Ø2.80 +0.10/-0.00` (`MMC = 2.80 mm`) mating with M2.5 screws (`F_MMC = 2.50 mm`) on basic `[Ø48.00]`: `T_pos = 2.80 - 2.50 = 0.30 mm` -> `[ ⌖ | Ø0.30 Ⓜ | A | B | C ]`, `VC = 2.80 - 0.30 = 2.50 mm` (zero interference). An actual hole at `Ø2.88 mm` earns `0.08 mm` bonus, expanding its valid positional zone to `Ø0.38 mm`.

## GD&T Characteristic Hierarchy & Surface Texture (ASME Y14.36-2018)

| Category | Characteristics | Datums Required? | Geometric Control |
|---|---|---|---|
| **Form** | Straightness, Flatness, Circularity, Cylindricity | **Never** | Intrinsic single-feature shape |
| **Profile** | Profile of a Line, Profile of a Surface | Optional | 2D/3D freeform contour (bilateral, unilateral, or all-around) |
| **Orientation** | Perpendicularity (`⊥`), Angularity (`∠`), Parallelism (`//`) | **Always** | Rotational DoF (also bounds flatness/straightness) |
| **Location** | Position (`⌖`), Concentricity*, Symmetry* | **Always** | Translational + rotational location (*retired in 2018 — use Position or Runout) |
| **Runout** | Circular Runout, Total Runout | **Always** | Coaxiality + form/orientation of rotating cylinders/faces |

- **5-step GD&T sequence:** (1) Prioritize function -> (2) Establish 3-2-1 DRF -> (3) Select least-restrictive controls -> (4) Add `Ⓜ` only on clearance-mating FOS -> (5) Calculate tolerances last.
- **Surface texture (ASME Y14.36):** Specify `R_a` (arithmetic mean roughness, `um`) and lay direction **only** on sealing, bearing, optical, or sliding faces (default sampling cutoff `0.8 mm` when omitted). Blanket `R_a 0.2 um` multiplies CNC cost 3–5x.

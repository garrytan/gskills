# Threads, Fasteners, Springs & Working Drawing Control Reference

Unified and ISO metric thread syntax, 75% tap-drill and blind chip-bed tables, engagement ratios, helical spring equations, ASME Y14.24/Y14.34 working drawings, and ECO revision discipline.

## Screw Thread Syntax & Fit Classes (ASME B1.1 / B1.13M / Y14.6)

- **Pitch & lead:** `Pitch (P)` = crest-to-crest spacing (inch: `P = 1 / TPI`; metric: explicit mm). `Lead (L) = n_starts * P` (single-start `L = P` for self-locking clamp fasteners; multi-start `n >= 2` for fast-travel adjustment mechanisms).
- **Unified Inch format:** `1/4-20 UNC-2A` (external) / `2B` (internal).
  - **Class 1A/1B:** Loose rapid assembly where shake is acceptable.
  - **Class 2A/2B:** Default commercial interchangeable fit (>90% of fasteners).
  - **Class 3A/3B:** Precision zero-allowance fit; expensive tooling and gaging.
- **ISO Metric format:** `M3 x 0.5-6g` (external) / `6H` (internal). Lower grade number = tighter tolerance (`4` tighter than `6`); double callout `5g6g` sets pitch-diameter grade first, major-diameter grade second. **Always state pitch explicitly** on shop prints (e.g., `M3 x 0.5-6H`, never bare `M3-6H`) to prevent coarse/fine mix-ups.
- **Graphic convention:** Draw **simplified thread symbols** (parallel hidden/visible lines at minor/major diameters) on working drawings — reserve detailed helical profiles only for large specialty leadscrews (e.g., 29 deg Acme).

## Tap-Drill, Clearance & Blind-Hole Chip-Bed Table (75% Thread)

Every blind tapped hole MUST specify **both** tap-drill diameter + cylindrical drill depth (excluding the 118 deg drill cone) **and** thread callout + minimum full-thread depth. Always drill at least **`3–5 x Pitch`** deeper than full-thread depth (min `2.0–3.0 mm` on M2–M4) so the tap chamfer and chips do not bottom out and snap the tap.

| Thread Callout | Pitch `P` (mm) | 75% Tap Drill (mm) | Close / Normal Clearance (mm) | Min Drill Over-Depth (`4P`) | Drill Point Cone (`0.30*D`) |
|---|---:|---:|---:|---:|---:|
| `M1.6 x 0.35-6H` | 0.35 | 1.25 | 1.70 / 1.80 | +1.5 mm | 0.38 mm |
| `M2 x 0.4-6H` | 0.40 | 1.60 | 2.20 / 2.40 | +1.8 mm | 0.48 mm |
| `M2.5 x 0.45-6H` | 0.45 | 2.05 | 2.70 / 2.90 | +2.0 mm | 0.62 mm |
| `M3 x 0.5-6H` | 0.50 | 2.50 | 3.20 / 3.40 | +2.2 mm | 0.75 mm |
| `M4 x 0.7-6H` | 0.70 | 3.30 | 4.30 / 4.50 | +2.8 mm | 0.99 mm |
| `M5 x 0.8-6H` | 0.80 | 4.20 | 5.30 / 5.50 | +3.2 mm | 1.26 mm |
| `1/4-20 UNC-2B` | 1.27 | 5.10 (#7) | 6.60 / 7.00 | +5.0 mm | 1.53 mm |

- **Quick 75% tap-drill approximation & 65–75% cut-tap check:** `D_drill ≈ D_major - P` (metric) or `D_major - 1/TPI` (Unified) gives ~75% thread height. Target **65–75%** nominal thread engagement on cut-tapped 6H/2B holes (toward 65% in tough/deep alloys reduces tapping torque substantially with minimal pull-out loss), and **always** verify the finished drilled-hole diameter (including drill oversize/tolerance) stays inside the thread class's `D1_min..D1_max` minor-diameter limits at every target percentage—even 65% can exceed 6H `D1_max` on larger pitches (e.g., M10x1.5), matching `dfm-bralla` Section 5.
- **Minimum full-thread engagement:** **`>= 1.0 x D`** in steel, **`>= 1.5 x D`** in cast iron, **`>= 1.5–2.0 x D`** in aluminum (6061-T6), and **`>= 2.5–3.0 x D`** in thermoplastics (prefer brass heat-set inserts for serviceable plastic joints).

#### Worked Check — Blind 1/4-20 Tapped Boss
For `1/4-20 UNC-2B` requiring `5.5 mm` full thread depth (`P = 1.27 mm`): bottoming tap needs `>= 3P = 3.8 mm` chip/chamfer room (standard tap `4P = 5.1 mm`). Callout: `Ø5.10 ↧9.5 / 1/4-20 UNC-2B ↧5.5` with `0.8 x 45 deg` entry countersink. The `118 deg` drill point adds `0.30 * 5.10 = 1.53 mm` (total depth `11.03 mm`), requiring `>= 12.5 mm` local boss height so the drill cone does not punch through the back wall.

## Fasteners, Keys & Helical Springs

- **Bolt vs. screw & washers:** Bolts clamp through unthreaded holes with a nut; cap/machine screws mate into tapped holes. Place hardened flat washers under SHCS heads on aluminum/plastic to prevent galling and embedment; specify threadlocker or prevailing-torque locknuts on vibrating assemblies.
- **Woodruff key decoding (ANSI B17.2):** Format `[width in 1/32 in][diameter in 1/8 in]` (last two digits = nominal diameter in eighths; leading digits = width in 32nds). Example: **No. 406** = `4/32 in` (1/8 in) wide x `6/8 in` (3/4 in) diameter.
- **Helical compression spring rate:** `k = (G * d^4) / (8 * D^3 * N_a)` (`G` = shear modulus, `d` = wire dia, `D` = mean coil dia, `N_a` = active coils). Drawing spec must state free length, solid height, wire & mean/OD diameter, active vs. total coils, end finish (plain, squared, squared & ground), spring rate `k`, and load at working height.

## Working Drawings, BOM Balloons & ECO Control (ASME Y14.24 / Y14.34 / Y14.100)

| Document / Block | Mandatory Standard | Release Failure Prevented |
|---|---|---|
| **Detail drawing** | Strictly **one custom part per sheet** with full geometry, GD&T, material, heat treat, finish, and scale | Multi-part sheets cause revision cross-contamination and vendor misquotes |
| **Assembly drawing** | Sectioned or exploded views with circular balloons (`Ø10–12 mm`) aligned in neat rows; leaders terminate in arrow on edge or dot inside surface; **zero crossing leaders** | Missing fasteners or ambiguous part stacks during assembly |
| **Parts list (BOM)** | Exact 1:1 match to balloons: Item #, Qty, Part/Dwg No., Description, Material/Spec, Vendor/MPN (bottom-up above title block or linked BOM sheet) | Procurement shortages and BOM-vs-print mismatches |
| **Revision block & ECO** | Top-right block: Rev (`A, B, C...` — skip `I, O, Q, S, X, Z`), Date, Zone, Description, Approver; flag changed features with triangle `△` | **Strict ECO law:** never permit verbal/informal supplier changes to load paths or fastener geometry — every post-release change requires written ECO, stress check, incremented rev letter, and PLM freeze |

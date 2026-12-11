# 3D CAD Hygiene, Sheet Metal, Gears, Schematics, Welding & Piping Reference

64-bit CAD modeling hygiene, mass-property sanity checks, NURBS surfacing, sheet-metal bend allowance, involute spur gears, IEEE 315 schematic immutability, AWS A2.4 welding symbols, and ASME piping schedules.

## 3D CAD Precision, Feature Trees, NURBS & Mass Checks

| CAD Discipline | Quantitative Rule / Formula | Failure Mode Prevented |
|---|---|---|
| **64-bit exact geometry** | 64-bit kernels resolve `~1 part in 10^16` — **always** use object snaps, exact numeric coordinates, and geometric constraints (never eyeball on screen) | A `0.002 mm` invisible open sketch gap breaks Booleans, hatch fills, and CAM toolpath chaining |
| **Fixture-aligned origin** | Place `(0,0,0)` at a physical datum (e.g., vise corner or primary bore axis) with Z on spindle/datum axis | Eliminates CAM re-zeroing errors and simplifies tolerance stack-ups |
| **Feature-tree ordering** | `Datum Planes -> Base Solid -> Primary Functional Features -> Shell/Draft -> Cosmetic Fillets/Chamfers LAST` | Parenting functional bosses/holes to fillets crashes downstream features on cosmetic edits |
| **NURBS Class-A surfacing** | Bezier control points shift curves globally; B-splines/NURBS give local knot control. **Over-build low-degree (deg 3–5) slab patches with minimal constraints, verify G2 curvature, then trim & blend** | Dense point-fitting forces high polynomial degree and creates visible highlight ripples on ergonomic housings |
| **Mass-property unit check** | Assign real density (never leave `1.0 g/cm^3` default water) and verify against a hand-calculated cylinder/prism | Unit traps: **`1 ft^3 = 1,728 in^3`** (`12^3`), **`1 cm^3 = 1,000 mm^3`**; water density understates 6061-T6 by 2.7x and steel by 7.85x |
| **Chordal arc check** | `C = 2 * R * sin(theta / 2)` | Exact chord verification for angular bolt circles and curved slots |
| **ASME Y14.41 3D MBD** | Embed GD&T on 3D STEP AP242 master model + lightweight 2D control print for CTQ tolerances, finishes, and revision sign-off | Keeps CMM/CNC digital thread aligned with legal contract notes |

## Sheet Metal, CNC Setups, Molding & Heat-Treated Shafts

| Manufacturing Domain | Quantitative Rule / Formula | Cost / Quality Impact |
|---|---|---|
| **CNC setup count** | Audit non-orthogonal sketch planes — each off-axis plane predicts another machine setup | Consolidating **4 setups -> 3 cuts CNC cost ~25%** |
| **Sheet-metal neutral axis & BA** | Neutral axis sits at **`0.44 * T`** from inside bend surface; bend allowance `BA = (0.017453 * R + 0.0078 * T) * N` (or `(pi/180)*A*(R_i + K*T)`, `K ≈ 0.33–0.50`) | Enforce min inside bend radius `R >= T`, min flange `>= 4*T + R`, and hole-to-bend tangent clearance **`>= 3*T`** (or `>= 3*T + R` from bend mold line); state uniform thickness in material note and build flat pattern last |
| **Injection molding CAD order** | Model uniform walls and symmetry first; apply draft (`>= 1 deg/side`) **last**; hold plastic ribs **`<= 60%`** (`0.40–0.60 * t_wall`) | Reconciles CAD geometry with molding sink-mark limits across all hardware skills |
| **Hollow quenched steel shafts** | Bore large hardened shafts hollow when stiffness allows | Dual-surface quenching hardens ID and OD uniformly while cutting rotating inertia |

## Involute Spur Gears, Bevel Pairs & Cams (ANSI Y14.7.1 / Y14.7.2)

- **Gear drawing convention:** Do **NOT** draw individual gear teeth on production drawings. Plot the pitch circle as a centerline, addendum/root circles as phantom/solid lines, and supply all cutting/inspection parameters (module/DP, `N`, pressure angle **20 deg** or **25 deg**, pitch dia, chordal addendum/thickness, AGMA/ISO class) in a **Gear Data Table**. Specify bevel gears in **matched pairs**.
- **Cam construction:** Plot the 360 deg **displacement diagram** (constant velocity, harmonic, cycloidal lift) and specify follower type (roller, flat-face, knife-edge) before deriving the physical cam profile.

| Spur Gear Parameter | Metric (Module `m`, mm) | Inch (Diametral Pitch `P`, teeth/in) | Notes |
|---|---|---|---|
| Pitch diameter `D` | `D = m * N` | `D = N / P` | `N1/N2 = D1/D2 = rpm2/rpm1` |
| Circular pitch `p` | `p = pi * m` | `p = pi / P` | Arc length tooth-to-tooth |
| Base circle diameter `D_b` | `D_b = D * cos(phi)` | `D_b = D * cos(phi)` | `phi = 20 deg` standard (14.5 deg obsolete) |
| Addendum `a` / Dedendum `b` | `a = 1.00*m`; `b = 1.25*m` | `a = 1/P`; `b = 1.25/P` | Full-depth involute tooth |
| Blank outside diameter `D_o` | `D_o = m * (N + 2)` | `D_o = (N + 2) / P` | Blank turning OD |
| Exact center distance `C` | `C = m * (N1 + N2) / 2` | `C = (N1 + N2) / (2 * P)` | Add backlash tolerance (+0.02/-0.00 mm typical) |
| Proportional face width `F` | `F ≈ 9–10 * m` | `F ≈ 3 * pi / P` | ~3x circular pitch |

## Schematics (IEEE 315), Welding (AWS A2.4), Piping & Pictorials

| Discipline | Mandatory Standard & Pitfall |
|---|---|
| **Electronic schematics** (IEEE 315 / ASME Y14.44) | Route wires orthogonally; use solder dots **only** on 3-way T-junctions (**NEVER 4-way dots** — print fuzz turns a crossing into a dead short). **NEVER renumber reference designators** after deleting components (retire deleted IDs and log omitted/highest IDs in a table so BOMs, ECOs, and ICT fixtures stay valid). Prefixes: `R, C, L, U, J, SW, D, Q`. |
| **Welding symbols** (AWS A2.4) | **Below reference line = Arrow Side**; **above = Other Side**; both sides = double weld; circle at bend = weld all around; flag = field weld. **Never write vague "weld throughout"** (doubling a 3 mm fillet leg to 6 mm quadruples weld volume and warps precision fixtures!). Finish letters (**`C` chip, `G` grind, `M` machine, `R` roll, `H` hammer**) specify mechanical method ONLY — never `R_a` roughness. |
| **Structural trusses** | Converge member gage lines at a single point per joint to eliminate eccentric bending moments. |
| **ASME pipe schedules** | For **NPS 1/8 in – 12 in**, **OD is fixed** (larger than NPS; e.g., 2 in NPS = `2.375 in` OD) across Schedules 40/80/160 — heavier schedules thicken **inward**, shrinking bore ID. At **NPS 14 in and above**, NPS equals exact physical OD ("OD pipe"). |
| **Pictorial projections** | True isometric foreshortens axes to `cos 35.26 deg = 81.65%`; standard **isometric drawings** plot `1:1` along 120 deg (30 deg horizontal) axes. In oblique projections, **Cavalier** plots 1:1 depth (looks stretched) while **Cabinet** plots **1:2 half-depth** for realistic proportion. |

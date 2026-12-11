# Bearings, Flexures & Kinematic Mounts Reference

Distilled clean-room decision tables, stiffness/stress formulas, and failure cliffs for exact-constraint couplings, linear guides, rolling elements, flexures, and fluid-film bearings.

## 1. Exact Constraint (Maxwell Kinematic Couplings) vs. Elastic Averaging

| Attribute | 3-Groove Maxwell Kinematic Coupling | Deliberate Elastic Averaging | Accidental 4-Point Overconstraint |
|---|---|---|---|
| **Constraint count** | Exactly 6 point contacts (6 DOF) | `N >> 6` compliant contacts | 7+ rigid contacts fighting each other |
| **Footprint / load** | Best for `<= 4 m^2`, moderate loads | Heavy loads, shock, or footprints `> 4 m^2` | Avoid everywhere in precision work |
| **Repeatability scaling** | Submicron deterministic seating | Errors average down by `~1 / sqrt(N)` | `1 um` flatness error causes `~10x` gravity sag |
| **Stiffness scaling** | Limited by Hertzian contact area | Scales linearly with `N` | Unpredictable rocking & hysteresis |

### Maxwell Coupling Geometry & Contact Pair Performance

- **Geometry:** Three spherical balls engaging three radial V-grooves at `120 deg` spacing whose bisectors intersect at the coupling centroid (or tangent to a small stability circle), with `45 deg` groove contact angles for balanced axial/radial stiffness and preload directed through the centroid.

| Contact Pair & Surface Prep | Typical 3-Sigma Repeatability | Settling Behavior & Wear Cliff |
|---|---|---|
| Steel balls on steel grooves (dry) | Degrades to `~10 um` | Rapid fretting corrosion within hundreds of cycles |
| Si3N4 ceramic balls on steel grooves (solvent-cleaned dry) | `~1.40 um` | High tangential friction locks elastic strain; creeps for hours |
| **Si3N4 ceramic balls on hardened steel (`Ra <= 0.3 um`) + light grease** | **`~0.30 um`** | Zero fretting; settles in **10–20 s** after ~50 wear-in cycles |

---

## 2. Linear Guideways & Carriage Walking (Drawer-Bind Physics)

An off-axis drive force applied at lateral offset `d` from the bearing friction center creates yaw moment `M = F * d` resisted by lateral pad forces `R = F * d / L`, adding drag `2 * mu * F * d / L`. Self-locking bind occurs when `2 * mu * d / L >= 1`.

| Metric / Ratio | Formula / Target | Operational Meaning |
|---|---|---|
| **Absolute bind floor** | `L_bind = 2 * mu * d` | Carriage jams solid regardless of actuator force if `L <= L_bind`. |
| **Minimum smooth-motion floor** | `L / W >= 1:1` | Bare minimum only with low-friction rolling guides and centered drive. |
| **Golden-rectangle target** | `L / W >= 1.6:1` | Practical minimum against stick-slip yaw walking on sliding/guide stages. |
| **Ideal precision ratio** | `L / W >= 2:1` | Best yaw stiffness and repeatability; if packaging forbids `>= 1.6:1`, center the drive (`d -> 0`) or use dual slaved drives. |

---

## 3. Rolling-Element Bearings: Preload, Life & Fit Cliffs

| Parameter | Governing Relation / Spec | Engineering Trap |
|---|---|---|
| **Preload sizing** | Operating load variation `<= 10%` of preload stress | Over-preload triggers thermal runaway; under-preload causes unloading/backlash. |
| **Fatigue life scaling** | Ball: `L_10 ~ (C / F)^3`; Roller: ISO 281 default `L_10 ~ (C / F)^(10/3)` (`p = 4` only with matched vendor model) | Doubling radial/axial load slashes ball life by **8x** and ISO 281 roller life by **~10x** (16x if matched `p = 4`). |
| **Ball count vs. size** | Deflection `delta ~ N^(-2/3) * D^(-1/3)` | More smaller balls raise stiffness at the expense of higher peak Hertzian stress. |
| **Spindle cone fit cliff** | **`0.010 mm (10 um)` loose cone fit** | Destroys **~48% of radial spindle stiffness**; never use loose slip/adhesive fits on precision spindles. |
| **Hybrid ceramic balls** | Si3N4 balls in steel races | Cuts heat generation 30–50%, eliminates fretting under shipping vibration, raises DN speed ~3x. |
| **Recirculating ball guides** | Balls entering/exiting loaded zone | Emits submicron orthogonal "serrated-knife" vibration; use crossed-roller, flexure, or air bearings for nanometer work. |
| **Sliding PTFE ways** | `2–3 um` transfer film on convex pads over lapped flat | Thick PTFE pads creep and blister thermally due to poor conductivity. |

---

## 4. Flexural Bearings (Zero-Backlash Micro-Motion)

Ideal for strokes `<= +/-1 to 2 mm` where friction, backlash, and wear are unacceptable.

| Metric (Symmetric 2-Blade Parallel Flexure: `L, b, t, E`) | Formula | Design Constraint |
|---|---|---|
| **Lateral stiffness** | `K_x = 2 * E * b * t^3 / L^3` | Cubic sensitivity to `t` and `L`—verify sheet-thickness tolerance. |
| **Peak bending stress** | `sigma_max = 3 * E * t * delta_x / L^2` | Use `<= 20–30% S_y` as an initial screening bound only; verify actual alternating and mean stresses (Marin/Goodman) against the alloy's S-N curve at target cycles `N_req` (Al alloys such as 6061-T6 have no flat endurance knee, unlike steels/Ti). |
| **Parasitic arc shortening** | `delta_y ~= 3 * delta_x^2 / (5 * L)` | Causes axial focus/height drop; cancel with **compound folded parallel flexures**. |
| **Thermal gradient sensitivity** | High surface-to-volume ratio, low lateral conduction | Even `0.5 C` gradient tilts thin blades (`~6 urad/C`); isolate voice coils/heaters from flexures. |

---

## 5. Non-Contact Fluid-Film Bearings (Hydrostatic & Aerostatic)

| Bearing Type | Governing Stability Law | Critical Failure Cliff & Remedy |
|---|---|---|
| **Hydrostatic (incompressible oil/water)** | Laminar flow `Q ~ delta_P * h^3 / (mu * L_land)` | **Cube-law blowup:** if a cantilevered keeper rail deflects to `2x h`, flow and pumping heat surge **8x**. Stiffen keeper rails and prefer **self-compensating opposed-gap** pads (no clog-prone orifices, ~2x stiffness). |
| **Aerostatic (compressible air)** | Pocket-to-land volume ratio `V_pocket / V_land < 1/20` (5%) | **Pneumatic hammer** self-excited oscillation occurs if compressible pocket volume exceeds `5%` of land clearance volume. Use **inherently compensated orifices** or **porous graphite pads** for maximum stability and squeeze-film damping. |

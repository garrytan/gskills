# Molded Wall Ratios, Threaded Retention & FDM Fastening Tables

Engineering lookup tables for injection-molded wall ratios, knit-line orientation, ultrasonic and heat-staked retention, anisotropic FDM/FFF creep derating near HDT, and fastener head-seat rules.

## Injection-Molded Boss Geometry, Draft & Knit-Line Rules

Control nominal wall ratio first to prevent sink marks and core voids, then check hoop stress against sustained-load limits (`10-25% sigma_y` non-critical, `5-10% sigma_y` critical).

| Feature | Recommended Rule | Boundary / Trap |
| --- | --- | --- |
| Boss wall (`t_b`) | `0.50-0.60 x t` opposite cosmetic faces (up to `0.60-0.75 x t` non-cosmetic) | `> 0.60 x t` junction creates sink marks or internal cavitation voids |
| Boss OD (`OD_boss`) | `2.5-3.0 x d_screw` (thread-forming) or `>= 2.0 x OD_ins` (metal inserts) | If `2.5 x d_screw` yields `t_b > 0.60 x t`, core an annular base recess instead |
| Base fillet (`R_i`) | `0.25t-0.40t`, min `0.38 mm` (`0.015 in`) | Sharp base cracks; `R_i > 0.50t` thickens junction and sinks |
| Boss height (`H`) | `H <= 2.5-3.0 x OD_boss` | Tall uncooled blind pins widen the base ("coke-bottle" bore) |
| Exterior OD draft | `0.5-1.0 deg/side` smooth (`+1.0-1.5 deg/side` per `0.025 mm` texture) | Zero draft scuffs walls and raises ejection stress |
| Pilot ID draft | `0.25-0.50 deg/side` (or tapered insert `4-8 deg` included) | Excess bore taper cuts lower thread retention |
| Isolation & gussets | Isolate `>= 1.0t` from outer wall; 3-4 radial gussets (`0.50-0.60 x t`) recessed below crest | Tangent merge to perimeter wall forms a `> 2t` mass hotspot |
| Knit-line orientation | Gate so flow splits around the boss core and meets on the **compressed/neutral side**, away from tensile load and slots | Loaded knit line cuts GF strength >50% (prefer `10-25% GF` over `30-40% GF`); vent `0.015-0.030 mm` at weld |

## Ultrasonic & Heat-Set Retention Sizing and Flash-Pocket Table

Prefer post-molded tapered heat-set/ultrasonic brass inserts over molded-in inserts (avoids trapped shrinkage hoop strain). Confirm pilot bore on the chosen insert datasheet before cutting steel.

| Thread | Typical `OD_ins` | Min Boss OD (`>= 2.0 x OD_ins`) | Typical `L_ins` | Min Blind Depth (`L_ins + >= 0.8 mm`) | Lead-In Chamfer |
| --- | --- | --- | --- | --- | --- |
| M2 | `3.2-3.6 mm` | `>= 6.4-7.2 mm` | `3.0-4.0 mm` | `>= 3.8-4.8 mm` (`+0.8 mm` pocket) | `0.3 mm x 45 deg` |
| M2.5 | `3.6-4.6 mm` | `>= 7.2-9.2 mm` | `3.5-5.0 mm` | `>= 4.3-5.8 mm` (`+0.8 mm` pocket) | `0.3 mm x 45 deg` |
| M3 | `4.6-5.6 mm` | `>= 9.2-11.2 mm` | `4.0-6.0 mm` | `>= 4.8-6.8 mm` (`+0.8 mm` pocket) | `0.4 mm x 45 deg` |
| M4 | `5.6-6.4 mm` | `>= 11.2-12.8 mm` | `5.0-8.0 mm` | `>= 5.8-8.8 mm` (`+0.8 mm` pocket) | `0.4 mm x 45 deg` |
| M5 | `7.0-8.0 mm` | `>= 14.0-16.0 mm` | `6.0-10.0 mm` | `>= 6.8-10.8 mm` (`+0.8 mm` pocket) | `0.5 mm x 45 deg` |

- **Flash-pocket rule (`>= 0.8 mm`):** Displaced melt flows ahead of advancing knurls; without a `>= 0.8 mm` bottom relief pocket (or through-hole), flash packs into lower threads and locks the screw.
- **Installation:** Use a pilot-matched tip `10-20 C` above softening/melt flow with light axial pressure; forbid mold release or oil in bores (cuts strip torque up to 50%).

## FDM / FFF Anisotropic Yield, Solid Modifiers & Creep Derating

FDM/FFF parts lack molded skin-core fusion and fail first by inter-layer delamination along `Z`. Size prototype bosses with Z-axis yield, notch concentration, local solid cylinders, and thermal creep margin:

| Parameter | Engineering Rule | Calculation / Rationale |
| --- | --- | --- |
| Z-layer tensile yield (`sigma_y,z`) | Derate to `35-60%` of XY tensile yield (verify per filament coupon) | Inter-layer weld lines govern Z pull-out and bending; never use XY yield |
| Stress concentration (`K_t`) | Enforce `K_t >= 1.6` minimum at boss roots, knurl pockets, and steps | Stair-stepping and corners amplify peel: `sigma_allow,z <= sigma_y,z / (K_t * SF)` |
| 100%-solid modifier cylinder | Center a `100%`-infill cylinder on every boss: `OD_mod >= 2.0 * OD_ins` | Sparse infill (`15-30%`) collapses under insert heat and clamp load; extend `>= 2.0 mm` past flash pocket |
| FDM flash pocket | Model `>= 0.8 mm` blind pocket below `L_ins` | Captures melted filament flash so mating screws reach full thread engagement |
| Creep gate (`T_op >= HDT - 20 C`) | Unit-invariant rule: at `T_op >= HDT - 20 C` (`HDT - 36 F`, `20 K` margin below HDT @ `0.45 MPa`), derate sustained clamp stress to `<= 5-10% sigma_y`, upgrade resin, or add metal compression limiter | Viscoelastic preload relaxes rapidly within `20 K` of HDT, loosening joints in warm enclosures |

| Polymer Family | HDT @ 0.45 MPa | `HDT - 20 C` Gate | Fastening & Creep Notes |
| --- | --- | --- | --- |
| PLA | `50-55 C` | `30-35 C` | Severe room-temp creep; fit checks only, never sustained clamp loads |
| PETG | `68-75 C` | `48-55 C` | Good Z fusion; relaxes inside warm enclosures `> 50 C` |
| ABS / ASA | `85-98 C` | `65-78 C` | Clean heat-set knurl flow; sensitive to oil/solvent ESC |
| PC / ABS | `100-115 C` | `80-95 C` | Strong thermal headroom; keep `R_i >= 0.38 mm` |
| PA12 / PA6-CF | `120-165 C` (dry) | `100-145 C` (wet lower) | Moisture reduces stiffness and HDT; condition before torque tests |
| Polycarbonate (PC) | `125-138 C` | `105-118 C` | High creep resistance; forbid anaerobic threadlockers |

## Fastener Head Geometry & Spring-Washer Exclusion Rules

**Never place wave washers or Belleville (conical disc) spring washers under conical countersunk flat-head cap screws (FHCS):**

- A countersunk FHCS (`82 deg` ASME or `90 deg` ISO cone) requires direct conical seating. A flat wave or Belleville washer underneath forces asymmetric inner-rim line contact, defeating spring geometry, buckling the washer, bending the shank, and unseating the joint under vibration.
- Conical FHCS heads seated directly in polymer also wedge boss walls radially in hoop tension.

| Joint Requirement | Approved Stackup | Prohibited Stackup |
| --- | --- | --- |
| Clamping molded/FDM plastic | SHCS, pan, or flanged button head + wide flat fender washer (or metal compression limiter) | Conical FHCS wedging directly into plastic boss |
| Vibration / CTE compliance | Flat-bearing head + flat hardened washer + Belleville/wave washer **flat-on-flat** on metal sleeve/flange | Wave or Belleville washer under conical countersunk FHCS |
| Flush exterior fastener | Counterbored pocket + low-profile SHCS/button head + flat washer (or bonded metal countersunk bushing, zero spring washers under cone) | Unreinforced molded countersink or spring washer under FHCS cone |

## Troubleshooting

| Failure Mode | Primary Root Cause | Corrective Action |
| --- | --- | --- |
| Sink opposite boss | Base wall `> 0.60 x t` or fillet `> 0.50 x t` | Reduce wall to `0.50-0.60 x t`, core base recess, cap fillet `0.25t-0.40t` |
| Radial boss cracking | Molded-in strain, FHCS wedging, or loaded knit line | Post-molded insert + flat-bearing head; gate knit line off tension side |
| Screw bottoms out in insert | Missing `>= 0.8 mm` flash pocket clogged lower threads | Deepen pilot to `L_ins + >= 0.8 mm` or convert to through-hole |
| FDM boss snaps along Z plane | Sized on XY yield instead of `sigma_y,z` (`K_t >= 1.6`) or sparse infill | Add `100%`-solid modifier (`OD >= 2.0 * OD_ins`), re-orient load, or use through-sleeve |
| Joint loosens after warm soak | `T_op >= HDT - 20 C` viscoelastic preload relaxation | Upgrade resin HDT, add metal compression limiter, or flat-seated Belleville stack |
| Bent washer / unseated FHCS | Wave or Belleville washer placed under conical FHCS head | Remove spring washer from FHCS; use flat-bearing head on flat washer/sleeve |

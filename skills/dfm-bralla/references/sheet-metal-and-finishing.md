# Sheet Metal Forming, Powder Metallurgy & Surface Finishing DFM Reference

Stamping clearances, fine-blanking metallurgy, low-volume spinning, powder metallurgy vs. MIM rules, the 4x thread-plating multiplier, anodizing buildup, and shot-peening fatigue limits.

## Stamping, Piercing & Bending Clearances

| Feature | Minimum Quantitative Rule | Failure Mode Prevented |
|---|---|---|
| Pierced hole diameter | `D_min >= 1.0 * T` (stock thickness) | Punch buckling and premature punch fracture (round holes far cheaper than square/rectangular) |
| Hole-to-hole spacing | `>= 2.0 * T` (prefer `3.0 * T`) | Die web cracking and distortion between holes |
| Hole edge to blank edge | `>= 1.5–2.0 * T` | Edge bulging and shear tear-out |
| Hole edge to bend tangent | `d_hole-bend >= 1.5 * T + R_bend` (conservative `2.0 * T + R_bend`) | Ovalized/stretched holes when piercing prior to brake forming |
| Close-to-bend workaround | Pierce a **sacrificial relief slot** directly beneath the hole along the bend line | Blocks bend strain from propagating into the hole when layout forces `d < 1.5*T + R` |
| Coaxial holes in U-brackets | Pierce post-form, enlarge/slot one leg, or add a center base pilot hole | Stock-thickness tolerance shifts pre-pierced opposite-leg axes out of coaxial alignment |

#### Worked Check — Sheet-Metal Enclosure Can
For a `T = 0.30 mm` nickel-silver EMI can with `R_bend = 0.50 mm`: minimum pierced aperture `D_min = 0.30 mm` (use `>= 0.8 mm` for durable tooling), minimum hole spacing `0.60 mm`, and minimum hole-to-bend clearance `1.5(0.30) + 0.50 = 0.95 mm` (specify `>= 1.1 mm`).

## Fine-Blanking, Spinning, Powder Metallurgy & MIM

| Process | Key Physics & Tolerance | Optimal Volume & Material Rule |
|---|---|---|
| **Fine-blanking** | Triple-action V-ring clamp at slow `4–15 mm/s`; holds **`+/-0.013–0.025 mm`** and **0.1% flatness**, 100% burr-free sheared edge | **Inverts stamping metallurgy:** requires soft **spheroidize-annealed steel** or annealed 300-series SS (never full-hard strip!); heat-treat after blanking if hardness is needed |
| **Metal spinning** | Axisymmetric shells spun over hardwood (maple) chucks | Tooling costs **~1/50th** of deep-draw stamping dies; ideal for low-volume cones, housings, and baffles |
| **Powder metallurgy (PM)** | Vertical uniaxial compaction + sinter | Compacted powder mechanically interlocks and **does not flow laterally like molten plastic** — zero side undercuts, cross-holes, or abrupt multi-level steps |
| **Metal Injection Molding (MIM)** | Binder + fine metal powder molded like plastic, then debound & sintered | Use for complex 3D micro-parts with side features; design for **15–20% linear sintering shrinkage** and uniform walls |

## Surface Finishing, Plating & Thread-Pitch Multipliers

#### The 4x Pitch-Diameter Plating Law (60 deg V-Threads)
Coating thickness `t_coat` deposits on both flanks of a 60 deg thread groove. By geometry (`1 / sin(30 deg) = 2` per flank, `x 2` across diameter):

`Delta_D_pitch = (2 * t_coat) / sin(alpha / 2) = 4 * t_coat` (for `alpha = 60 deg`)

| Coating / Finish | Typical Thickness `t_coat` | Surface / Diameter Growth | 60 deg Pitch-Dia Shift (`4x`) | Operational Action |
|---|---|---|---|---|
| Commercial zinc / Ni electroplate | `5–12 um` (`0.0002–0.0005 in`) | `+10–24 um` on OD / `-10–24 um` on ID | **`20–48 um`** | Locks Class 3 / fine-pitch threads unless pre-plate undercut or oversize tap is specified |
| Type II sulfuric anodize (Al) | `5–18 um` (~50% penetration / ~50% buildup) | `+5–18 um` on diameter (`+2.5–9 um/side`) | **`10–36 um`** | Mask tight dowel bores (`H7`) and precision threads |
| Type III hard anodize (Al) | `25–50 um` (~50% buildup = `12.5–25 um/side`) | `+25–50 um` on diameter | **`50–100 um`** | Exceeds 6H/6g metric tolerance; **must mask** or pre-machine allowance on precision bores/threads |
| Electroless nickel (EN) | `5–25 um` autocatalytic chemical deposit | Highly uniform, even in deep blind bores | **`20–100 um`** | Use instead of electrolytic plating inside deep recesses/blind holes where Faraday shielding starves current |

#### Worked Check — Hard-Anodized Fine Thread
An `M52 x 0.75` aluminum filter ring specified for `30 um` Type III hard anodize (`15 um` buildup per surface) loses `4 * 0.015 = 0.060 mm` on internal pitch diameter — seizing standard mating threads unless masked or pre-cut `+0.060 mm` oversize.

## Crowning, Heat Treatment & Shot Peening
- **Crowning flat plated faces:** Perfectly flat electroplated bezels optically appear concave and accumulate heavy edge dog-boning due to high local current density; add a slight positive crown (**~0.1 mm per cm**) and generous exterior corner radii.
- **Heat-treat mass symmetry:** Keep cross-sections uniform on quench-hardened steels — abrupt thick-to-thin transitions transform to martensite asynchronously, creating opposing volumetric stresses that warp or crack parts.
- **Shot peening:** Cold-working compressive residual stress into notched high-strength steel springs, linkages, and shafts boosts fatigue strength by up to **300%**.

## Troubleshooting
- **Full-hard strip in fine-blanking dies:** Causes torn edges and rapid die chipping; specify spheroidize-annealed stock.
- **Electrolytic plating deep blind cavities:** Faraday current shadowing leaves hole bottoms bare while piling thick buildup on exterior edges; specify electroless nickel or generous corner radii.
- **Unmasked hard anodize on precision fits:** `+25–50 um` diametral growth ruins `H7/g6` sliding fits and locks fine-pitch threaded rings.
- **Lateral undercuts in uniaxial PM parts:** Powder will not fill side pockets; split part, post-machine, or move to MIM.

---
name: injection-molding-malloy
version: 1.0.0
description: "Plastic part DFM for injection molding: resin morphology, wall/rib/draft/fillet geometry, gating, weld lines, shrinkage and warpage, cantilever snap-fits, screw bosses, inserts, ultrasonic/laser welding, and recyclability from Robert A. Malloy (2nd Ed.). Optionally composes dfm-bralla."
triggers:
  - "injection molded plastic design"
  - "plastic rib and draft rules"
  - "cantilever snap-fit sizing"
  - "injection mold weld lines and warpage"
  - "screw boss and brass insert design"
  - "ultrasonic welding joint design"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: dfm-bralla
    mode: optional
    sections:
      - "Section 1"
      - "Section 3"
      - "Section 5"
    role: "process-volume selection, polymer enclosure bosses, and multicavity tolerance rules"
---

# Injection-Molded Plastic Part Design Standard (Robert A. Malloy, 2nd Ed.)

**Source authority:** *Plastic Part Design for Injection Molding: An Introduction* (Robert A. Malloy, 2nd Ed., Hanser Publications, 2010).

## Composed Skills
- `dfm-bralla` (optional, Sections 1, 3, 5): volume-matched process selection, polymer enclosure bosses, steel-safe hardened-die asymmetry, and multicavity tolerance scaling.

## Composability Contract
- **Standalone mode:** Load directly for plastic enclosure CAD reviews, resin selection, wall/rib/fillet/draft sizing, gating and weld-line placement, shrinkage/warpage triage, press-fit/snap-fit/screw-boss/insert design, ultrasonic/laser welding, and Design for Recyclability.
- **Companion mode (with `engineering-blueprint-pdf` and hardware enclosures):** Governs housing wall/rib ratios, optical/lens datum bosses, battery-door snap-fit geometry, 1/4"-20 brass insert retention, TPE two-shot overmold interlocks, dust/moisture sealing lands, and EMI-shielding trade-offs.

## Section 1. Material Screening & Polymer Physics
1. **Screen by Non-Geometry Properties First:** Filter the 30,000+ resin grades by properties geometry cannot fix—CLTE, optical transparency, chemical resistance, softening temperature, and agency approvals (UL-94 at actual minimum wall). Engineer stiffness via ribs and section modulus in a tougher resin before reaching for brittle glass-filled grades.
2. **Classify Morphology Early:**
   - **Amorphous** (ABS, PC, PC/ABS, PS, PMMA, PEI): low isotropic shrinkage (0.4–0.8%), stabilizes in 20–30 min, good far-field ultrasonic weldability, sensitive to ESC/solvents and sharp-corner notches (PC critical-thickness ductile-to-brittle drop).
   - **Semi-crystalline** (PA6/66, POM, PP, PE, PBT, PPS): high shrinkage (1.5–3.0% unfilled—up to 5x amorphous), sharp melt transition, superior chemical/fatigue/living-hinge performance. Hygroscopic grades (nylon, PBT, acetal) shrink via secondary crystallization then *swell* as they absorb moisture (which restores toughness)—do not trust right-off-the-press metrology.
3. **Avoid the Molecular-Weight & MFR Traps:** Mechanical strength plateaus with MW while melt viscosity climbs continuously (+2.3% PC yield strength costs 35% spiral flow length). Treat MFR (low-shear single point) and DTUL as screening-only; treat datasheet values as *molded-part properties* of end-gated test bars, not intrinsic constants.
4. **Viscoelastic Limits:** Never extrapolate creep data beyond **one log decade of time**. Never substitute creep modulus for constant-strain stress-relaxation joints (press-fits, seals). For sustained loads, apply utilization factor $\sigma_D \le (S_T \cdot \sigma_y)/K$ (typically 10–25% $\sigma_y$ non-critical, 5–10% $\sigma_y$ critical) or creep modulus $E_c(t, T)$.

## Section 2. Wall Thickness, Gating, Weld Lines & Warpage
1. **The $h^2$ Cooling Law & Uniform Walls:** Material mass scales linearly ($h$), but cooling time scales quadratically ($h^2$); the single thickest section sets cycle time. Taper unavoidable thickness transitions over **$L \ge 3 \Delta t$**.
2. **Sink Marks vs. Internal Cavitation Voids:** A cosmetically clean thick section with zero sink mark may have cavitated into hidden internal stress-riser voids if the frozen outer skin resisted core contraction. Core out thick masses and replace with ribs.
3. **Gate Thick-to-Thin with Short Lands:** Gate into the thickest wall so packing feeds shrinking mass until freeze-off (opposite in structural foam: gate thin-to-thick). Use **short gate land lengths** to induce viscoelastic die swell and kill jetting (the inverse of extrusion dies).
4. **Weld-Line & Fiber-Reinforcement Survival:** Fountain flow aligns glass fibers parallel to the weld plane—42% long-GF SMA drops from 200 MPa (flow) to 125 MPa (cross-flow) to ~75 MPa (weld). On complex cored parts, prefer **10–25% GF** over 30–40% GF. Move welds off high-stress bosses/snaps via gating, add sacrificial overflow wells, vent directly at weld sites, or use sequential valve gating.
5. **Defeat the Flat-Part Illusion:** Never "fix" warpage solely by adding ribs or a stiffer resin—that suppresses buckling while locking differential shrinkage in as residual stress that degrades impact, ESCR, and hot-service flatness. Cure differential cooling (parts warp *toward* the hotter mold surface) and pressure gradients instead.
6. **Tool-vs.-Process Tolerance Split:** Allocate **25–50%** (never >50%) of total part tolerance to the mold builder; reserve the remainder for molding process variation.

## Section 3. Corners, Ribs, Draft & Fatigue
1. **Corner & Fillet Rule:** Internal fillet $R_i = 0.25t\text{–}0.40t$ (**minimum 0.38 mm / 0.015 in**; never sharp, never $>0.5t$ at T-junctions or voids/sinks form). Maintain uniform wall around corners: $R_o = R_i + t$.
2. **Reinforcing Ribs & Asymmetric Tension Check:**
   - Thickness: **40–80% $t$** (**50–60% $t$** opposite cosmetic Class-A faces).
   - Base fillet: **25–40% $t$** (min 0.38 mm); Height $\le 3t$; Spacing $\ge 2t\text{–}3t$; Draft **0.5°–1.0°/side**.
   - **Check Rib-Tip Tension:** One-sided ribbing shifts the neutral axis toward the skin and spikes outer-fiber tensile stress at the narrow drafted rib tips (+59% in Malloy's beam benchmark). Model drafted ribs as trapezoids.
   - Cut prototype ribs/bosses **steel-safe** (thinner/shorter first) and add **ejector pin pads** on thin rib crests.
3. **Draft & Surface Finish:**
   - Smooth walls: **0.25°–2°/side** (parallel draft on core and cavity).
   - Textured walls: base draft + **1°–1.5°/side per 0.025 mm (0.001 in)** texture depth; place textures on the cavity, not the core. Always **draw-polish** cores and rib slots parallel to ejection.
   - For ductile/viscous/elastomeric resins, gentle bead-blasted texture can *lower* ejection force below mirror polish by reducing wetting contact area and bleeding vacuum air.
4. **Fatigue Wall Rule:** Under cyclic fatigue, thick insulating walls trap viscoelastic hysteresis heat and trigger thermal runaway. Use **thin walls + ribs/cooling fins** to maximize surface-area-to-volume ratio.

## Section 4. Fasteners, Snap-Fits, Inserts & Welding
1. **Cantilever Snap-Fits:** Taper beam thickness **50% root-to-tip** for uniform stress and **+60% permissible deflection** ($y = 1.1 \varepsilon L^2 / d$ vs. $0.67 \varepsilon L^2 / d$). Maintain $L/d > 5:1$, root fillet $R \ge 0.38\text{ mm}$, deflection stops on $90^\circ$ snaps, and use **secant modulus $E_s$** in $P = (b d^2 / 6)(E_s \varepsilon / L)$ and $W = P (\mu + \tan\alpha)/(1 - \mu\tan\alpha)$. Cut permissible strain for multi-cycle doors; never use integral living hinges in glassy PC/ABS.
2. **Press Fits:** Gate with disc/diaphragm gates (no hoop-crossing welds), keep long-term hub stress $<20\text{–}25\% \sigma_y$, and freeze the metal shaft rather than heating the plastic. Use **knurled/splined shafts** with ductile semi-crystalline hubs (creep locks the joint), and **smooth shafts** with rigid amorphous hubs.
3. **Screw Bosses & the Coke-Bottle Trap:**
   - Boss OD $= 2.5\text{–}3.0 \times$ screw OD; isolate from sidewalls with 3–4 gussets; engagement $\approx 3\times$ screw diameter; strip-to-drive torque ratio $\ge 3:1\text{–}4:1$ (power tools). **Never allow mold release or oil on screw bosses** (cuts strip torque up to 50%).
   - **Prevent Coke-Bottle Bore:** Tall uncooled blind core pins run hot and widen the boss base while the cool top fools pin gages. Cross-section prototypes to inspect pilot ID, and shorten blind pins by extending the mating through-boss.
   - Never use conical flat-head screws (boss-splitting hoop stress); use washer heads, compression-limiting sleeves, and CTE-mismatch compliance for steel screws in plastic.
4. **Threaded Metal Inserts:** Prefer **post-molding ultrasonic or heat-staked tapered brass inserts** (low residual stress, 0.8 mm bottom flash pocket) over molded-in inserts (which trap mold shrinkage as hoop strain; preheating only partially helps due to CTE mismatch). If molded-in is required, use rounded knurls (0.25–0.76 mm deep), rounded edges, and a $\ge 1.6\text{ mm}$ shut-off shoulder; verify with solvent stress-cracking tests.
5. **Ultrasonic, Laser & Adhesive Assembly:**
   - **Ultrasonic:** Triangular energy directors work on glassy amorphous resins (near- or far-field; cross-weld within $\Delta T_g \le 14\text{–}22^\circ\text{C}$). Semi-crystalline resins freeze prematurely on energy directors—require **near-field (<6 mm) shear, scarf, or pinch joints**.
   - **Laser (TTIr):** Particulate-free, low-stress hermetic welds for optical/camera assemblies (IR-transparent upper, IR-absorbing lower).
   - **Adhesives:** Substrate critical surface tension must exceed adhesive surface tension; load joints in **shear** (never peel); keep injection gates away from bonded/solvent-welded zones.

## Section 5. Prototyping, Regrind & Recyclability
1. **Machined Prototypes Lie:** CNC-machined or sintered parts lack molded orientation, skin-core residual stress, and weld lines. Validate structural/torque/snap/weld performance in **prototype injection molds** replicating production gating and cooling (built steel-safe).
2. **Regrind & Sustainability Rules:** Specify regrind policy explicitly on prints (UL 746D caps dry-blended regrind at **25% per part** without 1%-residue / 20-cycle qualification); never run FEA/Moldflow with virgin glass-fiber curves on 20–30% regrind (fiber-length attrition invalidates safety factors). Re-dry open-bin hygroscopic regrind. Rank circularity: natural > light pigment > dark pigment > paint/EMI spray (unmelted paint flakes clog hot-runner gates—prefer snap-in sheet-metal EMI shields). Mark parts with molded-in ASTM D1972 / ISO 11469 codes.

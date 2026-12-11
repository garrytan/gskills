# BOM Integrity, Fastener SKU Verification & COTS Receiving QA

Operational checklists for keeping one canonical BOM synchronized with distributor carts, verifying fastener and electro-mechanical SKUs against official catalog specifications prior to PO release, and inspecting high-value COTS shipments.

## Single-Source BOM-to-Cart Reconciliation Discipline

**Law of one BOM:** Exactly **one** version-controlled canonical BOM artifact drives every distributor cart, RFQ, PO, and receiving log. **Forbid divergent parallel spreadsheets** (separate fastener scratchpads, ad-hoc order lists, or unmerged email revisions) — parallel lists silently drift in quantity, thread length, finish, and revision, stalling builds.

| Stage | Canonical Input | Mandatory Reconciliation Check | Exit Gate |
| --- | --- | --- | --- |
| 1. Engineering freeze | CAD/ECAD export -> Canonical BOM | Assign immutable line IDs; verify qty-per-unit, build multiplier, attrition spares (`+10-20%` small parts), and rev lock | Zero duplicate IDs; every row tagged `VERIFIED`, `EST.`, or `RFQ / NDA` |
| 2. Cart population | Canonical BOM -> Distributor cart / API quote | Enter exact MPN and distributor SKU; check pack unit-of-measure (`each` vs `pack of N` vs `reel`) and MOQ | Cart lines and piece coverage match canonical BOM |
| 3. Cart-to-BOM diff | Exported cart CSV -> Canonical BOM diff | Diff MPN, SKU, ordered qty, unit price, and subtotal back against canonical BOM; reject silent substitutes | Zero unapproved substitutes, zero orphaned lines, `EST.` separated from verified subtotal |
| 4. PO snapshot | Locked BOM + PO PDF | Commit immutable BOM snapshot alongside PO confirmation numbers for incoming inspection | Frozen BOM commit/hash linked to every open PO |

## Pre-PO Fastener & Electro-Mechanical SKU Catalog Verification

Never release a PO from memory, search thumbnails, or abbreviated titles. Confirm every critical fastener and electro-mechanical SKU against the manufacturer drawing or official distributor parametric specification before PO release.

| Commodity Class | Mandatory Catalog Fields | Common Silent Mismatch Trap | Pre-PO Pass Gate |
| --- | --- | --- | --- |
| Screws & bolts | Thread size & pitch (coarse/fine, metric/imperial), length basis (under-head vs overall), head style & angle, drive type/size, material & grade, finish/plating, full vs partial thread | Countersunk FHCS length includes head while SHCS/pan is under-head; `82 deg` ASME vs `90 deg` ISO cone; stainless galling | Every field matches CAD callout and manufacturer drawing |
| Nuts, washers & inserts | Thread class, OD/ID/thickness, hardness, type (flat, fender, Belleville, wave), insert style (heat-set, ultrasonic, press-in) and pilot bore | Soft washers under Class 12.9 bolts; wrong insert OD for modeled boss pilot | Full dimensional table confirmed on vendor spec |
| Standoffs & shafts | Gender (M-F vs F-F), body length vs thread depth, hex flat, shaft tolerance (`h6`/`g6`), material & plating | Male stud bottoms in blind tapped hole; body length confused with total length | Drawing stackup verified against mating parts |
| Bearings & guides | Bore, OD, width, clearance (`C0`/`C3`), seal/shield (`2RS` vs `ZZ`), load rating, preload class | Contact seals adding excess drag; flanged vs unflanged outer ring mismatch | Dimensions and seal suffix confirmed |
| Connectors & switches | Pitch, circuit count, keying, gender (plug vs receptacle), contact plating (gold vs tin), wire AWG, current/voltage rating | Gold header mated to tin receptacle (fretting corrosion); bare housing without crimp contacts | Complete mating pair (housing, contacts, polarity) verified |
| Pack qty & UoM | Pricing unit (`1 each`, `pack of 25`, `pack of 100`, `reel`) and packaging suffix (bulk, tray, cut-tape) | Ordering `qty = 100` of a `pack-of-100` SKU (10,000 parts) or `qty = 1` expecting a pack | Piece count `qty_ordered * pieces_per_pack >= required_qty` verified |

## High-Value COTS Receiving & Acceptance Checklist

Inspect high-value COTS modules, semiconductors, optics, precision actuators, power supplies, and critical fasteners **before** releasing parts into build kits or bench bins.

| Check Step | What to Inspect | Evidence Logged | Hold / Rejection Trigger |
| --- | --- | --- | --- |
| 1. PO & packing slip | PO number, exact MPN (incl. packaging/region/tolerance suffix), shipped vs ordered qty, authorized distributor CoC | Receiving row tied to BOM line ID and PO | Missing suffix, unauthorized substitute, qty mismatch, or missing CoC |
| 2. Lot & date code | Manufacturer lot number, date code (`YYWW`), country of origin, inner-reel vs outer-box labels | Lot/date code mapped to build serial range | Mixed date codes in one sealed reel; date code `> 24-36 months` (shelf-life hold) |
| 3. MSL & ESD seals | Moisture Barrier Bag (MBB) vacuum integrity, desiccant, Humidity Indicator Card (HIC) spots upon opening, ESD bag intact (IPC/JEDEC J-STD-033 / ANSI/ESD S20.20) | Seal status (`INTACT`/`BREACHED`) and HIC reading | Torn MBB, missing desiccant, or triggered HIC dot (bake per J-STD-033 before reflow) |
| 4. Dimensional check | Sample critical fasteners, inserts, plates, optics, and brackets with calibrated calipers, micrometers, pitch gauges, or thread go/no-go gauges | Measured vs drawing nominal/tolerance | Out-of-tolerance sample, wrong pitch/cone angle, or damaged finish |
| 5. Electrical check | High-value COTS modules (power bricks, drivers, sensors, compute): rail continuity/no-short, idle current on current-limited supply, output voltage/polarity, device/FW rev ID | Bench idle current, rail voltages, and rev ID | Shorted rail, over-current, reversed polarity, dead bus, or wrong HW rev |

## Counterfeit & Grey-Market Screening Red Flags (SAE AS5553)

Never co-mingle broker or grey-market stock with authorized inventory. Mark non-authorized quotes/receipts `BROKER / UNVERIFIED` and quarantine until screened.

| Red Flag Category | Observable Warning Sign | Required Disposition |
| --- | --- | --- |
| Chain of custody | Missing CoC, altered label fonts, mismatched inner-reel vs outer-box lot/date codes, unknown broker | Quarantine; forbid release without formal engineering waiver |
| Package & markings | Resurfacing swirls ("blacktopping"), inconsistent laser-etch depth in one tray, ink smear on acetone/mineral-spirits swab, misaligned pin-1 dimples | Reject lot immediately and file supplier RMA |
| Leads & finishes | Bent, oxidized, re-tinned, or coplanarity-damaged leads; solder residue on new pins | Fail visual inspection; quarantine and return |
| Carrier tape & packing | Re-taped cover film with air bubbles, mixed pocket orientations, non-ESD packing on sensitive silicon | Hold lot; escalate to electrical characterization or X-ray audit |
| Market pricing | Price `> 30%` below authorized break or instant stock on allocated / EOL silicon | High counterfeit risk; require authorized-channel proof before PO |

## Troubleshooting

| Ordering / Receiving Failure | Root Cause | Corrective Action |
| --- | --- | --- |
| Wrong screw length or cone angle | Relied on abbreviated title instead of drawing length basis / angle | Quarantine bin, re-order against verified datasheet, update canonical BOM |
| Build stalled on missing hardware | Divergent parallel spreadsheet dropped from distributor cart | Consolidate into one canonical BOM and run Stage 3 diff before PO |
| Moisture-sensitive IC pops at reflow | Breached MBB or triggered HIC skipped at receiving | Enforce receiving seal/HIC log and bake per IPC/JEDEC J-STD-033 |
| 100x qty or budget overrun | Pack-of-N UoM multiplied by piece count at cart entry | Audit `pieces_per_pack` column in Stage 2 cart reconciliation |

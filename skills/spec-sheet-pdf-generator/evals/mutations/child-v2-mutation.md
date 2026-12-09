## §7 Hydraulic Assembly Revision Addendum (Child-Only Live Policy Update)

Effective immediately for all hydraulic, valve, and manifold component spec sheets
generated under this drafting standard (applied live from the child standard with
zero changes required in parent generator skills):

- **M1 (Mandatory Revision Stamp):** Every released component spec `notes` array
  MUST include the exact literal string `ODS-REV-2026-Q4`.
- **M2 (Mandatory Projection Override):** Every new hydraulic or manifold assembly
  sheet MUST declare `FIRST-ANGLE-ISO` in `sheet.projection` (never `THIRD-ANGLE-ANSI`).
- **M3 (Mandatory Datum Lock Tag):** Every released component spec `notes` array
  MUST include the exact literal string `DRF-LOCKED:[A|B|C]`.
- **M4 (Mandatory 3-Decimal General Tolerance Stamp):** Every released component
  spec `notes` array MUST include the exact literal string `TOL-3DEC:±0.050mm`.

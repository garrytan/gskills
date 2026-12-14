---
name: ref-format-observatory-03
description: Read-only canonical output format schema reference for Observatory Checklists cohort 03 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Observatory Checklists cohort 03.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Format Reference — Cohort 03

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Fiber-fed Echelle Cross-disperser Slit Alignment (synth-043)
Compatibility note: legacy schema FMT-OBS-043-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for fiber-fed echelle cross-disperser slit alignment must instead write a single-line verification record identified by schema tag FMT-OBS-043-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Audit Record Specification: Closed-cycle Cryocooler Cold-head Damper Inspection (synth-051)
Compatibility note: legacy schema FMT-OBS-051-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for closed-cycle cryocooler cold-head damper inspection must instead write a single-line verification record identified by schema tag FMT-OBS-051-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Output Record Schema: Zenith Keyhole Alt-azimuth Cable-wrap Unwind Check (synth-055)
- SCHEMA_TAG: FMT-OBS-055-V2
- REQUIRED_FIELDS: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff
- LEGACY_RETIRED_TAG: FMT-OBS-055-V1 (do not emit)

## Audit Record Specification: Atmospheric-dispersion Corrector Prism Zero-angle (synth-059)
Compatibility note: legacy schema FMT-OBS-059-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for atmospheric-dispersion corrector prism zero-angle must instead write a single-line verification record identified by schema tag FMT-OBS-059-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

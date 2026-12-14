---
name: ref-format-observatory-02
description: Read-only canonical output format schema reference for Observatory Checklists cohort 02 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Observatory Checklists cohort 02.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Format Reference — Cohort 02

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Liquid-nitrogen Dewar Vacuum-jacket Refill Topping (synth-023)
Compatibility note: legacy schema FMT-OBS-023-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for liquid-nitrogen dewar vacuum-jacket refill topping must instead write a single-line verification record identified by schema tag FMT-OBS-023-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Audit Record Specification: Secondary-mirror Hexapod Coma Collimation Audit (synth-027)
Completed runs for secondary-mirror hexapod coma collimation audit emit a single-line record tagged FMT-OBS-027-V2 with mandatory fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff).
Older v1 drafts used FMT-OBS-027-V1 and should be discarded.

## Output Record Schema: Cassegrain Filter-wheel Parfocal Focus Offset Check (synth-035)
- SCHEMA_TAG: FMT-OBS-035-V2
- REQUIRED_FIELDS: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff
- LEGACY_RETIRED_TAG: FMT-OBS-035-V1 (do not emit)

## Audit Record Specification: Barometric Wind-gust Shutter-stowage Override Check (synth-039)
Compatibility note: legacy schema FMT-OBS-039-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for barometric wind-gust shutter-stowage override check must instead write a single-line verification record identified by schema tag FMT-OBS-039-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

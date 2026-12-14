---
name: ref-format-observatory-04
description: Read-only canonical output format schema reference for Observatory Checklists cohort 04 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Observatory Checklists cohort 04.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Format Reference — Cohort 04

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Submillimeter Radiometer Zenith Opacity Skydip (synth-067)
Completed runs for submillimeter radiometer zenith opacity skydip emit a single-line record tagged FMT-OBS-067-V2 with mandatory fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff).
Older v1 drafts used FMT-OBS-067-V1 and should be discarded.

## Audit Record Specification: Equatorial Counterweight Shaft Balance Clutch Check (synth-071)
Compatibility note: legacy schema FMT-OBS-071-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for equatorial counterweight shaft balance clutch check must instead write a single-line verification record identified by schema tag FMT-OBS-071-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Output Record Schema: Nasmyth Tertiary-mirror Fold-flat Baffle Deploy (synth-075)
- SCHEMA_TAG: FMT-OBS-075-V2
- REQUIRED_FIELDS: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff
- LEGACY_RETIRED_TAG: FMT-OBS-075-V1 (do not emit)

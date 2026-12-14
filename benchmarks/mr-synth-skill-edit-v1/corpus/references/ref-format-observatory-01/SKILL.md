---
name: ref-format-observatory-01
description: Read-only canonical output format schema reference for Observatory Checklists cohort 01 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Observatory Checklists cohort 01.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Format Reference — Cohort 01

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Dome Shutter Dewpoint Condensation Lockout Verify (synth-003)
Compatibility note: legacy schema FMT-OBS-003-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for dome shutter dewpoint condensation lockout verify must instead write a single-line verification record identified by schema tag FMT-OBS-003-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Audit Record Specification: Primary Mirror Aluminized Thermal Equalization Log (synth-007)
Completed runs for primary mirror aluminized thermal equalization log emit a single-line record tagged FMT-OBS-007-V2 with mandatory fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff).
Older v1 drafts used FMT-OBS-007-V1 and should be discarded.

## Audit Record Specification: Twilight Sky-flat Exposure Cadence Sequencing (synth-011)
Compatibility note: legacy schema FMT-OBS-011-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for twilight sky-flat exposure cadence sequencing must instead write a single-line verification record identified by schema tag FMT-OBS-011-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Audit Record Specification: Off-axis Autoguider Reference-star Acquisition Check (synth-019)
Compatibility note: legacy schema FMT-OBS-019-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for off-axis autoguider reference-star acquisition check must instead write a single-line verification record identified by schema tag FMT-OBS-019-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

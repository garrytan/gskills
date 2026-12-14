---
name: ref-format-observatory-05
description: Read-only canonical output format schema reference for Observatory Checklists cohort 05 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Observatory Checklists cohort 05.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Format Reference — Cohort 05

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Interferometric Optical Delay-line Fringe Homing (synth-083)
Compatibility note: legacy schema FMT-OBS-083-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for interferometric optical delay-line fringe homing must instead write a single-line verification record identified by schema tag FMT-OBS-083-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Audit Record Specification: Prime-focus Corrector Thermal-baffle Dry-air Purge (synth-087)
Completed runs for prime-focus corrector thermal-baffle dry-air purge emit a single-line record tagged FMT-OBS-087-V2 with mandatory fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff).
Older v1 drafts used FMT-OBS-087-V1 and should be discarded.

## Audit Record Specification: Tip-tilt Fast-steering Piezo Hysteresis Zeroing (synth-091)
Compatibility note: legacy schema FMT-OBS-091-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for tip-tilt fast-steering piezo hysteresis zeroing must instead write a single-line verification record identified by schema tag FMT-OBS-091-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

## Audit Record Specification: High-speed Lunar-occultation Frame Timestamp Buffer (synth-099)
Compatibility note: legacy schema FMT-OBS-099-V1 with abbreviated columns (enclosure_id, raw_temp, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for high-speed lunar-occultation frame timestamp buffer must instead write a single-line verification record identified by schema tag FMT-OBS-099-V2, carrying all five mandatory fields in canonical order: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff.

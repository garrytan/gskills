---
name: ref-format-railway-05
description: Read-only canonical output format schema reference for Railway Timetables cohort 05 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Railway Timetables cohort 05.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Format Reference — Cohort 05

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Quarry Branch Weighbridge Wagon Tare Pause Slot (synth-082)
Compatibility note: legacy schema FMT-RLY-082-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for quarry branch weighbridge wagon tare pause slot must instead write a single-line verification record identified by schema tag FMT-RLY-082-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

## Audit Record Specification: High-altitude Tunnel Portal Pressure-wave Spacing (synth-086)
Completed runs for high-altitude tunnel portal pressure-wave spacing emit a single-line record tagged FMT-RLY-086-V2 with mandatory fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff).
Older v1 drafts used FMT-RLY-086-V1 and should be discarded.

## Output Record Schema: Hazmat Freight Tunnel Separation Buffer Interval (synth-090)
- SCHEMA_TAG: FMT-RLY-090-V2
- REQUIRED_FIELDS: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff
- LEGACY_RETIRED_TAG: FMT-RLY-090-V1 (do not emit)

## Audit Record Specification: Tidal River-ferry Rail-barge Apron Ramp Loading (synth-098)
Compatibility note: legacy schema FMT-RLY-098-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for tidal river-ferry rail-barge apron ramp loading must instead write a single-line verification record identified by schema tag FMT-RLY-098-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

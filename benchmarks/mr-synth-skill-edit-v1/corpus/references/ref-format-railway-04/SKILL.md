---
name: ref-format-railway-04
description: Read-only canonical output format schema reference for Railway Timetables cohort 04 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Railway Timetables cohort 04.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Format Reference — Cohort 04

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Traction Substation Peak-load Breaker Shedding Slot (synth-066)
Completed runs for traction substation peak-load breaker shedding slot emit a single-line record tagged FMT-RLY-066-V2 with mandatory fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff).
Older v1 drafts used FMT-RLY-066-V1 and should be discarded.

## Output Record Schema: Wayside Hotbox Axle-detector Setout Siding Routing (synth-070)
- SCHEMA_TAG: FMT-RLY-070-V2
- REQUIRED_FIELDS: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff
- LEGACY_RETIRED_TAG: FMT-RLY-070-V1 (do not emit)

## Audit Record Specification: Wheel-lathe Workshop Flat-spot Consist Transfer (synth-074)
Compatibility note: legacy schema FMT-RLY-074-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for wheel-lathe workshop flat-spot consist transfer must instead write a single-line verification record identified by schema tag FMT-RLY-074-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

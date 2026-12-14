---
name: ref-format-railway-03
description: Read-only canonical output format schema reference for Railway Timetables cohort 03 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Railway Timetables cohort 03.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Format Reference — Cohort 03

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Overnight Sleeper-train Consist Coupling Maneuver (synth-042)
Compatibility note: legacy schema FMT-RLY-042-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for overnight sleeper-train consist coupling maneuver must instead write a single-line verification record identified by schema tag FMT-RLY-042-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

## Output Record Schema: Nighttime Track-possession Ballast Tamping Block (synth-050)
- SCHEMA_TAG: FMT-RLY-050-V2
- REQUIRED_FIELDS: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff
- LEGACY_RETIRED_TAG: FMT-RLY-050-V1 (do not emit)

## Audit Record Specification: Rotary Snowplow Alpine Clearance Convoy Slot (synth-054)
Compatibility note: legacy schema FMT-RLY-054-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for rotary snowplow alpine clearance convoy slot must instead write a single-line verification record identified by schema tag FMT-RLY-054-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

## Audit Record Specification: Bidirectional Crossover Junction Interlocking Route (synth-058)
Compatibility note: legacy schema FMT-RLY-058-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for bidirectional crossover junction interlocking route must instead write a single-line verification record identified by schema tag FMT-RLY-058-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

---
name: ref-format-railway-01
description: Read-only canonical output format schema reference for Railway Timetables cohort 01 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Railway Timetables cohort 01.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Format Reference — Cohort 01

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Single-track Token-block Siding Crossing Dispatch (synth-002)
Compatibility note: legacy schema FMT-RLY-002-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for single-track token-block siding crossing dispatch must instead write a single-line verification record identified by schema tag FMT-RLY-002-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

## Audit Record Specification: Nocturnal Heavy-freight Axle-load Viaduct Curfew (synth-006)
Completed runs for nocturnal heavy-freight axle-load viaduct curfew emit a single-line record tagged FMT-RLY-006-V2 with mandatory fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff).
Older v1 drafts used FMT-RLY-006-V1 and should be discarded.

## Output Record Schema: Mountain Rack-rail Steep-gradient Braking Headway (synth-010)
- SCHEMA_TAG: FMT-RLY-010-V2
- REQUIRED_FIELDS: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff
- LEGACY_RETIRED_TAG: FMT-RLY-010-V1 (do not emit)

## Audit Record Specification: Autumn Leaf-fall Railhead Adhesion Margin Padding (synth-018)
Compatibility note: legacy schema FMT-RLY-018-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for autumn leaf-fall railhead adhesion margin padding must instead write a single-line verification record identified by schema tag FMT-RLY-018-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

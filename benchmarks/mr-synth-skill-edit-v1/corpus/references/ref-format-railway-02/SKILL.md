---
name: ref-format-railway-02
description: Read-only canonical output format schema reference for Railway Timetables cohort 02 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Railway Timetables cohort 02.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Format Reference — Cohort 02

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Branch-line Swing-bridge Maritime Lift Window (synth-022)
Compatibility note: legacy schema FMT-RLY-022-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for branch-line swing-bridge maritime lift window must instead write a single-line verification record identified by schema tag FMT-RLY-022-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

## Audit Record Specification: Electrified Catenary Neutral-section Coasting Window (synth-026)
Completed runs for electrified catenary neutral-section coasting window emit a single-line record tagged FMT-RLY-026-V2 with mandatory fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff).
Older v1 drafts used FMT-RLY-026-V1 and should be discarded.

## Audit Record Specification: Heritage Steam Locomotive Water-column Refill Stop (synth-034)
Compatibility note: legacy schema FMT-RLY-034-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for heritage steam locomotive water-column refill stop must instead write a single-line verification record identified by schema tag FMT-RLY-034-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

## Audit Record Specification: Level-crossing Barrier Preemption Approach Cadence (synth-038)
Compatibility note: legacy schema FMT-RLY-038-V1 with abbreviated columns (corridor_id, raw_slot, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for level-crossing barrier preemption approach cadence must instead write a single-line verification record identified by schema tag FMT-RLY-038-V2, carrying all five mandatory fields in canonical order: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff.

---
name: ref-format-botanical-04
description: Read-only canonical output format schema reference for Botanical Operations cohort 04 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Botanical Operations cohort 04.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Format Reference — Cohort 04

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Output Record Schema: Meristem Tissue-culture Laminar-hood Subculturing (synth-065)
- SCHEMA_TAG: FMT-BOT-065-V2
- REQUIRED_FIELDS: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials
- LEGACY_RETIRED_TAG: FMT-BOT-065-V1 (do not emit)

## Audit Record Specification: Mangrove Brackish Estuary Salinity Titration (synth-069)
Compatibility note: legacy schema FMT-BOT-069-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for mangrove brackish estuary salinity titration must instead write a single-line verification record identified by schema tag FMT-BOT-069-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Quarantine Glasshouse Specimen Intake Screening (synth-073)
Compatibility note: legacy schema FMT-BOT-073-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for quarantine glasshouse specimen intake screening must instead write a single-line verification record identified by schema tag FMT-BOT-073-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

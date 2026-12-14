---
name: ref-format-botanical-05
description: Read-only canonical output format schema reference for Botanical Operations cohort 05 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Botanical Operations cohort 05.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Format Reference — Cohort 05

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Lichen Air-quality Bark-quadrat Transect Logging (synth-081)
Compatibility note: legacy schema FMT-BOT-081-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for lichen air-quality bark-quadrat transect logging must instead write a single-line verification record identified by schema tag FMT-BOT-081-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Output Record Schema: Palm Crown Frond Magnesium Chlorosis Assay (synth-085)
- SCHEMA_TAG: FMT-BOT-085-V2
- REQUIRED_FIELDS: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials
- LEGACY_RETIRED_TAG: FMT-BOT-085-V1 (do not emit)

## Audit Record Specification: Cactus Cochineal-scale Mechanical Brush Swabbing (synth-089)
Compatibility note: legacy schema FMT-BOT-089-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for cactus cochineal-scale mechanical brush swabbing must instead write a single-line verification record identified by schema tag FMT-BOT-089-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Seed-lot Germination Blotter Viability Counting (synth-097)
Compatibility note: legacy schema FMT-BOT-097-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for seed-lot germination blotter viability counting must instead write a single-line verification record identified by schema tag FMT-BOT-097-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

---
name: ref-format-botanical-02
description: Read-only canonical output format schema reference for Botanical Operations cohort 02 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Botanical Operations cohort 02.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Format Reference — Cohort 02

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Epiphyte Foliar Mist Chelate Nutrient Balance (synth-021)
Compatibility note: legacy schema FMT-BOT-021-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for epiphyte foliar mist chelate nutrient balance must instead write a single-line verification record identified by schema tag FMT-BOT-021-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Output Record Schema: Conservatory Whitefly Predatory Beetle Release (synth-025)
- SCHEMA_TAG: FMT-BOT-025-V2
- REQUIRED_FIELDS: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials
- LEGACY_RETIRED_TAG: FMT-BOT-025-V1 (do not emit)

## Audit Record Specification: Grafting Scion Cold-storage Paraffin Waxing (synth-033)
Compatibility note: legacy schema FMT-BOT-033-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for grafting scion cold-storage paraffin waxing must instead write a single-line verification record identified by schema tag FMT-BOT-033-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Bonsai Fine-root Mineral Akadama Repotting (synth-037)
Compatibility note: legacy schema FMT-BOT-037-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for bonsai fine-root mineral akadama repotting must instead write a single-line verification record identified by schema tag FMT-BOT-037-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

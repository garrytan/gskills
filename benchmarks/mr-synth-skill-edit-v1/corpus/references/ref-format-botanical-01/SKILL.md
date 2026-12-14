---
name: ref-format-botanical-01
description: Read-only canonical output format schema reference for Botanical Operations cohort 01 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Botanical Operations cohort 01.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Format Reference — Cohort 01

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Alpine Bryophyte Misting Valve Calibration (synth-001)
Compatibility note: legacy schema FMT-BOT-001-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for alpine bryophyte misting valve calibration must instead write a single-line verification record identified by schema tag FMT-BOT-001-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Output Record Schema: Seed Vault Cold-stratification Vernalization (synth-005)
- SCHEMA_TAG: FMT-BOT-005-V2
- REQUIRED_FIELDS: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials
- LEGACY_RETIRED_TAG: FMT-BOT-005-V1 (do not emit)

## Audit Record Specification: Herbarium Voucher Pressing And Archival Mounting (synth-009)
Compatibility note: legacy schema FMT-BOT-009-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for herbarium voucher pressing and archival mounting must instead write a single-line verification record identified by schema tag FMT-BOT-009-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Glasshouse Thermal Shade-curtain Retraction (synth-017)
Compatibility note: legacy schema FMT-BOT-017-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for glasshouse thermal shade-curtain retraction must instead write a single-line verification record identified by schema tag FMT-BOT-017-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

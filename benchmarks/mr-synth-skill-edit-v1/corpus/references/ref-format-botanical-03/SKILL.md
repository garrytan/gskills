---
name: ref-format-botanical-03
description: Read-only canonical output format schema reference for Botanical Operations cohort 03 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Botanical Operations cohort 03.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Format Reference — Cohort 03

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Carnivorous Pitcher Rainwater Conductivity Audit (synth-041)
Compatibility note: legacy schema FMT-BOT-041-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for carnivorous pitcher rainwater conductivity audit must instead write a single-line verification record identified by schema tag FMT-BOT-041-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Woodland Understory Mycorrhizal Root Inoculation (synth-049)
Compatibility note: legacy schema FMT-BOT-049-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for woodland understory mycorrhizal root inoculation must instead write a single-line verification record identified by schema tag FMT-BOT-049-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Bamboo Rhizome Steel-barrier Perimeter Trenching (synth-053)
Compatibility note: legacy schema FMT-BOT-053-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for bamboo rhizome steel-barrier perimeter trenching must instead write a single-line verification record identified by schema tag FMT-BOT-053-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

## Audit Record Specification: Moss Terrarium Condensation Vent Louver Balancing (synth-057)
Compatibility note: legacy schema FMT-BOT-057-V1 with abbreviated columns (zone_id, raw_reading, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for moss terrarium condensation vent louver balancing must instead write a single-line verification record identified by schema tag FMT-BOT-057-V2, carrying all five mandatory fields in canonical order: zone_id, moisture_delta, active_code, cycle_directive, verifier_initials.

---
name: ref-format-library-03
description: Read-only canonical output format schema reference for Library Cataloging cohort 03 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Library Cataloging cohort 03.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Format Reference — Cohort 03

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Doctoral Thesis Microfiche Header Optical Verify (synth-044)
Compatibility note: legacy schema FMT-LIB-044-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for doctoral thesis microfiche header optical verify must instead write a single-line verification record identified by schema tag FMT-LIB-044-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Audit Record Specification: Subject-heading Faceted Thesaurus Geographic Split (synth-052)
Compatibility note: legacy schema FMT-LIB-052-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for subject-heading faceted thesaurus geographic split must instead write a single-line verification record identified by schema tag FMT-LIB-052-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Audit Record Specification: Bound-with Pamphlet-tract Analytic Marc Entry (synth-056)
Compatibility note: legacy schema FMT-LIB-056-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for bound-with pamphlet-tract analytic marc entry must instead write a single-line verification record identified by schema tag FMT-LIB-056-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Output Record Schema: Glass-plate Negative Four-flap Archival Housing (synth-060)
- SCHEMA_TAG: FMT-LIB-060-V2
- REQUIRED_FIELDS: collection_id, batch_limit, active_code, catalog_directive, curator_signoff
- LEGACY_RETIRED_TAG: FMT-LIB-060-V1 (do not emit)

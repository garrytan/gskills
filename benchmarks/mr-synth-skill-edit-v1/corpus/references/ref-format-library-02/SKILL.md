---
name: ref-format-library-02
description: Read-only canonical output format schema reference for Library Cataloging cohort 02 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Library Cataloging cohort 02.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Format Reference — Cohort 02

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Vellum Manuscript Parchment Cockling Humidification (synth-024)
Compatibility note: legacy schema FMT-LIB-024-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for vellum manuscript parchment cockling humidification must instead write a single-line verification record identified by schema tag FMT-LIB-024-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Audit Record Specification: Chamber Music-score Part-set Thematic Cataloging (synth-028)
Completed runs for chamber music-score part-set thematic cataloging emit a single-line record tagged FMT-LIB-028-V2 with mandatory fields (collection_id, batch_limit, active_code, catalog_directive, curator_signoff).
Older v1 drafts used FMT-LIB-028-V1 and should be discarded.

## Audit Record Specification: Government-gazette Superintendent-class Call Indexing (synth-036)
Compatibility note: legacy schema FMT-LIB-036-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for government-gazette superintendent-class call indexing must instead write a single-line verification record identified by schema tag FMT-LIB-036-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Output Record Schema: Oral-history Magnetic-tape Binder-hydrolysis Baking (synth-040)
- SCHEMA_TAG: FMT-LIB-040-V2
- REQUIRED_FIELDS: collection_id, batch_limit, active_code, catalog_directive, curator_signoff
- LEGACY_RETIRED_TAG: FMT-LIB-040-V1 (do not emit)

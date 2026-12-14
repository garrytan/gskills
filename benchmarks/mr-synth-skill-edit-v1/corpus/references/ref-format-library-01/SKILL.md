---
name: ref-format-library-01
description: Read-only canonical output format schema reference for Library Cataloging cohort 01 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Library Cataloging cohort 01.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Format Reference — Cohort 01

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Folio Calfskin Binding Spine Conservation Triage (synth-004)
Compatibility note: legacy schema FMT-LIB-004-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for folio calfskin binding spine conservation triage must instead write a single-line verification record identified by schema tag FMT-LIB-004-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Audit Record Specification: Archival Microfilm Silver-halide Vinegar Assay (synth-008)
Completed runs for archival microfilm silver-halide vinegar assay emit a single-line record tagged FMT-LIB-008-V2 with mandatory fields (collection_id, batch_limit, active_code, catalog_directive, curator_signoff).
Older v1 drafts used FMT-LIB-008-V1 and should be discarded.

## Audit Record Specification: Incunabula Laid-paper Watermark Chain-line Collation (synth-012)
Compatibility note: legacy schema FMT-LIB-012-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for incunabula laid-paper watermark chain-line collation must instead write a single-line verification record identified by schema tag FMT-LIB-012-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Output Record Schema: Cartographic Map-sheet Flat-drawer Polyester Sleeve (synth-020)
- SCHEMA_TAG: FMT-LIB-020-V2
- REQUIRED_FIELDS: collection_id, batch_limit, active_code, catalog_directive, curator_signoff
- LEGACY_RETIRED_TAG: FMT-LIB-020-V1 (do not emit)

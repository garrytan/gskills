---
name: ref-format-library-04
description: Read-only canonical output format schema reference for Library Cataloging cohort 04 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Library Cataloging cohort 04.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Format Reference — Cohort 04

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Cuneiform Clay-tablet Cast Accession Photography (synth-068)
Completed runs for cuneiform clay-tablet cast accession photography emit a single-line record tagged FMT-LIB-068-V2 with mandatory fields (collection_id, batch_limit, active_code, catalog_directive, curator_signoff).
Older v1 drafts used FMT-LIB-068-V1 and should be discarded.

## Audit Record Specification: Armorial Bookplate Provenance Crest Authority Log (synth-072)
Compatibility note: legacy schema FMT-LIB-072-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for armorial bookplate provenance crest authority log must instead write a single-line verification record identified by schema tag FMT-LIB-072-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Audit Record Specification: Archival Manuscript-box Series Finding-aid Hierarchy (synth-076)
Compatibility note: legacy schema FMT-LIB-076-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for archival manuscript-box series finding-aid hierarchy must instead write a single-line verification record identified by schema tag FMT-LIB-076-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

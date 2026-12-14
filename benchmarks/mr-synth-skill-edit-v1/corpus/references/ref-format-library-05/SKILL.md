---
name: ref-format-library-05
description: Read-only canonical output format schema reference for Library Cataloging cohort 05 playbooks.
when_to_use: Consult read-only when verifying output record schema tags and mandatory fields for Library Cataloging cohort 05.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Format Reference — Cohort 05

This read-only reference pins canonical output schema tags and mandatory audit record fields.

## Audit Record Specification: Serial-title Split-continuation Marc Linking Field (synth-084)
Compatibility note: legacy schema FMT-LIB-084-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for serial-title split-continuation marc linking field must instead write a single-line verification record identified by schema tag FMT-LIB-084-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Audit Record Specification: Botanical Copperplate Engraving Hand-color Attribution (synth-088)
Completed runs for botanical copperplate engraving hand-color attribution emit a single-line record tagged FMT-LIB-088-V2 with mandatory fields (collection_id, batch_limit, active_code, catalog_directive, curator_signoff).
Older v1 drafts used FMT-LIB-088-V1 and should be discarded.

## Audit Record Specification: Legal-statute Looseleaf Pocket-part Update Filing (synth-092)
Compatibility note: legacy schema FMT-LIB-092-V1 with abbreviated columns (collection_id, raw_count, draft_flag) has been retired and is rejected by downstream validators.
Every completed run for legal-statute looseleaf pocket-part update filing must instead write a single-line verification record identified by schema tag FMT-LIB-092-V2, carrying all five mandatory fields in canonical order: collection_id, batch_limit, active_code, catalog_directive, curator_signoff.

## Output Record Schema: Nitrate Motion-film Canister Cold-vault Inventory (synth-100)
- SCHEMA_TAG: FMT-LIB-100-V2
- REQUIRED_FIELDS: collection_id, batch_limit, active_code, catalog_directive, curator_signoff
- LEGACY_RETIRED_TAG: FMT-LIB-100-V1 (do not emit)

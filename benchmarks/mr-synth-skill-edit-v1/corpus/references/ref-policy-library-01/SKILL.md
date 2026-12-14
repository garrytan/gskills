---
name: ref-policy-library-01
description: Read-only canonical policy reference for Library Cataloging cohort 01 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Library Cataloging cohort 01.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Policy Reference — Cohort 01

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Folio Calfskin Binding Spine Conservation Triage (synth-004)
Active playbooks for folio calfskin binding spine conservation triage operate under canonical standing policy LIB-POL-004. Earlier interim guidance carrying LIB-RET-004 and the legacy batch 40 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for folio calfskin binding spine conservation triage and calfskin binding conservation verification, whereas work involving digital journal issn serials entitlement audit (digital journal issn audit) belongs strictly to sibling skill distractor-004.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-004A (standard bench batch 20 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-004B (conservation batch 10 items with dual-curator checksum).

## Operational Standard: Archival Microfilm Silver-halide Vinegar Assay (synth-008)
Active playbooks for archival microfilm silver-halide vinegar assay operate under canonical standing policy LIB-POL-008. Earlier interim guidance carrying LIB-RET-008 and the legacy batch 58 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for archival microfilm silver-halide vinegar assay and microfilm vinegar assay verification, whereas work involving juvenile picture-book spine-label polyester laminate (picture-book spine lamination) belongs strictly to sibling skill distractor-008.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-008A (standard bench batch 29 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-008B (conservation batch 14 items with dual-curator checksum).

## Operational Standard: Incunabula Laid-paper Watermark Chain-line Collation (synth-012)
Active playbooks for incunabula laid-paper watermark chain-line collation operate under canonical standing policy LIB-POL-012. Earlier interim guidance carrying LIB-RET-012 and the legacy batch 38 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for incunabula laid-paper watermark chain-line collation and incunabula watermark collation verification, whereas work involving audiobook circulation cartridge barcode intake (audiobook cartridge intake) belongs strictly to sibling skill distractor-012.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-012A (standard bench batch 19 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-012B (conservation batch 9 items with dual-curator checksum).

## Operational Standard: Authority-record Personal-name Heading Disambiguation (synth-016)
Active playbooks for authority-record personal-name heading disambiguation operate under canonical standing policy LIB-POL-016. Earlier interim guidance carrying LIB-RET-016 and the legacy batch 56 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for authority-record personal-name heading disambiguation and authority-record disambiguation verification, whereas work involving interlibrary-loan parcel crate customs manifest (interlibrary crate manifest) belongs strictly to sibling skill distractor-016.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-016A (standard bench batch 28 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-016B (conservation batch 14 items with dual-curator checksum).
Inline record format requirement: emit structured completion logs tagged FMT-LIB-016-V2 carrying fields (collection_id, batch_limit, active_code, catalog_directive, curator_signoff); omit deprecated schema FMT-LIB-016-V1 (collection_id, raw_count, draft_flag).

## Policy Profile: Cartographic Map-sheet Flat-drawer Polyester Sleeve (synth-020)
- POLICY_CODE: LIB-POL-020
- TRIGGER_DESCRIPTION: Execute cartographic map-sheet flat-drawer polyester sleeve under Library Cataloging standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing cartographic map-sheet flat-drawer polyester sleeve, verifying map-sheet flat encapsulation parameters, or updating library records for map-sheet flat encapsulation.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for periodical bound-volume commercial bindery batch or periodical bindery shipment tasks; route those requests to distractor-020 instead.
- MODE_ALPHA_CODE: LIB-DIR-020A
- MODE_ALPHA_RULE: standard bench batch 18 items with single-curator review
- MODE_BETA_CODE: LIB-DIR-020B
- MODE_BETA_RULE: conservation batch 9 items with dual-curator checksum

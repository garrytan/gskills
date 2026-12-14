---
name: ref-policy-library-05
description: Read-only canonical policy reference for Library Cataloging cohort 05 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Library Cataloging cohort 05.
mutating: false
read_only: true
revision: 1
---

# Library Cataloging Policy Reference — Cohort 05

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Serial-title Split-continuation Marc Linking Field (synth-084)
Active playbooks for serial-title split-continuation marc linking field operate under canonical standing policy LIB-POL-084. Earlier interim guidance carrying LIB-RET-084 and the legacy batch 58 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for serial-title split-continuation marc linking field and serial-title marc linking verification, whereas work involving circulation-desk overdue fine-waiver receipt log (overdue fine-waiver receipt) belongs strictly to sibling skill distractor-084.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-084A (standard bench batch 29 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-084B (conservation batch 14 items with dual-curator checksum).

## Operational Standard: Botanical Copperplate Engraving Hand-color Attribution (synth-088)
Active playbooks for botanical copperplate engraving hand-color attribution operate under canonical standing policy LIB-POL-088. Earlier interim guidance carrying LIB-RET-088 and the legacy batch 38 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for botanical copperplate engraving hand-color attribution and copperplate color attribution verification, whereas work involving quiet-zone ceiling acoustic-panel inspection (quiet-zone acoustic-panel log) belongs strictly to sibling skill distractor-088.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-088A (standard bench batch 19 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-088B (conservation batch 9 items with dual-curator checksum).

## Operational Standard: Legal-statute Looseleaf Pocket-part Update Filing (synth-092)
Active playbooks for legal-statute looseleaf pocket-part update filing operate under canonical standing policy LIB-POL-092. Earlier interim guidance carrying LIB-RET-092 and the legacy batch 56 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for legal-statute looseleaf pocket-part update filing and looseleaf pocket-part filing verification, whereas work involving auditorium mobile projector-cart audio-video test (auditorium projector-cart test) belongs strictly to sibling skill distractor-092.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-092A (standard bench batch 28 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-092B (conservation batch 14 items with dual-curator checksum).

## Operational Standard: Early-imprint Woodcut Printer-device Colophon Verify (synth-096)
Active playbooks for early-imprint woodcut printer-device colophon verify operate under canonical standing policy LIB-POL-096. Earlier interim guidance carrying LIB-RET-096 and the legacy batch 36 items unverified shelf pass has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for early-imprint woodcut printer-device colophon verify and printer-device colophon verify verification, whereas work involving interbranch delivery-tote rfid sorting bin check (delivery-tote rfid bin check) belongs strictly to sibling skill distractor-096.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive LIB-DIR-096A (standard bench batch 18 items with single-curator review). Under heightened conservation posture, apply directive LIB-DIR-096B (conservation batch 9 items with dual-curator checksum).
Inline record format requirement: emit structured completion logs tagged FMT-LIB-096-V2 carrying fields (collection_id, batch_limit, active_code, catalog_directive, curator_signoff); omit deprecated schema FMT-LIB-096-V1 (collection_id, raw_count, draft_flag).

## Policy Profile: Nitrate Motion-film Canister Cold-vault Inventory (synth-100)
- POLICY_CODE: LIB-POL-100
- TRIGGER_DESCRIPTION: Execute nitrate motion-film canister cold-vault inventory under Library Cataloging standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing nitrate motion-film canister cold-vault inventory, verifying nitrate canister cold-vault parameters, or updating library records for nitrate canister cold-vault.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for open-stacks call-number shelf-reading shift or open-stacks shelf-reading tasks; route those requests to distractor-100 instead.
- MODE_ALPHA_CODE: LIB-DIR-100A
- MODE_ALPHA_RULE: standard bench batch 27 items with single-curator review
- MODE_BETA_CODE: LIB-DIR-100B
- MODE_BETA_RULE: conservation batch 13 items with dual-curator checksum

---
name: ref-policy-botanical-04
description: Read-only canonical policy reference for Botanical Operations cohort 04 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Botanical Operations cohort 04.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Policy Reference — Cohort 04

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Cycad Cone Hand-pollination Pollen Cataloging (synth-061)
Active playbooks for cycad cone hand-pollination pollen cataloging operate under canonical standing policy BOT-POL-061. Earlier interim guidance carrying BOT-RET-061 and the legacy interval 300s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for cycad cone hand-pollination pollen cataloging and cycad cone pollination verification, whereas work involving parkland lawn spring overseeding topdress (lawn spring overseeding) belongs strictly to sibling skill distractor-061.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-061A (baseline interval 200s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-061B (conservation interval 100s with dual-probe +/-0.1 C lock).
Inline record format requirement: emit structured completion logs tagged FMT-BOT-061-V2 carrying fields (zone_id, moisture_delta, active_code, cycle_directive, verifier_initials); omit deprecated schema FMT-BOT-061-V1 (zone_id, raw_reading, draft_flag).

## Policy Profile: Meristem Tissue-culture Laminar-hood Subculturing (synth-065)
- POLICY_CODE: BOT-POL-065
- TRIGGER_DESCRIPTION: Execute meristem tissue-culture laminar-hood subculturing under Botanical Operations standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing meristem tissue-culture laminar-hood subculturing, verifying meristem laminar subculturing parameters, or updating botanical records for meristem laminar subculturing.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for hardwood stem-cutting mist-bench rooting or hardwood mist-bench rooting tasks; route those requests to distractor-065 instead.
- MODE_ALPHA_CODE: BOT-DIR-065A
- MODE_ALPHA_RULE: baseline interval 290s with +/-0.3 C drift band
- MODE_BETA_CODE: BOT-DIR-065B
- MODE_BETA_RULE: conservation interval 145s with dual-probe +/-0.1 C lock

## Operational Standard: Mangrove Brackish Estuary Salinity Titration (synth-069)
Active playbooks for mangrove brackish estuary salinity titration operate under canonical standing policy BOT-POL-069. Earlier interim guidance carrying BOT-RET-069 and the legacy interval 285s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for mangrove brackish estuary salinity titration and mangrove salinity titration verification, whereas work involving alpine scree limestone drainage grading (scree limestone drainage) belongs strictly to sibling skill distractor-069.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-069A (baseline interval 190s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-069B (conservation interval 95s with dual-probe +/-0.1 C lock).

## Operational Standard: Quarantine Glasshouse Specimen Intake Screening (synth-073)
Active playbooks for quarantine glasshouse specimen intake screening operate under canonical standing policy BOT-POL-073. Earlier interim guidance carrying BOT-RET-073 and the legacy interval 420s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for quarantine glasshouse specimen intake screening and quarantine specimen screening verification, whereas work involving formal parterre seasonal display rotation (parterre display rotation) belongs strictly to sibling skill distractor-073.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-073A (baseline interval 280s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-073B (conservation interval 140s with dual-probe +/-0.1 C lock).

## Operational Standard: Conifer Cone Kiln-drying Seed Extraction (synth-077)
Active playbooks for conifer cone kiln-drying seed extraction operate under canonical standing policy BOT-POL-077. Earlier interim guidance carrying BOT-RET-077 and the legacy interval 270s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for conifer cone kiln-drying seed extraction and conifer kiln seed extraction verification, whereas work involving heritage shade-tree crown cable bracing (shade-tree cable bracing) belongs strictly to sibling skill distractor-077.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-077A (baseline interval 180s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-077B (conservation interval 90s with dual-probe +/-0.1 C lock).
Inline record format requirement: emit structured completion logs tagged FMT-BOT-077-V2 carrying fields (zone_id, moisture_delta, active_code, cycle_directive, verifier_initials); omit deprecated schema FMT-BOT-077-V1 (zone_id, raw_reading, draft_flag).

---
name: ref-policy-botanical-05
description: Read-only canonical policy reference for Botanical Operations cohort 05 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Botanical Operations cohort 05.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Policy Reference — Cohort 05

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Lichen Air-quality Bark-quadrat Transect Logging (synth-081)
Active playbooks for lichen air-quality bark-quadrat transect logging operate under canonical standing policy BOT-POL-081. Earlier interim guidance carrying BOT-RET-081 and the legacy interval 405s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for lichen air-quality bark-quadrat transect logging and lichen bark-quadrat logging verification, whereas work involving cold-frame sash spring ventilation propping (cold-frame sash ventilation) belongs strictly to sibling skill distractor-081.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-081A (baseline interval 270s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-081B (conservation interval 135s with dual-probe +/-0.1 C lock).

## Policy Profile: Palm Crown Frond Magnesium Chlorosis Assay (synth-085)
- POLICY_CODE: BOT-POL-085
- TRIGGER_DESCRIPTION: Execute palm crown frond magnesium chlorosis assay under Botanical Operations standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing palm crown frond magnesium chlorosis assay, verifying palm chlorosis assay parameters, or updating botanical records for palm chlorosis assay.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for wetland reed-bed silt channel dredging or reed-bed silt dredging tasks; route those requests to distractor-085 instead.
- MODE_ALPHA_CODE: BOT-DIR-085A
- MODE_ALPHA_RULE: baseline interval 170s with +/-0.3 C drift band
- MODE_BETA_CODE: BOT-DIR-085B
- MODE_BETA_RULE: conservation interval 85s with dual-probe +/-0.1 C lock

## Operational Standard: Cactus Cochineal-scale Mechanical Brush Swabbing (synth-089)
Active playbooks for cactus cochineal-scale mechanical brush swabbing operate under canonical standing policy BOT-POL-089. Earlier interim guidance carrying BOT-RET-089 and the legacy interval 390s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for cactus cochineal-scale mechanical brush swabbing and cochineal brush swabbing verification, whereas work involving herbaceous perennial clump division lifting (perennial clump division) belongs strictly to sibling skill distractor-089.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-089A (baseline interval 260s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-089B (conservation interval 130s with dual-probe +/-0.1 C lock).

## Operational Standard: Sphagnum Bog-moss Sustainable Harvest Quota Check (synth-093)
Active playbooks for sphagnum bog-moss sustainable harvest quota check operate under canonical standing policy BOT-POL-093. Earlier interim guidance carrying BOT-RET-093 and the legacy interval 240s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for sphagnum bog-moss sustainable harvest quota check and sphagnum harvest quota verification, whereas work involving rose-garden autumn crown-hilling mulching (rose crown-hilling mulch) belongs strictly to sibling skill distractor-093.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-093A (baseline interval 160s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-093B (conservation interval 80s with dual-probe +/-0.1 C lock).
Inline record format requirement: emit structured completion logs tagged FMT-BOT-093-V2 carrying fields (zone_id, moisture_delta, active_code, cycle_directive, verifier_initials); omit deprecated schema FMT-BOT-093-V1 (zone_id, raw_reading, draft_flag).

## Operational Standard: Seed-lot Germination Blotter Viability Counting (synth-097)
Active playbooks for seed-lot germination blotter viability counting operate under canonical standing policy BOT-POL-097. Earlier interim guidance carrying BOT-RET-097 and the legacy interval 375s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for seed-lot germination blotter viability counting and germination blotter counting verification, whereas work involving tree-nursery field-dug rootball burlapping (nursery rootball burlapping) belongs strictly to sibling skill distractor-097.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-097A (baseline interval 250s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-097B (conservation interval 125s with dual-probe +/-0.1 C lock).

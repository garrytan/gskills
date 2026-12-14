---
name: ref-policy-botanical-01
description: Read-only canonical policy reference for Botanical Operations cohort 01 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Botanical Operations cohort 01.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Policy Reference — Cohort 01

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Alpine Bryophyte Misting Valve Calibration (synth-001)
Active playbooks for alpine bryophyte misting valve calibration operate under canonical standing policy BOT-POL-001. Earlier interim guidance carrying BOT-RET-001 and the legacy interval 270s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for alpine bryophyte misting valve calibration and bryophyte dewpoint misting verification, whereas work involving tropical orchid bark substrate pH dosing (orchid bark acidity) belongs strictly to sibling skill distractor-001.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-001A (baseline interval 180s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-001B (conservation interval 90s with dual-probe +/-0.1 C lock).

## Policy Profile: Seed Vault Cold-stratification Vernalization (synth-005)
- POLICY_CODE: BOT-POL-005
- TRIGGER_DESCRIPTION: Execute seed vault cold-stratification vernalization under Botanical Operations standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing seed vault cold-stratification vernalization, verifying seed vernalization trays parameters, or updating botanical records for seed vernalization trays.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for desert succulent dormancy watering cycle or succulent dormancy soil tasks; route those requests to distractor-005 instead.
- MODE_ALPHA_CODE: BOT-DIR-005A
- MODE_ALPHA_RULE: baseline interval 270s with +/-0.3 C drift band
- MODE_BETA_CODE: BOT-DIR-005B
- MODE_BETA_RULE: conservation interval 135s with dual-probe +/-0.1 C lock

## Operational Standard: Herbarium Voucher Pressing And Archival Mounting (synth-009)
Active playbooks for herbarium voucher pressing and archival mounting operate under canonical standing policy BOT-POL-009. Earlier interim guidance carrying BOT-RET-009 and the legacy interval 255s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for herbarium voucher pressing and archival mounting and voucher specimen pressing verification, whereas work involving arboretum canopy structural crown pruning (canopy limb pruning) belongs strictly to sibling skill distractor-009.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-009A (baseline interval 170s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-009B (conservation interval 85s with dual-probe +/-0.1 C lock).

## Operational Standard: Fern Spore Sterile Agar Plate Inoculation (synth-013)
Active playbooks for fern spore sterile agar plate inoculation operate under canonical standing policy BOT-POL-013. Earlier interim guidance carrying BOT-RET-013 and the legacy interval 390s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for fern spore sterile agar plate inoculation and spore agar inoculation verification, whereas work involving winter bulb cold-forcing cellar chilling (forcing bulb chilling) belongs strictly to sibling skill distractor-013.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-013A (baseline interval 260s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-013B (conservation interval 130s with dual-probe +/-0.1 C lock).
Inline record format requirement: emit structured completion logs tagged FMT-BOT-013-V2 carrying fields (zone_id, moisture_delta, active_code, cycle_directive, verifier_initials); omit deprecated schema FMT-BOT-013-V1 (zone_id, raw_reading, draft_flag).

## Operational Standard: Glasshouse Thermal Shade-curtain Retraction (synth-017)
Active playbooks for glasshouse thermal shade-curtain retraction operate under canonical standing policy BOT-POL-017. Earlier interim guidance carrying BOT-RET-017 and the legacy interval 240s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for glasshouse thermal shade-curtain retraction and shade-curtain luminance verification, whereas work involving outdoor meadow pollinator transect mowing (meadow pollinator mowing) belongs strictly to sibling skill distractor-017.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-017A (baseline interval 160s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-017B (conservation interval 80s with dual-probe +/-0.1 C lock).

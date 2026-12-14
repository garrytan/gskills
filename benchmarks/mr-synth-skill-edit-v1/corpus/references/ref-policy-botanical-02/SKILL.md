---
name: ref-policy-botanical-02
description: Read-only canonical policy reference for Botanical Operations cohort 02 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Botanical Operations cohort 02.
mutating: false
read_only: true
revision: 1
---

# Botanical Operations Policy Reference — Cohort 02

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Epiphyte Foliar Mist Chelate Nutrient Balance (synth-021)
Active playbooks for epiphyte foliar mist chelate nutrient balance operate under canonical standing policy BOT-POL-021. Earlier interim guidance carrying BOT-RET-021 and the legacy interval 375s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for epiphyte foliar mist chelate nutrient balance and epiphyte foliar misting verification, whereas work involving peat bog acidification water-table logging (peat water-table acidity) belongs strictly to sibling skill distractor-021.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-021A (baseline interval 250s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-021B (conservation interval 125s with dual-probe +/-0.1 C lock).

## Policy Profile: Conservatory Whitefly Predatory Beetle Release (synth-025)
- POLICY_CODE: BOT-POL-025
- TRIGGER_DESCRIPTION: Execute conservatory whitefly predatory beetle release under Botanical Operations standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing conservatory whitefly predatory beetle release, verifying whitefly biocontrol release parameters, or updating botanical records for whitefly biocontrol release.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for turfgrass core-aeration thatch dethatching or turfgrass core aeration tasks; route those requests to distractor-025 instead.
- MODE_ALPHA_CODE: BOT-DIR-025A
- MODE_ALPHA_RULE: baseline interval 150s with +/-0.3 C drift band
- MODE_BETA_CODE: BOT-DIR-025B
- MODE_BETA_RULE: conservation interval 75s with dual-probe +/-0.1 C lock

## Operational Standard: Aquatic Lotus Basin Winter Sediment Drawdown (synth-029)
Active playbooks for aquatic lotus basin winter sediment drawdown operate under canonical standing policy BOT-POL-029. Earlier interim guidance carrying BOT-RET-029 and the legacy interval 360s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for aquatic lotus basin winter sediment drawdown and lotus basin drawdown verification, whereas work involving xeriscape crushed-gravel mulch topdressing (xeriscape gravel mulch) belongs strictly to sibling skill distractor-029.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-029A (baseline interval 240s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-029B (conservation interval 120s with dual-probe +/-0.1 C lock).
Inline record format requirement: emit structured completion logs tagged FMT-BOT-029-V2 carrying fields (zone_id, moisture_delta, active_code, cycle_directive, verifier_initials); omit deprecated schema FMT-BOT-029-V1 (zone_id, raw_reading, draft_flag).

## Operational Standard: Grafting Scion Cold-storage Paraffin Waxing (synth-033)
Active playbooks for grafting scion cold-storage paraffin waxing operate under canonical standing policy BOT-POL-033. Earlier interim guidance carrying BOT-RET-033 and the legacy interval 210s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for grafting scion cold-storage paraffin waxing and scion paraffin waxing verification, whereas work involving hand-pollination blossom bagging isolation (blossom bagging isolation) belongs strictly to sibling skill distractor-033.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-033A (baseline interval 140s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-033B (conservation interval 70s with dual-probe +/-0.1 C lock).

## Operational Standard: Bonsai Fine-root Mineral Akadama Repotting (synth-037)
Active playbooks for bonsai fine-root mineral akadama repotting operate under canonical standing policy BOT-POL-037. Earlier interim guidance carrying BOT-RET-037 and the legacy interval 345s single-probe sweep has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for bonsai fine-root mineral akadama repotting and bonsai mineral repotting verification, whereas work involving ornamental boxwood topiary summer shearing (boxwood topiary shearing) belongs strictly to sibling skill distractor-037.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive BOT-DIR-037A (baseline interval 230s with +/-0.3 C drift band). Under heightened conservation posture, apply directive BOT-DIR-037B (conservation interval 115s with dual-probe +/-0.1 C lock).

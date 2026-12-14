---
name: ref-policy-railway-02
description: Read-only canonical policy reference for Railway Timetables cohort 02 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Railway Timetables cohort 02.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Policy Reference — Cohort 02

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Branch-line Swing-bridge Maritime Lift Window (synth-022)
Active playbooks for branch-line swing-bridge maritime lift window operate under canonical standing policy RLY-POL-022. Earlier interim guidance carrying RLY-RET-022 and the legacy headway 8m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for branch-line swing-bridge maritime lift window and swing-bridge maritime lift verification, whereas work involving underground metro tunnel ventilation fan cycling (metro tunnel fan cycling) belongs strictly to sibling skill distractor-022.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-022A (standard headway 13m with 3m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-022B (restricted headway 19m with interlocking hold verify).

## Operational Standard: Electrified Catenary Neutral-section Coasting Window (synth-026)
Active playbooks for electrified catenary neutral-section coasting window operate under canonical standing policy RLY-POL-026. Earlier interim guidance carrying RLY-RET-026 and the legacy headway 17m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for electrified catenary neutral-section coasting window and catenary neutral-section coasting verification, whereas work involving diesel shunter depot refueling layover slot (diesel shunter refueling) belongs strictly to sibling skill distractor-026.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-026A (standard headway 22m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-026B (restricted headway 28m with interlocking hold verify).

## Policy Profile: Cross-border Customs Locomotive Swap Dwell Timing (synth-030)
- POLICY_CODE: RLY-POL-030
- TRIGGER_DESCRIPTION: Execute cross-border customs locomotive swap dwell timing under Railway Timetables standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing cross-border customs locomotive swap dwell timing, verifying customs locomotive swap dwell parameters, or updating railway records for customs locomotive swap dwell.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for airport shuttle fixed-interval clockface timetable or airport clockface shuttle tasks; route those requests to distractor-030 instead.
- MODE_ALPHA_CODE: RLY-DIR-030A
- MODE_ALPHA_RULE: standard headway 12m with 2m recovery pad
- MODE_BETA_CODE: RLY-DIR-030B
- MODE_BETA_RULE: restricted headway 18m with interlocking hold verify
- SCHEMA_TAG: FMT-RLY-030-V2
- REQUIRED_FIELDS: corridor_id, headway_min, active_code, dispatch_directive, signal_signoff

## Operational Standard: Heritage Steam Locomotive Water-column Refill Stop (synth-034)
Active playbooks for heritage steam locomotive water-column refill stop operate under canonical standing policy RLY-POL-034. Earlier interim guidance carrying RLY-RET-034 and the legacy headway 16m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for heritage steam locomotive water-column refill stop and steam water-column refill verification, whereas work involving automated light-rail night depot stabling sweep (light-rail depot stabling) belongs strictly to sibling skill distractor-034.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-034A (standard headway 21m with 3m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-034B (restricted headway 27m with interlocking hold verify).

## Operational Standard: Level-crossing Barrier Preemption Approach Cadence (synth-038)
Active playbooks for level-crossing barrier preemption approach cadence operate under canonical standing policy RLY-POL-038. Earlier interim guidance carrying RLY-RET-038 and the legacy headway 6m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for level-crossing barrier preemption approach cadence and level-crossing barrier preemption verification, whereas work involving mainline tunnel emergency refuge-walkway inspection (tunnel refuge inspection) belongs strictly to sibling skill distractor-038.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-038A (standard headway 11m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-038B (restricted headway 17m with interlocking hold verify).

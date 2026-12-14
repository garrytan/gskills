---
name: ref-policy-railway-03
description: Read-only canonical policy reference for Railway Timetables cohort 03 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Railway Timetables cohort 03.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Policy Reference — Cohort 03

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Overnight Sleeper-train Consist Coupling Maneuver (synth-042)
Active playbooks for overnight sleeper-train consist coupling maneuver operate under canonical standing policy RLY-POL-042. Earlier interim guidance carrying RLY-RET-042 and the legacy headway 15m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for overnight sleeper-train consist coupling maneuver and sleeper consist coupling verification, whereas work involving peak-hour commuter skip-stop express overtaking (commuter skip-stop express) belongs strictly to sibling skill distractor-042.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-042A (standard headway 20m with 2m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-042B (restricted headway 26m with interlocking hold verify).

## Operational Standard: Freight Marshaling Siding Air-brake Continuity Hold (synth-046)
Active playbooks for freight marshaling siding air-brake continuity hold operate under canonical standing policy RLY-POL-046. Earlier interim guidance carrying RLY-RET-046 and the legacy headway 24m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for freight marshaling siding air-brake continuity hold and marshaling brake-continuity hold verification, whereas work involving regional harbor ferry-connection transfer buffer (ferry-connection transfer) belongs strictly to sibling skill distractor-046.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-046A (standard headway 29m with 3m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-046B (restricted headway 35m with interlocking hold verify).
Inline record format requirement: emit structured completion logs tagged FMT-RLY-046-V2 carrying fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff); omit deprecated schema FMT-RLY-046-V1 (corridor_id, raw_slot, draft_flag).

## Policy Profile: Nighttime Track-possession Ballast Tamping Block (synth-050)
- POLICY_CODE: RLY-POL-050
- TRIGGER_DESCRIPTION: Execute nighttime track-possession ballast tamping block under Railway Timetables standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing nighttime track-possession ballast tamping block, verifying ballast tamping possession parameters, or updating railway records for ballast tamping possession.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for weekend scenic charter excursion pathing slot or charter excursion pathing tasks; route those requests to distractor-050 instead.
- MODE_ALPHA_CODE: RLY-DIR-050A
- MODE_ALPHA_RULE: standard headway 19m with 4m recovery pad
- MODE_BETA_CODE: RLY-DIR-050B
- MODE_BETA_RULE: restricted headway 25m with interlocking hold verify

## Operational Standard: Rotary Snowplow Alpine Clearance Convoy Slot (synth-054)
Active playbooks for rotary snowplow alpine clearance convoy slot operate under canonical standing policy RLY-POL-054. Earlier interim guidance carrying RLY-RET-054 and the legacy headway 23m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for rotary snowplow alpine clearance convoy slot and rotary snowplow convoy verification, whereas work involving valley autumn-foliage tourist loop timetable (foliage tourist timetable) belongs strictly to sibling skill distractor-054.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-054A (standard headway 28m with 2m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-054B (restricted headway 34m with interlocking hold verify).

## Operational Standard: Bidirectional Crossover Junction Interlocking Route (synth-058)
Active playbooks for bidirectional crossover junction interlocking route operate under canonical standing policy RLY-POL-058. Earlier interim guidance carrying RLY-RET-058 and the legacy headway 13m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for bidirectional crossover junction interlocking route and crossover junction interlocking verification, whereas work involving bay-platform coach cabin cleaning turnaround (bay-platform cabin cleaning) belongs strictly to sibling skill distractor-058.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-058A (standard headway 18m with 3m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-058B (restricted headway 24m with interlocking hold verify).

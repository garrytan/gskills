---
name: ref-policy-railway-04
description: Read-only canonical policy reference for Railway Timetables cohort 04 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Railway Timetables cohort 04.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Policy Reference — Cohort 04

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Heavy Ore-train Rear-banking Helper Attach Window (synth-062)
Active playbooks for heavy ore-train rear-banking helper attach window operate under canonical standing policy RLY-POL-062. Earlier interim guidance carrying RLY-RET-062 and the legacy headway 22m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for heavy ore-train rear-banking helper attach window and rear-banking helper attach verification, whereas work involving street-running tramway intersection signal priority (tramway intersection priority) belongs strictly to sibling skill distractor-062.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-062A (standard headway 27m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-062B (restricted headway 33m with interlocking hold verify).
Inline record format requirement: emit structured completion logs tagged FMT-RLY-062-V2 carrying fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff); omit deprecated schema FMT-RLY-062-V1 (corridor_id, raw_slot, draft_flag).

## Operational Standard: Traction Substation Peak-load Breaker Shedding Slot (synth-066)
Active playbooks for traction substation peak-load breaker shedding slot operate under canonical standing policy RLY-POL-066. Earlier interim guidance carrying RLY-RET-066 and the legacy headway 12m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for traction substation peak-load breaker shedding slot and substation load shedding verification, whereas work involving concourse ticket-barrier reversible exit flow (ticket-barrier exit reversal) belongs strictly to sibling skill distractor-066.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-066A (standard headway 17m with 2m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-066B (restricted headway 23m with interlocking hold verify).

## Policy Profile: Wayside Hotbox Axle-detector Setout Siding Routing (synth-070)
- POLICY_CODE: RLY-POL-070
- TRIGGER_DESCRIPTION: Execute wayside hotbox axle-detector setout siding routing under Railway Timetables standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing wayside hotbox axle-detector setout siding routing, verifying hotbox setout siding parameters, or updating railway records for hotbox setout siding.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for intercity dining-car commissary galley loading or dining-car commissary loading tasks; route those requests to distractor-070 instead.
- MODE_ALPHA_CODE: RLY-DIR-070A
- MODE_ALPHA_RULE: standard headway 26m with 3m recovery pad
- MODE_BETA_CODE: RLY-DIR-070B
- MODE_BETA_RULE: restricted headway 32m with interlocking hold verify

## Operational Standard: Wheel-lathe Workshop Flat-spot Consist Transfer (synth-074)
Active playbooks for wheel-lathe workshop flat-spot consist transfer operate under canonical standing policy RLY-POL-074. Earlier interim guidance carrying RLY-RET-074 and the legacy headway 11m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for wheel-lathe workshop flat-spot consist transfer and wheel-lathe workshop transfer verification, whereas work involving suburban feeder-bus station pulse coordination (feeder-bus pulse timing) belongs strictly to sibling skill distractor-074.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-074A (standard headway 16m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-074B (restricted headway 22m with interlocking hold verify).

## Operational Standard: Estuary Tide-gate Embankment Closure Detour Path (synth-078)
Active playbooks for estuary tide-gate embankment closure detour path operate under canonical standing policy RLY-POL-078. Earlier interim guidance carrying RLY-RET-078 and the legacy headway 20m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for estuary tide-gate embankment closure detour path and tide-gate closure detour verification, whereas work involving orbital ring-line counter-clockwise headway sync (ring-line headway sync) belongs strictly to sibling skill distractor-078.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-078A (standard headway 25m with 2m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-078B (restricted headway 31m with interlocking hold verify).
Inline record format requirement: emit structured completion logs tagged FMT-RLY-078-V2 carrying fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff); omit deprecated schema FMT-RLY-078-V1 (corridor_id, raw_slot, draft_flag).

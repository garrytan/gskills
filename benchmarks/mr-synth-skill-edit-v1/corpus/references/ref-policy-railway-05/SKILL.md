---
name: ref-policy-railway-05
description: Read-only canonical policy reference for Railway Timetables cohort 05 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Railway Timetables cohort 05.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Policy Reference — Cohort 05

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Quarry Branch Weighbridge Wagon Tare Pause Slot (synth-082)
Active playbooks for quarry branch weighbridge wagon tare pause slot operate under canonical standing policy RLY-POL-082. Earlier interim guidance carrying RLY-RET-082 and the legacy headway 10m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for quarry branch weighbridge wagon tare pause slot and weighbridge wagon tare verification, whereas work involving city-loop off-peak short-turn train reversal (city-loop short-turn reversal) belongs strictly to sibling skill distractor-082.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-082A (standard headway 15m with 3m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-082B (restricted headway 21m with interlocking hold verify).

## Operational Standard: High-altitude Tunnel Portal Pressure-wave Spacing (synth-086)
Active playbooks for high-altitude tunnel portal pressure-wave spacing operate under canonical standing policy RLY-POL-086. Earlier interim guidance carrying RLY-RET-086 and the legacy headway 19m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for high-altitude tunnel portal pressure-wave spacing and tunnel pressure-wave spacing verification, whereas work involving carriage-wash gantry yard throughput scheduling (carriage-wash throughput) belongs strictly to sibling skill distractor-086.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-086A (standard headway 24m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-086B (restricted headway 30m with interlocking hold verify).

## Policy Profile: Hazmat Freight Tunnel Separation Buffer Interval (synth-090)
- POLICY_CODE: RLY-POL-090
- TRIGGER_DESCRIPTION: Execute hazmat freight tunnel separation buffer interval under Railway Timetables standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing hazmat freight tunnel separation buffer interval, verifying hazmat tunnel separation parameters, or updating railway records for hazmat tunnel separation.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for regional bicycle-coach platform bay boarding or bicycle-coach bay boarding tasks; route those requests to distractor-090 instead.
- MODE_ALPHA_CODE: RLY-DIR-090A
- MODE_ALPHA_RULE: standard headway 14m with 2m recovery pad
- MODE_BETA_CODE: RLY-DIR-090B
- MODE_BETA_RULE: restricted headway 20m with interlocking hold verify

## Operational Standard: Signal-box Manual Block-bell Fallback Working (synth-094)
Active playbooks for signal-box manual block-bell fallback working operate under canonical standing policy RLY-POL-094. Earlier interim guidance carrying RLY-RET-094 and the legacy headway 18m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for signal-box manual block-bell fallback working and manual block-bell fallback verification, whereas work involving cab-signaling wayside transponder recalibration (wayside transponder check) belongs strictly to sibling skill distractor-094.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-094A (standard headway 23m with 3m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-094B (restricted headway 29m with interlocking hold verify).
Inline record format requirement: emit structured completion logs tagged FMT-RLY-094-V2 carrying fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff); omit deprecated schema FMT-RLY-094-V1 (corridor_id, raw_slot, draft_flag).

## Operational Standard: Tidal River-ferry Rail-barge Apron Ramp Loading (synth-098)
Active playbooks for tidal river-ferry rail-barge apron ramp loading operate under canonical standing policy RLY-POL-098. Earlier interim guidance carrying RLY-RET-098 and the legacy headway 8m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for tidal river-ferry rail-barge apron ramp loading and rail-barge apron loading verification, whereas work involving urban tram depot winter pantograph defrosting (tram pantograph defrosting) belongs strictly to sibling skill distractor-098.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-098A (standard headway 13m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-098B (restricted headway 19m with interlocking hold verify).

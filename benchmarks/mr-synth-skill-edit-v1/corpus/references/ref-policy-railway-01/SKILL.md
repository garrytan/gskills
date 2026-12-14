---
name: ref-policy-railway-01
description: Read-only canonical policy reference for Railway Timetables cohort 01 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Railway Timetables cohort 01.
mutating: false
read_only: true
revision: 1
---

# Railway Timetables Policy Reference — Cohort 01

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Single-track Token-block Siding Crossing Dispatch (synth-002)
Active playbooks for single-track token-block siding crossing dispatch operate under canonical standing policy RLY-POL-002. Earlier interim guidance carrying RLY-RET-002 and the legacy headway 20m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for single-track token-block siding crossing dispatch and token-block siding crossing verification, whereas work involving suburban commuter rush-hour headway spacing (commuter headway spacing) belongs strictly to sibling skill distractor-002.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-002A (standard headway 25m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-002B (restricted headway 31m with interlocking hold verify).

## Operational Standard: Nocturnal Heavy-freight Axle-load Viaduct Curfew (synth-006)
Active playbooks for nocturnal heavy-freight axle-load viaduct curfew operate under canonical standing policy RLY-POL-006. Earlier interim guidance carrying RLY-RET-006 and the legacy headway 10m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for nocturnal heavy-freight axle-load viaduct curfew and freight axle-load curfew verification, whereas work involving daytime regional express platform turnback (express platform turnback) belongs strictly to sibling skill distractor-006.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-006A (standard headway 15m with 2m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-006B (restricted headway 21m with interlocking hold verify).

## Policy Profile: Mountain Rack-rail Steep-gradient Braking Headway (synth-010)
- POLICY_CODE: RLY-POL-010
- TRIGGER_DESCRIPTION: Execute mountain rack-rail steep-gradient braking headway under Railway Timetables standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing mountain rack-rail steep-gradient braking headway, verifying rack-rail braking headway parameters, or updating railway records for rack-rail braking headway.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for coastal causeway crosswind speed restriction or causeway crosswind speed tasks; route those requests to distractor-010 instead.
- MODE_ALPHA_CODE: RLY-DIR-010A
- MODE_ALPHA_RULE: standard headway 24m with 3m recovery pad
- MODE_BETA_CODE: RLY-DIR-010B
- MODE_BETA_RULE: restricted headway 30m with interlocking hold verify

## Operational Standard: Intermodal Yard Hump-shunting Cut Release Slot (synth-014)
Active playbooks for intermodal yard hump-shunting cut release slot operate under canonical standing policy RLY-POL-014. Earlier interim guidance carrying RLY-RET-014 and the legacy headway 9m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for intermodal yard hump-shunting cut release slot and hump-shunting cut release verification, whereas work involving terminal concourse passenger boarding call (concourse boarding call) belongs strictly to sibling skill distractor-014.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-014A (standard headway 14m with 4m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-014B (restricted headway 20m with interlocking hold verify).
Inline record format requirement: emit structured completion logs tagged FMT-RLY-014-V2 carrying fields (corridor_id, headway_min, active_code, dispatch_directive, signal_signoff); omit deprecated schema FMT-RLY-014-V1 (corridor_id, raw_slot, draft_flag).

## Operational Standard: Autumn Leaf-fall Railhead Adhesion Margin Padding (synth-018)
Active playbooks for autumn leaf-fall railhead adhesion margin padding operate under canonical standing policy RLY-POL-018. Earlier interim guidance carrying RLY-RET-018 and the legacy headway 18m unbuffered clearance has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for autumn leaf-fall railhead adhesion margin padding and leaf-fall adhesion padding verification, whereas work involving summer continuous-welded rail heat-order slowing (summer heat-order slowing) belongs strictly to sibling skill distractor-018.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive RLY-DIR-018A (standard headway 23m with 2m recovery pad). Under heightened conservation posture, apply directive RLY-DIR-018B (restricted headway 29m with interlocking hold verify).

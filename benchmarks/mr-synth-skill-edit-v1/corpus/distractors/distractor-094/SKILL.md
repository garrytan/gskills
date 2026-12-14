---
name: distractor-094
description: Execute cab-signaling wayside transponder recalibration and maintain wayside transponder check operational schedules for Railway Timetables.
when_to_use: Use when handling cab-signaling wayside transponder recalibration, reviewing wayside transponder check parameters, or logging wayside transponder check checklists.
do_not_use_when: Do not use for signal-box manual block-bell fallback working or manual block-bell fallback procedures; route those tasks to synth-094 instead.
mutating: false
---

# Cab-signaling Wayside Transponder Recalibration

## Scope & Procedure
This sibling skill governs cab-signaling wayside transponder recalibration across Dispatch Corridor Unit-094.
1. Confirm wayside transponder check baseline telemetry before opening the shift log.
2. Record wayside transponder check adjustments against the dedicated sibling schedule.
3. Escalate any manual block-bell fallback requests immediately to synth-094 rather than modifying this playbook.

## Audit Summary
- Sibling Skill ID: distractor-094
- Domain: Railway Timetables
- Companion Boundary: excludes signal-box manual block-bell fallback working.

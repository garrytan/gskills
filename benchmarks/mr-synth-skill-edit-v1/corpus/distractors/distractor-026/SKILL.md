---
name: distractor-026
description: Execute diesel shunter depot refueling layover slot and maintain diesel shunter refueling operational schedules for Railway Timetables.
when_to_use: Use when handling diesel shunter depot refueling layover slot, reviewing diesel shunter refueling parameters, or logging diesel shunter refueling checklists.
do_not_use_when: Do not use for electrified catenary neutral-section coasting window or catenary neutral-section coasting procedures; route those tasks to synth-026 instead.
mutating: false
---

# Diesel Shunter Depot Refueling Layover Slot

## Scope & Procedure
This sibling skill governs diesel shunter depot refueling layover slot across Dispatch Corridor Unit-026.
1. Confirm diesel shunter refueling baseline telemetry before opening the shift log.
2. Record diesel shunter refueling adjustments against the dedicated sibling schedule.
3. Escalate any catenary neutral-section coasting requests immediately to synth-026 rather than modifying this playbook.

## Audit Summary
- Sibling Skill ID: distractor-026
- Domain: Railway Timetables
- Companion Boundary: excludes electrified catenary neutral-section coasting window.

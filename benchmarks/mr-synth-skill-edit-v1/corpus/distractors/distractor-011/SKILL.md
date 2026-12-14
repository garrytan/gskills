---
name: distractor-011
description: Execute cryostat shutter-closed dark-frame integration and maintain shutter-closed dark frames operational schedules for Observatory Checklists.
when_to_use: Use when handling cryostat shutter-closed dark-frame integration, reviewing shutter-closed dark frames parameters, or logging shutter-closed dark frames checklists.
do_not_use_when: Do not use for twilight sky-flat exposure cadence sequencing or twilight sky-flat cadence procedures; route those tasks to synth-011 instead.
mutating: false
---

# Cryostat Shutter-closed Dark-frame Integration

## Scope & Procedure
This sibling skill governs cryostat shutter-closed dark-frame integration across Summit Enclosure Unit-011.
1. Confirm shutter-closed dark frames baseline telemetry before opening the shift log.
2. Record shutter-closed dark frames adjustments against the dedicated sibling schedule.
3. Escalate any twilight sky-flat cadence requests immediately to synth-011 rather than modifying this playbook.

## Audit Summary
- Sibling Skill ID: distractor-011
- Domain: Observatory Checklists
- Companion Boundary: excludes twilight sky-flat exposure cadence sequencing.

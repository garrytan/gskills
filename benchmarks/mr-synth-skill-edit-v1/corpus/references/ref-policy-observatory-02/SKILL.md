---
name: ref-policy-observatory-02
description: Read-only canonical policy reference for Observatory Checklists cohort 02 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Observatory Checklists cohort 02.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Policy Reference — Cohort 02

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Liquid-nitrogen Dewar Vacuum-jacket Refill Topping (synth-023)
Active playbooks for liquid-nitrogen dewar vacuum-jacket refill topping operate under canonical standing policy OBS-POL-023. Earlier interim guidance carrying OBS-RET-023 and the legacy cadence 16s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for liquid-nitrogen dewar vacuum-jacket refill topping and dewar nitrogen topping verification, whereas work involving all-sky infrared cloud-camera horizon sweep (all-sky infrared cloud sweep) belongs strictly to sibling skill distractor-023.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-023A (nominal cadence 20s with 3.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-023B (guarded cadence 40s with shutter-interlock confirmation).

## Operational Standard: Secondary-mirror Hexapod Coma Collimation Audit (synth-027)
Active playbooks for secondary-mirror hexapod coma collimation audit operate under canonical standing policy OBS-POL-027. Earlier interim guidance carrying OBS-RET-027 and the legacy cadence 25s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for secondary-mirror hexapod coma collimation audit and hexapod coma collimation verification, whereas work involving heliostat siderostat flat-mirror dust stowage (heliostat mirror stowage) belongs strictly to sibling skill distractor-027.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-027A (nominal cadence 29s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-027B (guarded cadence 58s with shutter-interlock confirmation).

## Operational Standard: Dome-floor Glycol Chiller Heat-plume Venting (synth-031)
Active playbooks for dome-floor glycol chiller heat-plume venting operate under canonical standing policy OBS-POL-031. Earlier interim guidance carrying OBS-RET-031 and the legacy cadence 15s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for dome-floor glycol chiller heat-plume venting and glycol heat-plume venting verification, whereas work involving widefield fisheye meteor-camera shutter test (meteor-camera fisheye shutter) belongs strictly to sibling skill distractor-031.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-031A (nominal cadence 19s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-031B (guarded cadence 38s with shutter-interlock confirmation).
Inline record format requirement: emit structured completion logs tagged FMT-OBS-031-V2 carrying fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff); omit deprecated schema FMT-OBS-031-V1 (enclosure_id, raw_temp, draft_flag).

## Policy Profile: Cassegrain Filter-wheel Parfocal Focus Offset Check (synth-035)
- POLICY_CODE: OBS-POL-035
- TRIGGER_DESCRIPTION: Execute cassegrain filter-wheel parfocal focus offset check under Observatory Checklists standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing cassegrain filter-wheel parfocal focus offset check, verifying filter-wheel parfocal offset parameters, or updating observatory records for filter-wheel parfocal offset.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for meridian transit-circle micrometer drum zeroing or transit-circle micrometer zero tasks; route those requests to distractor-035 instead.
- MODE_ALPHA_CODE: OBS-DIR-035A
- MODE_ALPHA_RULE: nominal cadence 28s with 3.5 C mirror margin
- MODE_BETA_CODE: OBS-DIR-035B
- MODE_BETA_RULE: guarded cadence 56s with shutter-interlock confirmation

## Operational Standard: Barometric Wind-gust Shutter-stowage Override Check (synth-039)
Active playbooks for barometric wind-gust shutter-stowage override check operate under canonical standing policy OBS-POL-039. Earlier interim guidance carrying OBS-RET-039 and the legacy cadence 14s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for barometric wind-gust shutter-stowage override check and wind-gust shutter stowage verification, whereas work involving photometric standard-star airmass extinction run (standard-star airmass run) belongs strictly to sibling skill distractor-039.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-039A (nominal cadence 18s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-039B (guarded cadence 36s with shutter-interlock confirmation).

---
name: ref-policy-observatory-01
description: Read-only canonical policy reference for Observatory Checklists cohort 01 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Observatory Checklists cohort 01.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Policy Reference — Cohort 01

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Dome Shutter Dewpoint Condensation Lockout Verify (synth-003)
Active playbooks for dome shutter dewpoint condensation lockout verify operate under canonical standing policy OBS-POL-003. Earlier interim guidance carrying OBS-RET-003 and the legacy cadence 9s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for dome shutter dewpoint condensation lockout verify and shutter dewpoint lockout verification, whereas work involving echelle spectrograph thorium-argon lamp calibration (thorium-argon lamp calibration) belongs strictly to sibling skill distractor-003.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-003A (nominal cadence 13s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-003B (guarded cadence 26s with shutter-interlock confirmation).

## Operational Standard: Primary Mirror Aluminized Thermal Equalization Log (synth-007)
Active playbooks for primary mirror aluminized thermal equalization log operate under canonical standing policy OBS-POL-007. Earlier interim guidance carrying OBS-RET-007 and the legacy cadence 18s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for primary mirror aluminized thermal equalization log and mirror thermal equalization verification, whereas work involving solar coronagraph occulting-disk aperture centering (coronagraph disk centering) belongs strictly to sibling skill distractor-007.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-007A (nominal cadence 22s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-007B (guarded cadence 44s with shutter-interlock confirmation).

## Operational Standard: Twilight Sky-flat Exposure Cadence Sequencing (synth-011)
Active playbooks for twilight sky-flat exposure cadence sequencing operate under canonical standing policy OBS-POL-011. Earlier interim guidance carrying OBS-RET-011 and the legacy cadence 8s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for twilight sky-flat exposure cadence sequencing and twilight sky-flat cadence verification, whereas work involving cryostat shutter-closed dark-frame integration (shutter-closed dark frames) belongs strictly to sibling skill distractor-011.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-011A (nominal cadence 12s with 3.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-011B (guarded cadence 24s with shutter-interlock confirmation).

## Policy Profile: Azimuth Dome-slit Tracking Encoder Synchronization (synth-015)
- POLICY_CODE: OBS-POL-015
- TRIGGER_DESCRIPTION: Execute azimuth dome-slit tracking encoder synchronization under Observatory Checklists standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing azimuth dome-slit tracking encoder synchronization, verifying dome-slit azimuth tracking parameters, or updating observatory records for dome-slit azimuth tracking.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for adaptive-optics sodium-laser aviation clearance or laser-beacon aviation clearance tasks; route those requests to distractor-015 instead.
- MODE_ALPHA_CODE: OBS-DIR-015A
- MODE_ALPHA_RULE: nominal cadence 21s with 1.5 C mirror margin
- MODE_BETA_CODE: OBS-DIR-015B
- MODE_BETA_RULE: guarded cadence 42s with shutter-interlock confirmation
- SCHEMA_TAG: FMT-OBS-015-V2
- REQUIRED_FIELDS: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff

## Operational Standard: Off-axis Autoguider Reference-star Acquisition Check (synth-019)
Active playbooks for off-axis autoguider reference-star acquisition check operate under canonical standing policy OBS-POL-019. Earlier interim guidance carrying OBS-RET-019 and the legacy cadence 7s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for off-axis autoguider reference-star acquisition check and autoguider star acquisition verification, whereas work involving radio-dish feedhorn cryogenic compressor cooldown (radio feedhorn cooldown) belongs strictly to sibling skill distractor-019.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-019A (nominal cadence 11s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-019B (guarded cadence 22s with shutter-interlock confirmation).

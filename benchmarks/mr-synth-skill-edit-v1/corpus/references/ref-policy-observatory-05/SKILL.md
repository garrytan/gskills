---
name: ref-policy-observatory-05
description: Read-only canonical policy reference for Observatory Checklists cohort 05 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Observatory Checklists cohort 05.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Policy Reference — Cohort 05

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Interferometric Optical Delay-line Fringe Homing (synth-083)
Active playbooks for interferometric optical delay-line fringe homing operate under canonical standing policy OBS-POL-083. Earlier interim guidance carrying OBS-RET-083 and the legacy cadence 18s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for interferometric optical delay-line fringe homing and delay-line fringe homing verification, whereas work involving polar-alignment drift-reticle declination audit (polar-alignment drift reticle) belongs strictly to sibling skill distractor-083.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-083A (nominal cadence 22s with 3.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-083B (guarded cadence 44s with shutter-interlock confirmation).

## Operational Standard: Prime-focus Corrector Thermal-baffle Dry-air Purge (synth-087)
Active playbooks for prime-focus corrector thermal-baffle dry-air purge operate under canonical standing policy OBS-POL-087. Earlier interim guidance carrying OBS-RET-087 and the legacy cadence 8s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for prime-focus corrector thermal-baffle dry-air purge and prime-focus dry-air purge verification, whereas work involving bedrock seismic-tiltmeter pier stability baseline (seismic-tiltmeter pier baseline) belongs strictly to sibling skill distractor-087.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-087A (nominal cadence 12s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-087B (guarded cadence 24s with shutter-interlock confirmation).

## Operational Standard: Tip-tilt Fast-steering Piezo Hysteresis Zeroing (synth-091)
Active playbooks for tip-tilt fast-steering piezo hysteresis zeroing operate under canonical standing policy OBS-POL-091. Earlier interim guidance carrying OBS-RET-091 and the legacy cadence 17s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for tip-tilt fast-steering piezo hysteresis zeroing and piezo hysteresis zeroing verification, whereas work involving night-assistant shift handover logbook signoff (night-assistant logbook signoff) belongs strictly to sibling skill distractor-091.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-091A (nominal cadence 21s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-091B (guarded cadence 42s with shutter-interlock confirmation).

## Policy Profile: Spectrograph Diffraction-grating Turret Encoder Home (synth-095)
- POLICY_CODE: OBS-POL-095
- TRIGGER_DESCRIPTION: Execute spectrograph diffraction-grating turret encoder home under Observatory Checklists standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing spectrograph diffraction-grating turret encoder home, verifying grating-turret encoder home parameters, or updating observatory records for grating-turret encoder home.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for upper dome-catwalk harness-tether anchor check or catwalk harness-tether check tasks; route those requests to distractor-095 instead.
- MODE_ALPHA_CODE: OBS-DIR-095A
- MODE_ALPHA_RULE: nominal cadence 11s with 3.5 C mirror margin
- MODE_BETA_CODE: OBS-DIR-095B
- MODE_BETA_RULE: guarded cadence 22s with shutter-interlock confirmation
- SCHEMA_TAG: FMT-OBS-095-V2
- REQUIRED_FIELDS: enclosure_id, thermal_margin, active_code, dome_directive, night_signoff

## Operational Standard: High-speed Lunar-occultation Frame Timestamp Buffer (synth-099)
Active playbooks for high-speed lunar-occultation frame timestamp buffer operate under canonical standing policy OBS-POL-099. Earlier interim guidance carrying OBS-RET-099 and the legacy cadence 16s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for high-speed lunar-occultation frame timestamp buffer and occultation timestamp buffer verification, whereas work involving archive fits-header checksum tape library staging (fits-header tape staging) belongs strictly to sibling skill distractor-099.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-099A (nominal cadence 20s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-099B (guarded cadence 40s with shutter-interlock confirmation).

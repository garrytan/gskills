---
name: ref-policy-observatory-04
description: Read-only canonical policy reference for Observatory Checklists cohort 04 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Observatory Checklists cohort 04.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Policy Reference — Cohort 04

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Ccd Readout-amplifier Gain Linearity Ramp Sweep (synth-063)
Active playbooks for ccd readout-amplifier gain linearity ramp sweep operate under canonical standing policy OBS-POL-063. Earlier interim guidance carrying OBS-RET-063 and the legacy cadence 11s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for ccd readout-amplifier gain linearity ramp sweep and ccd gain linearity sweep verification, whereas work involving ridge weather-mast cup-anemometer de-icing heat (weather-mast anemometer heat) belongs strictly to sibling skill distractor-063.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-063A (nominal cadence 15s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-063B (guarded cadence 30s with shutter-interlock confirmation).
Inline record format requirement: emit structured completion logs tagged FMT-OBS-063-V2 carrying fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff); omit deprecated schema FMT-OBS-063-V1 (enclosure_id, raw_temp, draft_flag).

## Operational Standard: Submillimeter Radiometer Zenith Opacity Skydip (synth-067)
Active playbooks for submillimeter radiometer zenith opacity skydip operate under canonical standing policy OBS-POL-067. Earlier interim guidance carrying OBS-RET-067 and the legacy cadence 20s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for submillimeter radiometer zenith opacity skydip and radiometer zenith skydip verification, whereas work involving refracting-doublet objective dew-heater ramp (objective dew-heater ramp) belongs strictly to sibling skill distractor-067.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-067A (nominal cadence 24s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-067B (guarded cadence 48s with shutter-interlock confirmation).

## Operational Standard: Equatorial Counterweight Shaft Balance Clutch Check (synth-071)
Active playbooks for equatorial counterweight shaft balance clutch check operate under canonical standing policy OBS-POL-071. Earlier interim guidance carrying OBS-RET-071 and the legacy cadence 10s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for equatorial counterweight shaft balance clutch check and counterweight balance clutch verification, whereas work involving ntp rubidium time-server pulse-per-second lock (rubidium pulse-per-second lock) belongs strictly to sibling skill distractor-071.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-071A (nominal cadence 14s with 3.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-071B (guarded cadence 28s with shutter-interlock confirmation).

## Policy Profile: Nasmyth Tertiary-mirror Fold-flat Baffle Deploy (synth-075)
- POLICY_CODE: OBS-POL-075
- TRIGGER_DESCRIPTION: Execute nasmyth tertiary-mirror fold-flat baffle deploy under Observatory Checklists standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing nasmyth tertiary-mirror fold-flat baffle deploy, verifying nasmyth fold-flat deploy parameters, or updating observatory records for nasmyth fold-flat deploy.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for aluminizing cleanroom optic witness-slide assay or optic witness-slide assay tasks; route those requests to distractor-075 instead.
- MODE_ALPHA_CODE: OBS-DIR-075A
- MODE_ALPHA_RULE: nominal cadence 23s with 1.5 C mirror margin
- MODE_BETA_CODE: OBS-DIR-075B
- MODE_BETA_RULE: guarded cadence 46s with shutter-interlock confirmation

## Operational Standard: Slit-jaw Acquisition Camera Plate-scale Verify (synth-079)
Active playbooks for slit-jaw acquisition camera plate-scale verify operate under canonical standing policy OBS-POL-079. Earlier interim guidance carrying OBS-RET-079 and the legacy cadence 9s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for slit-jaw acquisition camera plate-scale verify and slit-jaw plate-scale check verification, whereas work involving observatory road-perimeter dark-sky louver blackout (perimeter dark-sky blackout) belongs strictly to sibling skill distractor-079.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-079A (nominal cadence 13s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-079B (guarded cadence 26s with shutter-interlock confirmation).
Inline record format requirement: emit structured completion logs tagged FMT-OBS-079-V2 carrying fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff); omit deprecated schema FMT-OBS-079-V1 (enclosure_id, raw_temp, draft_flag).

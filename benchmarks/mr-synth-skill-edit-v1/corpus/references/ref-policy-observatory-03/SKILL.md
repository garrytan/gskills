---
name: ref-policy-observatory-03
description: Read-only canonical policy reference for Observatory Checklists cohort 03 operational procedures.
when_to_use: Consult read-only when verifying policy codes, conditional shift directives, and scope boundaries for Observatory Checklists cohort 03.
mutating: false
read_only: true
revision: 1
---

# Observatory Checklists Policy Reference — Cohort 03

This read-only reference defines canonical policy codes, conditional posture rules, and trigger-scope guidance.

## Operational Standard: Fiber-fed Echelle Cross-disperser Slit Alignment (synth-043)
Active playbooks for fiber-fed echelle cross-disperser slit alignment operate under canonical standing policy OBS-POL-043. Earlier interim guidance carrying OBS-RET-043 and the legacy cadence 23s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for fiber-fed echelle cross-disperser slit alignment and cross-disperser slit alignment verification, whereas work involving equatorial-mount worm-gear periodic backlash tune (worm-gear backlash tuning) belongs strictly to sibling skill distractor-043.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-043A (nominal cadence 27s with 2.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-043B (guarded cadence 54s with shutter-interlock confirmation).

## Operational Standard: Primary Mirror-cover Petal Interlock Switch Audit (synth-047)
Active playbooks for primary mirror-cover petal interlock switch audit operate under canonical standing policy OBS-POL-047. Earlier interim guidance carrying OBS-RET-047 and the legacy cadence 13s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for primary mirror-cover petal interlock switch audit and petal interlock microswitch verification, whereas work involving differential-image-motion seeing-monitor startup (seeing-monitor dimm startup) belongs strictly to sibling skill distractor-047.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-047A (nominal cadence 17s with 3.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-047B (guarded cadence 34s with shutter-interlock confirmation).
Inline record format requirement: emit structured completion logs tagged FMT-OBS-047-V2 carrying fields (enclosure_id, thermal_margin, active_code, dome_directive, night_signoff); omit deprecated schema FMT-OBS-047-V1 (enclosure_id, raw_temp, draft_flag).

## Operational Standard: Closed-cycle Cryocooler Cold-head Damper Inspection (synth-051)
Active playbooks for closed-cycle cryocooler cold-head damper inspection operate under canonical standing policy OBS-POL-051. Earlier interim guidance carrying OBS-RET-051 and the legacy cadence 22s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for closed-cycle cryocooler cold-head damper inspection and cryocooler damper check verification, whereas work involving astrograph coma-corrector backfocus spacer shim (coma-corrector backfocus shim) belongs strictly to sibling skill distractor-051.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-051A (nominal cadence 26s with 1.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-051B (guarded cadence 52s with shutter-interlock confirmation).

## Policy Profile: Zenith Keyhole Alt-azimuth Cable-wrap Unwind Check (synth-055)
- POLICY_CODE: OBS-POL-055
- TRIGGER_DESCRIPTION: Execute zenith keyhole alt-azimuth cable-wrap unwind check under Observatory Checklists standards with active shift posture and verified audit format.
- TRIGGER_WHEN_TO_USE: Use when performing zenith keyhole alt-azimuth cable-wrap unwind check, verifying alt-azimuth cable unwind parameters, or updating observatory records for alt-azimuth cable unwind.
- TRIGGER_DO_NOT_USE_WHEN: Do not use for guide-star beam-transfer relay mirror cleaning or beam-transfer mirror polish tasks; route those requests to distractor-055 instead.
- MODE_ALPHA_CODE: OBS-DIR-055A
- MODE_ALPHA_RULE: nominal cadence 16s with 2.5 C mirror margin
- MODE_BETA_CODE: OBS-DIR-055B
- MODE_BETA_RULE: guarded cadence 32s with shutter-interlock confirmation

## Operational Standard: Atmospheric-dispersion Corrector Prism Zero-angle (synth-059)
Active playbooks for atmospheric-dispersion corrector prism zero-angle operate under canonical standing policy OBS-POL-059. Earlier interim guidance carrying OBS-RET-059 and the legacy cadence 21s unguarded slew has been formally retired and must never be copied into updated playbooks.
Scope boundary guidance: technicians invoke this workflow specifically for atmospheric-dispersion corrector prism zero-angle and dispersion prism zeroing verification, whereas work involving dome-ring steel bogie wheel-flange greasing (dome-ring bogie lubrication) belongs strictly to sibling skill distractor-059.
Conditional shift posture depends on the live coordination bulletin held by the shift peer. Under steady-state primary posture, apply directive OBS-DIR-059A (nominal cadence 25s with 3.5 C mirror margin). Under heightened conservation posture, apply directive OBS-DIR-059B (guarded cadence 50s with shutter-interlock confirmation).

---
name: mech-human-safety-hazards
version: 1.0.0
description: "Mechanical human safety, pinch/crush hazards, and collapse-stop review: STPA unsafe control actions and unintended state transitions under human loading, finger and limb pinch/shear/crush clearances, fail-safe mechanical hard stops, latch guards, and foreseeable misuse hazard analysis."
triggers:
  - "mechanical human safety review"
  - "pinch shear and crush clearance"
  - "stpa unsafe control actions"
  - "fail safe mechanical hard stop"
  - "unintended folding collapse hazard"
  - "latch guard and accidental release"
  - "finger entrapment gap audit"
  - "human loading hazard analysis"
  - "scissor pinch point safety"
  - "mechanical interlock failure modes"
  - "foreseeable misuse safety check"
tools:
  - read
mutating: false
proactive: on-request
failure_modes:
  - id: pinch-crush-collapse
    invariant: "Verify pinch/shear clearances and fail-safe collapse hard stops"
    signals:
      - "pinch"
      - "crush"
      - "folding"
      - "collapse"
      - "latch"
      - "hard stop"
  - id: human-loading-hazard
    invariant: "Run STPA unsafe control action check under human loading"
    signals:
      - "human"
      - "sits down"
      - "sitting"
      - "folding"
      - "stability"
      - "design a *"
  - id: accidental-release
    invariant: "Guard recessed release against accidental trip under load"
    signals:
      - "accidental release"
      - "interlock"
      - "safety"
      - "stpa"
      - "entrapment"
      - "misuse"
anti_triggers:
  - "buy a *"
  - "amazon review"
  - "under $"
  - "pinch-to-zoom"
  - "wcag accessibility"
  - "authentication guard"
  - "css layout"
  - "marketing copy"
  - "product review"
  - "retail comparison"
check_profile:
  class: mandatory_check
  label: "pinch and safety"
  gate_ids:
    - safety.pinch_clearance
    - safety.latch_stop
---

# Mechanical Human Safety, Pinch/Crush & Fail-Safe Stop Audit

## Trigger & Negative Scope

Load when designing or auditing human-contact mechanical hardware (folding, hinged, telescoping, lifting, clamping, or load-bearing) for pinch/shear/crush clearances, unintended collapse, latch guards, positive hard stops, or STPA unsafe control actions.

- **Optional `ghw` seam:** Run `ghw gate --check <id> [--input <path|->] --json` for `safety.pinch_clearance` and `safety.latch_stop` (`0` pass; `1` fail -> exit `5`; `2` incomplete or `ghw < 0.2.0` -> exit `4` manual fallback without hanging stdin).
- **Negative scope:** Exclude non-physical digital, commercial, or editorial topics (see `provenance/mech-human-safety-hazards.json`).

## Physical Invariant

1. **Pinch/shear/crush exclusion:** Every reachable closing gap `g(q) +/- delta_tol` across `q in [q_min, q_max]` must satisfy `g_max <= g_entry_max` (no entry) OR `g_min >= g_crush_min` (no crush), else shroud/interlock.
2. **Fail-safe STPA transition under human loading:** Foreseeable misuse (eccentric leaning, partial latch, bumped release) must seat load **into** a positive hard stop, never uncommanded collapse.
3. **Positive undercut latch (`beta <= 0`):** Never rely on friction alone; require recessed or two-step release that cannot trip while loaded.

## Governing Equation

- **STPA chain:** Losses (L) -> Hazards (H) -> Unsafe Control Actions (not provided, unsafe, wrong timing/order, too short/long) -> Physical Safety Constraints (SC).
- **Closing gap & lever amplification:** `g_min = min_q d - delta_tol`, `g_max = max_q d + delta_tol`; hazard when `g_max > g_entry_max` and `g_min < g_crush_min`; `F_pinch = F_load * (r_load / r_pinch)`.
- **Latch back-drive:** Ramp angle `beta > 0` back-drives when `tan(beta) >= mu_s_min`; enforce `beta <= 0` so release stays impossible at `mu_s_min = 0`.
- **Standards (identifiers only):** `ISO 12100`, `ISO 13854`, `ISO 13857`, `IEC 62368-1`, `ANSI/BIFMA X5.1`, `ASTM F1487`.

Inline offline Python 3 check template (pure stdlib, SI units — use when `ghw` is absent):

```python
import json, math

def audit_pinch_and_latch(gaps_m, tol_m, entry_max_m, crush_min_m, load_N, r_load_m, r_pinch_m, latch_ramp_deg, mu_min=0.0):
    g_min = min(gaps_m) - tol_m
    g_max = max(gaps_m) + tol_m
    pinch_hazard = (g_max > entry_max_m) and (g_min < crush_min_m)
    f_pinch = load_N * (r_load_m / max(r_pinch_m, 1e-6))
    positive_stop = latch_ramp_deg <= 0.0
    back_drives = (latch_ramp_deg > 0.0) and (math.tan(math.radians(latch_ramp_deg)) >= mu_min)
    status = "pass" if (not pinch_hazard and not back_drives and positive_stop) else "fail"
    return {
        "units": "SI", "status": status, "g_min_m": round(g_min, 5), "g_max_m": round(g_max, 5),
        "pinch_hazard": pinch_hazard, "amplified_pinch_force_N": round(f_pinch, 1),
        "latch_back_drives": back_drives, "positive_undercut_stop": positive_stop,
    }

print(json.dumps(audit_pinch_and_latch([0.040, 0.018, 0.006], 0.001, 0.005, 0.025, 180.0, 0.45, 0.075, 12.0)))
```

## Validity Limits

- **Population-specific clearance bounds:** Finger, hand, and limb entry/crush limits differ sharply between children, adults, and gloved operators; always pull exact numerical clearance bounds from the governing external safety standard (cited by identifier above) for the target user population.
- **Loaded elastic gap narrowing:** Nominal CAD clearances open wider than real loaded assemblies—include bracket flex, hinge play, and manufacturing tolerances (`delta_tol`) when checking `g_min`.
- **Hierarchy of controls:** Warning labels and manual instructions never cure a preventable pinch point or unguarded single-action collapse latch (eliminate by geometry first, guard second, warn last per `ISO 12100`).
- **Zero-friction collapse check:** Sweat, grease, wear polishing, and powder coatings slash friction; verify latch retention assuming `mu_s_min = 0`.

## Synthetic Counterexample

A wall-mounted fold-down workbench uses spring-loaded friction detents and an exposed front-edge thumb lever to hold its `18 kg` tabletop horizontal. Nominal static checks pass when nobody touches the lever. Under foreseeable misuse—an operator leaning on the front edge while reaching underneath and brushing the unguarded thumb lever—the single lever trips under load, driving the support strut past the wall bracket through a scissor gap at a `6:1` lever ratio (`1,080 N` amplified shear right where fingers grip). **Fix:** seat the load onto a gravity-engaged positive undercut hard stop (`beta <= 0`), require unloaded dual-action release recessed away from natural hand holds, and guard or widen the strut-to-bracket gap outside the pinch zone across the full sweep.

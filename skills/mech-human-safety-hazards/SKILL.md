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
      - "human load"
      - "sits down"
      - "sitting"
      - "folding chair"
      - "folding table"
      - "hand-operated"
  - id: accidental-release
    invariant: "Guard recessed release against accidental trip under load"
    signals:
      - "accidental release"
      - "interlock"
      - "shear point"
      - "stpa"
      - "entrapment"
      - "guarded release"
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

Load when designing or auditing human-contact mechanical hardware—folding, hinged, telescoping, lifting, clamping, or load-bearing mechanisms—for pinch/shear/crush clearances, unintended collapse under human loading, latch guards, positive hard stops, or STPA unsafe control actions.

- **Optional `ghw` seam:** Run `ghw gate --check <id> [--input <path|->] --json` for `safety.pinch_clearance` and `safety.latch_stop` (`0` pass; `1` fail witness -> exit `5`; `2` incomplete -> exit `4`). If `ghw` is absent, older than `0.2.0` (missing `--check`), or exits `2` (`incomplete` when `--input` is omitted without hanging stdin), run the inline Python template below.
- **Negative scope:** Exclude non-physical digital, commercial, or editorial topics; see the concrete exclusion ledger in `provenance/mech-human-safety-hazards.json`.

## Physical Invariant

Every human-facing mechanism must enforce three falsifiable physical safety invariants by geometry before relying on warnings or user instructions:

1. **Full-sweep pinch/shear/crush exclusion:** Every human-reachable gap `g(q)` between closing rigid edges across the entire travel `q in [q_min, q_max]` plus tolerance stack `+/- delta_tol` must either stay strictly below entry clearance (`g_max <= g_entry_max`, no finger entry) OR stay strictly above crush clearance (`g_min >= g_crush_min`, no compression), unless fully shrouded or positively interlocked.
2. **Fail-safe state transition under human loading (STPA):** No single foreseeable human action—eccentric leaning, partial latch engagement, bumping an exposed release, or sudden weight shift—may transition a load-bearing mechanism into uncommanded collapse. Applied gravity/human load must seat the mechanism **into** a positive mechanical hard stop rather than back-driving it toward release.
3. **Positive geometric latch engagement (zero friction-only locks):** Load-bearing latches must resist worst-case shear/bearing loads via positive geometric undercut (`beta <= 0`) with tactile/visual lock confirmation and recessed or two-step release that cannot be tripped unintentionally while loaded.

## Governing Equation

- **STPA hazard chain:** Define unacceptable **Losses (L)** -> **System Hazards (H)** -> **Unsafe Control Actions (UCA)** across four failure modes (not provided, provided unsafely, wrong timing/order, stopped too soon / applied too long) -> **Physical Safety Constraints (SC)** enforced in hardware.
- **Worst-case closing-gap envelope & lever amplification:**
  `g_min = min_q d(Edge_A(q), Edge_B(q)) - delta_tol`, `g_max = max_q d(Edge_A(q), Edge_B(q)) + delta_tol`;
  pinch/shear hazard exists whenever `g_max > g_entry_max` AND `g_min < g_crush_min`. Near a pivot at radius `r_pinch`, an external load `F_load` at lever arm `r_load` amplifies closing force to `F_pinch = F_load * (r_load / r_pinch)`.
- **Self-locking vs back-driving ramp angle:** An angled latch/cam face at positive ramp angle `beta > 0` from normal under static friction `mu_s_min` back-drives whenever `tan(beta) >= mu_s_min`. For human-supporting stops, enforce geometric undercut `beta <= 0` so release stays impossible even at `mu_s_min = 0`.
- **Referenced public standard identifiers (consult official texts for population-specific clearances and loads; zero copied tables):** `ISO 12100`, `ISO 13854`, `ISO 13857`, `IEC 62368-1`, `ANSI/BIFMA X5.1`, `ASTM F1487`.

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

- **Population bounds:** Entry/crush limits vary across children, adults, and gloved hands; pull exact bounds from the cited standard.
- **Loaded flex:** Include bracket flex, hinge play, and `delta_tol` in `g_min`.
- **Hierarchy:** Eliminate by geometry first, guard second, warn last (`ISO 12100`).
- **Zero friction:** Verify latch retention at `mu_s_min = 0`.

## Synthetic Counterexample

A fold-down bench holds `18 kg` via friction detents and an exposed lever; leaning trips it under load through a `6:1` scissor gap (`1,080 N`). **Fix:** undercut stop (`beta <= 0`), recessed unloaded dual-action release, guarded gap.

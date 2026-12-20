---
name: mech-statics-stability
version: 1.0.0
description: "Static equilibrium, tipping stability, and structural load path checks: rigid-body force and moment balance, support-polygon center-of-gravity overturning margin, eccentric human or payload loading, and continuous tension, compression, and bending load paths through frames, stands, brackets, and hinged supports."
triggers:
  - "rigid body static equilibrium"
  - "sum of forces and moments"
  - "tipping stability and center of gravity"
  - "overturning stability margin"
  - "support polygon tipping check"
  - "structural load path tracing"
  - "eccentric load tipping risk"
  - "free body diagram reaction forces"
  - "mechanism load path audit"
  - "cantilever shelf and stand stability"
  - "human load stability when sitting or standing"
tools:
  - read
mutating: false
proactive: on-request
failure_modes:
  - id: tipping-overturn
    invariant: "Verify CG inside support polygon with overturning safety margin"
    signals:
      - "tipping"
      - "stability"
      - "sits down"
      - "sitting"
      - "overturning"
      - "center of gravity"
  - id: load-path-equilibrium
    invariant: "Trace unbroken load path and force-moment balance to ground"
    signals:
      - "load path"
      - "equilibrium"
      - "folding chair"
      - "folding table"
      - "cantilever"
      - "structural frame"
  - id: eccentric-human-load
    invariant: "Check unilateral floor contact under eccentric human loading"
    signals:
      - "human load"
      - "eccentric"
      - "unilateral contact"
      - "chair"
      - "stool"
      - "bench"
anti_triggers:
  - "buy a *"
  - "amazon review"
  - "under $"
  - "price comparison"
  - "css layout"
  - "layout stability"
  - "cumulative layout shift"
  - "load balancing"
  - "marketing copy"
  - "interior decor"
check_profile:
  class: mandatory_check
  label: "statics and tipping"
  gate_ids:
    - statics.equilibrium
    - stability.tipping
---

# Mechanical Statics, Tipping Stability & Load-Path Audit

## Trigger & Negative Scope

Load when designing or auditing a physical frame, stand, bracket, shelf, ladder, cart, ramp, tripod, or human-loaded structure for static equilibrium, center-of-gravity tipping margin, foot lift-off, or continuous load paths to ground.

- **Optional `ghw` seam:** Run `ghw gate --check <id> [--input <path|->] --json` for `statics.equilibrium` and `stability.tipping` (`0` pass; `1` fail witness -> exit `5`; `2` incomplete -> exit `4`). If `ghw` is absent, older than `0.2.0` (missing `--check`), or exits `2` (`incomplete` when `--input` is omitted without hanging stdin), run the inline Python template below.
- **Negative scope:** Exclude non-physical digital, commercial, or editorial topics; see the concrete exclusion ledger in `provenance/mech-statics-stability.json`.

## Physical Invariant

Every load-bearing assembly must satisfy three falsifiable SI invariants across worst-case eccentric payload placement and foreseeable horizontal push/pull forces:

1. **Rigid-body equilibrium with unilateral ground contact:** `||sum(F_i)|| <= eps_F` and `||sum(r_i x F_i + M_i)|| <= eps_M`, with every unbolted floor contact obeying `N_i >= 0` (zero phantom downward tension) and `||T_i|| <= mu_s * N_i`.
2. **Support-polygon overturning margin:** The combined center of gravity `p_CG` (structure plus payload) projects strictly inside the convex hull `Conv({p_foot_i})` of active ground contacts with minimum signed edge clearance `d_min > 0` and overturning safety factor `SF_tip = M_restoring / M_overturning >= SF_req` under both vertical eccentricity and applied lateral force `F_h`.
3. **Unbroken load path to ground:** Every external force and moment traces an explicit continuous path of axial tension, axial compression, shear, bending, and fastener/joint reactions to ground without an unbraced four-bar collapse mode or missing tension tie.

## Governing Equation

- **3D static equilibrium:** `sum(F_i) = 0`, `sum(r_i x F_i + M_i) = 0`.
- **Combined center of gravity (SI meters, kg):** `p_CG = sum(m_k * p_k) / sum(m_k)`, total gravity load `W_tot = g * sum(m_k)` (`g = 9.80665 m/s^2`).
- **Tipping moment about convex support-hull edge `(a -> b)`:** With inward unit normal `n_hat` in the ground plane, restoring moment is `M_restore = W_tot * d_edge` where `d_edge = (p_CG_xy - a) . n_hat`; overturning moment from horizontal force `F_h` at height `z_h` directed outward is `M_overturn = F_h * z_h`; tipping factor is `SF_tip = M_restore / M_overturn` and critical lateral tip force is `F_h_crit = W_tot * d_edge / z_h`.
- **Inclined strut / tie-bar reaction:** For a symmetric splayed leg pair at angle `theta` from horizontal carrying vertical load `V`, axial leg compression is `F_leg = V / (2 * sin(theta))` and outward horizontal thrust is `H = V / (2 * tan(theta))`, which MUST be resisted by a structural tension tie or verified minimum floor friction `mu_s_min * (V / 2) >= H`.
- **Referenced public standard identifiers (consult official texts for product-specific test loads; zero copied tables):** `ASME Y14.5`, `ISO 7173`, `ISO 7174`, `ANSI/BIFMA X5.1`, `ISO 14122`.

Inline offline Python 3 check template (pure stdlib, SI units — use when `ghw` is absent):

```python
import json, math

def check_tipping(feet_xy, masses_xyz_kg, lateral_N, lateral_z_m, g=9.80665):
    # feet_xy: CCW convex-hull vertices [(x, y), ...] in meters
    # masses_xyz_kg: [(m_kg, x_m, y_m, z_m), ...]
    m_tot = sum(m for m, _, _, _ in masses_xyz_kg)
    cx = sum(m * x for m, x, _, _ in masses_xyz_kg) / m_tot
    cy = sum(m * y for m, _, y, _ in masses_xyz_kg) / m_tot
    cz = sum(m * z for m, _, _, z in masses_xyz_kg) / m_tot
    w_tot = m_tot * g
    edge_margins = []
    n = len(feet_xy)
    for i in range(n):
        ax, ay = feet_xy[i]
        bx, by = feet_xy[(i + 1) % n]
        ex, ey = bx - ax, by - ay
        el = math.hypot(ex, ey)
        # Inward normal for CCW polygon: (-ey/el, ex/el)
        d_in = ((cx - ax) * (-ey) + (cy - ay) * ex) / el
        edge_margins.append(d_in)
    d_min = min(edge_margins)
    m_restore = w_tot * d_min
    m_overturn = max(0.0, lateral_N * lateral_z_m)
    sf_tip = float("inf") if m_overturn == 0.0 else (m_restore / m_overturn)
    status = "pass" if (d_min > 0.0 and sf_tip >= 1.5) else "fail"
    return {
        "units": "SI", "status": status, "cg_m": [round(cx, 4), round(cy, 4), round(cz, 4)],
        "d_min_m": round(d_min, 4), "m_restore_Nm": round(m_restore, 2),
        "m_overturn_Nm": round(m_overturn, 2), "sf_tip": round(sf_tip, 3),
    }

print(json.dumps(check_tipping([(-0.25,-0.25),(0.25,-0.25),(0.25,0.25),(-0.25,0.25)], [(20,0,0,0.6),(12,0.35,0,1.0)], 38.0, 1.0)))
```

## Validity Limits

- **Elastic drift:** Recompute if deflection shifts `p_CG` `>= 0.05 * d_min`.
- **Lift-off:** Drop `N_i < 0` feet; re-solve active ones.
- **Friction/dynamics:** Avoid `mu_s < 0.15` reliance; apply `DAF > 1`; check 3-foot envelopes.

## Synthetic Counterexample

Cart (`0.50 m` base, `20 kg`) extends `12 kg` shelf to `x=+0.35 m`: vertical passes (`d_min=0.119 m`), `38 N` pull gives `SF_tip=0.981`. **Fix:** widen base or interlock (`SF_tip >= 1.5`).

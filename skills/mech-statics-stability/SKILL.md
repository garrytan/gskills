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
      - "mechanism"
      - "folding"
      - "design a *"
      - "cantilever"
  - id: eccentric-human-load
    invariant: "Check unilateral floor contact under eccentric human loading"
    signals:
      - "human load"
      - "eccentric"
      - "frame"
      - "folding"
      - "sitting"
      - "stand"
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

Load when designing or auditing a physical frame, stand, bracket, shelf, ladder, cart, or human-loaded structure for static equilibrium, CG tipping margin, foot lift-off, or continuous load paths to ground.

- **Optional `ghw` seam:** Run `ghw gate --check <id> [--input <path|->] --json` for `statics.equilibrium` and `stability.tipping` (`0` pass; `1` fail -> exit `5`; `2` incomplete or `ghw < 0.2.0` -> exit `4` manual fallback without hanging stdin).
- **Negative scope:** Exclude non-physical digital, commercial, or editorial topics (see `provenance/mech-statics-stability.json`).

## Physical Invariant

1. **Rigid-body equilibrium & unilateral contact:** `||sum(F_i)|| <= eps_F`, `||sum(r_i x F_i + M_i)|| <= eps_M`, every unbolted floor contact `N_i >= 0` and `||T_i|| <= mu_s * N_i`.
2. **Support-polygon overturning margin:** Combined `p_CG` projects inside `Conv({p_foot_i})` with signed edge clearance `d_min > 0` and `SF_tip = M_restore / M_overturn >= SF_req`.
3. **Unbroken load path:** Trace every external load through tension, compression, shear, bending, and joints to ground with no unbraced collapse mode or missing tie.

## Governing Equation

- **Equilibrium & CG (SI m, kg):** `sum(F_i) = 0`, `sum(r_i x F_i + M_i) = 0`, `p_CG = sum(m_k * p_k) / sum(m_k)`, `W_tot = g * sum(m_k)` (`g = 9.80665 m/s^2`).
- **Tipping about hull edge `(a -> b)`:** Inward normal `n_hat`, `d_edge = (p_CG_xy - a) . n_hat`, `M_restore = W_tot * d_edge`, `M_overturn = F_h * z_h`, `SF_tip = M_restore / M_overturn`, `F_h_crit = W_tot * d_edge / z_h`.
- **Splayed strut reaction:** At angle `theta` from horizontal under vertical load `V`, `F_leg = V / (2 * sin(theta))` and outward thrust `H = V / (2 * tan(theta))` (resist with a tension tie or verified `mu_s_min * (V / 2) >= H`).
- **Standards (identifiers only):** `ASME Y14.5`, `ISO 7173`, `ISO 7174`, `ANSI/BIFMA X5.1`, `ISO 14122`.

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

- **Elastic CG drift:** Rigid-body formulas overstate tipping margin when frame deflection shifts `p_CG` outward by `delta_x >= 0.05 * d_min`; recompute equilibrium on the deflected coordinates.
- **Unilateral lift-off:** Linear reaction solvers that yield `N_i < 0` at an unbolted foot are physically invalid; drop the lifted contact and re-solve on the active contacts only.
- **Friction uncertainty & dynamic loads:** Never rely on floor friction alone to restrain leg splay on smooth tile/wood (`mu_s` can fall below `0.15`), and account for dynamic amplification (`DAF > 1`) when humans sit, step, or bump loads suddenly.
- **Indeterminate supports:** Frames with more than 3 non-collinear feet on uneven floors settle onto a 3-point subset; evaluate worst-case 3-foot tipping envelopes.

## Synthetic Counterexample

A wheeled workshop cart (`0.50 m` square wheelbase, `m_cart = 20 kg` at `z = 0.60 m`) has an upper pull-out shelf holding `m_load = 12 kg` extended to `x = +0.35 m` at `z = 1.00 m`. Because combined `x_CG = 0.131 m` stays inside the `0.25 m` half-wheelbase (`d_min = +0.119 m`), a vertical-only static check falsely passes. Adding a routine `38 N` horizontal pull at `z = 1.00 m` applies `M_overturn = 38.0 N*m > M_restore = 37.27 N*m` (`SF_tip = 0.981 < 1.0`), tipping the cart forward immediately. **Fix:** widen the front wheel stance or mechanically interlock upper shelves so `d_min` maintains `SF_tip >= 1.5` under horizontal pull.

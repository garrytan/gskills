---
name: mech-kinematics-constraints
version: 1.0.0
description: "Mechanism kinematics, linkage sweep, DOF, and exact constraint checks: planar and spatial Grübler-Kutzbach mobility, linkage and hinge trajectory sweep, dead-center toggle and snap-through geometry, and exact kinematic constraint versus over-constrained binding under manufacturing tolerance stack-up."
triggers:
  - "mechanism kinematics review"
  - "linkage degrees of freedom"
  - "grubler kutzbach mobility calculation"
  - "hinge trajectory sweep and interference"
  - "dead center toggle and snap through"
  - "exact constraint vs overconstraint"
  - "overconstrained hinge binding"
  - "four bar linkage transmission angle"
  - "mechanism tolerance stackup binding"
  - "kinematic constraint line of action"
  - "articulated linkage motion envelope"
tools:
  - read
mutating: false
proactive: on-request
failure_modes:
  - id: linkage-sweep-mobility
    invariant: "Verify Grubler-Kutzbach DOF and non-singular sweep closure"
    signals:
      - "folding"
      - "hinge"
      - "linkage"
      - "four-bar"
      - "kinematics"
      - "degrees of freedom"
  - id: articulated-load-geometry
    invariant: "Audit folding linkage sweep, toggle lock, and joint constraints"
    signals:
      - "folding chair"
      - "folding table"
      - "toggle lock"
      - "sits down"
      - "sitting"
      - "joint constraints"
  - id: overconstraint-binding
    invariant: "Check exact constraint independence to prevent tolerance binding"
    signals:
      - "exact constraint"
      - "overconstraint"
      - "over-constrained"
      - "binding"
      - "tolerance stack"
      - "dead center"
anti_triggers:
  - "buy a *"
  - "amazon review"
  - "under $"
  - "finite-state machine"
  - "animation easing"
  - "foreign-key constraint"
  - "css layout"
  - "layout constraints"
  - "marketing copy"
  - "retail comparison"
check_profile:
  class: mandatory_check
  label: "kinematics and DOF"
  gate_ids:
    - kinematics.sweep
    - kinematics.constraints
---

# Mechanism Kinematics, Mobility & Exact-Constraint Audit

## Trigger & Negative Scope

Load this skill whenever designing, auditing, or troubleshooting planar or spatial linkages, hinged assemblies, retractable supports, sliding guideways, toggle locks, or kinematic mounts for mobility (DOF), motion-sweep closure, dead-center/snap-through behavior, or over-constraint binding.

- **Optional `ghw` seam:** Run `ghw gate --check <id> [--input <path|->] --json` for `kinematics.sweep` and `kinematics.constraints` (`0` pass; `1` fail witness -> exit `5`; `2` incomplete -> exit `4`). If `ghw` is absent, older than `0.2.0` (missing `--check`), or exits `2` (`incomplete` when `--input` is omitted without hanging stdin), run the inline Python template below.
- **Negative scope:** Exclude non-physical digital, commercial, or editorial topics; see the concrete exclusion ledger in `provenance/mech-kinematics-constraints.json`.

## Physical Invariant

Every articulating or constrained mechanism must satisfy three falsifiable geometric invariants across its full motion range and manufacturing tolerance bounds:

1. **Intended mobility equals true kinematic DOF:** Driven input count `M_driven` equals true mechanism mobility `M_true` after explicitly classifying passive redundant constraints. `M_true > M_driven` leaves an uncontrolled collapse or rattle DOF; `M_true < M_driven` creates static over-constraint that forces elastic strain to assemble or actuate.
2. **Non-singular full-sweep closure & transmission angle:** Across every discrete step `q in [q_min, q_max]`, exact trigonometric loop-closure equations have real solutions with non-zero Jacobian determinant and transmission angle `mu` safely bounded away from `0 deg` and `180 deg` (unless intentionally driven past center onto a positive mechanical stop).
3. **Independent exact-constraint geometry:** Removing `C = 6 - M` spatial DOF requires `C` linearly independent constraint lines/planes—neither parallel, concurrent at a single point, nor coplanar—so thermal growth and bracket tolerances cannot jam the joint.

## Governing Equation

- **Planar Grübler-Kutzbach mobility:** `M = 3*(n - 1) - 2*j_1 - j_2`, where `n` is total links (including ground), `j_1` is 1-DOF lower pairs (revolute/prismatic), and `j_2` is 2-DOF higher pairs (cam/pin-in-slot).
- **Spatial Grübler-Kutzbach mobility:** `M = 6*(n - 1) - sum_k (6 - f_k)`, where `f_k` is the freedom of joint `k`.
- **Exact planar four-bar loop closure (ground `L_1`, crank `L_2`, coupler `L_3`, rocker `L_4`):**
  Diagonal `s(theta_2) = sqrt(L_1^2 + L_2^2 - 2*L_1*L_2*cos(theta_2))`;
  assembly exists iff `|L_3 - L_4| <= s <= L_3 + L_4`;
  transmission angle `mu = arccos((L_3^2 + L_4^2 - s^2) / (2*L_3*L_4))`.
- **Over-center toggle & snap-through sensitivity:** Near dead-center angle `alpha` from collinearity, force ratio scales as `F_out / F_in = cot(alpha)`. Axial compliance or joint clearance `delta_L` induces snap-through whenever `alpha <= arccos(1 - delta_L / L_eff)`.
- **Off-axis guideway binding limit:** A carriage of bearing span `L` driven at perpendicular offset `d` with sliding friction `mu_f` jams outright whenever `L <= 2 * mu_f * d`.
- **Referenced public standard identifiers (identifiers only; zero copied tables):** `ISO 3952-1`, `ISO 286-1`, `ASME Y14.5`.

Inline offline Python 3 check template (pure stdlib, SI units — use when `ghw` is absent):

```python
import json, math

def sweep_four_bar(L1, L2, L3, L4, deg_min, deg_max, step_deg=2.0, mu_min_req=30.0):
    assert step_deg > 0.0 and deg_max >= deg_min
    min_mu, max_mu, broken_angles, angles = 180.0, 0.0, [], []
    deg = float(deg_min)
    while deg < deg_max - 1e-9:
        angles.append(deg)
        deg += step_deg
    angles.append(float(deg_max))
    for deg in angles:
        t2 = math.radians(deg)
        s = math.hypot(L1 - L2 * math.cos(t2), L2 * math.sin(t2))
        cos_mu = (L3 * L3 + L4 * L4 - s * s) / (2.0 * L3 * L4)
        if cos_mu < -1.0 or cos_mu > 1.0:
            broken_angles.append(round(deg, 2))
        else:
            mu = math.degrees(math.acos(max(-1.0, min(1.0, cos_mu))))
            min_mu = min(min_mu, mu)
            max_mu = max(max_mu, mu)
    dev = min(min_mu, 180.0 - max_mu)
    ok = (not broken_angles) and (dev >= mu_min_req)
    return {
        "units": "SI", "status": "pass" if ok else "fail",
        "min_transmission_deg": round(min_mu, 2), "max_transmission_deg": round(max_mu, 2),
        "margin_from_dead_center_deg": round(dev, 2), "broken_angles_deg": broken_angles,
    }

print(json.dumps(sweep_four_bar(0.30, 0.12, 0.28, 0.22, 0.0, 120.0)))
```

## Validity Limits

- **Redundancy:** Coaxial hinges/parallelograms bind when bow or thermal growth exceeds clearance.
- **Large angles:** Sweep exact trig across full stroke plus link tolerances.
- **Toggle/friction:** Near `alpha -> 0`, compliance snaps through; dry tests mask lubricated drift.

## Synthetic Counterexample

Three collinear hinges on a `600 mm` flange give `M_GK=-9` (10 redundant): `0.8 mm` weld bow binds the center pin. **Fix:** two hinges (locating revolute + floating slotted/spherical).

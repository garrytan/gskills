---
name: decision-matrix
version: 1.0.0
description: "Evaluate a weighted multi-criteria decision matrix deterministically. Normalizes criterion weights, handles maximize and minimize criterion polarities, ranks candidates with per-criterion contributions, identifies Pareto-dominated candidates, and runs +/-20% weight sensitivity perturbations plus exact analytical rank-reversal crossover thresholds."
triggers:
  - "weighted decision matrix"
  - "weighted scoring grid robustness"
  - "score and rank candidates by weighted criteria"
  - "check decision matrix sensitivity for rank reversals"
  - "find Pareto-dominated candidates in this scoring grid"
  - "perturb criterion weights by 20 percent"
  - "multi-criteria vendor scoring matrix"
  - "normalize decision weights and check stability"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Weighted Decision Matrix & Sensitivity Analysis

Compute transparent multi-criteria rankings from a structured weighted scoring
table, detect strictly Pareto-dominated candidates, and test whether the top
pick holds under `+/-20%` single-criterion and simultaneous weight perturbations
plus exact analytical reversal thresholds.

## Quick Start

```bash
node skills/decision-matrix/scripts/matrix-eval.mjs --selftest --json
node skills/decision-matrix/scripts/matrix-eval.mjs skills/decision-matrix/examples/hello-matrix.json --json
```

## Input and CLI Flags

Pass a JSON file (or `-` for stdin) containing `title`, optional `scale`
(`{min, max}`, default `0..10`), optional `perturbation_pct` (default `20`),
`criteria[]` (`id`, `name`, `weight`, optional `direction: "higher" | "lower"`),
and `options[]` (`>= 2` items with `id`, `name`, and numeric `scores` map).

- `--perturbation <pct>`: override weight sensitivity band (default `20`, range `1..99`).
- `--json`: emit `weights_summary`, `ranking`, `winner`, `dominated_options`, `sensitivity` (`stability_status`, `scenarios`, `joint_reversals`, `reversal_thresholds`), and `findings`.
- `--fail-on <critical|high|medium|low|none>`: exit `5` when findings meet threshold (default `high`, e.g., tied winner or single-criterion `+/-20%` winner flip).
- `--disable <rule-id>` / `--config <json|file>` / `--out <path> [--force]`.

## Stability Checks

- Flags unnormalized raw weight sums, zero-weight criteria, zero-variance criteria, and single criteria holding `> 50%` of total weight.
- Identifies strictly Pareto-dominated candidates across all active criteria.
- Reports exact single-criterion percentage shift needed to flip `#1` to each challenger, plus simultaneous worst-case `+/-20%` stress tests.

## Errors

Exit codes follow the uniform skill CLI contract (`0` clean, `1` runtime/IO,
`2` usage/schema/no-clobber, `3` warnings only, `4` unavailable, `5` findings
at threshold). See [ERRORS.md](ERRORS.md) for every `GSKILLS_DECIDE_*` code.

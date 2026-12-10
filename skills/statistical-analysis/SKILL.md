---
name: statistical-analysis
version: 1.0.0
description: "Compute and verify statistical hypothesis tests, confidence intervals, Cohen's d magnitude, multiple-testing corrections, and sample-size or power calculations on A/B test metrics: Welch's t-test, Mann-Whitney U, Wilson binomial CI, two-proportion z-test, Pearson chi2 contingency, 2x2 Fisher exact, Benjamini-Hochberg FDR, Holm, Bonferroni, and MDE power sanity checks."
triggers:
  - "run a Welch t-test or Mann-Whitney U test"
  - "check A/B test statistical significance"
  - "compute Wilson confidence interval or Cohen's d"
  - "apply Benjamini-Hochberg FDR or Bonferroni correction"
  - "calculate sample size and statistical power"
  - "run Pearson contingency or Fisher exact test"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Statistical Analysis & Verification

Use this skill to compute or audit hypothesis tests, confidence intervals, Cohen's d magnitude,
multiple-testing adjustments, and A/B test sample-size/power calculations with exact
zero-dependency Node math. Never eyeball p-values or sample sizes in prose — run the script.

## Run a statistical check

Pass parameters via `--input <params.json>` or inline `--params '<json>'`:

```bash
node skills/statistical-analysis/scripts/stats-check.mjs welch-t \
  --params '{"a":[10,12,14,16,18],"b":[20,22,24,26,28]}' --json
```

Supported subcommands:
- `welch-t` — two-sample Welch t-test (raw `a,b` arrays or `n1,mean1,sd1,n2,mean2,sd2`), Welch-Satterthwaite `df`, CI, `cohens_d`, `hedges_g`, and small-sample skewness/kurtosis warning.
- `mann-whitney` — exact permutation p-value (small untied) or tie-corrected normal approximation + `rank_biserial`.
- `wilson-ci` — exact Wilson score binomial CI (`successes`, `trials`, `confidence`).
- `two-prop-z` — two-proportion z-test (`k1,n1,k2,n2`), difference CI, and `relative_lift`.
- `chi-square` — `r x c` Pearson contingency test, optional `yates: true`, Cramér's V, and Cochran expected-count warning.
- `fisher` — exact `2x2` Fisher test (`table: [[a,b],[c,d]]`) and odds ratio.
- `fdr` — Benjamini-Hochberg `bh_q_value`, `holm_p_value`, and `bonferroni_p_value`.
- `power` — solve required `n1,n2,total_n` OR achieved `power` and `mde_at_80_power` for `mode: "means"|"proportions"`.
- `batch` — run `checks[]` from one JSON spec and verify `expected` numeric claims (exit `5` on mismatch).

## Errors and self-test

Run `node skills/statistical-analysis/scripts/stats-check.mjs --selftest --json` to verify
golden-tested statistical primitives. See [ERRORS.md](ERRORS.md) for exit codes and errors.

---
name: pricing-model
version: 1.0.0
description: "Audit SaaS unit-economics pricing models deterministically from a JSON tier and cohort specification. Computes contribution margin, LTV, LTV:CAC, CAC payback months, breakeven customer volume, cohort retention payback, and price-by-churn or price-by-CAC sensitivity grids, while flagging arithmetic mismatches against deck figures and tier cannibalization across multi-tier SaaS packaging."
triggers:
  - "audit this SaaS pricing model"
  - "check unit economics and LTV:CAC"
  - "pricing tier table and cannibalization check"
  - "CAC payback and breakeven sensitivity"
  - "reconcile SaaS pricing math"
  - "cohort LTV and payback calculation"
  - "price by churn sensitivity grid"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Pricing Model & Unit Economics Audit

Run deterministic unit-economics verification on SaaS or product pricing tables,
tier structures, and retention cohorts. Requires structured numeric inputs
(tier prices, variable costs, CAC, churn, or cohort retention curves).

## Quick Start

```bash
node skills/pricing-model/scripts/pricing-check.mjs --selftest --json
node skills/pricing-model/scripts/pricing-check.mjs skills/pricing-model/examples/hello-pricing.json --sensitivity --json
```

## Input and CLI Flags

Pass a JSON model path (or `-` for stdin) matching `examples/hello-pricing.json`
(`currency`, optional fixed cost, `tiers[]` with tier pricing, variable cost, CAC,
churn, expansion, unit quotas, overage rate, active customers, and `claimed` deck
figures, plus optional `cohorts[]` with CAC, ARPU, unit-margin %, and retention curve).

- `--sensitivity`: include price-by-churn and price-by-CAC sensitivity grids and threshold breach counts.
- `--json`: emit structured JSON (`tiers`, `portfolio`, `cohorts`, `sensitivity`, `findings`, `effective_config`).
- `--fail-on <critical|high|medium|low|none>`: exit `5` when findings meet or exceed threshold (default `high`).
- `--disable <rule-id>` / `--config <json|file>`: customize rule thresholds or suppress specific rule IDs.
- `--out <path> [--force]`: atomically save the output; refuses existing paths unless `--force` is passed.

## Core Checks

- Unit economics: contribution profit, contribution margin %, net LTV, LTV:CAC, CAC payback, breakeven customers, blended MRR/ARR.
- Math consistency: verifies `claimed` deck metrics against recomputed values (`pricing/math-mismatch`).
- Tier structure: detects per-unit inversions (`pricing/tier-cannibalization`), narrow tier spacing, margin inversions, billing-cycle premiums, and overage undercutting.
- Cohort retention: computes empirical cumulative contribution-profit payback and flags non-monotonic retention curves.

## Errors

Exit codes follow the uniform skill CLI contract (`0` clean, `1` runtime/IO,
`2` usage/schema/no-clobber, `3` warnings only, `4` unavailable, `5` findings
at threshold). Structured error envelopes go to `stderr` only; see
[ERRORS.md](ERRORS.md) for every `GSKILLS_PRICING_*` code.

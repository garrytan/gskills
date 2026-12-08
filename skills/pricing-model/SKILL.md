---
name: pricing-model
version: 1.0.0
description: |
  Audit SaaS and product pricing models deterministically from a JSON tier and
  cohort specification. Computes gross margin, LTV, LTV:CAC, CAC payback
  months, break-even volume, cohort retention payback, and price-by-churn or
  price-by-CAC sensitivity grids, while flagging math mismatches against deck
  figures and tier cannibalization across Good-Better-Best plans.
triggers:
  - "audit this pricing model"
  - "check unit economics and LTV:CAC"
  - "pricing tier table and cannibalization check"
  - "CAC payback and break-even sensitivity"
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

Pass a JSON model path (or `-` for stdin) containing `currency`, optional
`fixed_monthly_cost`, `tiers[]` (`id`, `name`, `price_monthly`, optional
`price_annual`, `variable_cost_monthly`, `cac`, `monthly_churn_rate`, optional
`expansion_rate_monthly`, `included_units`, `overage_unit_price`,
`active_customers`, `claimed`), and optional `cohorts[]` (`id`, `cac`,
`arpu_monthly`, `gross_margin_pct`, `monthly_retention[]`).

- `--sensitivity`: include price-by-churn and price-by-CAC sensitivity grids and threshold breach counts.
- `--json`: emit structured JSON (`tiers`, `portfolio`, `cohorts`, `sensitivity`, `findings`, `effective_config`).
- `--fail-on <critical|high|medium|low|none>`: exit `5` when findings meet or exceed threshold (default `high`).
- `--disable <rule-id>` / `--config <json|file>`: customize rule thresholds or suppress specific rule IDs.
- `--out <path> [--force]`: atomically save the report; refuses existing paths unless `--force` is passed.

## Core Checks

- Unit economics: gross profit, gross margin %, gross/net LTV, LTV:CAC, CAC payback months, break-even customers, blended portfolio MRR/ARR.
- Math consistency: verifies `claimed` deck metrics against recomputed values (`pricing/math-mismatch`).
- Tier structure: detects per-unit price inversions (`pricing/tier-cannibalization`), narrow tier spacing, margin inversions, annual price premiums, and overage undercutting.
- Cohort retention: computes empirical cumulative gross-profit payback and flags non-monotonic retention curves.

## Errors

Exit codes follow the uniform skill CLI contract (`0` clean, `1` runtime/IO,
`2` usage/schema/no-clobber, `3` warnings only, `4` unavailable, `5` findings
at threshold). Structured error envelopes go to `stderr` only; see
[ERRORS.md](ERRORS.md) for every `GSKILLS_PRICING_*` code.

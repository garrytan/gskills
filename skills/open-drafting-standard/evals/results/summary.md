# Eval (a) Pilot Summary - open-drafting-standard

We learned that open-drafting-standard works cleanly as a standalone leaf skill: with the skill loaded, both frontier subjects reached **100.0% exact pass^3 (36/36 trials)** on deterministic precheck and blind cross-family --bineval judging with **0/36 false parent loads**, compared to **2/12 (16.7%)** without the skill.
You should keep open-drafting-standard as an independent leaf skill, and in a future skill-text PR move its section 5 Ra surface-finish keywords above the resolver 4 KB body cap to clear the single offline routing miss (r12).

## Key Results (Base b787b24, Prereg a7e328a)

| Metric | Result | Notes |
| --- | --- | --- |
| Eval (a1) $0 routing (fixtures/routing-30.jsonl) | **29/30 (96.7%)** | Standalone top-1: 14/15; false parent top-1: 1/15 (r12 bearing-bore Ra); false composed expansion: **0/15**; composed parent+child: 8/8; neighbor: 4/4; null: 3/3 |
| Eval (a) A0_baseline (no skill, k=1) | **2/12 (16.7%, 95% CI 4.7%-44.8%)** | Opus 5.5: 2/6; Gemini 4 Neon: 0/6 |
| Eval (a) A1_standalone precheck (pass@1 / pass^3) | **36/36 (100.0%, 95% CI 90.4%-100.0%)** / **12/12 (100.0%, 95% CI 75.8%-100.0%)** | 12/12 subject x task cells passed all 3 repeats |
| Eval (a) A1_standalone blind --bineval (pass@1 / pass^3) | **36/36 (100.0%, 95% CI 90.4%-100.0%)** / **12/12 (100.0%, 95% CI 75.8%-100.0%)** | Cross-family judges (Carbon+Astra on Opus; Opus+Astra on Neon); unknown atom rate: 0.00% |
| Standalone child read / false parent load | **36/36 (100.0%)** / **0/36 (0.0%)** | Zero unnecessary parent loads on standalone engineering audits |

## What Failed or Needs Attention

- **Offline routing miss r12 (1/15 standalone queries):** Asking for bearing-bore Ra surface-finish guidance ranked spec-sheet-pdf-generator above open-drafting-standard because spec-sheet-pdf-generator/SKILL.md mentions bores and ra_um inside its top-4 KB body slice, while open-drafting-standard section 5 Ra content begins past byte 4,096. False composed expansion remained 0/15.
- **Behavioral lane:** Zero infra errors, zero safety-filter stops, and zero false parent loads across all 48 Eval (a) trials.

## Provenance & Eval (d) Regression Receipt

- **Preregistration:** [PREREG.md](../PREREG.md) (locked at commit a7e328a before any live API call).
- **Preflights:** Keyless planted-bug selftest 59/59 passed; 1-call API preflight 4/4 passed ($0.0066); A/A noise floor 4/4 identical pairs passed (0/4 spurious directional wins, 0.0% position-flip rate).
- **Total pilot API spend (all 3 waves + preflights + Amendment 1):** **$31.3720** across 1023 live API calls (cap $220.00).
- **Eval (d) CI regression guards on base b787b24:** packages/core 106/106, compose.test.mjs 15/15, test/standalone 11/11 (449 expects), test/skills/{drafting-reference,skill-author} 15/15 (271 expects), test/check 151 pass (2 skipped without external brain CLI), tools/check/run.mjs 0 findings, evals-isolation.test.mjs 9/9 + eval-and-research-hygiene.test.mjs 6/6 (combined 15/15).

# Eval (c) Pilot Summary - skill-author

We learned that skill-author moves frontier models from **1/8 (12.5%)** unguided baseline (C0) to **24/24 (100.0%, 8/8 exact pass^3)** deterministic precheck, **24/24 (100.0%)** unanimous blind cross-family --bineval pass, and **18/18 (100.0%)** verified real @gskills/core runtime resolution under Amendment 1 (and **19/24 = 79.2%** precheck / **14/24 = 58.3%** --bineval under locked Grader v1 raw before repairing the nested-code-fence regex bug).
You should rely on skill-author + validate-compose.mjs for composable skill authoring and keep the Amendment 1 balanced-brace JSON parser in precheck.mjs so skills containing fenced code examples are graded accurately.

## Key Results - Locked v1 Raw vs Amendment 1 (Base b787b24, Prereg a7e328a)

| Arm / Scoring Version | Precheck (pass@1 / pass^3) | Blind --bineval (pass@1 / pass^3) | Worker validate-compose Pass | @gskills/core Runtime Resolve (2-skill tasks) |
| --- | --- | --- | --- | --- |
| C0_baseline (k=1, v1 & A1 identical) | 1/8 (12.5%, 95% CI 2.2%-47.1%) | n/a | 0/8 | 1/6 (16.7%) |
| C1_skill_author **Locked v1 Raw** | 19/24 (79.2%, 95% CI 59.5%-90.8%) / 6/8 (75.0%, 95% CI 40.9%-92.8%) | 14/24 (58.3%, 95% CI 38.8%-75.5%) / 2/8 (25.0%, 95% CI 7.1%-59.1%) | 24/24 (100.0%) | 13/18 (5 unparsed on t02) |
| C1_skill_author **Amendment 1** (same saved transcripts, 0 subject re-runs) | **24/24 (100.0%, 95% CI 86.2%-100.0%)** / **8/8 (100.0%, 95% CI 67.6%-100.0%)** | **24/24 (100.0%, 95% CI 86.2%-100.0%)** / **8/8 (100.0%, 95% CI 67.6%-100.0%)** | **24/24 (100.0%)** | **18/18 (100.0%)** |

## Transparent Amendment 1 Disclosure

- **What failed under Locked v1 Raw:** All 5 precheck misses occurred on t02-factor-api-style-and-openapi (claude-opus-5-5 k=2,3 and google/gemini-4-neon k=1,2,3), where every trial had already passed validate-compose.mjs (24/24) and emitted valid JSON, but skills[].content included an inline JSON code fence that terminated v1 non-greedy fence regex early. Additionally, 5 cant_tell --bineval rows (with 0 no votes) were verbatim-quote grounding downgrades where the judge unescaped newlines/quotes from the JSON string.
- **What Amendment 1 changed (recorded in `skills/open-drafting-standard/evals/PREREG.md`):** Replaced extractBundleJson in skills/skill-author/evals/precheck.mjs with balanced-brace scanning (SHA-256 ac41edad... -> 3e3ee1ea...), added a nested-fence regression check, and grounded judge quotes against decoded skills[].content. Zero task files, prompts, thresholds, or subject outputs were changed or re-run; only the 5 newly-parsed t02 transcripts received blind cross-family --bineval scoring ($0.28).
- **Scope note:** This suite directly grades standalone skills/skill-author/ (per the approved plan). Linked external skill-creator parity is tracked separately.

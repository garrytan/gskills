# Resolver bench: checkpoint-794-picker-all-sets

Direct held-out confirmation of GBrain `v0.60.794.0` (`54bee78af91a`) with the model picker (`anthropic:claude-haiku-5-5`, prompt version `1`, `PICKER_FULL_CATALOG_MAX = 300`) on all optional sets (182-245 indexed skills), at gskills commit `77e6d0ca70ba` with `gstack` `50cc296`. Kept outside `bench/gate.json` per Amendment 22 item 3.

- **GBrain `stable` tag at run time:** `true` (`refs/tags/stable` -> tag `c7d55c1fc532` -> commit `54bee78af91a07f14aee87af707d9a72a7592f32`, promoted `2026-12-02T13:29:38Z`; verified live before at `2026-12-03T08:06:25Z` and after at `2026-12-03T08:56:16Z`).
- **Release bars verdict:** **PASS (4/4 setups)** (Bar 1: right skill >= 70% point estimate; Bar 2: shown-when-none upper 95% Wilson <= 20%; size >= 400 skill, >= 300 no-skill, >= 1/3 task-list share).
- **Total paid API spend (this install):** `$1.6762` settled (`$1.6763` ledger) across 6256 calls (99.94% cache-hit calls, 99.74% input tokens cached).
- **Scope note:** Contains the 4 `--sets all` catalogs only (`rows-<setup>-with-sets.jsonl`) so default-catalog API calls are not duplicated; see `bench/results/checkpoint-794-picker` for the default-install picker run.

## Held-out accuracy and release bars

| Setup | Indexed / offered skills | Right skill (held-out) | 95% Wilson CI | Shown when none | 95% Wilson CI | Paired vs plain right skill | Paired vs plain shown when none | Release bars |
|---|---|---|---|---|---|---|---|---|
| claude-code | 182 / 182 | 907/1076 (84.2%) | 81.9% to 86.4% | 21/456 (4.7%) | 3.0% to 7.0% | +21.8 pts (+18.6 to +25.0; +290/-55) | -47.8 pts (-52.4 to -43.0; +2/-220) | pass |
| claude-code+gstack | 245 / 245 | 900/1076 (83.6%) | 81.3% to 85.8% | 20/456 (4.4%) | 2.8% to 6.7% | +26.3 pts (+23.2 to +29.5; +322/-38) | -59.2 pts (-63.6 to -54.4; +1/-271) | pass |
| codex | 182 / 182 | 960/1076 (89.2%) | 87.2% to 91.0% | 24/456 (5.3%) | 3.5% to 7.8% | +26.7 pts (+23.8 to +29.7; +312/-24) | -47.1 pts (-51.7 to -42.3; +2/-217) | pass |
| codex+gstack | 244 / 244 | 921/1076 (85.5%) | 83.3% to 87.6% | 20/456 (4.4%) | 2.8% to 6.7% | +24.5 pts (+21.5 to +27.5; +294/-30) | -49.5 pts (-54.2 to -44.6; +4/-230) | pass |

## Per-phrasing breakdown (held-out)

| Setup | skill-text right skill | task-list right skill | skill-text shown when none | task-list shown when none | Task-list share |
|---|---|---|---|---|---|
| claude-code | 416/501 (83.0%) | 491/575 (85.3%) | 8/184 (4.4%) | 13/272 (4.8%) | 55.3% |
| claude-code+gstack | 425/501 (84.8%) | 475/575 (82.6%) | 8/184 (4.4%) | 12/272 (4.5%) | 55.3% |
| codex | 462/501 (92.2%) | 498/575 (86.6%) | 10/184 (5.5%) | 14/272 (5.2%) | 55.3% |
| codex+gstack | 449/501 (89.6%) | 472/575 (82.0%) | 8/184 (4.4%) | 12/272 (4.5%) | 55.3% |

## Picker telemetry, latency, caching, and spend

| Setup | Model | Answered / attempted | Fallbacks (by code) | Latency median / p95 (ms) | Cache hit calls / input tokens | Settled USD (/1k) | Ledger USD (/1k) |
|---|---|---|---|---|---|---|---|
| claude-code | `anthropic:claude-haiku-5-5` | 1555/1564 | 9 (parse_failed: 2, no_known_ids: 7) | 493 / 660 | 99.94% / 99.72% | $0.3851 ($0.246) | $0.3851 ($0.246) |
| claude-code+gstack | `anthropic:claude-haiku-5-5` | 1562/1564 | 2 (no_known_ids: 1, parse_failed: 1) | 514 / 684 | 99.94% / 99.75% | $0.4395 ($0.281) | $0.4395 ($0.281) |
| codex | `anthropic:claude-haiku-5-5` | 1563/1564 | 1 (parse_failed: 1) | 494 / 656 | 99.94% / 99.71% | $0.3638 ($0.233) | $0.3637 ($0.233) |
| codex+gstack | `anthropic:claude-haiku-5-5` | 1556/1564 | 8 (parse_failed: 8) | 488 / 660 | 99.94% / 99.77% | $0.4879 ($0.312) | $0.4879 ($0.312) |

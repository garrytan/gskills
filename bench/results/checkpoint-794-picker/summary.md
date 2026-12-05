# Resolver bench: checkpoint-794-picker

Direct held-out confirmation of GBrain `v0.60.794.0` (`54bee78af91a`) with the model picker (`anthropic:claude-haiku-5-5`, prompt version `1`, `PICKER_FULL_CATALOG_MAX = 300`) on default install (110-173 indexed skills), at gskills commit `77e6d0ca70ba` with `gstack` `50cc296`. Kept outside `bench/gate.json` per Amendment 22 item 3.

- **GBrain `stable` tag at run time:** `true` (`refs/tags/stable` -> tag `c7d55c1fc532` -> commit `54bee78af91a07f14aee87af707d9a72a7592f32`, promoted `2026-12-02T13:29:38Z`; verified live before at `2026-12-03T08:06:25Z` and after at `2026-12-03T08:56:16Z`).
- **Release bars verdict:** **PASS (4/4 setups)** (Bar 1: right skill >= 70% point estimate; Bar 2: shown-when-none upper 95% Wilson <= 20%; size >= 400 skill, >= 300 no-skill, >= 1/3 task-list share).
- **Total paid API spend (this install):** `$1.0748` settled (`$1.7932` ledger) across 6256 calls (99.95% cache-hit calls, 99.63% input tokens cached).

## Held-out accuracy and release bars

| Setup | Indexed / offered skills | Right skill (held-out) | 95% Wilson CI | Shown when none | 95% Wilson CI | Paired vs plain right skill | Paired vs plain shown when none | Release bars |
|---|---|---|---|---|---|---|---|---|
| claude-code | 110 / 110 | 488/633 (77.0%) | 73.6% to 80.2% | 48/456 (10.6%) | 8.0% to 13.7% | +23.6 pts (+19.6 to +27.7; +178/-28) | -33.9 pts (-38.4 to -29.5; +2/-157) | pass |
| claude-code+gstack | 173 / 173 | 493/633 (77.8%) | 74.4% to 81.0% | 16/456 (3.6%) | 2.1% to 5.7% | +31.5 pts (+27.4 to +35.6; +217/-17) | -55.4 pts (-60.0 to -50.7; +1/-254) | pass |
| codex | 110 / 110 | 561/633 (88.6%) | 85.9% to 90.9% | 16/456 (3.6%) | 2.1% to 5.7% | +35.2 pts (+30.9 to +39.4; +243/-20) | -41.0 pts (-45.7 to -36.3; +3/-190) | pass |
| codex+gstack | 172 / 172 | 543/633 (85.7%) | 82.8% to 88.3% | 18/456 (4.0%) | 2.5% to 6.2% | +33.8 pts (+29.6 to +37.9; +232/-18) | -44.0 pts (-48.7 to -39.3; +2/-203) | pass |

## Per-phrasing breakdown (held-out)

| Setup | skill-text right skill | task-list right skill | skill-text shown when none | task-list shown when none | Task-list share |
|---|---|---|---|---|---|
| claude-code | 316/363 (87.0%) | 172/270 (63.7%) | 35/184 (19.1%) | 13/272 (4.8%) | 49.8% |
| claude-code+gstack | 322/363 (88.7%) | 171/270 (63.3%) | 5/184 (2.8%) | 11/272 (4.1%) | 49.8% |
| codex | 339/363 (93.3%) | 222/270 (82.2%) | 6/184 (3.3%) | 10/272 (3.7%) | 49.8% |
| codex+gstack | 329/363 (90.6%) | 214/270 (79.2%) | 6/184 (3.3%) | 12/272 (4.5%) | 49.8% |

## Picker telemetry, latency, caching, and spend

| Setup | Model | Answered / attempted | Fallbacks (by code) | Latency median / p95 (ms) | Cache hit calls / input tokens | Settled USD (/1k) | Ledger USD (/1k) |
|---|---|---|---|---|---|---|---|
| claude-code | `anthropic:claude-haiku-5-5` | 1422/1564 | 142 (parse_failed: 4, timeout: 135, no_known_ids: 3) | 531 / 1500 | 99.93% / 99.54% | $0.2192 ($0.140) | $0.8234 ($0.526) |
| claude-code+gstack | `anthropic:claude-haiku-5-5` | 1561/1564 | 3 (parse_failed: 2, no_known_ids: 1) | 503 / 676 | 100.00% / 99.70% | $0.2910 ($0.186) | $0.2910 ($0.186) |
| codex | `anthropic:claude-haiku-5-5` | 1561/1564 | 3 (parse_failed: 3) | 458 / 630 | 99.94% / 99.54% | $0.2221 ($0.142) | $0.2220 ($0.142) |
| codex+gstack | `anthropic:claude-haiku-5-5` | 1534/1564 | 30 (parse_failed: 12, timeout: 16, no_known_ids: 2) | 474 / 669 | 99.94% / 99.70% | $0.3425 ($0.219) | $0.4567 ($0.292) |

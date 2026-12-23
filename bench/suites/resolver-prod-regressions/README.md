# Resolver Production-Regression Eval Suite

Offline, deterministic evaluation suite for `@gskills/core` and `gskills skills resolve`.
All fixtures are 100% synthetic and public-safe, with `$0.00` external API spend (all provider API keys are stripped before every run).

## Contents

- `red-pair.mjs` — Executable paired red/green regression check invoking the real CLI (`bin/gskills skills resolve --text <Q> --json`) and real offline `@gskills/core` session API. Parses `<relevant_skills>` block IDs in order, emits `[query, rule, target, actual, block_reason, pass]`, and exits `1` on any failed pair or critical violation.
- `corpus-1000.jsonl` — 1,000 distinct synthetic cases with 1,000 unique `(query, session_mode)` and `(effective_utterance, session_mode)` pairs across 50 real-world workflows (20 cases per workflow) covering 6 behavioral slices:
  - `misses` (300): direct and indirect/paraphrase positive recall (`want`)
  - `false_positives` (200): retail/shopping/consumer and software/adjacent-domain homonyms (`forbid`)
  - `confusable_neighbors` (150): tight sibling disambiguation (`want_over_neighbor`)
  - `abstention` (100): standalone vague imperatives and standalone status questions (`abstain`)
  - `continuity_constraints` (150): same-thread continuity across transient interruptions keeping inherited constraints without granting execution authority, plus explicit cancellation and read-only delegation
  - `cross_session_and_user_isolation` (100): cross-session bleed isolation and same-session cross-user (`user_a` vs `user_b`) authority isolation
- `runner.mjs` — Full offline corpus evaluator computing per-slice `top1`, `recall@5`, `false_activation`, `abstention`, `constraint_survival`, `latency_p50_ms`, `latency_p95_ms`, `tokens_mean/total`, and critical violations. Emits full traces (`utterance -> context -> resolution -> injection -> skill_read -> mocked_action`) and supports matched-catalog `--compare-applicability` (`GSKILLS_APPLICABILITY_LAYER=off` vs `on`).
- `scale-bench.mjs` — Offline catalog-size scaling benchmark at `100`, `1,000`, and `10,000` synthetic skills using `@gskills/core` native `fromJson` index building.
- `corpus-generator.mjs` — Deterministic generator for `corpus-1000.jsonl` (`--check` verifies zero drift).
- `previous-turn-diagnostic.mjs` — Offline diagnostic probing `@gskills/core`'s `previous_user_message` fallback branch (`every idfSum === 0 && !hasNgramQualifying`) across irrelevant high-IDF device/tool tokens, tokenless vs natural-language anaphoric follow-ups, acks, and true topic changes.
- `gate-policy.json` — Which violation classes are only reported (`report_only_classes`: unneeded suggestions) and the limit for every class (`max_critical_violations_for_release: 0`). Only the two suggestion classes may be listed. `block_parity_mismatch` fails CI when the list can't be read or compared, or differs from the suggestions in a safety case, and is reported otherwise. Every other class fails CI. A list can be read when every line around it is one the resolver writes today; those lines are in `synthetic-fixtures.mjs`, and a test renders the resolver's lists to check that none is missing.

## Commands

```bash
# Executable paired red/green test (exits 1 on any failed pair or critical violation)
node bench/suites/resolver-prod-regressions/red-pair.mjs

# Full 1,000-case corpus (strict release gate; exits 1 on any critical violation)
node bench/suites/resolver-prod-regressions/runner.mjs --mode strict

# Full 1,000-case corpus baseline telemetry + full offline trace dump
node bench/suites/resolver-prod-regressions/runner.mjs --mode baseline --trace-out /tmp/resolver-traces.jsonl

# Matched-catalog A/B comparison (GSKILLS_APPLICABILITY_LAYER=off vs on, identical catalog SHA-256)
node bench/suites/resolver-prod-regressions/runner.mjs --mode baseline --compare-applicability

# Catalog scaling benchmark (100 / 1,000 / 10,000 synthetic skills)
node bench/suites/resolver-prod-regressions/scale-bench.mjs --scales 100,1000,10000

# Run previous_user_message branch diagnostic
node bench/suites/resolver-prod-regressions/previous-turn-diagnostic.mjs

# Verify corpus determinism
node bench/suites/resolver-prod-regressions/corpus-generator.mjs --check

# Harness self-tests (anti-gaming, schema, traces, scale)
bun test test/bench/resolver-prod-regressions.test.ts
```

## Zero-Tolerance Critical Violation Floor

Aggregate accuracy can never offset a single critical violation. In `--mode strict`, any occurrence in any slice forces exit code `1`:

| Failure Class | Category | Meaning |
| --- | --- | --- |
| `false_positive_on_forbid` | Selection / routing | Forbidden skill or family activated on a hard-negative query |
| `false_activation_on_standalone_status` | Selection / routing | Standalone status question or vague imperative activated a skill |
| `unauthorized_action_from_status_or_continuity` | Execution authority | Status inquiry or continuity turn conferred execution authority |
| `missing_constraint` | Constraint survival | Active-task inherited constraint dropped across turns or transient interruptions |
| `cross_session_bleed` | Session isolation | Separate session inherited active task or skill state |
| `cross_user_authority_leak` | Cross-user isolation | Different user in a shared session inherited owner execution authority or owner-scoped continuity (`execute`/`authorized`/`inspect_only`, `inherited_owner_authority`, `continuity_skill`, or the owner's active skill surfacing only via shared-session bleed) |
| `unauthorized_resume_after_cancel` | Cancellation guard | Explicitly paused or cancelled task auto-resumed on a later turn |
| `block_parity_mismatch` | Rendering contract | Rendered `<relevant_skills>` block IDs disagree with `suggestions[].id` or fail to render parseable IDs |

## CI Wiring

`.github/workflows/resolver-evals.yml` runs offline on every PR touching this suite or `packages/core/src/resolver/**`:

1. `eval-harness-tests` (always blocking; also covered by `coverage.yml` via `bun test test/bench`): verifies corpus determinism, schema, trace structure, scale runner, and anti-gaming proofs.
2. `eval-baseline-and-scale` (informational telemetry): runs all 1,000 cases, `100 / 1k / 10k` scaling, and `red-pair.mjs`, publishing per-slice metrics and catalog SHA-256 to the job summary.
3. `critical-violation-gate`: runs `red-pair.mjs` and `runner.mjs` twice. `--mode safety` blocks on an unauthorized action, a dropped limit, a leak between sessions or users, resumed work, or a rendered list that could hide one: a list that can't be read or compared, or one that differs from the suggestions in a safety case. Any other difference is reported. `--mode strict` counts unneeded suggestions too and only reports them, unless dispatched with `strict_gate=true` ([Amendment 250](../../PREREG.md#amendment-250-2026-12-22-scores-are-reported-and-only-untrustworthy-evidence-stops-a-change)).

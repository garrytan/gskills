# Deterministic Synthetic QA Benchmark (`mr-synth-qa-v1`)

**Takeaways:**
- Every benchmark question combines two fresh, independent synthetic facts (one scoped read-only GBrain MCP lookup and one distinct peer-agent exchange) into an exact SHA-256 answer string, removing Markdown parsing and judge ambiguity.
- A right answer alone never counts as `verified_correct`: without valid trusted receipts for both legs, the fail-closed verifier classifies it as `correct_but_unverified` and halts stage progression.
- Concurrency is measured strictly by a sweep-line over `kind: "inference"` intervals, reporting `peak_overlapping_distinct_workers`, `peak_overlapping_requests`, and `unique_peer_relationships` separately, and labeling `concurrency_basis` honestly without over-claiming simultaneous model execution.

## Architecture

- [generator/generate-run.mjs](generator/generate-run.mjs) — Deterministic run generator for stages `1`, `5`, `20`, and `100` (supports CSPRNG live seeds and explicit seeds for reproducible offline runs). Emits four isolated files:
  - `public_tasks.json` (worker-visible: `run_id`, `stage`, `question_id`, `assignment_id`, `worker_id`, `peer_worker_id`, `gbrain_lookup_key`, `question_prompt`; zero secrets or expected answers)
  - `gbrain_seed_records.json` (Leg 1 facts loaded into scoped read-only GBrain MCP; written atomically with mode `0600`)
  - `peer_seed_records.json` (Leg 2 facts keyed by `peer_worker_id`; written atomically with mode `0600`)
  - `answer_keys.json` (coordinator/verifier-only; written atomically with mode `0600`)
- [worker/solve-task.mjs](worker/solve-task.mjs) — Pure worker task solver with zero references to `answer_keys.json` or `verifier/`.
- [verifier/schema.mjs](verifier/schema.mjs) — Strict plain JSON validator for `{ "question_id": string, "answer": string }` (rejects missing/extra/duplicate keys, non-strings, empty strings, prototype keys, and `question_id` mismatches).
- [verifier/concurrency.mjs](verifier/concurrency.mjs) — Deterministic half-open `[start_ms, end_ms)` sweep-line over `kind: "inference"` intervals (excluding `queued`, `waiting_for_peer`, and `launched_workers`), separating evaluated-worker vs responding-agent concurrency and labeling `concurrency_basis`.
- [verifier/stage-gate.mjs](verifier/stage-gate.mjs) — Frozen `1 -> 5 -> 20 -> 100` progression rules and per-stage Markdown summary formatter.
- [verifier/verify-run.mjs](verifier/verify-run.mjs) — Fail-closed coordinator verifier enforcing Correctness, Participation, Concurrency, Cost, and Stage Gate checks.
- [harness/simulate-run.mjs](harness/simulate-run.mjs) — Zero-spend offline simulation runner verifying stages `1`, `5`, `20`, and `100` end-to-end.

## Verification Contract

### 1. Correctness & Strict Schema
- Worker output must be a plain JSON object with exactly two string keys: `question_id` and `answer`.
- Exact string match against `answer_keys.json` for `(run_id, assignment_id, question_id, worker_id)` inside `run_window`.
- Mutually exclusive per-assignment partition: `verified_correct`, `correct_but_unverified`, `incorrect`, and `missing` (`assigned = verified_correct + correct_but_unverified + incorrect + missing`).
- Duplicate submissions for the same `(run_id, question_id)` increment `duplicates`, never cherry-pick a passing attempt over a failing/conflicting one, and halt the stage gate.

### 2. Participation (Trusted Two-Source Receipts)
- **Leg 1 (Scoped GBrain MCP retrieval log):** Requires a `trusted: true` record matching `run_id`, `assignment_id`, `question_id`, `worker_id`, `gbrain_slug`/`gbrain_lookup_key`, `ok: true`, `status: 200`, `byte_length > 0`, timestamp in `[run_window.start_ms, min(run_window.end_ms, submitted_at_ms)]`, and a read-only tool in the 8-tool allowlist (`search`, `query`, `get_page`, `fetch`, `resolve_skills`, `list_skills`, `get_skill`, `get_skill_asset`).
- **Leg 2 (Peer-agent exchange log):** Requires a `trusted: true` record matching `run_id`, `assignment_id`, `question_id`, `worker_id`, distinct `peer_worker_id` (`peer_worker_id !== worker_id`), `ok: true`, `delivered: true`, `replied: true`, `reply_byte_length > 0`, and valid timestamps within the run window before submission.
  - **Stage 1:** Pairs `1` evaluated worker (`worker-001`) with `1` independent responding agent (`responder-001`). Both agents' costs are counted in `actual_cost_usd` and `cost_per_verified_correct_usd`, and evaluated-worker vs responding-agent concurrency is reported separately. Any 1-worker infrastructure smoke test (`run_mode: "infra_smoke"` or zero responding agents) is explicitly excluded from two-source participation verdicts (`participation_verdict: "excluded_infra_smoke"`).
  - **Stages 5 / 20 / 100:** Require actual distinct participating workers from `evaluated_workers` (`peer_worker_id !== worker_id`, never a coordinator impersonating a peer).
- **Hard invariant:** An exact answer lacking either valid trusted receipt is always classified `correct_but_unverified` and never counted as `verified_correct`.

### 3. Concurrency & Honest Telemetry Labeling
- Sweep-line runs strictly over valid in-window `kind: "inference"` intervals for rostered agents, using half-open `[start_ms, end_ms)` semantics (end events precede start events at equal timestamps).
- Reports `peak_overlapping_distinct_workers`, `peak_overlapping_requests`, `evaluated_worker_concurrency`, `responding_agent_concurrency`, and `unique_peer_relationships` (distinct verified `(worker_id, peer_worker_id)` pairs).
- `concurrency_basis` is `simultaneous_inference_intervals` (`simultaneous_model_execution_proven: true`) only when `telemetry_source === "provider_gateway_intervals"`, `clock_domain === "single_coordinator_monotonic_utc"`, `clock_skew_bound_ms <= 100`, `telemetry_coverage === 1`, and `invalid_telemetry_intervals === 0`. Otherwise it is labeled `request_level_only` or `unverified` with `simultaneous_model_execution_proven: false`.

## Frozen Stage Progression Gate

Hard zero-tolerance halts on every stage: `two_source_participation_eligible !== true`, `correct_but_unverified > 0`, `duplicates > 0`, `missing > 0`, `unmatched_submissions > 0`, `foreign_run_submissions > 0`, `out_of_window_submissions > 0`, `telemetry_coverage !== 1`, `invalid_telemetry_intervals > 0`, non-empty `telemetry_errors`, invalid `concurrency_basis`, `actual_cost_usd > stage_cap_usd`, cumulative 5/20/100 spend `> $87.04`, or `leaked_vms > 0`.

| Stage | Roster | Min Verified Correct | Min Peak Distinct Workers | Stage Budget Cap (USD) | Cumulative 5/20/100 Cap (USD) |
| --- | --- | --- | --- | --- | --- |
| 1 | 1 evaluated + 1 responder | 1 / 1 (100%) | 0 (100% coverage required) | $2.24 | n/a |
| 5 | 5 participating workers | 5 / 5 (100%) | 2 | $3.48 | $87.04 |
| 20 | 20 participating workers | 19 / 20 (95%) | 5 | $13.93 | $87.04 |
| 100 | 100 participating workers | 95 / 100 (95%) | 10 | $69.63 | $87.04 |

## Per-Stage Report Fields

Every per-stage JSON report includes: `assigned`, `completed`, `verified_correct`, `missing`, `duplicates`, `incorrect`, `correct_but_unverified`, `unique_peer_relationships`, `unique_peer_relationships_unordered`, `peak_overlapping_distinct_workers`, `peak_overlapping_requests`, `evaluated_worker_concurrency`, `responding_agent_concurrency`, `concurrency_basis`, `simultaneous_model_execution_proven`, `telemetry_source`, `clock_domain`, `clock_skew_bound_ms`, `telemetry_coverage`, `elapsed_wall_ms`, `actual_cost_usd`, `cost_breakdown`, `cost_per_verified_correct_usd` (`null` when `verified_correct === 0`), `stage_gate_pass`, and `halt_reasons`.

## Running Offline

```bash
# Zero-spend deterministic simulation across stages 1, 5, 20, and 100
node benchmarks/mr-synth-qa-v1/harness/simulate-run.mjs --stage all --markdown

# Run full test suite on Node 24 and Bun 1.4.4
node --test benchmarks/mr-synth-qa-v1/tests/*.test.mjs
bun test benchmarks/mr-synth-qa-v1/tests
```

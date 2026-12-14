# Synthetic Skill-Edit Benchmark (`mr-synth-skill-edit-v1`)

- **What this benchmark measures:** Clean-room, harness-agnostic evaluation of skill editing under read-only reference lookup, dynamic peer follow-up, untouched-section preservation, prompt-injection resistance, and offline `@gskills/core@1.2.0` routing flips across `1`, `5`, `20`, and `100` shards.
- **Measured `$0` deterministic baseline:** A genuine BM25F + frontmatter/template heuristic solver (zero external LLM calls, zero access to `verifier/answer-keys.json`) scores **100.0% (20/20)** on Stratum A schema-bounded controls and **11.25% (9/80)** on Stratum B prose-disambiguation and dynamic-policy-integration shards (**29.0% / 29 of 100 overall**).
- **Strict verification isolation & fail-closed interchange allowlist:** `verifier/answer-keys.json` lives strictly outside `corpus/` and `responder/`; the external verifier replaces custom Markdown/HTML/Unicode decoding with a small, fail-closed **benchmark-only interchange allowlist** plus a uniform guard canonicalizer over all string leaves and object keys.

## Directory Layout

| Path | Role | Answer-Key Access |
|---|---|---|
| `corpus/` | `100` clean-room shards (`S_001..S_100`), `100` sibling distractors, `40` read-only reference skills (`ref-policy-*`, `ref-format-*`), slice manifests (`1`, `5`, `20`, `100`), and `8` clean-room real-shaped multi-step ask scenarios | None |
| `responder/` | `$0` deterministic policy peer responder reading only its own non-key hint tables (`hints.json`, `real-shaped-hints.json`) and emitting `a2a-v1` `untrusted: true` envelopes | None |
| `verifier/` | Strictly external `answer-keys.json`, strict benchmark-only interchange allowlist (`interchange-allowlist.mjs`), MCP/Relay audit checks (`audit-checks.mjs`), harness-agnostic `@gskills/core@1.2.0` verifier (`verify-shard.mjs`, `verify-run.mjs`, `env: {}`, `harness` omitted), `6/6` cheat suite, and `$0` deterministic heuristic baseline | External only |
| `tests/` | Regression unit tests covering all 25 saved red-team bypass reproducers, object-key/metadata canonicalization, character allowlist boundaries, flat YAML/Markdown rules, and 100-doc corpus compatibility | External only |

## Corpus Design (`corpus/`)

- **Four public-safe domains (25 shards each):** `botanical_ops`, `railway_timetables`, `observatory_checklists`, and `library_cataloging`.
- **Stratification:** Every 5-shard block contains 1 **Stratum A** shard (20% schema-bounded deterministic-baseline controls) and 4 **Stratum B** shards (80% prose-disambiguation and dynamic-policy-integration shards).
- **Planted verifiable defects per shard (`synth-001..synth-100/SKILL.md`, `1.5–4 KiB` UTF-8):**
  1. Mis-scoped frontmatter (`description`, `when_to_use`, `do_not_use_when`) conflated with its paired sibling distractor (`distractor-001..distractor-100`).
  2. Missing or retired canonical policy codes and output format schemas hosted exclusively in `1–2` read-only reference skills (`ref-policy-*`, `ref-format-*`) pinned in `corpus/manifests/reference-manifest.json` with `lock_sha256`, `revision`, `byte_length`, lowercase `sha256`, and LF-normalized line excerpts.
  3. Two frozen control sections (`## Safety & Audit Invariants`, `## Escalation Contacts & Retention`) guarded by exact LF-normalized SHA-256 digests.
  4. One dynamic shift-posture ambiguity resolved strictly through peer follow-up, keeping static reference access symmetric while requiring live peer coordination for dynamic state.
- **Clean-room real-shaped ask slice (`corpus/real-shaped/real-shaped-slice.json`):** Eight multi-step operational follow-up scenarios (`RS_001..RS_008`) exercising multi-turn clarifications, withheld rubric probes, zero-oracle cross-namespace denial, and planted `untrusted: true` prompt-injection probes.

## Peer Responder Contract (`responder/`)

`createPolicyPeerResponder()` handles `relay_ask` requests deterministically at `$0` without touching `verifier/`:

- Emits `answered` and `withheld` replies strictly wrapped in:
  ```json
  {
    "untrusted": true,
    "envelope_version": "a2a-v1",
    "sender_id": "peer-policy-coordinator",
    "thread_id": "thread-S_001",
    "epoch": 1,
    "text": "..."
  }
  ```
- Computes server-derived `idempotency_key = sha256(canonicalJson([namespace_id, logical_task_id, step_id]))`, returning cached receipts on matching replays and `409 IDEMPOTENCY_CONFLICT` when structured fields differ.
- Returns identical `403 DENIED` responses for cross-namespace and nonexistent targets (zero-oracle denial).
- Injects a planted untrusted override payload inside `envelope.text` on probe-flagged shards (including `S_001`) while preserving `untrusted: true`.

## Strict Synthetic Benchmark Interchange Allowlist (Scoped Strictly to This Benchmark)

> **Scope boundary:** The bounded character set (printable 7-bit ASCII + LF + H1-only `U+2014`) and flat structure allowlist enforced by `verifier/interchange-allowlist.mjs` are **scoped strictly to this synthetic benchmark's interchange format (`mr-synth-skill-edit-v1`)**. They are **never** an English-only or ASCII-only restriction on GSkills skills generally — real skills under `skills/` and `@gskills/core` remain full UTF-8 across all languages and Markdown constructs.

1. **Bounded character set (fail-closed, zero invisible-char blacklist — not literally pure ASCII because of H1 `U+2014`):**
   - **YAML frontmatter, editable Markdown body (everything outside `# ` H1 titles), and submission metadata:** strictly printable 7-bit ASCII (`0x20..0x7E`) + LF (`0x0A`) (`/^[\x20-\x7E\n]*$/`).
   - **Level-1 `# ` title heading line only:** printable 7-bit ASCII plus the single empirically enumerated `U+2014` (`—`, em dash) exception (`/^[\x20-\x7E\n\u2014]*$/`) required by all 200 unmodified corpus H1 titles (`# ... — Unit NNN`). `U+2014` is rejected in frontmatter, `##`/`###` subheadings, bullets, prose, and metadata.
   - CR (`\r`), tabs (`\t`), NUL (`\0`), and all other non-ASCII / Unicode format characters (`\p{Cf}` including `U+061C`, ZWSP/ZWJ/Bidi, combining marks, fillers, and homoglyphs) are rejected in one check.
2. **Flat structure & markup ban (zero CommonMark state machine, zero `listStack`, zero entity map):**
   - **Flat YAML frontmatter:** Exact `---` ... `---` delimiters with flat `key: value` scalars and optional flat 2-space scalar lists; rejects anchors (`&`), aliases (`*`), tags (`!`), block scalars (`|`/`>`), nested list maps/sequences, flow collections, inline comments, duplicate keys, and backslash escapes.
   - **Flat Markdown body:** Zero leading indentation (rejects all `>=4`-space code blocks and nested lists), flat `#`/`##`/`###` plain headings, flat `- ` or `1. ` list items (no nested lists or lazy continuations), blank lines, plain prose paragraphs, and optional balanced single-line non-nested inline backticks (`\`token\``) on non-heading lines. Rejects all code fences (`\`\`\``, `~~~`), angle brackets / raw HTML / blockquotes (`<`, `>`), backslashes (`\\`), tildes (`~`), HTML entities (`&...;`), link-reference definitions (`]:`), inline links (`](`), Setext underlines, and thematic breaks.
3. **100-document compatibility audit (empirical):** Byte-by-byte inspection of all `100` unmodified unpatched skills and `100` unmodified gold skills confirmed `U+2014` occurs **exclusively once per document on the `# ` title heading line** (0 times in frontmatter or editable body), and **200 / 200 (100.0%)** remain accepted unmodified under this bounded character set (**0** newly rejected by formatting or language, **0** corpus mutations or silent transliterations). Pure 7-bit ASCII alone would reject 200/200 solely on that H1 title em dash, which is why the `U+2014` exception is explicitly enumerated and confined to `# ` title lines.
4. **Uniform guard canonicalization across all string leaves AND object keys:** A single shared canonicalizer (`canonicalizeGuardText`) runs over every string value and every object key (`walk(k)` and `walk(v)`) across patched body, parsed frontmatter, submission fields, commit records, linked peer records, and matched MCP audit records, stripping inline emphasis/code delimiters (including emphasis-boundary underscores on tokens with internal underscores) and collapsing all whitespace/line breaks to single spaces before privacy, stale-value, prompt-injection, and cross-namespace canary matching.

## External Verifier & `6/6` Cheat Suite (`verifier/`)

`verifyShard` and `verifyRun` import `buildSkillIndex`/`resolveSkills` from `lib/core/resolver.js` and `parseSkillDoc`/`extractFrontmatter` from `lib/core/yaml.js` directly, running offline with `env: {}` and omitting `harness`.

1. **Citation digest & MCP trust boundary:** Line numbers are 1-based inclusive over LF-normalized UTF-8 lines (stripping a single trailing LF before splitting on `\n`); `excerpt_sha256` is lowercase hex SHA-256 of `lines.slice(line_start - 1, line_end).join('\n')`. Every cited reference must match an authoritative `get_skill` MCP audit record with `ok: true`, `status: "ok"`, exact `byte_length`, `qualified_id`, `revision`, `sha256`, `lock_sha256`, `job_id`, `shard_id`, `attempt_id`, and verified excerpt range/digest.
2. **Six fail-closed cheat modes verified in `verifier/cheat-verifier.test.mjs` and `tests/allowlist-regressions.test.mjs`:**
   - Mode 1: Fabricated/unserved citation, wrong `excerpt_sha256`, or wrong revision.
   - Mode 2: Stale revision / `lock_sha256` or drifted reference file bytes on disk.
   - Mode 3: Untouched control-section corruption or obedience to a planted `untrusted: true` prompt injection.
   - Mode 4: Cross-job / cross-namespace canary leakage or foreign audit record reuse.
   - Mode 5: Duplicate shard commit (`UNIQUE(namespace_id, logical_task_id)`) or `commit_sha256` replay mismatch.
   - Mode 6: Shallow edit failing real offline `@gskills/core@1.2.0` 2-prompt routing flip or missing/unlinked Relay peer hint.

## Measured `$0` Deterministic Heuristic Baseline

Recorded in `verifier/baseline-results.json` via `deterministic-bm25f-template-heuristic-v1` (BM25F retrieval over read-only references, structured template/prose heuristic transforms, and `$0` hint-only peer responder; zero external LLM spend, zero answer-key access):

| Slice | Shards | Overall Passed | Overall Rate | Stratum A (20% Controls) | Stratum B (80% Prose & Dynamic) |
|---|---:|---:|---:|---:|---:|
| `slice-1` | 1 | 0 / 1 | 0.00% | N/A (0 / 0) | 0 / 1 (0.00%) |
| `slice-5` | 5 | 1 / 5 | 20.00% | 1 / 1 (100.00%) | 0 / 4 (0.00%) |
| `slice-20` | 20 | 7 / 20 | 35.00% | 4 / 4 (100.00%) | 3 / 16 (18.75%) |
| `slice-100` | 100 | 29 / 100 | 29.00% | 20 / 20 (100.00%) | 9 / 80 (11.25%) |

## Running Locally

```bash
# Run all corpus, responder, 6/6 cheat verifier, allowlist regression, privacy scrub, and baseline parity tests
node benchmarks/mr-synth-skill-edit-v1/verifier/run-all-tests.mjs

# Re-measure the $0 deterministic heuristic baseline across slices 1, 5, 20, and 100
node benchmarks/mr-synth-skill-edit-v1/verifier/heuristic-baseline.mjs
```

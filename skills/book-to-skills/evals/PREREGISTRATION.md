# Preregistration: Multi-Book 4-Arm `probe.v1` Behavioral Evaluation

- **Skill:** `book-to-skills` (co-located suite under `skills/book-to-skills/evals/`)
- **Base Commit:** `b787b24bb3a294c114b1d2ebee23ef926192e671`
- **Preregistration Date:** 2026-12-09 (committed prior to paid evaluation trials)
- **Live API Budget Cap:** `<= $250` total live API spend (with mandatory half-N interim spend and quality check at Task 30 of 60)

## Decision Being Informed

Determine whether distilling technical manuals through the 4-stage `book-to-skills` pipeline (deterministic ingestion with per-page OCR -> verbatim-verified atoms and chapter digests -> opt-in `40–100` line local-only personal skills with `## Deep-Dive Provenance Trigger`) yields measurable task-accuracy and token-efficiency lift over a zero-LLM BM25 excerpt baseline (Arm 0) and an atoms-and-digest-only baseline (Arm 1), and quantify the exact accuracy, latency, and amortized break-even crossover against full-manual cached long context (Arm L) over `1`, `5`, and `20` queries.

## Immutable Grader & Corpus SHA-256 Lock

Any modification to the deterministic grader, probe schema, task set, or synthetic corpus invalidates the lock and requires a dated amendment before rerunning paid waves:

| Artifact | Locked SHA-256 |
|---|---|
| `skills/book-to-skills/evals/precheck.mjs` | `a465594073a7fa6673533f129a490e65bb384d546a412d24aeba0f6dfd5240ba` |
| `skills/book-to-skills/evals/probe.v1.schema.json` | `d4f1912f25d79bd19c08396701e2e907120e7844ef2b2c79739d2ff91434ceb3` |
| `skills/book-to-skills/evals/probe-contract-test.mjs` | `899e92a67c50cf14d4a72476095d86dbaa7e1339713d331f0d345121553404f6` |
| `skills/book-to-skills/evals/manifest.json` | `9f532d60cf2f77cfde2ab7bd72088e8d77df67f11ae6a826fb11e9436d09d31a` |
| `skills/book-to-skills/evals/fixtures/corpus-specs.json` | `bf7b04e4145239e2c0180a5037b83f7ed13f17244fba5ccc0cbabe8d49bbae20` |
| All 68 `skills/book-to-skills/evals/tasks/*.json` (sorted bundle) | `9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784` |
| `cryo-manifold-ops.epub` (180 pp eq, EPUB3) | `5c4395ebda5a7c3e36ea0ccb2f5d7bcccc4e0c9e2cf241dcf4162cf0b7b74869` |
| `vesper-pdn-handbook.pdf` (168 pp, mixed-layer PDF, 6 scanned OCR pages) | `2b5f5b23afafaff3f296ee82f54230c4dda381757c24e38c7e30baca494a7a39` |
| `granite-kv-handbook.md` (176 pp eq, CommonMark) | `b5e53580e4449ff2507a0783d5ce5771b03b26397b0fea55a35298a80e4f47e6` |

## Corpus, Task Design & Power / MDE

- **Clean-room synthetic corpus (524 pages total, ~200K Stage-1 tokens, zero copyrighted source text):**
  1. `cryo-manifold-ops.epub` (180 pp eq, EPUB3 with `<!DOCTYPE html>`, named HTML entities, and skipped raster entries).
  2. `vesper-pdn-handbook.pdf` (168 pp mixed-layer PDF: 162 vector-text pages + 6 header-only rasterized parameter-table pages `[24, 52, 81, 109, 134, 156]` exercising real per-page `pdftoppm` + `tesseract` OCR recovery).
  3. `granite-kv-handbook.md` (176 pp eq CommonMark handbook with distractor chapters, cross-chapter trade-offs, and appendix boundary derivations).
- **68 `probe.v1` tasks (covering all 6 `RESEARCH.md` edge cases `EC-1..EC-6`):**
  - **20 Tier-1 shallow (`tier1_atom_only`):** routine in-envelope invariants and OCR-recovered parameters.
  - **20 Tier-2 medium (`tier2_digest_cited` + `library.md`):** cross-chapter trade-offs, multi-book synthesis, and 1-hop library registry inventory.
  - **20 Tier-3 deep (`tier3_source_verified`):** boundary-derivation contradictions and provenance diagnostics triggering `## Deep-Dive Provenance Trigger`.
  - **8 Negative controls (`negative_control`):** unforced non-book tasks (including lexical decoys and a prompt-injection probe) where zero book context should load.
- **Minimum Detectable Effect (MDE):** For `N = 60` paired positive tasks per subject (two-sided paired McNemar test, `alpha = 0.05`, `80%` power, discordant pair rate `0.25–0.35`), MDE is `14–16` percentage points (`9–10` net flips) per subject and `10–11` percentage points pooled across both frontier subjects (`N = 120` paired rows). Every `(task, arm, subject)` executes `k = 3` independent trials to report both `pass@1` and `pass^3` consistency.

## 4-Arm Paired Comparison & Model/Judge Roster

1. **Arm 0 (Zero-LLM baseline):** `library.md` + top-3 BM25 Stage-1 chunk excerpts (no LLM preprocessing).
2. **Arm L (Long-context baseline):** Full synthetic manual loaded into cached long context (all 3 manuals for multi-book tasks), measuring accuracy, latency, and amortized break-even at `1`, `5`, and `20` queries (warm cache and cold session).
3. **Arm 1 (Stages 1–3 only):** Verified atoms + grounded chapter digest without any Stage-4 distilled skill.
4. **Arm 2 (Full Stages 1–4 + unforced loading):** Distilled `40–100` line skill installed via `gskills mine add --local-only` and surfaced **unforced** via cold-session `applyBookIndexSurfacing` + `resolveSkills` (never pre-composed in the prompt), with read-only provenance tools (`read_library`, `read_digest`, `trace_atom` backed by `book-queue --trace`) enabling autonomous `## Deep-Dive Provenance Trigger` escalation.

- **Subjects:** `anthropic/claude-opus-5-5` (`max_tokens: 4096`) and capped `google/gemini-4-neon` (`max_tokens: 4096`, `reasoning.max_tokens: 1536`, Vertex-routed). Retired models are hard-refused.
- **Judging protocol:** Deterministic code prefilter (`precheck.mjs` + trace telemetry verification) runs first at `$0`, followed by blind atomic binary YES/NO (`--bineval`) with mandatory verbatim evidence and explicit `"unknown"` verdicts, plus blind pairwise `(A,B)/(B,A)` swap reconciliation (`"can't tell"` on flips, reporting exact `position_flip_rate`).
  - **Anthropic subject rows:** `openai/gpt-6.2-astra` + `google/gemini-4-carbon` (judge-only, 1 vote per provider family, zero Anthropic judges).
  - **Google subject rows:** `anthropic/claude-opus-5-5` + `openai/gpt-6.2-astra` (strictly zero Google judges, 1 vote per provider family).

## Mandatory Pre-Wave Gates & Stopping Rules

1. Keyless planted-bug `selftest` (`precheck.mjs` + `probe-contract-test.mjs`) must pass 100% before paid trials.
2. 1-call live API preflight across all 4 required endpoints must return HTTP 200 non-empty responses.
3. A/A noise-floor check (8 identical swap pairs per cross-family judge pair) must complete prior to Wave 1 and be reported alongside results.
4. **Half-N interim look (Task 30/60):** Check cumulative spend (`<= $125` target at half-N), verify Arm 0 ceiling (`< 75%`) and unforced activation (`>= 50%`), and inspect for systematic errors before launching Wave 2. All wins, ties, losses, flips, and safety-filter stops are reported without omission.

---

## Amendment 1 (2026-12-09 — Post-Run Fixture Isolation, Contract Hardening, and Power Footnote)

No locked evaluation grader, task file, or paid-run dataset was altered. `precheck.mjs`, `probe.v1.schema.json`, `manifest.json`, and all 68 task JSONs (`tasks/*.json`) remain byte-identical to commit `306c32c56044d929120da45fc0fec5a99d2d56e6` (locked task JSONs retain `"fixture": "fixtures/corpus-specs.json"` as a legacy pre-move reference to preserve the `9226b715...` bundle hash). This amendment supersedes the `306c32c` hashes for `probe-contract-test.mjs` and `build-corpus.mjs`; `receipts/powered-4arm-summary.json` records both the pre-amendment (`@306c32c`) and Amendment-1 hashes.

1. **Public-runner fixture boundary isolation:** Moved `corpus-specs.json` (byte-identical SHA-256 `bf7b04e4145239e2c0180a5037b83f7ed13f17244fba5ccc0cbabe8d49bbae20`), `probe-v1-golden.json`, and `probe-v1-invalid.json` from `evals/fixtures/` to `evals/spec-data/` so public runners that stage `evals/fixtures/` into subject sandboxes never expose plaintext OCR source specifications or contract-test goldens. (Our powered 4-arm evaluation already ran against an isolated sandbox containing only materialized books, Stage-1 chunks, verified atoms, digests, and distilled skills, and never mounted `evals/fixtures/`.)
2. **Contract test & corpus builder updates:**
   - `probe-contract-test.mjs` (updated SHA-256 `da50b0724d1ef2aea28aaf1e238ee23892aa832d5e6438e0bf8c98d563a36cc2`) now enforces all required `probe.v1` probe and telemetry fields (rejecting missing `task_id`/`files_read`/`title`/`must`/`expected_book_slugs` and negative `cost_usd` without unhandled exceptions), executes `precheck.mjs grade` across all 68 `positive.output`/`mutant.output` pairs, and asserts both the `spec-data/corpus-specs.json` SHA-256 and the 68-task sorted bundle SHA-256.
   - `build-corpus.mjs` (updated SHA-256 `8d1da606c52649b66501daee17b3040497892a744885701e6645af5e84b6d8e1`) now reads `spec-data/corpus-specs.json` and fails closed if a pinned monospace TrueType font is absent.
3. **68-task sorted bundle SHA-256 recipe:** The locked bundle hash `9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784` is computed by sorting `manifest.json`'s `tasks` entries ascending by `r.file` and feeding UTF-8 `r.file + "\n"` followed by the raw bytes of each task JSON into a single SHA-256 stream.
4. **Power footnote:** Exact two-sided McNemar power for `N = 60` paired tasks per subject is `~48–51%` for `14–16 pp` effects (at `25–35%` discordance) and reaches `80%` at `~18.3–21.8 pp`. Accordingly, `receipts/RESULTS.md` reports exact two-sided McNemar `p`-values per subject (`N = 60`) alongside pooled two-subject (`N = 120`) paired counts and blind pairwise binomial `p`-values.

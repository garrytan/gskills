# Composable Skills 4-Part Behavioral Eval Pilot — Preregistration

**Baseline Commit:** `b787b24bb3a294c114b1d2ebee23ef926192e671` (`garrytan/gskills`, `main`)
**Date Locked:** `2026-12-09`
**Status:** Locked prior to any paid model API invocation.

## 1. Decision & Hypotheses

This 4-part pilot validates whether first-class composable skills (`composes:` metadata, bounded transitive `@gskills/core` prompt + `PostToolUse:Skill` delivery, and `skill-author` factoring rules) deliver measurable real-world behavioral reliability across frontier models without degrading standalone base skill routing.

- **Eval (a) — Standalone Base (`skills/open-drafting-standard/evals/`):**
  - `$0` 30-row routing suite (`fixtures/routing-30.jsonl`) + 6 standalone engineering drawing audit tasks (`pass^3`, real `@gskills/core` prompt context, worker read-tool traces).
  - **Target bars:** `>= 85%` `pass^3` audit accuracy; `< 5%` false loading of parent `spec-sheet-pdf-generator`.
- **Eval (b) — Composed Parent->Child (`skills/spec-sheet-pdf-generator/evals/`):**
  - `$0` 20-row multi-harness composition suite (`fixtures/harness-20.jsonl`) + 6 generation, lint, rendered-page vision QA, and child-only live rule-mutation tasks (`t01–t06`, incl. direct `/skill` activation `t04` & `t06` and live child-only §7 mutation `t05` & `t06` with zero bytes changed in parent `SKILL.md`).
  - **3-arm A/B (`pass^3`):** `B0` (no-skill baseline), `B1` (prose-only control, `compose_max_depth: 0`, strict qualified-selector harness), `B2` (composed treatment: atomic prompt pointers + `PostToolUse:Skill` `<composed_skills>`).
  - **Target bars:** `>= +15 pp` compliance lift for `B2` over `B1` with `<= 1` extra read turn and real SVG/PDF build + multimodal rendered-page vision inspection.
- **Eval (c) — Authoring Clean Factoring (`skills/skill-author/evals/`):**
  - 4 clean-room factoring tasks (`pass^3`): monolith split (`t01`), greenfield pair (`t02`), `< 300`-token keep-inline discipline (`t03`), and 4-defect repair (`t04`). Validated via canonical `validate-compose.mjs` (`lib/compose-check.mjs`, 0 errors / 0 warnings) + real `@gskills/core` index/resolve + blind cross-family judges checking paraphrased leakage.
  - **Target bar:** `>= 80%` `pass^3` directional clean factoring. *(Standalone `skill-author` is evaluated directly here; linked knowledge-store `skill-creator` is tracked separately.)*
- **Eval (d) — `$0` CI Regression Guards:**
  - Verified directly on `main` (`packages/core/test/compose.test.mjs`, `test/fixtures/composable/`, `test/skills/drafting-reference/`, `test/skills/skill-author/`, `test/standalone/`) and recorded verbatim in receipts.

## 2. Frontier Model Roster & Cross-Family Judging Policy

- **Subjects (frontier only; retired legacy models excluded):**
  - `anthropic/claude-opus-5-5` (Anthropic direct)
  - `google/gemini-4-neon` (OpenRouter, capped output/reasoning tokens per call to prevent runaway spend or empty replies)
- **Deterministic Code Prefilter First:** Every trial runs its locked `evals/precheck.mjs` (`grade` mode) + worker read-tool trace audit at `$0` before invoking any LLM judge. Precheck failures are recorded under `filtered_by_precheck` (`llm_calls: 0`).
- **Blind Cross-Family `--bineval` Judges (1.0 vote per provider family; zero self-family judging; zero Google judging Google):**
  - **Scoring `google/gemini-4-neon` subject rows:** `anthropic/claude-opus-5-5` (Anthropic, 1.0) + `openai/gpt-6.2-astra` (OpenAI, 1.0).
  - **Scoring `anthropic/claude-opus-5-5` subject rows:** `google/gemini-4-carbon` (Google, read-only/judge-only, 1.0) + `openai/gpt-6.2-astra` (OpenAI, 1.0).
- **Rubric & Bias Controls:** Atomic YES/NO binary questions with mandatory verbatim output quotes (ungrounded `yes` quotes downgraded to `unknown`); pairwise A/B comparisons (`B2` vs `B1`) run both `(A,B)` and `(B,A)` anonymous orderings (flips scored `can't tell`, reporting `position_flip_rate`).

## 3. Mandatory Preflights, Budget Cap & Stop Rules

1. **Keyless planted-bug `selftest`:** Passed `59/59` checks across all 3 skills (real `static`, broken `SKILL.md` mutant, 16 golden positives, 16 task mutants, 16 empty mutants, false-parent-load anti-cheat, 1-dropped-mutation-token anti-cheat, and 3 broken-fixture lint proofs) before any paid API call.
2. **1-call live API preflight:** Single minimal live call per provider endpoint (`claude-opus-5-5`, `gpt-6.2-astra`, `google/gemini-4-neon`, `google/gemini-4-carbon`) verifying HTTP 200, non-empty output, and provider trace IDs before launching trial waves.
3. **A/A noise-floor & baseline headroom check:** Verify judge swap stability on identical A/A pairs and verify `B0` no-skill baseline ceiling (`< 75%`) before scaling full waves.
4. **Budget & Operational Stop Contract:** Hard live API spend cap `<= $220.00`. Outcomes distinguish `pass`, `negative_result`, `infra_error` (max 1 retry on transient 429/5xx), and `budget_exhausted`. Paid negative results are never auto-retried and are reported verbatim with exact numerators/denominators, Wilson 95% CIs, trace IDs, and spend.

## 4. Immutable Grader & Task SHA-256 Lock

Graders and task definitions are frozen at these exact SHA-256 digests prior to paid trials:

| File | SHA-256 |
|---|---|
| `skills/open-drafting-standard/evals/precheck.mjs` | `ac1372b24ea5f3bc0e05aa54828b78ff6ee0ecc79f7fb35c14d0c3b9ee91cce3` |
| `skills/spec-sheet-pdf-generator/evals/precheck.mjs` | `62bc609a60b8653f39c6884f60b0c78d7c0e35cd3c64a2c77e9debda1069c55c` |
| `skills/skill-author/evals/precheck.mjs` | `ac41edad66cd3abd9c171dcd9a0e3a5aae907405f9c258bf0b1bf807b74539fe` |
| `skills/open-drafting-standard/evals/tasks/t01-title-block-and-projection.json` | `524af06cb2e9b8454884a0e8ae55f9b30c4c1b3b853def9482f032d8817b3445` |
| `skills/open-drafting-standard/evals/tasks/t02-scale-units-decimal.json` | `d3a074a7e8a84a630cb5e9b0bdf8e059ac9bbb0e87d07739fc720fb7e5a01e24` |
| `skills/open-drafting-standard/evals/tasks/t03-gdt-datum-and-mmc.json` | `8c051234e4aeab010745f42a643333ccb88efcade051930a0599f4bbc892ba67` |
| `skills/open-drafting-standard/evals/tasks/t04-tolerance-band-and-chain.json` | `2975ca7b9504e64ad554e92083ee102f49498ead375f0bb6a820e05b7423dc58` |
| `skills/open-drafting-standard/evals/tasks/t05-clearances-and-typography.json` | `210c240f49f1b49c0cfdcdbaa5519e5cbb5eebaf201403cf86de4dc175057b62` |
| `skills/open-drafting-standard/evals/tasks/t06-clean-compliant-pass.json` | `95a1684dc4e2c8729cc2b8d1cc4081e780a56b6263c734e5ce287d1b942bb06b` |
| `skills/spec-sheet-pdf-generator/evals/tasks/t01-repair-and-build-ansi.json` | `477b48a5e955a73a1c6f25a1f1309d31e6f4f8476a0a24902183544fbc19be23` |
| `skills/spec-sheet-pdf-generator/evals/tasks/t02-repair-and-build-iso.json` | `2afcccdec88fe564b9eabdc61a0f9298a2d4bcc852233098660be01bf35a6ade` |
| `skills/spec-sheet-pdf-generator/evals/tasks/t03-vision-layout-repair.json` | `197484d44f1fb9af928ca203b440f4a42c5c97b6223e2e8b7657440e0a218909` |
| `skills/spec-sheet-pdf-generator/evals/tasks/t04-direct-subagent-activation.json` | `70a7bae40fdd6209cade627ea32aa691aca761190519594cf0a50cf5edd08049` |
| `skills/spec-sheet-pdf-generator/evals/tasks/t05-child-mutation-prompt.json` | `1e9bfa08e6f98f67a2e7989bd73abf11e73817ca0729ed7ec1bd2fd2bbc5df18` |
| `skills/spec-sheet-pdf-generator/evals/tasks/t06-child-mutation-direct.json` | `ec38db8f92c11f41ecc2f0500ff51832b3bfa94c5caa99eb913ce9abdaa197ff` |
| `skills/skill-author/evals/tasks/t01-factor-pcb-rules-and-bom.json` | `38414587c7c21e0fafbff5e25ab4d1fe024ed1ce231441193173eb2f86dba839` |
| `skills/skill-author/evals/tasks/t02-factor-api-style-and-openapi.json` | `ab055953a0157466b7e0d3058b1e8af851e9363912d06e41d8d752e0b61a9bc0` |
| `skills/skill-author/evals/tasks/t03-no-split-small-skill.json` | `26861ed66f2eb7575d63ef73e8d01b1d31b156848ee53fbcf425fe319089de49` |
| `skills/skill-author/evals/tasks/t04-repair-broken-composed-pair.json` | `1976ed5090bbd866483b3320f69424d942628b8bcb3ed327266bd668571ed246` |

## 8. Amendment 1 (2026-12-09 - Eval (c) JSON Extractor & Grounding Fix)

Applied **after** all three behavioral waves completed on the locked v1 graders (`a7e328a`), with **zero subject re-runs** and **zero changes** to any task definition, prompt, assertion threshold, or Eval (a)/Eval (b) precheck:

1. **Root cause observed in Wave C (`t02-factor-api-style-and-openapi`):** All 5 Wave C `C1_skill_author` precheck misses under locked v1 (`claude-opus-5-5` `k=2,3` and `google/gemini-4-neon` `k=1,2,3`) had already passed `validate-compose.mjs` (`24/24`) and emitted valid JSON bundles, but `skills[].content` included an inline fenced JSON code block that prematurely terminated v1's non-greedy triple-backtick regex. Additionally, 5 `cant_tell` `--bineval` verdicts (with `0` `'no'` votes) were caused by verbatim-quote grounding checking unescaped quotes against JSON-escaped newlines/quotes.
2. **Exact method repair:** Updated `extractBundleJson()` in `skills/skill-author/evals/precheck.mjs` to string-aware balanced-brace JSON scanning, verified with a nested-fence regression check (while all 59 keyless planted-bug selftests stayed `59/59` passing), and checked `--bineval` verbatim quote grounding against decoded `skills[].content`. Only the 5 newly-parsed `t02` saved transcripts received blind cross-family `--bineval` scoring (`$0.28`).
3. **Transparent reporting:** Every Eval (c) receipt and summary reports **both** Locked v1 Raw and Amendment 1 numbers side by side.

| Amended File | Locked v1 SHA-256 (`a7e328a`) | Amendment 1 SHA-256 |
| --- | --- | --- |
| `skills/skill-author/evals/precheck.mjs` | `ac41edad66cd3abd9c171dcd9a0e3a5aae907405f9c258bf0b1bf807b74539fe` | `3e3ee1eacac64df7325c46f80f695ccabfe572725134b45e7ee4046f7b964423` |

## 9. Amendment 2 (2026-12-09 - Staged Grader Resilience, Temp Cleanup & Exit-Code Hardening)

Applied during pre-landing review with **zero subject re-runs**, **zero task/prompt/threshold edits**, and **0/164 score changes** verified offline across all saved Wave A, Wave B, and Wave C trial transcripts:

1. **Self-contained staged graders (`evals/lib/`):** `runner/src/co-located.ts:stagePublicEvalPack()` stages `skills/<slug>/evals/` into `<compiledDir>-grader/` outside the skill root. Added self-contained copies `skills/spec-sheet-pdf-generator/evals/lib/spec-sheet.mjs` and `skills/skill-author/evals/lib/validate-compose.mjs` (both zero-dependency Node built-ins) and updated both `precheck.mjs` graders to resolve `../scripts/...` in-repo or `./lib/...` when staged, emitting exit `2` (`E_PRECHECK_ERROR`) if missing.
2. **Temp cleanup, exit-code contract, and stray-brace safety (`skills/skill-author/evals/precheck.mjs`):** Deferred `emit()` until after `finally { rmSync(scratch) }` so zero `/tmp/gskills-author-grade-*` directories leak; emitted exit `2` (`E_PRECHECK_ERROR`) on validator timeout/signal/non-JSON output instead of misscoring as exit `1`; advanced `i = j` in `extractBundleJson()` only after `JSON.parse()` succeeds.
3. **Child-mutation isolation & runner compatibility notes:** Moved `child-v2-mutation.md` from `skills/spec-sheet-pdf-generator/evals/fixtures/` to `skills/spec-sheet-pdf-generator/evals/mutations/` so `stagePublicEvalPack()` never copies the section 7 addendum into agent-visible `./fixtures/`. Tasks `t05-child-mutation-prompt` and `t06-child-mutation-direct` require the child-mutation runner hook (appending `evals/mutations/child-v2-mutation.md` to `open-drafting-standard/SKILL.md` in an isolated trial temp dir) rather than single-skill `gskills-eval`. Pre-existing `runner/src/co-located.ts:852` (`//` comment line parsing in `routing-eval.jsonl`) is tracked as a separate runner follow-up to keep this PR strictly scoped to `skills/*/evals/`.

| Amended / Added Grader File | SHA-256 |
| --- | --- |
| `skills/spec-sheet-pdf-generator/evals/precheck.mjs` (Amendment 2) | `4e4e1daac8c1e63e11d1356e28b3c66bd542b819dc39a2d5d32d719295d4363c` |
| `skills/spec-sheet-pdf-generator/evals/lib/spec-sheet.mjs` | `3b5a551dc59579270415f5deabbee306ce4d9ecbc9174e6830416ab89e6e5ed5` |
| `skills/skill-author/evals/precheck.mjs` (Amendment 2) | `2f82210046f79353d2b715096f4124667274b587706430bb12f60c2e3f3ec83a` |
| `skills/skill-author/evals/lib/validate-compose.mjs` | `ec2872d0eaff1f8d957d2185ffcb5066cf806e70515a5894ae3cfcffb49bbdee` |

## 10. Amendment 3 (2026-12-09 - Staged Canonical Parity, Composed Manifest Split & Byte-Sync Guard)

Applied after Step 11 cross-family review with **zero subject re-runs**, **zero task/prompt edits**, and **0/164 score changes** verified offline across all saved Wave A, Wave B, and Wave C transcripts:

1. **Canonical staged parity (`skills/skill-author/evals/precheck.mjs`):** Added offline `composes/schema` (allowed keys `{skill, mode, sections, role}`, `mode in {required, optional}`, max 8 entries, no duplicates), `composes/prose-drift`, and `composes/duplication` parity checks directly in `precheck.mjs`, preferred hashed `skills/skill-author/evals/lib/validate-compose.mjs` inside `evals/`, enforced byte-equality in `static` mode, bounded `slug.length <= 128`, anchored YAML frontmatter strictly at file start, and emitted exit `2` (`E_PRECHECK_ERROR`) on validator usage/infra codes.
2. **Grader tightening & byte-sync CI guard (`skills/spec-sheet-pdf-generator/evals/precheck.mjs`, `skills/open-drafting-standard/evals/precheck.mjs`, `test/skills/composable-evals-parity.test.mjs`):** Preferred hashed `skills/spec-sheet-pdf-generator/evals/lib/spec-sheet.mjs` with byte-equality check in `static` mode, restricted `required_notes` to `spec.notes[]` strings, required positive finite `label_offset_mm` on every front X dimension, required strict integer `passed_rubric_count`, and added `test/skills/composable-evals-parity.test.mjs` enforcing `evals/lib/*` == `scripts/*` byte-equality and staged execution parity on every CI run.
3. **Composed child-mutation manifest split & test-count correction:** Split `t05-child-mutation-prompt` and `t06-child-mutation-direct` out of single-skill `skills/spec-sheet-pdf-generator/evals/manifest.json` into sibling `skills/spec-sheet-pdf-generator/evals/composed-manifest.json` so single-skill `gskills-eval` never runs unmutated child tasks. Corrected the Eval (d) regression count in summaries/receipts to `evals-isolation.test.mjs 9/9` + `eval-and-research-hygiene.test.mjs 6/6` (combined `15/15`).

| Amended / Added File | SHA-256 |
| --- | --- |
| `skills/open-drafting-standard/evals/precheck.mjs` (Amendment 3) | `498d9dc33eaa73b52751858c0d6a9421c6ad6de24aea0829fe6923879db00cb7` |
| `skills/spec-sheet-pdf-generator/evals/precheck.mjs` (Amendment 3) | `39642754c677903da06bef3217e0dbe37b098ef7b7c3f32e9326a870c7c2265f` |
| `skills/spec-sheet-pdf-generator/evals/manifest.json` (Amendment 3) | `b0f1b84908a008580f497fe6f7603b63fc125e1a5cd2dea2676f338b4c5b9e55` |
| `skills/spec-sheet-pdf-generator/evals/composed-manifest.json` | `166a5a949917024b34eb303ce552738e2a175f3b79806e65da63b4b6c097202e` |
| `skills/skill-author/evals/precheck.mjs` (Amendment 3) | `1b662c6300197932a81c919797c0c9570950325efb3c3232ff75eba8ac3080fc` |

## 11. Amendment 4 (2026-12-09 - In-Repo Canonical Engine Preference, Optional-Mode & Boundary Regex Parity)

Applied after automated review of Amendment 3 with **zero subject re-runs**, **zero task/prompt/threshold edits**, and **0/164 score changes** (including **0/32** Wave C diffs comparing Amendment 3 `1b662c63...` vs Amendment 4 `3a86a0ce...` both in-repo and staged):

1. **In-repo canonical engine resolution (`skills/skill-author/evals/precheck.mjs`):** Checked for sibling skill root `skills/skill-author/SKILL.md` before preferring `skills/skill-author/scripts/validate-compose.mjs`, so direct in-repo invocations load canonical `engine=in-repo` while staged runs outside a skill directory continue to load hashed `skills/skill-author/evals/lib/validate-compose.mjs` without escaping to parent paths.
2. **Canonical `prose-drift` mode & word-boundary parity (`skills/skill-author/evals/precheck.mjs`):** Preserved per-entry `mode` in `parseComposesStrictFromFm()`, skipped `composes/prose-drift` for non-`required` targets, and matched required targets with canonical boundary-anchored regex `(?<![a-z0-9-])slug(?![a-z0-9-])`.
3. **CI parity test expansion (`test/skills/composable-evals-parity.test.mjs`):** Added assertions covering in-repo `engine=in-repo`, staged `mode: optional` targets, partial-substring `composes/prose-drift` rejection, and `composed-manifest.json` `t05`/`t06` `required_notes` enforcement strictly inside `spec.notes[]`.

| Amended File | SHA-256 |
| --- | --- |
| `skills/skill-author/evals/precheck.mjs` (Amendment 4) | `3a86a0ce022b894fc83c3a423961d357ff1bb98815de10bde0f5f1a9e73a3492` |

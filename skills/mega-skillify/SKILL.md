---
name: mega-skillify
version: 1.3.0
description: "Run a 6x cross-model research-and-eval loop (2 baselines plus 6 refinement cycles = 8 required evals) for flagship genres: dissect 8-10 full-text landmark exemplars into a K-Law Playbook, distill and 3x-harden a reusable domain skill, execute and 3x-harden a primary-source deliverable with deterministic no-regression rules, and verify landing receipts."
triggers:
  - "mega-skillify"
  - "mega skillify"
  - "6x research loop"
  - "compendium then skill then report"
  - "3x skill eval 3x report eval"
  - "k-law playbook and 3x hardened skill"
  - "6x cross-model eval loop"
tools:
  - web_search
  - web_fetch
  - exec
  - read
  - write
  - edit
mutating: true
proactive: on-request
composes:
  - skill: cross-modal-eval
    mode: optional
    role: "Run multi-lab cross-model evaluation panels emitting per-cycle receipts"
---

# Mega-Skillify: 6x Research-Loop Compendium (Meta-Skill)

Turn any reusable high-stakes research, writing, or strategic-analysis genre (white papers, policy briefs, technical RFCs, executive memos, investigative reports) into three compounding assets instead of drafting cold:

1. **Exemplar Compendium & K-Law Playbook:** `$BRAIN_DIR/compendiums/<genre>-compendium.md`
2. **3x-Hardened Reusable Domain Skill:** `$SKILLS_DIR/<domain-skill>/SKILL.md`
3. **3x-Hardened Flagship Deliverable:** `$BRAIN_DIR/<folder>/<artifact-slug>.md`

## Composed Skills

- **Optional:** `cross-modal-eval` — use as the default multi-lab judge panel runner when executing each `C0..C3` evaluation cycle on a standalone harness.

## Reference Guides

Load these reference files on demand during execution:

- [references/schemas-and-templates.md](references/schemas-and-templates.md) — JSON schemas (`state.json`, exemplar/claim-ledger workers, `c{N}.json`, `decisions.jsonl`, `integrity-audit.json`), 6-field dissection & traceability templates, locked eval commands, genre dimension presets, and Ranked Receipt template.
- [references/no-regression-and-recovery.md](references/no-regression-and-recovery.md) — Deterministic No-Regression Law, Judge-Panel Quorum, 4-Step Crash-Resume, Failure Modes & Recovery table, and all 12 BAD->GOOD Anti-Patterns.
- [references/cross-harness-matrix.md](references/cross-harness-matrix.md) — Portable placeholder definitions and Cross-Harness Execution Matrix across OpenClaw / GBrain, Claude Code, Codex / CLI, and Sequential Fallback.

## 1. Contract, Accounting, Boundaries & Routes

**Exact 6x Accounting:** "6x" means **6 refinement cycles** (3 skill cycles + 3 deliverable cycles). Including the 2 baseline evaluations (`C0` per track), a full run executes **8 required cross-model evaluations** (`C0..C3` on each track); retries or confirmation evaluations log separately as `8 required + k confirm`. Always resolve the judge panel dynamically from harness configuration and never hardcode model IDs in commands or prose.

**Scope & Routing Boundaries (When NOT to Use):**

- **One-off or `< 20 min` ask:** Skip this loop; draft directly.
- **Ordinary feature/scrape skill hardening:** Defer to ordinary `skillify` (or `automate-workflow` / `skill-author`) when packaging a single feature, workflow, or scrape into a skill without compiling an 8–10 exemplar K-Law Playbook and running 8 cross-model evals.
- **Single-pass archival synthesis:** Defer to `research-compendium` when archiving sources into one topic reference page without distilling a 3x-hardened domain skill.
- **Standalone grading pass:** Defer to `cross-modal-eval` when only scoring an existing draft without building a K-Law Playbook or domain skill.
- **Deterministic fallback reduction:** Defer to `fail-improve-loop` when converting recurring parser or regex fallbacks into code and unit tests.

**Execution Routes & Scope Gate:**

| Route | Condition | Phases | Required Evals / Reporting |
| :--- | :--- | :--- | :--- |
| **Skip** | One-off or low-stakes ask, or `< 20 min` turnaround | None | Do not trigger |
| **A (Full)** | New genre with no verified hardened domain skill | 0–4 | 8 required (4 skill + 4 deliverable) |
| **B (Reuse)** | Passing receipt `<= 180d`; `SKILL.md` matches `stamped_sha256` with only metadata changes from `evaluated_sha256`; exact `references/*.md` manifest match | 0 (data), 3, 4 | `4/4 artifact evals; skill receipts reused` |
| **C (Refresh)** | Explicit refresh or existing skill fails any reuse check (including missing manifest or added, deleted or edited reference) | 0–4 (existing skill = `C0`, bump `1.0.0 -> 1.1.0`) | 8 required under a fresh `<run-id>` |

**Portable Placeholders (Resolve in Phase 0; see [references/cross-harness-matrix.md](references/cross-harness-matrix.md)):** `$BRAIN_DIR` (knowledge-base or docs root), `$SKILLS_DIR` (skills directory), `<eval-root>` (`logs/evals`, no slug), `$TMPDIR` (durable non-volatile scratch directory, never volatile `/tmp`), `<eval-runner>` (configured cross-model eval CLI), `<alt-fetch-helper>` (open-access fetch/mirror fallback), `<link-verifier>`, `<landing-verifier>`, `<spawn-worker>` / `<await-workers>`, and `<progress-update>`.

---

## 2. Phase 0: Preflight, Disclosure Gate & Fan-Out

1. **Preflight Probe, Budget & Namespacing:**
   - Probe write access in `$TMPDIR` and `<eval-root>`, verify `<eval-runner>` availability, and verify judge-panel credentials. Surface the call budget up front (`8 × panel_size + retries`; pause if calls exceed `1.5×`). Without eval credentials, offer a clearly labeled research-only run.
   - Lock kebab-case slugs (`^[a-z0-9-]+$`): `<genre>`, `<domain-skill>`, `<folder>` (`reports`, `briefs`, `memos`, `rfcs`, or `whitepapers`), `<artifact-slug>`, `<audience>`, and unique `<run-id>` (`YYYY-MM-DD-<artifact-slug>-<4char-nonce>` in `CLEAR`; opaque public-safe `YYYY-MM-DD-r-<8hex>` in `REDACTED`, never embedding confidential slugs).
   - Inspect `$BRAIN_DIR/compendiums/<genre>-compendium.md`, `$SKILLS_DIR/<domain-skill>/SKILL.md` (plus prior receipts), and the destination deliverable path (`$BRAIN_DIR/<folder>/<artifact-slug>.md`, or `<private>/<folder>/<artifact-slug>.md` in `REDACTED`) to pick Route A, B, or C and catch occupied-report collisions before any write.
   - Atomically initialize `<eval-root>/<run-id>/state.json` (`write .tmp && mv`) using the schema in [references/schemas-and-templates.md](references/schemas-and-templates.md).

2. **Audience & Disclosure Gate (End-to-End):**
   - Scan the brief and all source inputs for confidential, PII, non-public, or client-restricted facts before worker fan-out or external judge calls.
   - If restricted material is present, choose one explicit mode:
     - **Authorized Evaluator:** Verify that every configured judge endpoint is approved for the data tier.
     - **`REDACTED` Mode:** Keep canonical targets, canonical snapshots, backups, map and `<entity-list>` under `<private>` (schemas §1; outside git, files `chmod 600`). Use an opaque public-safe `<run-id>` and opaque runner paths/filenames (never embedding confidential slugs in `--output`/`--work`, since `eval.mjs` frames every path into `### File: <path>`) plus reversible tokens (`[ENTITY_A]`, `[METRIC_1]`) in eval snapshots. Before every call, including retries, require a readable list with a non-whitespace pattern (`grep '[^[:space:]]' "<entity-list>" >/dev/null` exits 0) and require `grep -Fif "<entity-list>" "<payload>" >/dev/null` to exit **1** on the complete framed runner payload (all `### File: <path>` headers, file/packet bodies and `--task`). Missing list, no patterns, match or error: stop. Send only redacted inputs; never restore from them.
     - **`BLOCKED_DISCLOSURE`:** Pause and request user guidance.

3. **Solo Non-Final Ack:** Emit a **solo** `<progress-update>` (never batched with tool execution or worker spawns) stating Phases 0–4, selected Route, call budget, and ETA (**60–150 min**). Post brief milestone pings after Phases 1, 2, 3, and 4.

4. **Parallel Fan-Out, Schemas & Sync Gates:**
   - Spawn isolated workers via `<spawn-worker>` (or run sequentially with `300–480s` timeout per track): **Workers 1A & 1B** (4–5 exemplars each for Route A/C -> `$TMPDIR/<run-id>-exemplars-{a,b}.json`) and **Workers 2..N** (2–3 primary data tracks -> `$TMPDIR/<run-id>-data-<track>.json`).
   - **Open-Access Fetch Fallback & Multi-Format Coordinates:** For transient `403`/`429` responses or JS-rendered open-access pages, escalate via `<alt-fetch-helper> <url>`, honor `Retry-After`, and check official open mirrors (e.g., institutional repositories or open-access preprints). Respect all publisher access controls: if a full text requires a subscription, login, or access gate, stop, mark it `UNAVAILABLE` with URL and reason, and ask the user whether an authorized local copy exists. For PDFs, filings, and CSVs, extract page- and table-indexed text locally so every `locator` preserves exact coordinates.
   - Follow the exact Exemplar and Claim-Ledger schemas (including `derived_claims`) in [references/schemas-and-templates.md](references/schemas-and-templates.md). Reject `abstract_only` and `excerpt` records from the primary exemplar count (excerpts serve only as secondary context).
   - **Sync Gates (`<await-workers>`) & Spot-Check:** **Gate A** waits for 1A/1B before Phase 1; **Gate B** waits for 2..N before Phase 3. Before closing either gate, re-fetch 20% (minimum 3) of entries to verify quotes at their exact locators; any mismatch triggers a full track re-check. On timeout, retry once with a narrower query; if still missing, log a `DATA_GAP`.

---

## 3. Phase 1: Exemplar Compendium & K-Law Playbook (Asset #1)

1. **Scoring, Diversity & Scarcity Floor:**
   - Score each candidate `0–12` across citations (`0–3`), real-world adoption (`0–3`), institutional authority (`0–3`), and methodological transparency (`0–3`); include candidates scoring `>= 8/12`. Select **8–10 full-text exemplars**.
   - **Diversity:** At least 4 distinct institutions (no single organization `> 30%`), a mix of foundational classics and recent work (`<= 3 yr`), and at least 2 rejected candidates (plus an optional anti-exemplar) recorded in an **Inclusion & Exclusion Log**.
   - Separate **documented impact** (verified source URL) from **inferred influence**; write `Impact not established (queries: ...)` whenever real-world impact cannot be verified.
   - **Scarcity Floor:** If fewer than 8 full-text exemplars qualify after open-access mirrors, proceed with **5–7** labeled `THIN_CORPUS`. If fewer than 5 qualify, widen the genre or confirm scope with the user.

2. **6-Field Dissection:** Dissect every selected exemplar using the 6-Field Dissection Template in [references/schemas-and-templates.md](references/schemas-and-templates.md), requiring at least 1 exact locator or quote per field (except Field 6 when documenting unverified impact queries).

3. **Exemplar-by-Law Matrix & Adaptive K-Law Playbook:**
   - Build an **Exemplar-by-Law Matrix** marking each cell `supported`, `contradicted`, `not_observed`, or `n/a` so law prevalence traces to exact locators and counterexamples establish boundary conditions.
   - Distill **K laws** (`K = 8–10` normally; `K = 6–8` under `THIN_CORPUS`) collectively citing `>= 70%` of the selected exemplars. Every law must specify: (a) **Prevalence & Pinpoint Locators** (`>= 2` exemplars), (b) **Applicability Boundary/Exception**, (c) **Drafting Instruction**, and (d) **Binary Acceptance Test**.

4. **Write & Phase 1 Exit Gate:**
   - Write `$BRAIN_DIR/compendiums/<genre>-compendium.md` using clean Markdown links (no `[[wikilinks]]` or private banners on public work) and run `<link-verifier>`.
   - **Exit Gate:** `>= 8` full-text exemplars (or `5–7` with `THIN_CORPUS`), complete 6-field dissections, institutional diversity, verified URLs, K laws with matrix and binary acceptance tests. Update `state.json` to `phase: 1`.

---

## 4. Phase 2: Domain Skill Distillation + 3x Skill Eval Loop (Loops 1–3)

1. **Distill into a Portable Domain Skill:**
   - Author `$SKILLS_DIR/<domain-skill>/SKILL.md` with clean, portable single-line YAML frontmatter (`name`, `version`, `description`, `triggers`, `tools`, `mutating`, `proactive`). Store the 5 clustered artifact dimensions (marking evidence dimensions `protected: true`) and evaluation contract in `<eval-root>/<run-id>/state.json` (and the skill's evaluation rubric section). Run a trigger-collision scan across `$SKILLS_DIR/*/SKILL.md`.
   - **Blueprint:** Scope & Triggers, Workflow, Genre Template, Evidence Rules, Steelmanning, K-Law Checklist, **Traceability Matrix** (`Law # | Exemplars | Section | Artifact Dim | Test`), and BAD->GOOD Anti-Patterns.
   - **Size Hygiene:** Target `< 24 KB`; hard cap `< 38 KB` (`38000` bytes via `wc -c`). Offload tables to `references/*.md` before `C0`; freeze their `references_manifest` (schemas §1) across the track.

2. **Locked Evaluation Setup & Track Artifacts:**
   - Lock `--task` (embedding a compact K-Law summary for fidelity) and pipe-separated `--dimensions` (`CLARITY|OPERATIONAL_PRECISION|EDGE_CASE_RESILIENCE|ANTI_PATTERNS|ACTIONABILITY`) identically across `C0..C3`, verifying the command first with `--plan`. Command, raw-to-canonical normalization, and receipt schemas live in [references/schemas-and-templates.md](references/schemas-and-templates.md).
   - Store immutable raw receipts `c0.raw.json..c3.raw.json` (plus any `c{N}.retry*.raw.json`), normalized `c0.json..c3.json`, immutable `snapshots/c0.md..c3.md`, and `decisions.jsonl` under `<eval-root>/<run-id>/skill/`.

3. **3x Surgical Refinement Loop (Skill Track):**
   - **Baseline (`C0`):** Lint and snapshot as below. Run `C0`; only at quorum append terminal `APPLIED` and initialize `best_skill_cycle: 0` and `best_skill_sha`.
   - **Cycles `C1, C2, C3`:**
     1. **Triage:** Read critiques strictly from `c{best}.json` (never from a reverted cycle). Assign IDs (`CR-C0-01`) and skip any `rejected_critique_ids`. Compute `dimension_deficit = max(0, 9.0 - dim_avg)` (`9.0` is the triage stretch target; `7.5`/`6.5` is the pass bar). Rank **P0** (factual, lint, or K-Law drift) > **P1** (`>= 2` judges, weighted by `judge_count × deficit`) > **P2** (single-judge polish). Apply the **top 5–7 surgical edits**, preserve every K law in the Traceability Matrix, and prune to stay `< 24 KB`.
     2. **Lint & Snapshot:** Verify `wc -c < 38000`, unchanged references and configured lints. Freeze canonical and eval snapshots per schemas §1.
     3. **Re-Eval (`C{N}`):** Run `<eval-runner>` with the locked `--task` and `--dimensions`.
     4. **Decision & Promotion:** Follow Section 6 for promotion or guarded revert; never restore a redacted eval copy.

4. **Post-C3 Receipt Recording & Exit Gate:**
   - Check the retained receipt against the pass bar. A substantive post-C3 skill fix needs a passing `c3-confirm.json` on a new immutable snapshot; changed references require Route C.
   - Record a skill receipt in `decisions.jsonl` and `state.json` (schemas §1): `evaluated_sha256`, `stamped_sha256`, exact `references_manifest`, `panel_size`, `date`, `receipt_path`. Never embed private scores in public frontmatter.
   - **Exit Gate:** `C0..C3` saved, retained `overall >= 7.5`, minimum dimension `>= 6.5`, 0 lint blockers, `phase: 2`. If any dimension is `< 6.5`, pause; if overall is below `7.5` with all dimensions `>= 6.5`, flag `SKILL_BELOW_BAR`.

---

## 5. Phase 3: Flagship Deliverable + 3x Artifact Eval Loop (Loops 4–6)

1. **Dual Entry Gate:** Require a finalized, linted skill (or reverify all Route B checks including the reference manifest) AND Gate B data or explicit `DATA_GAP` entries.

2. **Claim-Ledger & Evidence Reconciliation:**
   - Merge worker JSON outputs into durable `<eval-root>/<run-id>/artifact/claim-ledger.json`.
   - **Conflicts:** Prefer the latest official release, populate `conflict_with` and `resolution_note`, and cite both sources with the divergence explained — never average differing denominators or reporting periods.

3. **Brief Lock, Draft & Pre-C0 K-Law Audit:**
   - Record a 5-line **Brief Lock** (decision question, `<audience>`, format/length, core thesis, scope boundaries).
   - **Destination Collision Guard & Draft:** Immediately before writing the initial draft to `$BRAIN_DIR/<folder>/<artifact-slug>.md` (or `<private>/<folder>/<artifact-slug>.md` in `REDACTED`), verify the destination does not already exist. On a fresh run, never overwrite an occupied destination: leave existing bytes untouched, back them up to `backups/pre-draft-<timestamp>.md` under the canonical track root if pausing, and require a distinct `<artifact-slug>` or explicit confirmation. Only a verified crash-resume whose `state.json` + `decisions.jsonl` matches `sha256(live)` (Recovery Step 3) may continue on an occupied destination. Follow the hardened domain `SKILL.md`, map empirical claims to `VERIFIED` `claim_id` entries in a permanent **Evidence Appendix**, state `DATA_GAP` items plainly as *"Data limitation"*, and never cite `UNAVAILABLE` records as fact.
   - **Pre-C0 K-Law Audit:** Run every binary Acceptance Test against `canonical(0)` and save `<eval-root>/<run-id>/artifact/law-audit-c0.json` bound to `artifact_sha256 = sha256(canonical(0))` (schemas §5); resolve every failure until `all_passed == true` before `C0`.

4. **Dimension Lock, Eval Invocation & Oversized Lock:**
   - Lock the 5 artifact dimensions from Phase 2 (or select one of the 4 fallback genre presets in [references/schemas-and-templates.md](references/schemas-and-templates.md): Economic/Policy, Legal Brief, Technical RFC, or Investigative Report) identically across `C0..C3`.
   - Bind `<audience>`, compact K-Law acceptance tests and explicit `DATA_GAP` boundaries into `--task`. Use only the eval snapshot or its locked packets as runner inputs.
   - **Oversized Lock (`> 60 KB` or `> 50%` of smallest judge context at `C0`):** Freeze an H2 Packet A+B split (each paired with Executive Summary + Claim-Ledger), regenerate both packets identically across `C0..C3`, and compute length-weighted means for 100% body coverage.

5. **3x Refinement Loop & Post-C3 Integrity Audit:**
   - Run `C0` then `C1..C3` under Section 6. For refinements, triage only retained critiques, skipping rejected IDs. Each cycle check Brief Lock, evidence and artifact lints, freeze snapshots per schemas §1, run `law-audit-c{N}.json` bound to `artifact_sha256 = sha256(canonical(N))` (any failed binary acceptance test blocks promotion regardless of score, tie-break, or P0 override; repair before evaluating or revert `KEPT_PREVIOUS`), then evaluate under the Oversized Lock. Neither skill size limit applies to deliverables.
   - **Zero-Fabrication & Protected Invariants:** On missing figures, verify live and append to the ledger, or explicitly state the scope boundary. Never strip denominators, reporting periods, units, or caveats.
   - **Post-C3 Integrity & Law-Audit Binding:** Verify the live artifact matches the retained canonical candidate before auditing: in `CLEAR` require plain `sha256(live) === best_artifact_sha` (on mismatch back up live to `backups/pre-audit-<timestamp>.md` under the canonical track root, warn and pause); in `REDACTED` rehydrate from private `canonical(best)` + map and verify byte-for-byte reversal before checking live. Verify a passing `law-audit` receipt (`all_passed == true`, `failed_laws == []`) whose `artifact_sha256` equals `best_artifact_sha` (an earlier cycle's pass never stands in for changed text; re-run if any bytes changed). Script-check all numbers, currencies, dates and URLs against `VERIFIED` ledger rows in `<eval-root>/<run-id>/artifact/integrity-audit.json`. Only when both audits pass on that exact digest, recheck live unchanged and atomically record `law_audit_passed: true`, `integrity_audit_passed: true` and plain `rehydrated_final_sha256` in `state.json`.
   - **Exit Gate:** `C0..C3` saved, retained `overall >= 7.5`, min dim `>= 6.5` (else `BELOW_BAR`), passing `law-audit` bound to `best_artifact_sha` (`all_passed == true`), `integrity-audit.json.pass == true`, `phase: 3`.

---

## 6. No-Regression Law, Quorum & Crash-Resume (Summary)

Full mathematical rules, retry caps, failure recovery table, and all 12 anti-patterns live in [references/no-regression-and-recovery.md](references/no-regression-and-recovery.md). Core invariants enforced every cycle:

- **Quorum:** `C0` requires `>= 3` valid judges; initialize `best = 0` without comparison. `C1..C3` require `>= 3` valid AND `>= 3` shared judges in `C0 ∩ best ∩ N`. Script both overall and dimension means on that intersection only for comparisons.
- **Binary K-Law Gate (Precedes All Promotion):** On the artifact track, a candidate whose `law-audit-c{N}.json` fails (`all_passed !== true`) or lacks an exact `artifact_sha256 === canonical_sha256` match is ineligible for promotion or landing regardless of score, tie-break, or P0 override; repair on a fresh snapshot or revert (`KEPT_PREVIOUS`).
- **P0 Correctness Override (Precedes Revert & Tie-Break):** Subject to a passing bound `law-audit` on the artifact track, if Cycle `N` fixes a ledger-confirmed factual/direction/denominator error or blocking lint defect, retain it as `APPLIED_P0_OVERRIDE` regardless of score (lower, tied, or higher) and mark the erroneous prior snapshot ineligible so tie-breaks or reverts never restore the known error.
- **Revert Rule (1–10):** When no P0 override applies, revert if `overall_N < overall_best - 0.10`, OR `any(dim_N < dim_best - 0.50)`, OR any `protected: true` evidence dimension drops `> 0.0`. Within `|Δoverall| <= 0.10` and no dimension regression, promote only if `min_dim` rises or byte size drops.
- **Plateau Guard:** If `overall >= 9.5` and all dimensions `>= 9.0` at `C1` or `C2`, restrict remaining cycles to micro-polish or log `PLATEAU_GUARD`.
- **Retries:** Normalize all raw attempts by judge ID and framed `runner_artifact_sha256` per packet. Below quorum log non-terminal `INCOMPLETE`; retry on fresh paths with `>= 2` labs (2 retries/cycle, 4/track), else halt and report `k/8`.
- **4-Step Crash-Resume:** Replay decisions first, reconcile raw attempts baseline first, verify canonical live files (protect unexpected edits and audited finals), then resume only unfinished work. Follow the recovery guide for all restores.

---

## 7. Phase 4: Land, Verify & Ranked Receipt Delivery

1. **Release Manifest & Explicit Staging:** Run `git status --short`; stage **explicit paths only**. The lists below are upper bounds. Never stage backups or `<private>`. In `REDACTED`, allow only separately leak-checked public-safe copies and receipts; exclude canonical targets, rehydrated finals, maps, entity lists and private data. Verify both the audited digest and the passing `law-audit` bound to `best_artifact_sha` before landing; on mismatch follow recovery Step 3.
   - **Knowledge Base Repo (`$BRAIN_DIR`):** `compendiums/<genre>-compendium.md` and `<folder>/<artifact-slug>.md`.
   - **Skills / Workspace Repo (`$SKILLS_DIR`):** Domain `SKILL.md` and `references/*.md`, run `state.json`, and for tracks run here, raw receipts (including retries, packets and confirmations), normalized receipts, eval snapshots, `decisions.jsonl`, law and integrity audits and authorized `claim-ledger.json`. Local-only: `Stage: LOCAL_VERIFIED`.
   - Commit and push via the harness's sanctioned git workflow (commit message via temp file in `$TMPDIR`, deleted after push). Run `<landing-verifier>` per repository, verify landed SHAs, and update `state.json` to `phase: 4`.
2. **Link Verification:** Run `<link-verifier>` on every URL included in the final reply.
3. **Ranked Receipt Delivery:** Report the 3 assets, matched-intersection eval trajectories, stage status, verified test/audit checks, and committed paths using the Ranked Receipt Template in [references/schemas-and-templates.md](references/schemas-and-templates.md).

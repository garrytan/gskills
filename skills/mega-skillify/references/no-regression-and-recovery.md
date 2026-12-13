# No-Regression Law, Quorum, Crash-Resume & Anti-Patterns

Detailed gating math, recovery procedures, and anti-patterns for `mega-skillify`.

## 0. Authoritative Pre-Write Guard & Phase 4 Pre-Stage Lock

Apply these two guards uniformly across every route (A, B, and C) and every landing path (normal and crash-resume):

- **Universal Pre-Write Guard (All 3 Managed Outputs):** Record preflight digests in `state.json` during Phase 0. Before writing or refreshing any existing managed output — compendium (`$BRAIN_DIR/compendiums/<genre>-compendium.md`), domain skill and references (`$SKILLS_DIR/<domain-skill>/SKILL.md` + `references/*.md`), or deliverable (`$BRAIN_DIR/<folder>/<artifact-slug>.md`, or `<private>/<folder>/<artifact-slug>.md` in `REDACTED`) — verify `sha256(live)` matches an owned digest recorded in this run's `state.json` + `decisions.jsonl`. Whenever an occupied target is not owned by the active run (fresh collision, Route C refresh, or unexpected concurrent edit), **unconditionally copy existing live bytes to an immutable backup** under the canonical track root (`backups/pre-compendium-<timestamp>.md`, `backups/pre-skill-<timestamp>.md` + reference backup copy, or `backups/pre-draft-<timestamp>.md`) before pausing OR before any user-confirmed overwrite, leave live untouched while pausing, and require a distinct target slug/path or explicit confirmation before writing.
- **Phase 4 Pre-Stage Digest Lock (Normal & Crash-Resume):** Identically on both normal landing and crash-resume landing, verify every staged artifact class against its frozen digest/manifest in `state.json` immediately before `git add`:
  1. **Compendium (when staged):** `sha256(live)` equals `state.compendium_sha256`.
  2. **Domain skill & references (when staged):** `sha256(live SKILL.md)` equals `state.skill_receipt.stamped_sha256` AND live `references/*.md` exactly match `state.skill_receipt.references_manifest` (same paths and plain SHA-256 digests; no added, edited, or deleted references).
  3. **Deliverable:** `sha256(live)` equals `state.rehydrated_final_sha256` (and `best_artifact_sha` in `CLEAR`), `state.law_audit_passed === true`, passing bound `law-audit` matches `best_artifact_sha`, and `state.integrity_audit_passed === true`.
  - On any mismatch, do not stage; run §3 Step 3 (unconditional backup and pause).

## 1. Deterministic No-Regression Law (Script-Computed)

Normalize all raw attempts per [schemas-and-templates.md](schemas-and-templates.md) and apply §2 first. Only for `C1..C3`, compare `c0.json`, `c{best}.json` and `c{N}.json` by script:

- **Intersection Anchor:** Let `S = valid_judges(C0) ∩ valid_judges(best) ∩ valid_judges(N)`. Recompute `overall_best`, `overall_N`, and every per-dimension mean strictly over `S` (unweighted mean across judges in `S`) so provider timeouts or panel drift never create spurious gains or regressions.
- **Binary K-Law Acceptance Gate (Evaluated First on Artifact Track):** Pre-evaluation `law-audit-c{N}.json` must pass (`all_passed === true`, `failed_laws === []`) with `artifact_sha256 === sha256(canonical(N))` before freezing inputs for judge evaluation and before any promotion (including P0 Override, Revert Rule, or Tie-Breaker Band). Pre-evaluation audit failure is strictly **non-terminal** (`AUDIT_REJECTED`, never `KEPT_PREVIOUS`): preserve the rejected candidate snapshot separately, repair and re-audit on a fresh path (up to 2 retries/cycle; halt `LOOP_INCOMPLETE k/8` at cap). `AUDIT_REJECTED` consumes no cycle slot and is never skipped on resume; terminal `KEPT_PREVIOUS` applies only to a cycle evaluated at quorum.
- **P0 Correctness Override (Evaluated Before Revert & Tie-Break):** Once the Binary K-Law Acceptance Gate passes on the artifact track (or on the skill track), if Cycle `N` fixes a ledger-confirmed factual/direction error, denominator/unit error, or blocking lint defect, retain Cycle `N` as `APPLIED_P0_OVERRIDE` regardless of score (lower, tied, or higher) and mark the erroneous prior snapshot ineligible for future revert; skip the Revert Rule and Tie-Breaker Band so an equal-score/equal-byte correction is never rejected or reverted.
- **Revert Rule (1–10 Scale):** When no P0 Correctness Override applies, revert Cycle `N` (`KEPT_PREVIOUS`) if ANY of the following holds:
  1. `overall_N < overall_best - 0.10`
  2. `any(dim_N < dim_best - 0.50)`
  3. Any evidence dimension marked `protected: true` drops by `> 0.0`
- **Tie-Breaker Band:** When no P0 Correctness Override applies, `|overall_N - overall_best| <= 0.10`, and no dimension regresses beyond threshold, promote (`APPLIED`) only if `min(dim_N) > min(dim_best)` OR file byte size decreased.
- **Decision first:** Append exactly one terminal decision at quorum before updating state or restoring files. On `KEPT_PREVIOUS`, include the reverted critique IDs in `rejected_critique_ids`:
  1. Compare plain `sha256(live)` with `sha256(canonical(N))` (the candidate snapshot, schemas §1). On mismatch first back up live to a fresh `backups/pre-revert-<timestamp>.md` under the canonical track root, warn and pause before restoring.
  2. Restore only verified `canonical(best)` and recheck its plain hash. For every replacement, recheck live immediately before writing; if changed, repeat protection. Stop if verification or backup fails. Never restore a redacted eval snapshot.
  3. On Cycle `N+1`, triage strictly from `c{best}.json` using a narrower critique subset (never retrying already-rejected diffs).
  4. If all 3 cycles revert, ship `C0` with explicit note `no net improvement`.
- **Plateau Guard:** If `overall >= 9.5` and all dimensions `>= 9.0` at `C1` or `C2`, restrict remaining cycles to micro-polish only (or log `PLATEAU_GUARD`).

## 2. Judge-Panel Quorum & Retry Caps

- `C0`: require `>= 3` valid judges alone. Average over valid judges, append terminal `APPLIED`, then initialize `best = 0`; no intersection, comparison or tie-break.
- `C1..C3`: require `>= 3` valid judges AND `>= 3` shared judges in `C0 ∩ best ∩ N`.
- For any split cycle count only judges valid on both packets. If the applicable quorum fails, log non-terminal `INCOMPLETE`. While both retry budgets allow:
  1. Run a supported `>= 2`-lab retry panel into a **fresh immutable receipt path** (`c{N}.retry1.raw.json`, `c{N}.retry2.raw.json` — never overwrite `c{N}.raw.json` and never pass a single-lab panel to runners such as `cross-modal-eval`'s `eval.mjs` that require `>= 2` labs). Pair the failed/missing judge(s) with a healthy anchor judge from another lab, or re-run the full panel.
  2. Re-run normalization over `c{N}.raw.json` + retry attempts, verifying identical framed `runner_artifact_sha256` across attempts (per packet on oversized A+B splits) and deduplicating by judge ID (keeping the first `ok: true` verdict for each judge).
  3. Recheck the applicable quorum; finalize on success, otherwise log `INCOMPLETE` and repeat within caps.
  4. `INCOMPLETE` consumes no cycle slot. Allow **2 retries per cycle** and **4 per track**. If still below quorum at either cap, halt and report `LOOP_INCOMPLETE k/8`.
- For any cycle meeting its own quorum with fewer judges than configured, log `panel_degraded: true` in `decisions.jsonl`.

## 3. 4-Step Crash-Resume Procedure

Only `APPLIED`, `APPLIED_P0_OVERRIDE`, and `KEPT_PREVIOUS` are **terminal** cycle decisions (each requires judge quorum). `AUDIT_REJECTED` and `INCOMPLETE` are non-terminal and never mark a cycle finished.

1. **Load state & replay ledger first:** Read `<eval-root>/<run-id>/state.json` and replay `<track>/decisions.jsonl` from start to tail to reconstruct the authoritative `best` cycle pointer, plain `best_sha`, `rejected_critique_ids`, retry counts, and the set of **terminal** completed cycles (`APPLIED`, `APPLIED_P0_OVERRIDE`, or `KEPT_PREVIOUS`). (Replaying `decisions.jsonl` before touching live files prevents a crash after logging `APPLIED` but before updating `state.json` from rolling back a promoted cycle.)
2. **Reconcile non-terminal cycles with raw receipts:** Work in order, `C0` first. For each started but unfinished cycle (no decision, `AUDIT_REJECTED`, or `INCOMPLETE`), normalize all existing raw attempts, verifying frozen inputs and framed `runner_artifact_sha256` per packet. Check §2 quorum before any retry or live write. At quorum finalize `C0` per §2 (`APPLIED`, then `best = 0`); only `C1..C3` use §1 comparisons. Count existing retries once from disk, not again from log lines. Complete missing initial calls on frozen inputs before retries; retry only below quorum within caps. A receipt without its frozen inputs is a hard stop. Until `C0` is terminal, resume baseline work or halt at cap; skip Step 3 and never restore a nonexistent best.
3. **Verify live files & preserve unexpected edits:** Use plain hashes, never framed digests. Preserve a finalized skill matching its stamp and reference manifest and a compendium matching `compendium_sha256`; back up unexpected edits and pause on drift. For the artifact, check the final-file rule below **before** cycle restoration.
   - **Pre-draft collision rule:** Enforce the §0 Universal Pre-Write Guard on every managed output — never clobber an occupied destination on a fresh run or Route C refresh without unconditionally backing up existing bytes (`backups/pre-<target>-<timestamp>.md` under the canonical track root) before pausing or before any user-confirmed overwrite.
   - **Final-file rule:** After terminal artifact `C3`, including landing-only retries, keep live untouched only if `law_audit_passed`, a passing `law-audit` bound to `artifact_sha256 === best_artifact_sha`, `integrity_audit_passed`, the passing integrity audit, and `sha256(live) === rehydrated_final_sha256` all agree (and in `CLEAR`, `rehydrated_final_sha256 === best_artifact_sha`). Otherwise invalidate both audit passes, protect unexpected edits as below, rebuild from `canonical(best)` plus the private map in `REDACTED` (from `canonical(best)` alone in `CLEAR`), and repeat both the bound K-Law Audit and Integrity Audit plus state update before committing or pushing.
   - **Edit protection:** Before replacing unexpected live bytes, save them to a fresh `backups/pre-resume-<timestamp>.md` under the canonical track root, warn and pause. Only the expected current candidate or retained canonical bytes are routine during cycles; treat any changed audited final as unexpected. Apply §1 replacement safeguards.
   - **During cycles:** Keep matching `canonical(best)` bytes untouched; otherwise protect edits, restore only verified `canonical(best)`, re-hash live and sync reconstructed state. In `REDACTED` all canonical restores and backups use `<private>` only (`chmod 600`, outside git).
4. **Resume cleanly:** Skip only **terminal** cycles (`APPLIED`, `APPLIED_P0_OVERRIDE`, `KEPT_PREVIOUS`) and continue at the exact next non-terminal cycle, K-Law audit, integrity audit, or failed repository push.

## 4. Failure Modes & Recovery

| Failure | Recovery |
| :--- | :--- |
| **Fewer than 8 full-text exemplars** | Use 5–7 full-text exemplars labeled `THIN_CORPUS` (`K = 6–8`); if fewer than 5 qualify, widen genre or confirm with user. |
| **Worker timeout or crash** | Retry once with a narrower scope; if still unavailable, log an explicit `DATA_GAP`. |
| **Blocked or rate-limited URL (403/429)** | Run `<alt-fetch-helper>`, honor `Retry-After`, and check official open mirrors; if access-gated or subscription-only, stop and mark `UNAVAILABLE`. |
| **Lint fails post-C3** | Apply the minimal fix; if the fix changes substantive prose or rules, run confirmation eval `c3-confirm.json`. |
| **Broken link in Phase 1 or Phase 4** | Retry via `<alt-fetch-helper>` or swap in a verified primary or official archive URL. |
| **Partial repository landing** | Report `PARTIALLY_LANDED`, preserve the landed repository SHA in `state.json`, and retry only the failed repository. |
| **Deliverable exceeds 60 KB or half the smallest judge context at `C0`** | Lock an H2 Packet A+B partition (each with Executive Summary + Claim-Ledger) across `C0..C3` and compute length-weighted means. |

## 5. Anti-Patterns (BAD -> GOOD)

1. **Shortchanging 6x:** *BAD:* Running 1–2 evals and calling the run "6x". -> *GOOD:* Execute all 8 required evals, or report exact `LOOP_INCOMPLETE k/8` / Route B reuse.
2. **Overwriting Snapshots or Using Volatile `/tmp`:** *BAD:* Overwriting `v{N-1}.md` or storing run state in volatile `/tmp`. -> *GOOD:* Keep immutable `snapshots/c{N}.md` and `state.json` under durable `<eval-root>/<run-id>/`.
3. **Reverting P0 Fixes or Repeating Failed Diffs:** *BAD:* Reverting confirmed factual fixes or retrying rejected critiques. -> *GOOD:* Retain confirmed factual/lint fixes via `APPLIED_P0_OVERRIDE` and triage from `c{best}.json` skipping `rejected_critique_ids`.
4. **Dimension or Multi-Hop Panel Drift:** *BAD:* Comparing different panels. -> *GOOD:* Lock `--task` and `--dimensions` at `C0`; compare refinements only on `>= 3` shared judges in `C0 ∩ best ∩ N`.
5. **Judge-Pleasing Bloat:** *BAD:* Dumping every single-judge suggestion until `SKILL.md` bloats past 38 KB. -> *GOOD:* Apply P0 plus top 5–7 consensus edits, keep `SKILL.md` under 24 KB, and offload tables to `references/*.md`.
6. **Fabricating Data or Dropping Caveats:** *BAD:* Inventing numbers or stripping denominators, periods, and units during tightening. -> *GOOD:* Verify live and append to the Claim-Ledger, preserve Protected Invariants, and pass `integrity-audit.json`.
7. **Blind Rubric Evals or Skipping K-Law Audits:** *BAD:* Mentioning K-Laws in prose without passing them to judges or auditing cycles. -> *GOOD:* Embed K-Law tests and `DATA_GAP` boundaries in `--task` and run `law-audit-c{N}.json` every cycle.
8. **Abstract/Excerpt Dissection or Prose Copying:** *BAD:* Counting abstracts/excerpts as full-text exemplars or lifting source prose. -> *GOOD:* Require `full_text`, build the Exemplar-by-Law Matrix, and wire every law in the Traceability Matrix.
9. **Leaking Restricted Data:** *BAD:* Committing unredacted ledgers, maps, or snapshots in `REDACTED` mode. -> *GOOD:* Require the Phase 0 leak gate on all inputs and staged copies; keep all private originals and backups outside git (`chmod 600`).
10. **Batching the Initial Ack or Hardcoding Models:** *BAD:* Batching `<progress-update>` with worker spawns or hardcoding model IDs. -> *GOOD:* Send one solo non-final ack in Phase 0 and resolve judge panels dynamically from harness config.
11. **Partial Receipt Staging or Repo-Wide Add:** *BAD:* Omitting artifact `c0..c3.json` or running `git add -A`. -> *GOOD:* Stage the explicit Release Manifest only and verify with `<landing-verifier>` and `<link-verifier>`.
12. **Wikilinks or Private Stamps on Public Work:** *BAD:* Leaving `[[wikilinks]]` or private internal banners on public compendiums. -> *GOOD:* Use standard Markdown links and public-safe labeling.

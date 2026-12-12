# No-Regression Law, Quorum, Crash-Resume & Anti-Patterns

Detailed gating math, recovery procedures, and anti-patterns for `mega-skillify`.

## 1. Deterministic No-Regression Law (Script-Computed)

Never compute cycle comparisons by mental math. First normalize immutable raw runner receipts (`c{N}.raw.json` plus any `c{N}.retry*.raw.json`) into canonical `c{N}.json` per [schemas-and-templates.md](schemas-and-templates.md), then run a small local script over `c0.json`, `c{best}.json`, and `c{N}.json` after every cycle:

- **Intersection Anchor:** Let `S = valid_judges(C0) ∩ valid_judges(best) ∩ valid_judges(N)`. Recompute `overall_best`, `overall_N`, and every per-dimension mean strictly over `S` (unweighted mean across judges in `S`) so provider timeouts or panel drift never create spurious gains or regressions.
- **Revert Rule (1–10 Scale):** Revert Cycle `N` (`KEPT_PREVIOUS`) if ANY of the following holds:
  1. `overall_N < overall_best - 0.10`
  2. `any(dim_N < dim_best - 0.50)`
  3. Any evidence dimension marked `protected: true` drops by `> 0.0`
- **Tie-Breaker Band:** When `|overall_N - overall_best| <= 0.10` and no dimension regresses beyond threshold, promote (`APPLIED`) only if `min(dim_N) > min(dim_best)` OR file byte size decreased.
- **P0 Correctness Override:** If Cycle `N` fixes a ledger-confirmed factual error, denominator/unit error, or blocking lint defect yet scores lower than `best`, retain Cycle `N` as `APPLIED_P0_OVERRIDE` and mark the erroneous prior snapshot ineligible for future revert.
- **Atomic Revert & Branching:** On `KEPT_PREVIOUS`:
  1. Restore immediately: `cp "<eval-root>/<run-id>/<track>/snapshots/c{best}.md" "<target>"`.
  2. Append `KEPT_PREVIOUS` and the reverted cycle's critique IDs to `rejected_critique_ids` in `decisions.jsonl`.
  3. On Cycle `N+1`, triage strictly from `c{best}.json` using a narrower critique subset (never retrying already-rejected diffs).
  4. If all 3 cycles revert, ship `C0` with explicit note `no net improvement`.
- **Plateau Guard:** If `overall >= 9.5` and all dimensions `>= 9.0` at `C1` or `C2`, restrict remaining cycles to micro-polish only (or log `PLATEAU_GUARD`).

## 2. Judge-Panel Quorum & Retry Caps

- A cycle is scoreable ONLY when it has **`>= 3` valid judges** AND **`>= 3` shared judges in `C0 ∩ best ∩ N`**.
- If `< 3` valid judges (0, 1, or 2) OR the shared intersection has `< 3` judges:
  1. Run a supported `>= 2`-lab retry panel into a **fresh immutable receipt path** (`c{N}.retry1.raw.json`, `c{N}.retry2.raw.json` — never overwrite `c{N}.raw.json` and never pass a single-lab panel to runners such as `cross-modal-eval`'s `eval.mjs` that require `>= 2` labs). Pair the failed/missing judge(s) with a healthy anchor judge from another lab, or re-run the full panel.
  2. Re-run normalization over `c{N}.raw.json` + retry attempts, verifying identical framed `runner_artifact_sha256` across attempts (per packet on oversized A+B splits) and deduplicating by judge ID (keeping the first `ok: true` verdict for each judge).
  3. If quorum still fails, log non-terminal `decision: "INCOMPLETE"` (never score a 1–2 judge panel as a valid cycle).
  4. `INCOMPLETE` is **non-terminal** and does not consume one of the 8 cycle slots; cap retries at **2 per cycle** and **4 per track**. If the cap is reached, halt cleanly and report `LOOP_INCOMPLETE k/8`.
- A valid cycle whose panel is smaller than configured but still meets quorum (`>= 3` valid and `>= 3` shared) logs `panel_degraded: true` in `decisions.jsonl`.

## 3. 4-Step Crash-Resume Procedure

Only `APPLIED`, `APPLIED_P0_OVERRIDE`, and `KEPT_PREVIOUS` are **terminal** cycle decisions. `INCOMPLETE` is non-terminal and never marks a cycle finished.

1. **Load state & replay ledger first:** Read `<eval-root>/<run-id>/state.json` and replay `<track>/decisions.jsonl` from start to tail to reconstruct the authoritative `best` cycle pointer, plain `best_sha`, `rejected_critique_ids`, retry counts, and the set of **terminal** completed cycles (`APPLIED`, `APPLIED_P0_OVERRIDE`, or `KEPT_PREVIOUS`). (Replaying `decisions.jsonl` before touching live files prevents a crash after logging `APPLIED` but before updating `state.json` from rolling back a promoted cycle.)
2. **Reconcile non-terminal cycles with raw receipts:** For every non-terminal cycle `N` (whether it has no ledger line yet OR its latest ledger line is non-terminal `INCOMPLETE`) that has raw receipts on disk (`c{N}.raw.json`, `c{N}.retry*.raw.json`, or per-packet A+B raw receipts plus matching `snapshots/c{N}.md`), replay and normalize **all** existing raw attempts together, verify framed `runner_artifact_sha256` (per packet if split), and recompute quorum on `C0 ∩ best ∩ N`. If quorum is met, run the deterministic No-Regression script and append its terminal decision (`APPLIED`, `APPLIED_P0_OVERRIDE`, or `KEPT_PREVIOUS`) BEFORE touching live files or issuing any additional runner calls. If quorum is still unmet, account for existing attempt files against the retry cap before issuing the next fresh retry path.
3. **Verify live files & preserve unexpected edits:** Compute the plain file digest `sha256(live)` for each target file and compare against plain `sha256(snapshots/c{best}.md)` for the reconstructed authoritative `best` (never against the framed runner digest).
   - If the live hash matches the reconstructed `best`, keep it untouched.
   - If the live hash does not match `best` AND does not match any known snapshot in `snapshots/` (unexpected manual/external edits made while the run was stopped), copy the live file first to `<eval-root>/<run-id>/<track>/backups/pre-resume-<timestamp>.md` and log a warning (or pause for confirmation) before restoring `snapshots/c{best}.md`.
   - Restore `snapshots/c{best}.md`, verify `sha256(live) === sha256(snapshots/c{best}.md)`, and sync `state.json` to the reconstructed pointers.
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
| **Deliverable exceeds 60 KB** | Lock an H2 Packet A+B partition at `C0` (each with Executive Summary + Claim-Ledger) across `C0..C3` and compute length-weighted means. |

## 5. Anti-Patterns (BAD -> GOOD)

1. **Shortchanging 6x:** *BAD:* Running 1–2 evals and calling the run "6x". -> *GOOD:* Execute all 8 required evals, or report exact `LOOP_INCOMPLETE k/8` / Route B reuse.
2. **Overwriting Snapshots or Using Volatile `/tmp`:** *BAD:* Overwriting `v{N-1}.md` or storing run state in volatile `/tmp`. -> *GOOD:* Keep immutable `snapshots/c{N}.md` and `state.json` under durable `<eval-root>/<run-id>/`.
3. **Reverting P0 Fixes or Repeating Failed Diffs:** *BAD:* Reverting confirmed factual fixes or retrying rejected critiques. -> *GOOD:* Retain confirmed factual/lint fixes via `APPLIED_P0_OVERRIDE` and triage from `c{best}.json` skipping `rejected_critique_ids`.
4. **Dimension or Multi-Hop Panel Drift:** *BAD:* Changing dimensions mid-loop or comparing non-overlapping pairwise panels. -> *GOOD:* Lock `--task` and `--dimensions` at `C0` and score strictly on `>= 3` shared judges in `C0 ∩ best ∩ N`.
5. **Judge-Pleasing Bloat:** *BAD:* Dumping every single-judge suggestion until `SKILL.md` bloats past 38 KB. -> *GOOD:* Apply P0 plus top 5–7 consensus edits, keep `SKILL.md` under 24 KB, and offload tables to `references/*.md`.
6. **Fabricating Data or Dropping Caveats:** *BAD:* Inventing numbers or stripping denominators, periods, and units during tightening. -> *GOOD:* Verify live and append to the Claim-Ledger, preserve Protected Invariants, and pass `integrity-audit.json`.
7. **Blind Rubric Evals or Skipping K-Law Audits:** *BAD:* Mentioning K-Laws in prose without passing them to judges or auditing cycles. -> *GOOD:* Embed K-Law tests and `DATA_GAP` boundaries in `--task` and run `law-audit-c{N}.json` every cycle.
8. **Abstract/Excerpt Dissection or Prose Copying:** *BAD:* Counting abstracts/excerpts as full-text exemplars or lifting source prose. -> *GOOD:* Require `full_text`, build the Exemplar-by-Law Matrix, and wire every law in the Traceability Matrix.
9. **Leaking Restricted Data:** *BAD:* Committing unredacted ledgers, maps, or snapshots in `REDACTED` mode. -> *GOOD:* Run pre-eval `grep -Fif` leak checks, store redaction maps outside git (`chmod 600`), and scan receipts before staging.
10. **Batching the Initial Ack or Hardcoding Models:** *BAD:* Batching `<progress-update>` with worker spawns or hardcoding model IDs. -> *GOOD:* Send one solo non-final ack in Phase 0 and resolve judge panels dynamically from harness config.
11. **Partial Receipt Staging or Repo-Wide Add:** *BAD:* Omitting artifact `c0..c3.json` or running `git add -A`. -> *GOOD:* Stage the explicit Release Manifest only and verify with `<landing-verifier>` and `<link-verifier>`.
12. **Wikilinks or Private Stamps on Public Work:** *BAD:* Leaving `[[wikilinks]]` or private internal banners on public compendiums. -> *GOOD:* Use standard Markdown links and public-safe labeling.

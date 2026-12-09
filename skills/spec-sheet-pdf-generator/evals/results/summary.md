# Eval (b) Pilot Summary - spec-sheet-pdf-generator + open-drafting-standard

We learned two honest things from Eval (b). First, when a prose-only parent (B1) names a companion skill and the tool description documents the gsk: prefix, frontier models reliably infer and load gsk:open-drafting-standard sequentially, so aggregate deterministic precheck parity was a tie (**35/36 = 97.2%** on both B1 and B2, vs **8/12 = 66.7%** for unguided B0 baseline and **0/4** for B0 on child-mutated rules). Second, structured composition (B2_composed) delivered clear structural and quality wins: **24/24 (100.0%) parallel Turn-1 parent+child loading** on prompt-mode tasks (vs **0/24** for B1), **-0.64 turns/trial** overall (**-0.88 turns** on prompt-mode tasks), **-8.2% subject API cost** ($0.1756 vs $0.1913/trial), higher blind --bineval pass rate (**30/36 = 83.3%** vs **28/36 = 77.8%**), and an **8-1 win** (3 ties, 0 cant_tell) in swapped blind pairwise comparisons on child-only section 7 mutation tasks (t05-t06).
You should keep structured `composes:` (`mode: required`) composition for Turn-1 parallel loading, lower latency/cost, and cleaner single-source-of-truth child propagation, and follow up on two real defects surfaced by the harness: dep_last Turn-2 suppression (h11-h12) and missing PDF schematic dimension callouts spotted during multimodal PNG inspection (t03).

## Key Results (Base b787b24, Prereg a7e328a)

| Arm | Precheck (pass@1 / pass^3) | Blind --bineval (pass@1 / pass^3) | Child Read | Parallel T1 (prompt tasks) | Vision PNG | Avg Turns (all / prompt) | Avg Subject Cost |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0_baseline (k=1) | 8/12 (66.7%, 95% CI 39.1%-86.2%) (8/8 t01-t04; **0/4** t05-t06) | n/a | 0/12 | 0/8 | 11/12 | 6.08 / 5.75 | $0.1580 |
| B1_prose_only (k=3) | 35/36 (97.2%, 95% CI 85.8%-99.5%) / 11/12 (91.7%, 95% CI 64.6%-98.5%) | 28/36 (77.8%, 95% CI 61.9%-88.3%) / 7/12 (58.3%, 95% CI 31.9%-80.7%) | 36/36 (0 bare-slug) | **0/24 (0.0%)** | 36/36 | 4.89 / 5.17 | $0.1913 |
| B2_composed (k=3) | 35/36 (97.2%, 95% CI 85.8%-99.5%) / 11/12 (91.7%, 95% CI 64.6%-98.5%) | 30/36 (83.3%, 95% CI 68.1%-92.1%) / 8/12 (66.7%, 95% CI 39.1%-86.2%) | 36/36 | **24/24 (100.0%)** | 36/36 | **4.25 / 4.29** | **$0.1756** (-8.2%) |

### Swapped Blind Pairwise (B2_composed vs B1_prose_only, (A,B)/(B,A) swap)

- **All 36 pairs:** B2 wins **12**, B1 wins **7**, ties **9**, cant_tell **8** (mean judge position-flip rate: **11.1%**).
- **Child-only section 7 mutation tasks (t05 + t06, 12 pairs):** B2 wins **8**, B1 wins **1**, ties **3**, cant_tell **0** (t05: 5-1; t06: 3-0).
- **Non-mutated tasks (t01-t04, 24 pairs):** B2 wins **4**, B1 wins **6**, ties **6**, cant_tell **8**.

## Honest Failures & Product Findings Surfaced

- **Null compliance-lift on B1 vs B2 when namespace is discoverable:** Both frontier subjects inferred gsk:open-drafting-standard from the load_skill tool description on B1 (0 bare-slug failures), yielding identical 35/36 precheck scores (B1 missed FIRST-ANGLE-ISO and left stale THIRD-ANGLE-ANSI on Opus t06 k=2; B2 missed TOL-3DEC:±0.050mm on Opus t05 k=1). The measured value of structured composition in this setup is Turn-1 parallel loading (24/24 vs 0/24 on prompt-mode tasks t01/t02/t03/t05), fewer turns, lower cost, and stronger child-mutation output quality (8-1 pairwise), not rescuing models that could not guess the child slug.
- **Eval (b1) $0 multi-harness 18/20 (h11-h12 dep_last_isolation failure):** open-drafting-standard/SKILL.md mentions spec-sheet and blueprint in its description, so Turn 1 BM25F scored it as a primary trigger hit into state.last rather than dep_last only, causing Turn 2 standalone queries (open-drafting-standard GD&T / surface-finish) to be suppressed with block_reason weak_top_match.
- **Real multimodal vision defect surfaced on t03-vision-layout-repair:** Across B1 (2/6 --bineval pass) and B2 (3/6 --bineval pass), claude-opus-5-5 genuinely inspected the pdftoppm-rendered PDF PNG and honestly reported that spec-sheet.mjs PDF rendering omits stacked dimension callout lines from page 1 schematic (showing dimensions in a table instead) and leaves uneven whitespace on A3. Blind judges properly failed the visually verified non-overlapping callouts atom (a3). This is a real PDF renderer gap in spec-sheet.mjs to address in a follow-up PR.
- **Runner compatibility note (Amendment 2):** `child-v2-mutation.md` lives under `evals/mutations/child-v2-mutation.md` (outside `evals/fixtures/`) so staged single-skill runs never leak the section 7 addendum into baseline workspaces. Tasks `t05` and `t06` require the child-mutation harness that appends `evals/mutations/child-v2-mutation.md` to `open-drafting-standard/SKILL.md` in an isolated trial directory.

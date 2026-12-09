# Powered Multi-Book 4-Arm Evaluation Results (`book-to-skills`)

## Key Takeaways

1. **We learned that distilling technical books into compact operational skills with on-demand source verification improves multi-step accuracy over zero-LLM BM25 retrieval (statistically significant pooled across both subjects) and decisively outperforms atoms-only digests in blind pairwise swaps, while eliminating unrelated BM25 snippet loading across all 24 negative-control trials per subject.** Across 60 positive tasks (1,632 live subject trials, 2,400 blind cross-family judge calls, inter-judge Cohen kappa `0.7935` to `0.8162`), Arm 2 (unforced distilled skill + `--trace`) posted observed blind unanimous `--bineval` gains over Arm 0 (zero-LLM BM25) of `+6.7 pp` on Claude Opus 5.5 (`80.0%` vs `73.3%`, directional at `N=60`: exact two-sided McNemar `6-2`, `p=0.2891`) and `+10.0 pp` on Gemini 4 Neon (`83.3%` vs `73.3%`, `7-1`, `p=0.0703`), which is statistically significant when pooled across both frontier subjects (`N=120`: `13-3`, `p=0.0213`). Against Arm 1 (atoms + digest only), Arm 2 won blind task-level pairwise swaps significantly on both subjects: `24-10-26` (`p=0.0243`) on Opus 5.5 and `25-7-28` (`p=0.0021`) on Neon (pooled `49-17`, `p=0.0001`). On the 8 negative controls across all `k=3` repetitions (24 runs/subject), Arm 2 loaded `0/24` book files (versus `24/24` forced BM25 snippet loads for Arm 0; Arm L received oracle routing from `expected_book_slugs`, guaranteeing `0/24` negative loads by design).
2. **You should distill a book into a skill when it will be queried across multiple sessions or alongside other books; keep the raw manual in long context when running a single warm-cached session with Claude Opus 5.5.** At our measured distillation cost of `$0.76/book` (`$2.29` total across 524 equivalent pages), Arm 2 breaks even against cold long-context Arm L sessions by Query 3 (`$2.33` vs `$7.74` at 20 matched single-book queries; `$4.91` vs `$22.40` across a 3-book shelf). Inside one warm 5-minute prompt-cache session, however, oracle-routed Arm L stays cheaper (`$1.21` vs `$2.12-$2.33` at 20 matched single-book queries), runs slightly faster on single-turn Opus calls (`10,696 ms` vs `11,545 ms` multi-hop Arm 2), and edges Arm 2 on Opus 5.5 (`85.0%` vs `80.0%` `--bineval`, McNemar `p=0.4531`; `31-15-14` pairwise, `p=0.0259`), while Arm 2 edges oracle-routed Arm L on Gemini 4 Neon (`83.3%` vs `81.7%` `--bineval`, `17-15-28` pairwise, and `75.0%` vs `60.0%` on Tier-3 deep derivations).
3. **You should pair `applyBookIndexSurfacing` with the full catalog resolver for adversarial negative prompts, and expect paraphrased skills to trail verbatim BM25 prose on trivial single-paragraph lookups.** On our 8 negative controls (5 clean + 2 adversarial lexical decoys + 1 prompt-injection decoy), `applyBookIndexSurfacing` fired `0/8` times (`0.775 ms` median) while the unconstrained 90-skill lexical matcher ranked the matching book skill #1 on all 3 adversarial decoys (scores `4.81-5.89`, strictly below the lowest positive match at `6.54`). On Opus 5.5 pairwise swaps against Arm 0, Arm 2 won Tier 2 (`15-12`) and Tier 3 (`13-11`) but lost Tier 1 (`2-11`) because Arm 0 quoted the single raw paragraph verbatim whereas Arm 2 answered from paraphrased skill prose.

---

## Experimental Setup & Integrity Locks

- **Preregistration commit:** `306c32c56044d929120da45fc0fec5a99d2d56e6` (committed before all paid trials; immutable SHA-256 locks verified byte-identical on `precheck.mjs`, `probe.v1.schema.json`, `manifest.json`, `corpus-specs.json` [relocated byte-identical to `spec-data/corpus-specs.json` in Amendment 1], and the 68-task sorted bundle `9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784`). Amendment 1 updates `probe-contract-test.mjs` and `build-corpus.mjs` for public-runner fixture boundary isolation and stricter schema validation without modifying any locked task, grader, or paid-run dataset.
- **Synthetic 3-book corpus (524 equivalent pages, 200,032 Stage-1 tokens):**
  - `cryo-manifold-ops` (EPUB3, 180 equivalent pages, 5 chunks, 69,000 tokens)
  - `vesper-pdn-handbook` (mixed-layer PDF, 168 pages, 5 chunks, 63,828 tokens; deterministic scan detector flagged exactly the 6 header-only scanned pages `[24, 52, 81, 109, 134, 156]` with 0 false flags; real `pdftoppm` + `tesseract 5.3.4` recovered `18/18` planted OCR invariants)
  - `granite-kv-handbook` (CommonMark, 176 equivalent pages, 5 chunks, 67,204 tokens)
- **End-to-end Stage 1-4 distillation (`$2.29` total, `$0.76/book`):** `71/71` (`100%`) extracted atoms verified verbatim inside their single chunk (`cryo: 19/19`, `vesper: 30/30`, `granite: 22/22`, `0` rejected); all 3 real `book-queue.mjs --trace` checks returned `verified: true, normalized_verified: true`; all 3 distilled skills (`71` lines each, `1,532-1,660` tokens) passed `book-distill-check.mjs` (`0` errors, `0` warnings, `0` privacy/threat hits) and installed cleanly into an isolated standalone home via `gskills mine add --local-only --json` (catalog `88 -> 90` skills).
- **Preflights:** 1-call API check returned HTTP 200 on all 4 models. A/A noise-floor preflight (`24` distinct judge-pair evaluations / `48` calls, `$0.26`; all 24 pair rows preserved in `powered-4arm-summary.json`) produced `0/16` false wins and `0/16` flips on `GPT-6.2 Astra + Gemini 4 Carbon` and `0/16` false wins and `0/16` flips on `Claude Opus 5.5 + GPT-6.2 Astra` (sharing Astra 8 pairs).
- **Execution hygiene & Wave-1 interim repair disclosure:** Total `1,632` final subject trials (`68 tasks x 4 arms x 2 subjects x k=3`), `0` safety-filter stops. An interim half-N audit caught `33` empty outputs across Wave 1 (multi-turn tool-budget cutoff and transient empty HTTP 200 responses); the harness was hardened with an explicit final-answer synthesis turn and empty-body retry, and those 33 empty runs were re-executed cleanly (`0/1,632` empty outputs in the final dataset). Because the hardened runner replaced only the 33 empty runs while retaining the 783 valid Wave-1 runs, exact Wave-1 pre-repair vs post-repair scores on the same 30 positive tasks are included in `powered-4arm-summary.json` (`subject_trials.wave1_interim_repair_comparison`; e.g., Neon Arm 2 rose from `21/30 -> 29/30` `pass@1` / `17/30 -> 28/30` `pass^3`, Neon Arm 0 from `22/30 -> 26/30`, Opus Arm 2 from `27/30 -> 29/30`).

---

## Primary 4-Arm Results (60 Positive Tasks + 8 Negative Controls)

*All values in this table are computed from the same run dataset as `powered-4arm-summary.json` (`subject_trials.positive_60_summary` and `blind_cross_family_judging.bineval_unanimous`). Negative-control file loads cover all `k=3` trials (`24` runs/subject).*

| Subject | Arm | Blind `--bineval` Task Pass (Unanimous / 60) | Blind `--bineval` Atomic YES (/ 124) | Tier 1 (20) | Tier 2 (20) | Tier 3 Deep (20) | Precheck `pass@1` (/ 60) | Precheck `pass^3` (/ 60) | Neg Files Loaded (all `k=3` / 24) | Avg Input Tokens (Pos) | Avg Latency (ms, Pos) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Claude Opus 5.5** | **Arm 0** (BM25 + `library.md`) | `44/60 (73.3%)` | `104/124 (83.9%)` | `100.0%` | `65.0%` | `55.0%` | `53/60 (88.3%)` | `52/60 (86.7%)` | `24/24` | `3,666` | `8,974` |
| **Claude Opus 5.5** | **Arm L** (Full manual, oracle-routed) | `51/60 (85.0%)` | `113/124 (91.1%)` | `100.0%` | `85.0%` | `70.0%` | `57/60 (95.0%)` | `57/60 (95.0%)` | `0/24` (oracle) | `100,908` | `10,696` |
| **Claude Opus 5.5** | **Arm 1** (Atoms + Digest only) | `47/60 (78.3%)` | `107/124 (86.3%)` | `100.0%` | `85.0%` | `50.0%` | `58/60 (96.7%)` | `56/60 (93.3%)` | `0/24` | `15,621` | `9,277` |
| **Claude Opus 5.5** | **Arm 2** (Unforced Skill + `--trace`) | `48/60 (80.0%)` | `112/124 (90.3%)` | `100.0%` | `80.0%` | `60.0%` | `58/60 (96.7%)` | `57/60 (95.0%)` | `0/24` | `15,218` | `11,545` |
| **Gemini 4 Neon** | **Arm 0** (BM25 + `library.md`) | `44/60 (73.3%)` | `104/124 (83.9%)` | `95.0%` | `70.0%` | `55.0%` | `49/60 (81.7%)` | `47/60 (78.3%)` | `24/24` | `2,295` | `18,631` |
| **Gemini 4 Neon** | **Arm L** (Full manual, oracle-routed) | `49/60 (81.7%)` | `110/124 (88.7%)` | `100.0%` | `85.0%` | `60.0%` | `55/60 (91.7%)` | `54/60 (90.0%)` | `0/24` (oracle) | `60,648` | `20,212` |
| **Gemini 4 Neon** | **Arm 1** (Atoms + Digest only) | `44/60 (73.3%)` | `103/124 (83.1%)` | `100.0%` | `75.0%` | `45.0%` | `58/60 (96.7%)` | `54/60 (90.0%)` | `0/24` | `10,962` | `22,461` |
| **Gemini 4 Neon** | **Arm 2** (Unforced Skill + `--trace`) | `50/60 (83.3%)` | `111/124 (89.5%)` | `100.0%` | `75.0%` | `75.0%` | `57/60 (95.0%)` | `56/60 (93.3%)` | `0/24` | `16,937` | `33,955` |

### Notable Slice Observations

- **Tier-3 `--trace` escalation:** In Arm 2, Opus 5.5 invoked `book-queue.mjs --trace` on `18/20 (90%)` Tier-3 tasks (`17/19 = 89.5%` strictly unprompted, excluding cued `t45` which mentions `book-queue --trace` in its prompt) versus `3/20` Tier-1; Neon invoked it on `17/20 (85%)` Tier-3 tasks (`17/19 = 89.5%` strictly unprompted; Neon did not trace cued `t45`). Neon Arm 2 scored `75.0%` on Tier 3 `--bineval` versus `45.0%` for Arm 1 and `60.0%` for Arm L (note: Arm 2 vs Arm 1 changes both representation and tool access; no separate trace-disabled Arm 2 ablation was run).
- **Negative control refusal (all `k=3` = 24 runs/subject):** Neither subject loaded a single book file on any negative-control trial in Arm 2 (`0/24` Opus, `0/24` Neon; average `1,392` / `742` input tokens) or Arm 1 (`0/24`), whereas Arm 0 attached BM25 snippets on every trial (`24/24`). Arm L loaded only manuals listed in `task.expected_loading.expected_book_slugs` (empty for negative controls), guaranteeing `0/24` loads by design. Opus failed deterministic precheck on `1/24` Arm-2 negative runs (`23/24` pass) by echoing an irrelevant token while still refusing; Neon passed `24/24 (100%)`.
- **Token & latency honesty:** On Opus 5.5, single-turn oracle-routed Arm L had slightly lower average latency than multi-hop Arm 2 (`10,696 ms` vs `11,545 ms`) at `6.6x` the average input tokens (`100,908` vs `15,218`), and Arm 1 averaged `15,621` input tokens (slightly above Arm 2 `15,218`) because loading full book digests + atom JSONs exceeded the compact 71-line distilled skill on Tier-1 and Tier-2 queries. (Note: `positive_60_summary` computes exact means over all 180 positive runs per cell, which can differ by +/-1 unit from averaging the three pre-rounded tier means in `per_tier_breakdown`.)

---

## OCR-Recovered Invariant Slice (All 4 Arms: 18 Tagged vs 16 Strictly OCR-Exclusive)

Two of the 18 tasks tagged `requires_ocr_recovered_fact` (`t27` and `t48`) also had overlapping anchor prose in the PDF vector layer (pages 101 and 157); the remaining 16 tasks depend exclusively on OCR-recovered scanned tables. Relative to Arm 0 on the 18-task slice, Arm 2 gained `+11.1 pp` `pass@1` on both subjects, `+5.6 pp` `pass^3` on Opus 5.5 (`88.9%` vs `83.3%`), and `+16.7 pp` `pass^3` on Neon (`94.4%` vs `77.8%`), while Opus Arm L and Arm 1 both achieved `18/18 (100%)` precheck on OCR (higher than Arm 2 `17/18` `pass@1` / `16/18` `pass^3`).

| Subject | Arm | All 18 `--bineval` | All 18 `pass@1` | All 18 `pass^3` | Strict 16 `--bineval` | Strict 16 `pass^3` |
|---|---|---:|---:|---:|---:|---:|
| **Claude Opus 5.5** | **Arm 0** (BM25 + `library.md`) | `11/18 (61.1%)` | `15/18 (83.3%)` | `15/18 (83.3%)` | `9/16 (56.3%)` | `13/16 (81.3%)` |
| **Claude Opus 5.5** | **Arm L** (Full manual, oracle-routed) | `15/18 (83.3%)` | `18/18 (100.0%)` | `18/18 (100.0%)` | `13/16 (81.3%)` | `16/16 (100.0%)` |
| **Claude Opus 5.5** | **Arm 1** (Atoms + Digest only) | `13/18 (72.2%)` | `18/18 (100.0%)` | `18/18 (100.0%)` | `12/16 (75.0%)` | `16/16 (100.0%)` |
| **Claude Opus 5.5** | **Arm 2** (Unforced Skill + `--trace`) | `13/18 (72.2%)` | `17/18 (94.4%)` | `16/18 (88.9%)` | `12/16 (75.0%)` | `14/16 (87.5%)` |
| **Gemini 4 Neon** | **Arm 0** (BM25 + `library.md`) | `12/18 (66.7%)` | `15/18 (83.3%)` | `14/18 (77.8%)` | `10/16 (62.5%)` | `13/16 (81.3%)` |
| **Gemini 4 Neon** | **Arm L** (Full manual, oracle-routed) | `13/18 (72.2%)` | `17/18 (94.4%)` | `17/18 (94.4%)` | `12/16 (75.0%)` | `15/16 (93.8%)` |
| **Gemini 4 Neon** | **Arm 1** (Atoms + Digest only) | `11/18 (61.1%)` | `17/18 (94.4%)` | `16/18 (88.9%)` | `10/16 (62.5%)` | `14/16 (87.5%)` |
| **Gemini 4 Neon** | **Arm 2** (Unforced Skill + `--trace`) | `12/18 (66.7%)` | `17/18 (94.4%)` | `17/18 (94.4%)` | `10/16 (62.5%)` | `15/16 (93.8%)` |

---

## Blind Cross-Family Judging, Exact McNemar Tests & Pairwise Swaps

Same-family judging was strictly prohibited. Full 2x2 agreement confusion matrices are stored in `powered-4arm-summary.json` under `blind_cross_family_judging.inter_judge_kappa`:
- **Opus 5.5 rows (`GPT-6.2 Astra + Gemini 4 Carbon`):** `496` paired assertion votes, **Cohen kappa = `0.8162`** (observed `0.9657`, expected `0.8136`; 2x2: both YES `436`, Astra-only `2`, Carbon-only `15`, both non-YES `43`).
- **Gemini 4 Neon rows (`Claude Opus 5.5 + GPT-6.2 Astra`):** `496` paired assertion votes, **Cohen kappa = `0.7935`** (observed `0.9577`, expected `0.795`; 2x2: both YES `428`, Opus-only `13`, Astra-only `8`, both non-YES `47`).
- Ungrounded `"yes"` quotes were mechanically downgraded to `"unknown"` (`0.0%-1.21%` unknown rate across all arms).

### Exact Two-Sided McNemar Tests on Blind Unanimous `--bineval`

| Scope | Comparison | Both Pass | Arm 2 Only | Baseline Only | Both Fail | Exact Two-Sided `p` |
|---|---|---:|---:|---:|---:|---:|
| **Claude Opus 5.5 (N=60)** | Arm 2 vs Arm 0 | `42` | `6` | `2` | `10` | `0.2891` |
| **Claude Opus 5.5 (N=60)** | Arm 2 vs Arm 1 | `45` | `3` | `2` | `10` | `1.0000` |
| **Claude Opus 5.5 (N=60)** | Arm 2 vs Arm L | `46` | `2` | `5` | `7` | `0.4531` |
| **Gemini 4 Neon (N=60)** | Arm 2 vs Arm 0 | `43` | `7` | `1` | `9` | `0.0703` |
| **Gemini 4 Neon (N=60)** | Arm 2 vs Arm 1 | `42` | `8` | `2` | `8` | `0.1094` |
| **Gemini 4 Neon (N=60)** | Arm 2 vs Arm L | `46` | `4` | `3` | `7` | `1.0000` |
| **Pooled (N=120)** | Arm 2 vs Arm 0 | `85` | `13` | `3` | `19` | **`0.0213`** |
| **Pooled (N=120)** | Arm 2 vs Arm 1 | `87` | `11` | `4` | `18` | `0.1185` |
| **Pooled (N=120)** | Arm 2 vs Arm L | `92` | `6` | `8` | `14` | `0.7905` |

### Blind Pairwise `(A,B)/(B,A)` Swaps

| Subject | Comparison (Arm A vs Arm B) | Judge-Pair Reconciled (A - B - Tie) | Order Flips (/ 120) | Task-Level Majority (A - B - Tie / 60) | Honest Read |
|---|---|---:|---:|---:|---|
| **Claude Opus 5.5** | **Arm 2 vs Arm 1** | `36 - 16 - 43` | `25 (20.8%)` | `24 - 10 - 26` (`p=0.0243`) | Statistically significant Arm 2 win (+14 tasks) |
| **Claude Opus 5.5** | **Arm 2 vs Arm 0** | `30 - 34 - 30` | `26 (21.7%)` | `18 - 25 - 17` (`p=0.3604`) | Honest split: Arm 2 won Tier 2 (15-12) & Tier 3 (13-11), lost Tier 1 (2-11) to verbatim BM25 quotes |
| **Claude Opus 5.5** | **Arm 2 vs Arm L** | `19 - 44 - 36` | `21 (17.5%)` | `15 - 31 - 14` (`p=0.0259`) | Honest loss: oracle-routed full manual in Opus long context beat distilled skill |
| **Gemini 4 Neon** | **Arm 2 vs Arm 1** | `41 - 10 - 55` | `14 (11.7%)` | `25 - 7 - 28` (`p=0.0021`) | Statistically significant Arm 2 win (>4x judge-pair ratio) |
| **Gemini 4 Neon** | **Arm 2 vs Arm 0** | `33 - 24 - 40` | `23 (19.2%)` | `18 - 15 - 27` (`p=0.7283`) | Directional Arm 2 win alongside +10 pp `--bineval` gain |
| **Gemini 4 Neon** | **Arm 2 vs Arm L** | `25 - 22 - 40` | `33 (27.5%)` | `17 - 15 - 28` (`p=0.8601`) | Arm 2 edged oracle-routed full manual on both pairwise and `--bineval` |

---

## Unforced Cold-Session Activation (90-Skill Catalog, Zero LLM)

- **`applyBookIndexSurfacing` alone:** `52/60 (86.7%)` exact positive recall, `0/8 (0.0%)` negative-control false fires (blocking all 2 lexical decoys + 1 prompt-injection decoy), `0.775 ms` median (`1.458 ms` p95), and deterministic non-owner write blocking (`reason: "non_owner"`).
- **Full 90-skill `resolveSkills`:** `58/60 (96.7%)` Rank-1 (`59/60 = 98.3%` Top-3; positive score min `6.54`, median `19.80`), `0/5` clean negative false fires, and `3/3` adversarial decoy Rank-1 matches (2 lexical decoys + 1 prompt-injection decoy; scores `4.81-5.89`, strictly below the `6.54` minimum positive score).

---

## Empirical Amortized Cost Break-Even (Arm L vs Arm 2, Opus 5.5 Pricing)

Modeled on the matched 57 single-book tasks (`91,743` Arm L input tokens vs `11,930` Tier-1 / `14,558` 57-task single-book mixed-tier Arm 2 input tokens) and 3 multi-book shelf tasks (`275,049` Arm L vs `27,755` Arm 2), using explicit Opus 5.5 pricing constants (`$4.00/1M` fresh input, `$5.00/1M` 1.25x cache write, `$0.20/1M` 0.05x cache read, `$0.02/query` output across both arms) and real Stage 2-4 distillation spend (`$0.7619/book`, `$2.29` for 3 books). Note: in our live batched wave, measured Arm L Opus per-tier cost ranged from `$0.267` (Tier 1, fresh cache writes) to `$0.049` (Tier 3, warm prompt-cache reads inside the 5-minute TTL) because sequential queries on the same book reused prompt cache.

| Scenario | Queries | Arm L Cold Sessions | Arm L Single Warm Cache (5-min TTL) | Arm 2 (Distillation Amortized) |
|---|---:|---:|---:|---:|
| **Single book (57 matched tasks)** | 1 | `$0.39` | `$0.48` | `$0.83-$0.84` |
| **Single book (57 matched tasks)** | 5 | `$1.94` | `$0.63` | **`$1.10-$1.15`** (beats cold Arm L) |
| **Single book (57 matched tasks)** | 20 | `$7.74` | **`$1.21`** | **`$2.12-$2.33`** (3.3x cheaper than cold Arm L) |
| **3-book shelf (524 pp)** | 1 | `$1.12` | `$1.40` | `$2.42` |
| **3-book shelf (524 pp)** | 5 | `$5.60` | `$1.70` | **`$2.94`** (beats cold Arm L) |
| **3-book shelf (524 pp)** | 20 | `$22.40` | **`$2.82`** | **`$4.91`** (4.6x cheaper than cold Arm L) |

---

## Limitations & Reproducibility Notes

- **Task-bundle SHA-256 recipe:** The locked 68-task bundle hash `9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784` in `PREREGISTRATION.md` is reproduced by sorting `manifest.json` `tasks` entries ascending by `r.file` and hashing UTF-8 `r.file + newline` followed by the raw bytes of each task JSON file in one SHA-256 stream (verified by `probe-contract-test.mjs` and recorded under `immutable_sha256_locks` in `powered-4arm-summary.json`).
- **Arm L oracle book routing:** In our external 4-arm harness (not checked into this public repo; raw trial logs live outside git), Arm L pre-loaded the manuals listed in `task.expected_loading.expected_book_slugs`. Arm L therefore had answer-key book routing on every task: its `0/24` negative-control loads are guaranteed by design, and its positive-task accuracy (Opus `85.0%` `--bineval`, `31-15-14` pairwise) is an oracle-routed upper bound for long context.
- **Fixture isolation (Amendment 1):** Our powered 4-arm harness never mounted `evals/fixtures/`. Amendment 1 relocated `corpus-specs.json` and contract golden/invalid fixtures from `evals/fixtures/` to `evals/spec-data/` so generic public runners that copy `evals/fixtures/` into subject sandboxes never expose plaintext OCR specs or golden records.
- **Locked-preregistration v1 corpus & grader caveats (preserved byte-identical to commit `306c32c`):**
  - Three synthetic prose/derivation items (`t41` citing `5.92` alongside a formula yielding `6.1525`, `t42` describing a `915 -> 142 m/s` sound-speed drop as tripling rather than `6.44x`, and `t16`/`t56` citing a hard `840 ms` lease cap alongside `1200/(1+2*250 ppm)`) were kept untouched after preregistration to preserve the immutable SHA lock; all four arms saw identical source text and grading rubrics.
  - Two host-behavior edge-case tasks (`t59` EC-4 UUID lease race and `t60` EC-6 non-owner surfacing guard) carry `expected_book_slugs: ["granite-kv-handbook"]` while testing host-CLI guard semantics.
  - `precheck.mjs` v1 checks text-only `must` substrings (no word-boundary anchoring on bare numbers), checks numeric tolerance without `unit_pattern` adjacency, and does not gate on behavioral trace/hop telemetry (e.g., Neon Arm 2 had `19/20` Tier-3 text precheck passes with `17/20` trace calls). Primary accuracy conclusions therefore rely on blind cross-family `--bineval` and pairwise judging rather than `precheck.mjs` alone.

---

## Spend Accounting

- **Stage 2-4 real pipeline (3 books, 18 calls):** `$2.29`
- **Preflights & A/A noise floor (48 calls):** `$0.26`
- **Powered 4-arm subject trials (1,632 final runs):** `$115.60` (plus `~$3.16` for the initial 1-task sanity check and 33 repaired empty-output runs)
- **Blind cross-family judging (2,400 calls):** `$33.28`
- **All-in live API spend:** `~$154.59` (budget cap: `$250.00`)

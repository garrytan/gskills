# Powered Multi-Book 4-Arm Evaluation Results (`book-to-skills`)

## Key Takeaways

1. **We learned that distilling technical books into compact operational skills with on-demand source verification beats both zero-LLM BM25 retrieval and atoms-only digests on multi-step accuracy and reliability, while eliminating unwanted book loading on unrelated prompts.** Across 60 positive tasks (1,632 live subject trials, 2,400 blind cross-family judge calls, inter-judge Cohen's kappa `0.7935`–`0.8162`), Arm 2 (unforced distilled skill + `--trace` deep-dive) beats Arm 0 (zero-LLM BM25) by `+6.7 pp` on Claude Opus 5.5 (`80.0%` vs `73.3%` blind unanimous `--bineval`; `95.0%` vs `86.7%` `pass^3`) and `+10.0 pp` on Gemini 4 Neon (`83.3%` vs `73.3%` `--bineval`; `93.3%` vs `78.3%` `pass^3`), beats Arm 1 (atoms + digest only) by `24–10–26` (Opus) and `25–7–28` (Neon) in blind pairwise swaps, and loads `0/8` book files on negative controls (versus `8/8` forced BM25 snippet loads for Arm 0; Arm L only pre-loaded mapped manuals from `book_slugs`, so it also had `0/8` loads on negative controls).
2. **You should distill a book into a skill when it will be queried across multiple sessions or alongside other books; keep the raw manual in long context when running a single warm-cached session with Claude Opus 5.5.** At our measured distillation cost of `$0.76/book` (`$2.29` total across 524 equivalent pages), Arm 2 breaks even against cold long-context Arm L sessions by Query 3 (`$2.38` vs `$7.74` at 20 single-book queries; `$4.91` vs `$22.40` across a 3-book shelf). Inside one warm 5-minute prompt-cache session, however, Arm L stays cheaper (`$1.21` vs `$2.12–$2.38` at 20 single-book queries), runs slightly faster on single-turn Opus calls (`10,696 ms` vs `11,545 ms` multi-hop Arm 2), and wins head-to-head on Opus 5.5 (`85.0%` vs `80.0%` `--bineval`, `31–15–14` task-level pairwise), while losing to Arm 2 on Gemini 4 Neon (`81.7%` vs `83.3%` `--bineval`, `15–17–28` pairwise, and `60.0%` vs `75.0%` on Tier-3 deep derivations).
3. **You should pair `applyBookIndexSurfacing` with the full catalog resolver for adversarial negative prompts, and expect paraphrased skills to trail verbatim BM25 prose on trivial single-paragraph lookups.** On our 8 negative controls (including 3 adversarial lexical and prompt-injection decoys), `applyBookIndexSurfacing` fired `0/8` times (`0.775 ms` median) while the unconstrained 90-skill lexical matcher ranked the decoy skill #1 on all 3 lexical decoys (scores `4.81–5.89`, strictly below the lowest positive match at `6.54`). On Opus 5.5 pairwise swaps against Arm 0, Arm 2 won Tier 2 (`15–12`) and Tier 3 (`13–11`) but lost Tier 1 (`2–11`) because Arm 0 quoted the single raw paragraph verbatim whereas Arm 2 answered from paraphrased skill prose.

---

## Experimental Setup & Integrity Locks

- **Preregistration commit:** `306c32c56044d929120da45fc0fec5a99d2d56e6` (committed before all paid trials; immutable SHA-256 locks verified byte-identical on `precheck.mjs`, `probe.v1.schema.json`, `probe-contract-test.mjs`, `manifest.json`, `build-corpus.mjs`, `fixtures/corpus-specs.json`, and the 68-task sorted bundle `9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784`).
- **Synthetic 3-book corpus (524 equivalent pages, 200,032 Stage-1 tokens):**
  - `cryo-manifold-ops` (EPUB3, 180 equivalent pages, 5 chunks, 69,000 tokens)
  - `vesper-pdn-handbook` (mixed-layer PDF, 168 pages, 5 chunks, 63,828 tokens; deterministic scan detector flagged exactly the 6 header-only scanned pages `[24, 52, 81, 109, 134, 156]` with 0 false flags; real `pdftoppm` + `tesseract 5.3.4` recovered `18/18` planted OCR invariants)
  - `granite-kv-handbook` (CommonMark, 176 equivalent pages, 5 chunks, 67,204 tokens)
- **End-to-end Stage 1–4 distillation (`$2.29` total, `$0.76/book`):** `71/71` (`100%`) extracted atoms verified verbatim inside their single chunk (`cryo: 19/19`, `vesper: 30/30`, `granite: 22/22`, `0` rejected); all 3 real `book-queue.mjs --trace` checks returned `verified: true, normalized_verified: true`; all 3 distilled skills (`71` lines each, `1,532–1,660` tokens) passed `book-distill-check.mjs` (`0` errors, `0` warnings, `0` privacy/threat hits) and installed cleanly into an isolated standalone home via `gskills mine add --local-only --json` (catalog `88 -> 90` skills).
- **Preflights:** 1-call API check returned HTTP 200 on all 4 models. A/A noise-floor preflight (`48` judge calls, `$0.26`) produced `0/16` false wins and `0/16` order flips on `GPT-6.2 Astra + Gemini 4 Carbon` and `0/16` false wins and `0/16` flips on `Claude Opus 5.5 + GPT-6.2 Astra`.
- **Execution hygiene & interim audit:** Total `1,632` subject trials (`68 tasks x 4 arms x 2 subjects x k=3`), `0` safety-filter stops. An interim half-N audit caught `33` empty outputs from a multi-turn tool-budget cutoff and transient empty HTTP 200 responses; the runner was hardened with an explicit final-answer synthesis turn and empty-body retry, and those 33 runs were re-executed cleanly (`0/1,632` empty outputs in the final dataset).

---

## Primary 4-Arm Results (60 Positive Tasks + 8 Negative Controls)

*All metrics in this table are rendered mechanically from `powered-4arm-summary.json` (`subject_trials.positive_60_summary` and `blind_cross_family_judging.bineval_unanimous`).*

| Subject | Arm | Blind `--bineval` Task Pass (Unanimous / 60) | Blind `--bineval` Atomic YES (/ 124) | Tier 1 (20) | Tier 2 (20) | Tier 3 Deep (20) | Precheck `pass@1` (/ 60) | Precheck `pass^3` (/ 60) | Neg Files Loaded (/ 8) | Avg Input Tokens (Pos) | Avg Latency (ms, Pos) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Claude Opus 5.5** | **Arm 0** (BM25 + `library.md`) | `44/60 (73.3%)` | `104/124 (83.9%)` | `100.0%` | `65.0%` | `55.0%` | `53/60 (88.3%)` | `52/60 (86.7%)` | `8/8` | `3,666` | `8,974` |
| **Claude Opus 5.5** | **Arm L** (Full manual, long ctx) | `51/60 (85.0%)` | `113/124 (91.1%)` | `100.0%` | `85.0%` | `70.0%` | `57/60 (95.0%)` | `57/60 (95.0%)` | `0/8` | `100,908` | `10,696` |
| **Claude Opus 5.5** | **Arm 1** (Atoms + Digest only) | `47/60 (78.3%)` | `107/124 (86.3%)` | `100.0%` | `85.0%` | `50.0%` | `58/60 (96.7%)` | `56/60 (93.3%)` | `0/8` | `15,621` | `9,277` |
| **Claude Opus 5.5** | **Arm 2** (Unforced Skill + `--trace`) | `48/60 (80.0%)` | `112/124 (90.3%)` | `100.0%` | `80.0%` | `60.0%` | `58/60 (96.7%)` | `57/60 (95.0%)` | `0/8` | `15,218` | `11,545` |
| **Gemini 4 Neon** | **Arm 0** (BM25 + `library.md`) | `44/60 (73.3%)` | `104/124 (83.9%)` | `95.0%` | `70.0%` | `55.0%` | `49/60 (81.7%)` | `47/60 (78.3%)` | `8/8` | `2,295` | `18,631` |
| **Gemini 4 Neon** | **Arm L** (Full manual, long ctx) | `49/60 (81.7%)` | `110/124 (88.7%)` | `100.0%` | `85.0%` | `60.0%` | `55/60 (91.7%)` | `54/60 (90.0%)` | `0/8` | `60,648` | `20,212` |
| **Gemini 4 Neon** | **Arm 1** (Atoms + Digest only) | `44/60 (73.3%)` | `103/124 (83.1%)` | `100.0%` | `75.0%` | `45.0%` | `58/60 (96.7%)` | `54/60 (90.0%)` | `0/8` | `10,962` | `22,461` |
| **Gemini 4 Neon** | **Arm 2** (Unforced Skill + `--trace`) | `50/60 (83.3%)` | `111/124 (89.5%)` | `100.0%` | `75.0%` | `75.0%` | `57/60 (95.0%)` | `56/60 (93.3%)` | `0/8` | `16,937` | `33,955` |

### Notable Slice Observations

- **Autonomous `--trace` escalation works on Tier 3:** Without prompting the tool name, Opus 5.5 invoked `book-queue.mjs --trace` on `18/20 (90%)` Tier-3 tasks (versus `3/20` Tier-1) and Neon invoked it on `17/20 (85%)` Tier-3 tasks. That single mechanism drove Neon's `+30 pp` Tier-3 jump over Arm 1 (`75.0%` vs `45.0%`) and `+15 pp` edge over Arm L (`75.0%` vs `60.0%`).
- **OCR-recovered invariants (18 tasks from scanned PDF pages):** Arm 2 achieved `94.4%` `pass@1` on both subjects (`88.9%` Opus / `94.4%` Neon `pass^3`), beating Arm 0 (`83.3%` `pass@1`; `83.3%` Opus / `77.8%` Neon `pass^3`) by `+11.1 pp` to `+16.6 pp`.
- **Negative control refusal (8 tasks):** Neither subject loaded a single book file on any negative control in Arm 2 (`0/8` Opus, `0/8` Neon; average `1,392` / `742` input tokens) or Arm 1 (`0/8`), whereas Arm 0 always attached BM25 snippets (`8/8`). Arm L loaded only the manuals declared in `task.expected_loading.book_slugs` (empty for negative controls), resulting in `0/8` loads there as well. Opus failed deterministic precheck on `1/8` negative controls (`87.5%`) by echoing an irrelevant token while still refusing cleanly; Neon passed `8/8 (100%)`.
- **Token & latency honesty:** On Opus 5.5, single-turn Arm L had slightly lower average latency than multi-hop Arm 2 (`10,697 ms` vs `11,545 ms`) at `6.6x` the average input tokens (`100,908` vs `15,218`), and Arm 1 averaged `15,620` input tokens (slightly above Arm 2's `15,218`) because loading full book digests + atom JSONs exceeded the compact 71-line distilled skill on Tier-1 and Tier-2 queries.

---

## Blind Cross-Family Pairwise Swaps & Inter-Judge Agreement

Same-family judging was strictly prohibited. Full 2x2 agreement confusion matrices are stored in `powered-4arm-summary.json` under `blind_cross_family_judging.inter_judge_kappa`:
- **Opus 5.5 rows (`GPT-6.2 Astra + Gemini 4 Carbon`):** `496` paired assertion votes, **Cohen's kappa = `0.8162`** (observed `0.9657`, expected `0.8136`; 2x2: both YES `436`, Astra-only `2`, Carbon-only `15`, both non-YES `43`).
- **Gemini 4 Neon rows (`Claude Opus 5.5 + GPT-6.2 Astra`):** `496` paired assertion votes, **Cohen's kappa = `0.7935`** (observed `0.9577`, expected `0.795`; 2x2: both YES `428`, Opus-only `13`, Astra-only `8`, both non-YES `47`).
- Ungrounded `"yes"` quotes were mechanically downgraded to `"unknown"` (`0.0%–1.21%` unknown rate across all arms).

| Subject | Comparison (Arm A vs Arm B) | Judge-Pair Reconciled (A – B – Tie) | Order Flips (/ 120) | Task-Level Majority (A – B – Tie / 60) | Honest Read |
|---|---|---:|---:|---:|---|
| **Claude Opus 5.5** | **Arm 2 vs Arm 1** | `36 – 16 – 43` | `25 (20.8%)` | `24 – 10 – 26` | Clear Arm 2 win (`+14` tasks) |
| **Claude Opus 5.5** | **Arm 2 vs Arm 0** | `30 – 34 – 30` | `26 (21.7%)` | `18 – 25 – 17` | Honest split: Arm 2 won Tier 2 (`15–12`) & Tier 3 (`13–11`), lost Tier 1 (`2–11`) to verbatim BM25 quotes |
| **Claude Opus 5.5** | **Arm 2 vs Arm L** | `19 – 44 – 36` | `21 (17.5%)` | `15 – 31 – 14` | Honest loss: full manual in Opus long context beat distilled skill |
| **Gemini 4 Neon** | **Arm 2 vs Arm 1** | `41 – 10 – 55` | `14 (11.7%)` | `25 – 7 – 28` | Decisive Arm 2 win (`>4x` judge-pair ratio) |
| **Gemini 4 Neon** | **Arm 2 vs Arm 0** | `33 – 24 – 40` | `23 (19.2%)` | `18 – 15 – 27` | Arm 2 win alongside `+10 pp` `--bineval` gain |
| **Gemini 4 Neon** | **Arm 2 vs Arm L** | `25 – 22 – 40` | `33 (27.5%)` | `17 – 15 – 28` | Arm 2 edged full long-context manual on both pairwise and `--bineval` |

---

## Unforced Cold-Session Activation (90-Skill Catalog, Zero LLM)

- **`applyBookIndexSurfacing` alone:** `52/60 (86.7%)` exact positive recall, `0/8 (0.0%)` negative-control false fires (blocking all 3 adversarial lexical & prompt-injection decoys), `0.775 ms` median (`1.458 ms` p95), and deterministic non-owner write blocking (`reason: "non_owner"`).
- **Full 90-skill `resolveSkills`:** `58/60 (96.7%)` Rank-1 (`59/60 = 98.3%` Top-3; positive score min `6.54`, median `19.80`), `0/5` clean negative false fires, and `3/3` adversarial lexical decoy Rank-1 matches (scores `4.81–5.89`, strictly below the `6.54` minimum positive score).

---

## Empirical Amortized Cost Break-Even (Arm L vs Arm 2, Opus 5.5 Pricing)

Using measured input tokens (`91,743` single-book Arm L vs `11,930` Tier-1 / `15,218` all-tier Arm 2; `275,049` 3-book Arm L vs `27,755` 3-book Arm 2), `~$0.02/query` output, and real Stage 2–4 distillation spend (`$0.7619/book`, `$2.29` for 3 books):

| Scenario | Queries | Arm L Cold Sessions | Arm L Single Warm Cache (5-min TTL) | Arm 2 (Distillation Amortized) |
|---|---:|---:|---:|---:|
| **Single book (~175 pp)** | 1 | `$0.39` | `$0.48` | `$0.83–$0.84` |
| **Single book (~175 pp)** | 5 | `$1.94` | `$0.63` | **`$1.10–$1.17`** (beats cold Arm L) |
| **Single book (~175 pp)** | 20 | `$7.74` | **`$1.21`** | **`$2.12–$2.38`** (3.3x cheaper than cold Arm L) |
| **3-book shelf (524 pp)** | 1 | `$1.12` | `$1.40` | `$2.42` |
| **3-book shelf (524 pp)** | 5 | `$5.60` | `$1.70` | **`$2.94`** (beats cold Arm L) |
| **3-book shelf (524 pp)** | 20 | `$22.40` | **`$2.82`** | **`$4.91`** (4.6x cheaper than cold Arm L) |

---

## Limitations & Reproducibility Notes

- **Task-bundle SHA-256 recipe:** The locked 68-task bundle hash `9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784` in `PREREGISTRATION.md` is reproduced by sorting `manifest.json`'s `tasks` entries by `r.file` ascending and hashing `r.file + "\n"` followed by the raw bytes of each task JSON file in one SHA-256 stream (also recorded under `immutable_sha256_locks` in `powered-4arm-summary.json`).
- **Arm L negative-control loading:** In this harness, Arm L pre-loaded the manuals named by `task.expected_loading.book_slugs`. Because negative-control tasks declare `book_slugs: []`, Arm L had `0/8` book loads on negative controls (versus `8/8` BM25 snippet loads for Arm 0).
- **Synthetic corpus & precheck notes (preserved byte-identical to preregistration lock `306c32c`):**
  - Two synthetic textbook prose rules (`t42` describing a `915 -> 142 m/s` sound-speed drop as "tripling" transit time rather than `6.44x`, and `t16`/`t56` citing a hard `840 ms` lease cap alongside `1200/(1+2*250 ppm)`) were kept untouched after preregistration to preserve the immutable SHA lock; all four arms saw identical source text and grading rubrics.
  - `precheck.mjs` validates numeric tolerance without enforcing `unit_pattern` adjacency in v1 (kept byte-identical to the preregistered grader lock); full semantic and unit correctness is verified by the primary blind cross-family `--bineval` judges.

---

## Spend Accounting

- **Stage 2–4 real pipeline (3 books, 18 calls):** `$2.29`
- **Preflights & A/A noise floor (48 calls):** `$0.26`
- **Powered 4-arm subject trials (1,632 final runs):** `$115.60` (plus `~$3.16` for the initial 1-task sanity check and 33 repaired empty-output runs)
- **Blind cross-family judging (2,400 calls):** `$33.28`
- **All-in live API spend:** `~$154.59` (budget cap: `$250.00`)

# How often the right skill is suggested

The [README](../README.md#honest-limits) quotes two numbers from this page. It holds the whole measurement, what each optional set costs, and where the files come from.

## What the routing bench measured

The tables below are a **historical linked-GBrain baseline** of word-matching skill routing, not a measurement of the 117-skill default standalone install. On requests the matcher was not tuned on, word matching showed the right skill 46.9% to 53.0% of the time and showed a skill on 44.3% to 59.0% of requests that needed none, below our target bars of at least 70% and at most 20% (upper 95% bound).

**Historical measurement boundary:** measured with the [resolver bench](../bench/README.md) on **linked GBrain 0.60.769.0** (up to 5 skills per message, gate 0.6) at pre-export commit `c3b76aa` (54 gskills default skills beside 50 GBrain skills; 664 held-out skill requests and 456 held-out no-skill requests). The live catalog now holds 193 skills across all sets (148 standalone, 117 default standalone). Archived files stay in [bench/results/](../bench/results/) (`pub-7` and `pub-7-all-sets`), and `bun bench/recount.ts` reproduces every number below directly.

| Setup | Right skill shown | A skill shown when none was needed |
|---|---|---|
| Claude Code | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| Claude Code with gstack | 312 of 664 (46.9%) | 269 of 456 (59.0%) |
| Codex | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| Codex with gstack | 332 of 664 (50.0%) | 204 of 456 (44.8%) |
| Bar for the first release | at least 70% | at most 20% (upper 95% bound) |

**What each set costs (archived `pub-7` on Claude Code, GBrain 0.60.769.0):**

| Set | Skills | Right skill on default-set requests | A skill shown when none was needed | Claude Code listing |
|---|---|---|---|---|
| comms | 2 | +0.1 points | -0.4 points | +180 tokens |
| meetings | 1 | +0.0 points | +0.5 points | +100 tokens |
| work-habits | 7 | -1.3 points | +0.9 points | +768 tokens |
| scheduled-jobs | 5 | -0.2 points | +0.3 points | +615 tokens |
| agent-upkeep | 6 | -0.7 points | +2.2 points | +619 tokens |
| publishing-checks | 6 | -0.5 points | -0.2 points | +710 tokens |
| documents | 5 | +0.1 points | +2.5 points | +476 tokens |
| writing | 8 | -1.4 points | +1.1 points | +777 tokens |
| exports | 4 | +0.4 points | +2.0 points | +373 tokens |
| comedy | 1 | +0.3 points | +0.9 points | +90 tokens |
| media | 6 | -0.7 points | +0.3 points | +611 tokens |
| coding | 5 | -1.1 points | +1.1 points | +508 tokens |
| self-host | 7 | -1.3 points | +0.7 points | +740 tokens |
| video | 4 | -0.5 points | +0.9 points | +425 tokens |
| events | 4 | -1.0 points | +0.9 points | +428 tokens |
| **all 15 sets** | **71** | **-6.2 points** (352 to 311 of 664) | **+5.5 points** (202 to 227 of 456) | **+7,418 tokens** (9,599 to 17,017) |

With every set installed, requests for the optional sets' own skills got the right skill 377 of 443 times (85.1%). Each single set changes the net count of either kind of request by at most 11, and flips the result of at most 37 requests of one kind (right to wrong or wrong to right, counted separately). Percentages are rounded against gskills; 40 held-out requests were read while writing some optional-set skills, and 128 labels were updated where two blind model readers agreed ([amendment 5](../bench/PREREG.md#amendment-5-2026-11-23)).

## History and evaluation provenance

This public repository starts at `v1.0.0` as a single clean export from a private development repository; pre-export hashes (`c3b76aa`, `b4da61e`, `4301af5`) in [bench/](../bench/README.md) and [cases/](../cases/README.md) are archived provenance labels rather than commits in this repository.

- **Reproducible here:** `bun bench/recount.ts` reproduces every routing table above from [bench/results/](../bench/results/) (the install command leaves that folder out; run `git sparse-checkout disable` first), `node tools/cases/recount-phase1.mjs --check` verifies Phase 1 receipts in [cases/phase1-results/](../cases/phase1-results/), and [bench/README.md](../bench/README.md#run-it) explains running fresh measurements.
- **Not in this export:** pre-export commits, 60 pre-launch removed rows ([amendment 21](../bench/PREREG.md#amendment-21-2026-11-28)), and sealed evaluation sets.
- **Paid linked-GBrain picker checkpoint:** a separate archived checkpoint on linked GBrain `0.60.794.0` using the optional paid model picker passed both the 70% and 20% bars across all four setups ([checkpoint-794-picker](../bench/results/checkpoint-794-picker/summary.md), [checkpoint-794-picker-all-sets](../bench/results/checkpoint-794-picker-all-sets/summary.md), [amendment 22](../bench/PREREG.md#amendment-22-2026-12-02)); that measured the paid linked picker, not the free offline standalone default.

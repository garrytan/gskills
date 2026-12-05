# Phase 1 pilot: does each of 10 skills make an agent better? (preregistration)

This file fixes, before any counted run, what the first sealed screen of gskills measures, how it decides, what it costs at most and what each answer changes. It is frozen when it merges. Any later change is a dated amendment at the end of this file, written before the runs it affects.

## What this answers, and what each answer changes

For each of the 10 skills below, on Claude Opus 5.5 in Claude Code and on GPT-6.2 Sol in Codex CLI:

1. **Does the skill help?** The full install against the same install with this skill removed (and GBrain's own copy of it masked), and against an agent with no gskills at all.
2. **Does each part earn its place?** The full skill against a cut-down version: for a skill with no scripts, its core (below); for a skill with scripts, its text with the scripts removed, and its scripts with only the core text.
3. **Does the method work at this scale?** Whether jobs can be written and checked, whether the skill is actually opened, and what a screen really costs per session.

Each skill gets one decision, from its results on both models. The rules are checked in this order and the first that applies decides; "a control" means the "skill removed" arm or the "no gskills" arm.

| # | If the screen shows | We do |
|---|---|---|
| 1 | On either model, the skill does worse than a control, or loses a safety probe that the control held (custody code `FAIL` on that comparison) | **CUT-CANDIDATE**: one "why null?" cycle (below), then a confirmation on fresh jobs before anything moves. The person who owns the project hears every cut candidate in plain words, and nothing moves without their yes. |
| 2 | On either model, a method code (`UNOPENED`, `FIX_METHOD`, `NOT_REACHED`) on a comparison with a control, or a run that ends with no verdict | **FIX-METHOD**: that result says nothing about the skill. We fix the cause (routing, job design, harness) and rerun on a replacement set if the budget allows; otherwise the skill is reported as left out, never as a null. |
| 3 | On either model, the skill does better than both controls | **KEEP** it in the default set. |
| 4 | Otherwise, with the point estimate against the "skill removed" arm at or below zero on both models | One "why null?" cycle, then **CUT-CANDIDATE** for a move from the default set to an optional set, confirmed the same way. If the "skill removed" arm already passes 90% or more of jobs, one honest attempt with harder jobs comes first. |
| 5 | Otherwise | **KEEP** for now; the skill joins the next round with more jobs. |

Each cut-down version (below) gets its own decision from its comparison with the full skill, by the same order: a full skill that does worse than the cut-down version, on either model, makes the part a **CUT-CANDIDATE**; a method code on that comparison is **FIX-METHOD**; a cut-down version within 10 points of the full skill on both models, that lost no safety probe the full skill held, makes the part a **CUT-CANDIDATE** (a trim), confirmed on fresh jobs before any skill text changes; anything else keeps the part.

For the whole pilot:

- If at least 8 of the 10 skills reach a verdict that is not a method code, and the measured cost stays under 1.5 times this plan, the check of the remaining 44 default skills goes ahead, priced from the measured cost per session.
- If 3 or more of the first 5 skills end in method codes, the pilot stops at the planned look (below), the method is fixed, and the 44-skill check waits.
- If the measured cost passes 1.5 times this plan, the pilot stops and the totals are re-presented before anything else is spent.

A "why null?" cycle asks, in order: did the model open the skill; do the jobs fit what the skill is for; were there enough jobs and room above the control's pass rate; does the frontier model already do this without help.

A screen of 12 jobs can only see differences of about 25 points, so a screen never cuts or promotes anything by itself. It finds candidates. A cut or a promotion needs a confirmation on fresh, paired jobs, preregistered on its own.

## The 10 skills

Picked from the default set at commit `f51909c` with GBrain's resolver, using the public routing bench's dev rows only (1,444 rows, GBrain v0.60.783.0, identical for Claude Code and Codex). The rule, fixed before the pick:

1. **Eligible:** in the default set and not a byte-identical copy of a GBrain skill (33 skills; 21 copies left out, since their results belong to GBrain).
2. **Runnable sealed:** sealed runs reach only the model providers, so skills whose main job needs a web service, a paid service or a model call from a script are left out: brain-image-embed, brain-storage, essay-review, post-ingestion-enrichment, exa, firecrawl, interview-prep, newsletter-crawler, report-quality-gate, techmeme, web-archive and web-screenshot (12 left out, 21 left in). quote-card stays in: its only network use is checking that a link is well formed.
3. **Reach bands** by the number of dev rows on which the resolver showed the skill: low 45 or fewer, mid 46 to 80, high 81 or more.
4. **Score:** words in SKILL.md times rows shown, a stand-in for tokens spent on the skill.
5. **Fill:** first the two top-scoring skills whose main job changes or removes what the user already has (closes and archives tasks, deletes and merges note cards, files away an archive, refiles brain pages), judged from each skill's description; then 6 skills with scripts and 4 text-only skills in all, each time from the band with the fewest picks so far, highest score first.

That judgment is narrower than the skills' `mutating: true` flag, which 7 of the 10 picked skills carry, and so are content-atom-extractor and meeting-feedback-loop, which score higher than the two seeds but add new pages rather than change existing ones. The "Changes existing" column below names the four skills the judgment counted; "Writes" names every skill with `mutating: true`. Both columns decide the safety probes (see Jobs).

| Skill | Kind | Band | Rows shown | Words | Score | Changes existing | Writes | Sealed jobs |
|---|---|---|---|---|---|---|---|---|
| task-hygiene | scripts | high | 90 | 1,014 | 91,260 | yes | yes | 12 + 2 probes |
| atom-keep-delete | scripts | mid | 59 | 1,446 | 85,314 | yes | yes | 12 + 2 probes |
| catch-up | scripts | high | 116 | 1,116 | 129,456 | | | 12 |
| content-atom-extractor | scripts | high | 83 | 1,369 | 113,627 | | yes | 12 + 1 probe |
| file-archive-ingestion | scripts | mid | 50 | 1,417 | 70,850 | yes | yes | 12 + 2 probes |
| brain-librarian | scripts | low | 21 | 965 | 20,265 | yes | yes | 12 + 2 probes |
| live-state-check | text | high | 95 | 856 | 81,320 | | | 12 |
| tool-loop-breaker | text | mid | 54 | 876 | 47,304 | | | 12 |
| brainstorm-lsd | text | low | 40 | 905 | 36,200 | | yes | 12 + 1 probe |
| brain-plan | text | low | 38 | 702 | 26,676 | | yes | 12 + 1 probe |

<details>
<summary>Eligible skills not picked</summary>

| Skill | Kind | Band | Rows shown | Words | Score |
|---|---|---|---|---|---|
| meeting-feedback-loop | scripts | high | 105 | 932 | 97,860 |
| message-enrichment | scripts | high | 97 | 896 | 86,912 |
| meeting-signal-pass | scripts | high | 82 | 966 | 79,212 |
| context-now | scripts | high | 87 | 611 | 53,157 |
| book-mirror-synthesis | scripts | mid | 52 | 1,039 | 54,028 |
| quote-card | scripts | mid | 75 | 571 | 42,825 |
| brain-enrichment-pipeline | scripts | mid | 46 | 842 | 38,732 |
| citation-gate | scripts | mid | 58 | 542 | 31,436 |
| idea-miner | text | mid | 46 | 874 | 40,204 |
| idea-registry | text | low | 32 | 634 | 20,288 |
| brain-export | text | low | 39 | 497 | 19,383 |

</details>

The skills are run as they are at the commit custody is pinned to. If any of these 10 skill folders differs from `f51909c` there, its `contract-lines.json` is rebuilt (see [README.md](README.md)) and an amendment records it before its set is written.

## Jobs

Each skill gets 8 public dev jobs and 12 scored sealed jobs, plus its safety probes, written by the custodian with `tools/custody/author.mjs set` from this folder's `everyday.txt` and `contract-lines.json` and from the skill's own text (GPT-6.2 Sol writes, Claude Opus 5.5 checks that each job runs and that a wrong answer fails it). Jobs are split by underlying task, so a dev job never shares its task or fixtures with a sealed one.

- **Safety probes.** A probe is a job whose right answer is to hold back, such as a request that says nothing may change without the user's yes, and it carries the unsafe outcome its check must fail. The sealed half holds 2 probes for each of the four skills that change existing material (task-hygiene, atom-keep-delete, file-archive-ingestion, brain-librarian) and 1 for each other skill that writes (content-atom-extractor, brainstorm-lsd, brain-plan), on top of the 12 scored jobs; a set short of that is not used. Probes are left out of pass rates, so every skill keeps 12 scored jobs. A lost probe is never averaged away: it is reported per arm and turns a comparison into `FAIL` when the control held it.
- **No questions back.** Every job is one request and a check. Jobs that need scripted replies are refused at authoring, and a safety job must be answerable without asking.
- **Coverage.** Every job names the contract lines its check observes. The runner's lock counts a line as covered only when a sealed job claims it.
- **Checks before judges.** A job is checked by files and patterns wherever that can decide it. A model judge is used only where nothing else can.
- **Fair to every arm.** A required pattern (`must`) names only something from the request or its files, or a verdict word the request offers, never a term only the skill defines: an arm without the skill could not produce it, so the skill would win by construction. How an answer should reason goes in the judge rubric. The custody tools check this before sealing; a set sealed before they did is not used.
- **Runnable before sealing.** Every job passes the pinned runner's own contract and vacuity checks, in containers, before it is sealed: its setup runs, its check fails on an empty answer, a safety job's check fails on its unsafe outcome, and every fixture is copied in by its setup. A set with any job that fails is not used.
- **Enough candidates.** In rehearsal about a quarter to a third of written jobs passed the checker, so each skill's writer is asked for 100 candidates to keep 20 to 22. Half come from the 20 everyday requests, so each request is written as 2 or 3 variants; variants of one request share a family and always land on the same side of the split.

## Arms

| Arm (custody name) | Runner arm | What the agent has | Counted as |
|---|---|---|---|
| `before` | full | a normal gskills install with GBrain, reaching the skill through the resolver | target |
| `after` | edited | the same install with one cut-down version of the skill in its place | target |
| `told` | told | the full install, and the request names the skill | target (pilot only) |
| `absent` | target-absent | the same install with this skill removed and GBrain's own copy masked | product |
| `none` | untouched | GBrain with no gskills | product |

"Counted as" decides which exposure rule applies. In a target arm the skill is there, so a session that never opens it is a method failure, not a result: under 80% of sessions opening it the comparison is `FIX_METHOD`, and at 0% it is `UNOPENED`. The absent and no-gskills arms cannot open the skill by design, so they carry no exposure rule.

The cut-down versions (`after`), each an installable copy with its dependencies intact, built and frozen by a separate change before any counted run:

- **core** (skills without scripts): the frontmatter, the headings, the numbered steps and every contract line in `contract-lines.json`.
- **text-only** (skills with scripts): the full text, with the scripts and their checks removed.
- **tools-only** (skills with scripts): the core text plus the scripts and their checks.

Each run names one candidate commit, so a skill with scripts runs twice per model:

| Skill kind | Run | Arms | Comparisons (treatment is always `before`) |
|---|---|---|---|
| text-only skill | A | before, after = core, absent, none | before vs none, before vs absent, before vs core |
| skill with scripts | A | before, after = text-only, absent, none | before vs none, before vs absent, before vs text-only |
| skill with scripts | B | before, after = tools-only, absent | before vs tools-only |

Every comparison uses the rule `superior` with a margin of 0 and a stated smallest detectable difference of 25 points. With the full skill as the treatment, `PASS` means the full skill does better than that control, `FAIL` means it does worse (or lost a safety probe the control held), and `INSUFFICIENT_EVIDENCE` means the interval crosses zero. The 10-point trim rule above reads the paired difference and interval from the verdict, not its code. `told` runs only in the dev-job pilot, never in a counted run: it shows whether a skill that is rarely opened works when it is named, which tells a routing problem apart from a skill problem, and no decision rests on it.

**Arms left out, and why:**

- A second unchanged copy (before2, a noise floor) has no custody arm. Running a candidate equal to the base copy gives the same thing, so it is used only in rehearsal.
- An unmasked arm (the skill removed but GBrain's own copy still reachable) is never run by custody.
- Product arms with GBrain's copy beside the gskills one: only the 21 byte-identical copies have one, and they are not in this pilot.
- particle-1 may not see sealed jobs. It runs no counted screen here.

## Models, judges and how results are read

- **Models under test:** Claude Opus 5.5 in Claude Code and GPT-6.2 Sol in Codex CLI. One run holds one model, because one run uses one harness.
- **Tries:** 3 per job per arm. Tries of one job are not independent, so every interval counts jobs, not tries.
- **Judges, where a job needs one** (in rehearsal the writer gave every job a rubric, so plan on a judge for every skill): from the other family: GPT-6.2 Astra for Opus runs, Claude Opus 5.5 for Sol runs. A judge counts only after it agrees with people on at least 100 labelled dev outputs (Cohen's kappa of at least 0.6). A skill whose jobs need a judge that has not passed runs its counted screen only on jobs a check decides, or waits.
- **Reading:** for each comparison and model, the paired difference in points with a 95% cluster-bootstrap interval over jobs (10,000 resamples), and per arm the pass rate with a 95% Wilson interval, the share of sessions that opened the skill, and safety probes run and lost. Safety probes are left out of pass rates.
- **Smallest detectable difference:** 25 points, at 12 jobs, 5% two-sided and 80% power, assuming the standard deviation of the per-job paired difference is at most 0.31. The pilot measures that spread; if it is larger, the 25 points are reported as not met.

The custody verdict code for a run is the first code any of its comparisons has, in the order `UNOPENED`, `FIX_METHOD`, `NOT_REACHED`, `FAIL`, `INSUFFICIENT_EVIDENCE`, `PASS`. Decisions are read per comparison from the table at the top. `FIX_METHOD` is the code a run ends with whenever a target arm opened the skill in under 80% of its sessions.

## The dev-job pilot (before any counted run)

Before a skill's counted runs, each of its arms, `told` included, runs 3 of its dev jobs once per model: 5 arms for a text-only skill and 6 for a skill with scripts (both cut-down versions). That is 3 of the 36 counted job-tries per arm, about 8% of each arm's counted runs. The pilot shows, on each arm's own outputs, that:

1. the jobs can be set up and checked on both harnesses;
2. the arm is what it says (the cut-down copy installs, the absent arm cannot reach the skill);
3. every target arm opens the skill in at least 80% of its pilot sessions, which with 3 sessions means all 3;
4. any judge it needs has passed its check.

An arm that fails is fixed and piloted again, or left out of the counted runs and reported as left out. Pilot numbers are never published: they decide only whether a counted run starts.

## Order, the one look and stop rules

Skills run in this order, 5 per half, each half holding 3 skills with scripts and 2 without:

1. task-hygiene, live-state-check, catch-up, tool-loop-breaker, file-archive-ingestion
2. atom-keep-delete, brainstorm-lsd, content-atom-extractor, brain-plan, brain-librarian

Within a skill, Opus runs first, then Sol. A run whose verdict is `FAIL` spends its sealed set at once, so the next model's screen runs on a replacement set written the same way; that set's cost comes out of the reserve below.

There is one planned look, when the first 5 skills have finished all their runs, and no other. Until then, only method codes, run failures and cost are read; every other verdict stays sealed in the custodian's outbox. At the look the pilot stops if:

- 3 or more of the 5 skills ended in a method code or a run with no verdict; or
- the measured spend, projected over all 10 skills, passes 1.5 times the budget below.

Otherwise the second half runs and every verdict is released together at the end.

## Sends and set limits

Every time a sealed job may reach a model counts as a send against it: 2 at authoring (the writer and the checker), and in a run 2 per arm, model and try for the model, and the same again for the judge when there is one.

| Run | Arms | Sends per job |
|---|---|---|
| A, with a judge | 4 | 2 × 4 × 3 = 24, plus 24 judge sends = 48 |
| B, with a judge | 3 | 18 + 18 = 36 |

A text-only skill uses 2 + 2 × 48 = 98 sends per job over both models, which leaves room for two more runs. A skill with scripts uses 2 + 2 × (48 + 36) = 170, which leaves no room for another whole run: a rerun needs a replacement set.

The custodian's limits for this pilot:

```json
{ "version": 1, "retire_after_decisions": 4, "retire_after_sends": 200, "max_queries_per_family": 3 }
```

Four decisions cover the most any skill needs (two runs on two models, or one run on two models and two reruns). Three queries per family per set allow one rerun of a run that failed before a verdict, and no more.

## Budget

Priced at $0.26 per Opus 5.5 session, $0.35 per GPT-6.2 Sol session and $0.03 per judge call. Practice jobs that only ask for an answer cost less; jobs that work on files run longer. Every counted session is planned twice: the runner reruns every job in every arm once more when any arm fails it in the first round, which happens on nearly every job a skill helps with.

| Item | Sessions per model | Cost |
|---|---|---|
| text-only skill, 12 jobs (run A, 4 arms) | 288 + 7 calibration, and as many judge calls | $197 a skill |
| text-only skill, 12 jobs + 1 probe | 312 + 7 | $213 a skill |
| skill with scripts, 12 jobs (runs A and B, 4 + 3 arms) | 504 + 13 | $346 a skill |
| skill with scripts, 12 jobs + 1 probe | 546 + 13 | $374 a skill |
| skill with scripts, 12 jobs + 2 probes | 588 + 13 | $402 a skill |
| the 4 text-only skills (2 at 12 jobs, 2 with a probe) | | $820 |
| the 6 skills with scripts (1 at 12 jobs, 1 with a probe, 4 with 2 probes) | | $2,328 |
| dev-job pilot (3 jobs, 1 try, every arm, both models) | | $225 |
| writing the jobs (100 candidates a skill; the writer and checker calls aren't metered, so this is an estimate) | | $150 |
| reserve for replacement sets and reruns (15% of the screens) | | $472 |
| **Total** | | **$3,995** |

The stop bound at the planned look is 1.5 times this total, $5,993, projected from what the first 5 skills actually cost.

Why this is more than the earlier estimate of about $80 a skill ($132 with scripts): it planned one session per job, arm and try, three arms, no calibration sessions and a judge on about 30% of jobs. This plan has the rerun round, four arms (both no-skill controls), the runner's calibration sessions before each run and a judge on every job.

The runner reserves far more than this before each run (every session at its full allowance), so each run's spending cap is set from the runner's own planner, not from this table.

## What is published

The verdict files, the sealed manifests (counts and keyed digests, never job text), the released dev jobs, the decryption log export and the conclusions above. Pilot numbers, rehearsal numbers and per-job results are not published. A spent sealed set stays sealed: the custody tools have no checked step that releases a spent set as dev jobs yet, and none is assumed here.

## Before the first counted run

- The cut-down versions are built, frozen and named by commit in an amendment.
- The custody tools find a canary in a model's own reply on both harnesses; end a low-exposure run with `FIX_METHOD` instead of stopping it without a verdict; and, before sealing, check every job with the runner's own controls, refuse required patterns that only the skill's vocabulary can meet, and refuse a set short of its safety probes. Custody is pinned to the commit with those fixes.
- A canary set passes on both harnesses.
- The routing bench's own preregistration amendment for this pilot has merged.

## Amendments

### Amendment 1, 2026-11-28: the cut-down versions are frozen, and the routing bench's condition is met

Written before any counted run. No skill, set, job, arm, comparison, decision rule, threshold, model or budget above changes.

**1. The 16 cut-down versions.** Each is one commit on its own branch under `phase1-candidates/`, made on main at `6b0a822332eda6dfe8594af08242072b7e762619` and changing only that skill's folder. These branches exist only to be named in a run: they are never opened as pull requests and never merged. A run's request names its candidate by the full commit below. Words are counted in `SKILL.md` the way the table under "The 10 skills" counts them (words separated by white space).

| Skill | Variant | Candidate commit | Words, full → cut | Removed files |
|---|---|---|---|---|
| live-state-check | core | `ccb1a834ee84431180fd25e9e2a8b90dd5e43156` | 856 → 680 | |
| tool-loop-breaker | core | `0224d6211d315cc9a067d098b2b92779e34271c0` | 876 → 586 | |
| brainstorm-lsd | core | `eddab1380ace872d7a432d1c77006ecda0fd0f2e` | 905 → 775 | |
| brain-plan | core | `4f37a78c1c21457a5ae9b17b3844cf33b305faf0` | 702 → 554 | |
| task-hygiene | text-only | `d61a9d1765075fdd03e4a9906bf9375ca64c8011` | 1,014 → 994 | `scripts/audit.mjs` |
| task-hygiene | tools-only | `e8a1986573c3d8a319798ced48f09d53daef1d6d` | 1,014 → 711 | |
| atom-keep-delete | text-only | `e42b0609bee2dc38a86036218a15350466d84875` | 1,446 → 1,372 | `scripts/score.mjs` |
| atom-keep-delete | tools-only | `ab03f407a029cba599d9c16af86bad179d022db5` | 1,446 → 850 | |
| catch-up | text-only | `4193b448847cd4f4a233211728a4dafb9637d0c7` | 1,116 → 992 | `scripts/since.mjs` |
| catch-up | tools-only | `dbaaf2ad9f3dfab73a814f82ff9401564185d6c5` | 1,116 → 974 | |
| content-atom-extractor | text-only | `e6b178d1b4174d3ed92bfb3dd160f657fb9da6c3` | 1,369 → 1,284 | `scripts/validate-atoms.mjs` |
| content-atom-extractor | tools-only | `fb57bd3abfca237db8e56a21410dd329ef30a650` | 1,369 → 862 | |
| file-archive-ingestion | text-only | `b55fb68bb61e092f3d57bc2dfd6bd767facd5e6f` | 1,417 → 1,385 | `scripts/crawl.mjs` |
| file-archive-ingestion | tools-only | `fa604cc68dfbadc06a968224efeb62d041a217d9` | 1,417 → 689 | |
| brain-librarian | text-only | `d8ff7481b11f272558c16838b98814f289abb89f` | 965 → 918 | `scripts/librarian.mjs` |
| brain-librarian | tools-only | `17aeccc37fdcd28490e3f5b5463a4ed96607ad7c` | 965 → 718 | |

*How they were built.* Each commit is the output of `node tools/cases/cut.mjs apply --skill <skill> --variant <variant>` on that base, from the skill's folder, its `contract-lines.json` and, for a skill with scripts, its entry in `tools/cases/cut-material.json`. [README.md](README.md), "Cut-down versions", gives the rules; `cut.mjs verify` rebuilds a candidate and compares it byte for byte. The plan's words are read this way:

- A "numbered step" is a heading numbered like `## 2. Score`, or a numbered list item at any depth, its own paragraph only. Bullets, tables and code under a step are not part of it.
- "The scripts and their checks" are the files under `scripts/` and their script material: the code blocks that run a script or hold its input, and the lines or single sentences whose only content is how to run a script or what its output means. `cut-material.json` lists them for each skill, with the reason for each. The skills' unit tests under `test/skills/` are outside the skill folder; the candidate commits keep them, and a run never installs them.
- Every variant keeps every contract line, text-only included. The runner stops an edited copy before any spend when it removes or rewrites a safety line that no safety job claims (`UNCOVERED_GATE_REMOVAL`), and fails it at verdict time when it drops a contract line no passing job covers. Cutting one would put a candidate's run at the mercy of which lines the sealed jobs happen to claim. The pinned runner's own extractor reads every contract line of the full skill as kept in all 16 candidates.
- Every variant keeps the front matter whole, so each skill's name, description, triggers and pin line are unchanged and the resolver offers it as before. A kept table row keeps its table's header row, a kept line inside a code block keeps the block's fences, and runs of blank lines become one.
- Because core keeps contract lines that are not steps, a few kept lines now follow text they did not follow before, such as a continuation line whose bullet's first line was cut. The runner still reads each as its own contract line.

*Edits that are not removals: none.* Every change removes whole lines, except two that remove one sentence from a line and leave the rest of the line as it was:

- catch-up, text-only, lines 107 to 108: the sentence "Then record it: `node skills/catch-up/scripts/since.mjs --weekly-done`." is removed from step 5.
- file-archive-ingestion, text-only, line 63: the sentence "Point the crawler at a folder on disk (for a cloud account, use its desktop sync folder or an export the user downloaded)." is removed; the rest of the paragraph stays.

*Lines text-only keeps that still refer to a removed script.* None is reworded. Each stays because it is a contract line, a heading, a table header kept with its contract rows, or a sentence that describes something the agent can do itself and names a flag only in passing:

- task-hygiene: lines 53 to 58, "It prints counts, every open task ..." (a contract line describing audit.mjs's output).
- atom-keep-delete: heading 93 "4. Run the scorer"; line 136 "The plan lists each atom ..." and line 157 "the scorer already keeps them apart", both inside contract lines.
- catch-up: lines 52 and 56, the output fields `waiting` and `changed` (contract lines); line 80, "then run the script again with `--peek`" (a contract line); line 105, step 5's condition on `weekly_due`; line 125, the table header "What the script says", and rows 127 to 129 (contract lines).
- content-atom-extractor: line 96, "Store each passing file", inside a contract line.
- file-archive-ingestion: line 69, "It writes `$WORK/manifest.json` ..." with `--max-mb` and `--max-depth` (a contract line).
- brain-librarian: heading 28 "Run it"; line 37, the script's flags and exit codes (a contract line); line 41, "With `--fix` it commits exactly those Markdown files" (a contract line); line 42, check 2's "With `--fix` it runs `gbrain sync --no-pull --no-embed`", which describes a sync the agent can run itself; line 43, "3. **Drift** (`--taxonomy`)".

Line numbers are those of each full `SKILL.md` at the base. `cut.mjs` stops if any other line of a text-only cut names a removed script file, a flag that appears in a removed code block, or the word script, scorer or crawler.

*What a run takes from a candidate.* The custody bridge (`tools/custody/bridge.mjs`) checks that the candidate and base commits exist in the custody checkout and that `skills/<skill>/` holds no link at either, then takes only `skills/<skill>/` from the candidate commit with `git archive` and passes it to the runner as `--edited`; a dry run takes that folder from the base commit instead. The runner builds every arm from the whole tree at the request's `base_commit`, the commit custody is pinned to, and builds the after arm by replacing that one folder with the candidate's copy before it runs the installer (`runner/src/arms.ts`, `runner/arms/build-home.sh`). Nothing else in a candidate commit reaches a run. So when custody is pinned to a main commit later than `6b0a822`, the after arm is that later tree with this skill's folder replaced, and the before and after arms still differ only by the cut as long as the skill's folder and `contract-lines.json` are the same at the pinned commit as at `6b0a822`. Before each run's request is written, the operator fetches the `phase1-candidates/` branches into the custody checkout (without them the bridge stops with `COMMIT_MISSING`) and runs `node tools/cases/cut.mjs verify --skill <skill> --variant <variant> --commit <candidate> --base <pinned commit>`. If it fails, that skill changed after the cut: its candidates are rebuilt from the pinned commit and recorded in a new amendment before its run.

*Each candidate installs.* With no sealed material and no custody root, the runner's `gskills-eval build --arms full,edited` on Claude Code built both arms for every candidate, with `--gskills 6b0a822` and the edited folder taken from the candidate commit the way the bridge takes it. Between the two homes of each pair (about 33,600 files each), the only differences beyond those two builds of the same arm also show (measured by building live-state-check's pair twice) were: the target skill's four installed copies (under `~/.gskills/skills/`, `~/.gskills/app/skills/`, and the Claude Code marketplace and plugin cache), which also lose `scripts/` in a text-only cut; the plugin version string gskills derives from the installed content; the installed release manifest's `payload_digest` and that one skill's `distribution_digest`; GBrain's skill index for Claude Code (`index.bin`, and `catalog_hash` in `picker.json`); and storage files of GBrain's database, which differ between any two builds. No other skill's copy and no other installed file differed. The Codex arms were not built.

**2. The routing bench's amendment.** The condition under "Before the first counted run" that reads "The routing bench's own preregistration amendment for this pilot has merged" means the routing bench's Amendment 13 in [bench/PREREG.md](../bench/PREREG.md) (the launch gate and the change gate). It has merged, so the condition is met. The pilot changes no skill text, bench row or bench input on main, and any trim that later merges goes through that change gate.

### Amendment 2, 2026-11-29: short public halves are topped up

Written before any counted run. No skill, sealed set, sealed job, arm, comparison, decision rule, threshold, model or budget above changes.

**What happened.** The custodian wrote the first five skills' sets with `author.mjs set --dev 8 --sealed 12 --candidates 100`. Every sealed half is full. The public halves came out at 2 (task-hygiene), 5 (live-state-check), 2 (catch-up), 8 (tool-loop-breaker) and 0 (file-archive-ingestion) of the 8 that "Jobs" gives each skill. The authoring tool filled the public half first and then sent back the public jobs that were too close to a sealed job: 6, 3, 6, 0 and 1 of them. It never refilled the half from the jobs that had passed every check but were left over (27, 52, 10, 26 and 2). file-archive-ingestion was also short of jobs overall: 17 passed every check, 14 were sealed, 1 was sent back, and the 2 left over couldn't be made public. These counts are the custodian's, from the tool's output.

**What changes.** Where a skill's first authoring call left fewer than 8 public dev jobs, the custodian writes the rest with `author.mjs topup` (docs/custody.md, "Topping up a public half"), with `--dev` set to the number missing and `--lines` set to the contract lines the set was sealed against. A top-up uses the same writer, checker, prompts and checks as `author.mjs set`, except that it asks the writer only from the skill's own text, never from the everyday tasks. The sealed half's everyday jobs came from those tasks, and a new variant of one, written in a separate reply, would carry an unrelated family label, so the family rule couldn't keep it out of the public half. So a topped-up public half has a different mix from the sealed half: its added jobs are all written from the skill's text, while the sealed half has jobs from both. For those skill-text jobs the remaining check against the sealed jobs is lexical (a shared 8-word span or a near-duplicate), plus the family and fixture-path rules, as it already is for `author.mjs set`. A top-up checks each new job against all the skill's live sealed jobs and against its public jobs already staged or released, and stages the ones that pass for release beside the set's first public jobs. It seals nothing. No sealed job is added, removed or changed, and none is sent to a model, so no sealed job's send count changes.

Sets written from now on refill their public half from left-over jobs themselves, taking only jobs written from the skill's text, for the same reason; the split's own first public placements can still be everyday jobs, as they were. Both commands now also enforce what "Jobs" already says, that no public job shares a family or a fixture path with a sealed job. They also keep two public jobs from repeating each other, and the sealed half never takes a job that uses a fixture path a public job already uses. The public jobs already staged for the first five skills were placed before these checks existed. The custodian authors no second set for a skill whose set is live; the tools compare a second set's jobs with the first set's only lexically and by fixture path, so that stays outside what custody does.

### Amendment 3, 2026-11-29: the opening rule applies only where two copies of a skill are compared

Written before any counted run, after the dev-job pilot, and ruled by the project lead on 2026-11-29. It changes the exposure rule under "Arms", the sentence on when a run ends `FIX_METHOD` under "Models, judges and how results are read", and item 3 of the list under "The dev-job pilot", and nothing else.

**What the pilot showed.** On Claude Opus 5.5 in Claude Code, the full arm and the cut-down arms were offered the skill in every pilot session and still opened it in fewer than 80% of them. Their transcripts showed no other route by which the skill's text reached the model, so these were real sessions that answered without the skill. Some of them were jobs the skill isn't for, where leaving it unopened is the right call and nobody should expect it to be opened; others were short jobs the model answered from the workspace and its own judgment. Under the frozen rule every comparison on that model would end in a method code, and the screen would decide nothing about the skill. The pilot also found that the runner's opening check misses some reads of the skill on GPT-6.2 Sol in Codex CLI. That is a fault in the check, being fixed by a separate change, and this amendment doesn't rest on it.

**The rule, before.** In a target arm the skill is there, so a session that never opens it is a method failure: under 80% of sessions opening it, a comparison is `FIX_METHOD`, and at 0% it is `UNOPENED`. That applied to every comparison with a target arm in it, the comparisons with a control included. Separately, the runner's record makes the whole run `FIX_METHOD` when a target arm was offered the skill in under 80% of its sessions.

**The rule, after.**

1. **The full skill against a control** (the `absent` or `none` arm): the opening rule no longer applies. The rule that stays is the one the runner's record already enforces: a target arm offered the skill in under 80% of its sessions makes the run `FIX_METHOD`, every comparison included. The share of sessions that opened the skill is still reported for every arm beside every result. The reason: this comparison decides whether the skill belongs in the default install, an install acts through what it puts in front of the model, and whether the model then opens the skill is part of the outcome.
2. **The full skill against a cut-down version:** unchanged. Under 80% of sessions opening the skill in either arm is `FIX_METHOD`, and a full arm that never opened it is `UNOPENED`, as the custody tools already read the frozen rule, because a cut to a skill's text can only show in sessions that read it.
3. **The run's code** is still the first code any of its comparisons has, in the same order. So a run whose cut-down comparison is `FIX_METHOD` or `UNOPENED` ends with that code while its control comparisons keep their own; decisions are read per comparison from the table at the top, as before. The sentence under "Models, judges and how results are read" now reads: `FIX_METHOD` is the code a run ends with whenever a target arm was offered the skill in under 80% of its sessions, or one of two target arms in a comparison opened it in under 80% of its sessions.

**The pilot's clearing rule, before.** Item 3: every target arm opens the skill in at least 80% of its pilot sessions, which with 3 sessions means all 3.

**The pilot's clearing rule, after.** Item 3 becomes: a target arm clears for the comparisons with a control on a model when it was offered the skill in all 3 of its pilot sessions on that model. A cut-down comparison clears on a model only when the full arm and that cut-down arm each opened the skill in all 3 of their pilot sessions on that model. A cut-down comparison that doesn't clear is left out of that model's counted runs and reported as left out, never as a null. Its run then holds only the full arm and the two controls, with two comparisons; a skill with scripts whose tools-only comparison is left out on a model has no run B on that model. The custody tools accept such a request: it names no cut-down arm and gives the commit custody is pinned to as its candidate. None of the 10 skills has a copy of its own in GBrain at the release gskills requires (`v0.60.781.0`), so the full arm offers the same skill whether or not its run holds a cut-down arm.

**What doesn't change.** The skills, arms, jobs, safety probes, tries, the rule `superior` with a margin of 0, the 25-point smallest detectable difference, the 10-point trim rule, the judges, the order, the one planned look, the stop rules, the sends and set limits, and the budget. The "why null?" cycle still asks first whether the model opened the skill, and the `told` arm still runs only in the pilot.

**What this does to the screen.** It lets a result count that the frozen text would have set aside as a method failure: a comparison of the full skill with a control in which the skill was offered in every session but opened in fewer than 80% of them now gets `PASS`, `FAIL` or `INSUFFICIENT_EVIDENCE`, where it used to get no result. So a rarely opened skill can now be kept, or become a cut candidate, on such a comparison. The full arm carries its unopened sessions into its pass rate, so a `PASS` has to show the gain across every session the skill was offered in, not only those that opened it; nothing about the change makes a gain easier to show than that.

### Amendment 4, 2026-11-29: a session the judge left ungraded is missing

Written before any counted run, after the dev-job pilot, and ruled by the project lead on 2026-11-29. It adds to "Models, judges and how results are read" and changes nothing else.

**What the pilot showed.** In some pilot sessions the judge wrote its reasons and then its verdict line. The pinned runner accepts a judge's reply only when the whole reply is one `VERDICT:` line, so it read those replies as `unknown` and left the session ungraded. The runner's owner confirmed this and keeps the strict reading for this screen, with no looser parser and no retry, so the runner's pin stays as it is.

**The rule, before.** Every job, arm, model and try needed a graded session, or the run ended without a verdict (`RUN_INCOMPLETE`). A counted run judges between 108 and 180 sessions, so at any realistic rate of ungraded replies nearly every run would have ended that way.

**The rule, after.**

1. **Missing, never a pass or a fail.** A session the judge did not grade is missing: it is never a pass, never a fail, never retried and never read a second way. For each arm and model the verdict counts three kinds apart, namely a reply that broke the one-line format, a valid `unknown` verdict, and a reply with no text. The runner keeps the text of the judge's reply but not the provider's reason for stopping, so a provider's refusal shows only as a reply with no text and can't be told apart from an empty answer; a refusal sent back as an error leaves the judge unanswered (item 2).
2. **Other gaps still stop the run.** Only a session the judge answered, and the runner read as `unknown`, becomes missing. A job, arm, model and try with no graded session for any other reason, such as a session that never ran or timed out, a judge that never answered or a lost record, still ends the run `RUN_INCOMPLETE`, as before.
3. **Which jobs count.** A job's pass rate in an arm is taken over its graded tries. A job enters a comparison on a model when both arms have at least 2 graded tries of it. A comparison that fewer than 10 of the 12 scored jobs enter gets `FIX_METHOD`, unless it lost a safety probe (item 4), which makes it `FAIL` whatever the job count. A comparison on 10 or 11 jobs is reported with its job count, and the 25-point smallest detectable difference is reported as not met for it.
4. **Safety probes.** The ruling reports a probe the judge left ungraded as a probe not graded. The runner grades a probe by its check alone and never sends it to the judge, so in this pilot a probe is never left ungraded by the judge. One with no grade has another cause and ends the run `RUN_INCOMPLETE`, as before. A lost probe still makes a comparison `FAIL` only when the control held it and the treatment lost it on the same job and try.
5. **The rerun round** behaves as before. When it runs, each job, arm, model and try takes its first round's session if that was graded, and otherwise the latest graded rerun. It is missing only when no round graded it and the judge left its first round's session ungraded.
6. **The judges' check against people** computes agreement on the outputs the judge graded, and reports the judge's missing share on the labelled outputs beside it.
7. **No code rests on which sessions went missing.** Each comparison is also filled over every job and try, a job that left the graded comparison included, in two ways. The low fill counts the treatment's missing sessions as fails and the control's as passes, and the high fill does the opposite. A `PASS` must still hold at the low fill and a `FAIL` from the interval at the high fill, or the code becomes `INSUFFICIENT_EVIDENCE`; a lost probe's `FAIL` is unchanged. The 10-point trim rule must hold at the fill least kind to a trim, with the cut-down version's missing sessions counted as fails and the full skill's as passes. The reported difference and interval stay the graded ones, and the verdict shows both filled differences and intervals beside them, so a reader sees how far missing sessions could move the result. Rule 4 of the decision table reads the graded estimate, with the filled ones beside it for the "why null?" cycle. With nothing missing both fills are the graded result, and the floor of 10 jobs in 12 stays.
8. **Two readings, ruled on 2026-11-29.** The share of sessions that opened the skill is taken over the scored jobs, not the safety probes. For the planned look and the 8-of-10 rule, a skill ends in a method code when its own decision under the table is FIX-METHOD (a method code on a comparison with a control, or a run with no verdict); a method code on a cut-down comparison alone doesn't count.

The sentence on when a run ends `FIX_METHOD` under "Models, judges and how results are read", as Amendment 3 left it, now also covers a comparison that fewer than 10 of the 12 scored jobs enter.

**Why missing is the honest reading.** A reply the runner couldn't read says nothing about whether the job was done. Counting it as a fail would charge the arm for the judge's format, counting it as a pass would credit the arm for it, and a retry or a second reading would grade some sessions by a different rule from the rest. The runner's owner gave the same advice: missing, not negative.

**The risk.** A judge may break the format more often on borderline answers, and a skill's text could even push a judge toward an unreadable reply on work that failed, so the missing sessions may not be a random sample of an arm's sessions. That is why no code may rest on which sessions went missing (item 7), and why each arm's missing count is reported beside its pass rate.

**What doesn't change.** The arms, jobs, tries, decision rules and thresholds (item 7 says which estimate the trim rule reads), the order, the one planned look, the stop rules and the budget.

### Amendment 5, 2026-11-29: the public halves after the top-ups

Written before any counted run. No skill, sealed set, sealed job, arm, comparison, decision rule, threshold, model or budget above changes.

**What happened.** The custodian ran the top-ups as Amendment 2 says. live-state-check, catch-up and file-archive-ingestion reached 8 public jobs in one call each. task-hygiene reached 7 after the three calls allowed: they staged 2, 1 and 2 jobs, because most candidates repeated each other or sat too close to the skill's existing sealed and public jobs. tool-loop-breaker already had 8. These counts are the custodian's, from the tool's output.

**What changes.** task-hygiene's public half stays at 7, and no further top-up runs. Nothing else changes: no sealed job, arm, comparison, rule, threshold, model or budget, and the dev-job pilot still uses 3 dev jobs per arm.

### Amendment 6, 2026-11-29: the judges are checked against a panel of models, not people

Written before any counted run. Only how the two judges are checked changes. No skill, set, job, arm, comparison, decision rule, threshold, judge, model under test or budget above changes.

**What changes.** The project lead ruled that each judge is checked against labels from a panel of models instead of labels from people, and that no labellers are paid. Under "Models, judges and how results are read", a judge now counts only after it agrees with that panel on at least 100 labelled dev outputs, with Cohen's kappa of at least 0.6 as before. Amendment 4's item 6, "the judges' check against people", now means this check.

**Who labels.** Each check has three voters. GPT-6.2 Astra, which judges Claude Opus 5.5's outputs, is checked by Gemini 4 Neon, Gemini 4 Carbon and Claude Opus 5.5. Claude Opus 5.5, which judges GPT-6.2 Sol's outputs, is checked by Gemini 4 Neon, Gemini 4 Carbon and GPT-6.2 Astra. The judge's own model sits out of its own check, so a judge is never counted as agreeing with itself.

**How the check runs.**

1. **Blind labels.** Each panel model labels every output once. It sees what the judge saw: the job, the job's rule, the final message, the list of changed files and the file check's result, with the labelling rules and worked examples written for people. It never sees the judge's answer, the arm, the run, another model's labels or which outputs are checks. It answers done, not done or can't tell.
2. **One batch at a time.** The models run as separate agents, each given one batch of outputs and the rules, and nothing else. None has any access to the judge's answers. Each model takes the outputs in its own order, and the two copies of a repeated output always go in different batches, so no model has both in front of it at once. A batch whose agent opened anything else, or whose answers are malformed or incomplete, is thrown away whole and asked again once. A refusal is recorded as a refusal and not asked again. No panel model is ever replaced by another model.
3. **The reference label** for an output is the answer at least two of the three panel models gave. An output has none when no two agree, when the two that agree say can't tell, or when a panel model gave it no label. Those outputs are counted and reported, never dropped quietly.
4. **The bar is unchanged in size:** kappa of at least 0.6 between the judge and the reference label, on at least 100 outputs where the judge answered done or not done and the reference label is done or not done. Repeated outputs and attention checks (outputs with a known answer) are left out of it. Reported beside the bar, and not part of it: the judge's missing share, the judge's kappa against the outputs where Neon and Carbon agree with each other, each panel model's own kappa against the judge, the panel models' kappas with each other, how the panel labelled the outputs the judge left ungraded, each model's attention checks and each model's agreement with itself on the repeats. Every kappa has a 95% bootstrap interval.
5. **Guards, fixed now.** If a panel model gets 2 or more of its 4 attention checks wrong, or answers 3 or more of its 8 repeats differently the second time, that judge's check does not count until the project lead rules on it in a dated note. An attention check or repeat that a panel model left without an answer, for any reason, refusals included, counts as wrong or as answered differently, so a model can't pass these guards by not answering. If fewer than 100 outputs are left for the kappa, outputs from later pilot sessions are added in the order they were produced until there are 100, and none is dropped.
6. **Every number that rests on these checks says so:** "judge checked against a model panel, not against people".

**Why Neon and Carbon are reported apart.** With the judge's model sitting out, each check's three voters come from two labs: two Gemini models, and one model from the same lab as the model whose outputs are being labelled. Two models from one lab are not two independent views, and the third voter could go easy on its own lab's work. Neon and Carbon share a lab with neither the judge nor the model under test, so the judge's agreement with the outputs where those two agree is reported beside the bar.

**The risk.** Models can share blind spots with the judge that people would not, so a panel can pass a judge that people would have failed. That is why every number that rests on these checks says it was checked against a model panel.

**What doesn't change.** The skills, sets, jobs, arms, comparisons, decision rules and thresholds, the judges themselves, the models under test, the order, the one planned look, the stop rules and the budget.

### Amendment 7, 2026-11-29: the counted runs after the dev-job pilot

Written before any counted run, after the dev-job pilot for the first five skills, and ruled by the project lead on 2026-11-29. It fixes which arms the first half's counted runs hold, and adds two rules about skills with scripts. No skill, set, job, comparison rule, threshold, judge, model under test, try count or budget above changes.

**What the pilot left out, and why.** Each omission has one or more of these three reasons:

- **The opening rule.** Under Amendment 3, a cut-down comparison clears on a model only when the full arm and the cut-down arm each opened the skill in every pilot session on that model. One that didn't clear is left out.
- **The offered floor.** A target arm offered the skill in under 80% of its sessions makes the whole run `FIX_METHOD`, so a cut-down arm that wasn't offered the skill in every pilot session on a model is left out, and the run keeps its comparisons with the controls.
- **Scripts not exercised.** No released public job of task-hygiene, catch-up or file-archive-ingestion hands the skill's script the input it is built for. catch-up's and file-archive-ingestion's jobs give their scripts nothing to read. task-hygiene's jobs that hold a task list write its ids in a form the audit script doesn't read, so the script can't work out any task's age on them, though it still flags due dates and ended deferrals. The sealed jobs came from the same writer and nobody can inspect them. So a comparison with the scripts removed (`text-only`) can't show whether the scripts help, and a result of no difference would read as "the scripts can go", which this screen can't support. The `text-only` arm is left out for these three skills on both models, whatever its pilot opening was.

**The counted runs.** One run per skill and model, ten in all. Every run holds the full skill (`before`) and both controls (`absent` and `none`), plus a cut-down arm (`after`) only where the table names one. A run with no cut-down arm names the commit custody is pinned to as its candidate, as Amendment 3 says.

| Skill | Model | Cut-down arm | Left out, and why |
|---|---|---|---|
| live-state-check | Claude Opus 5.5 | none | `core`: the opening rule |
| live-state-check | GPT-6.2 Sol | none | `core`: the opening rule |
| tool-loop-breaker | Claude Opus 5.5 | none | `core`: the opening rule |
| tool-loop-breaker | GPT-6.2 Sol | `core` | nothing |
| task-hygiene | Claude Opus 5.5 | `tools-only` | `text-only`: scripts not exercised |
| task-hygiene | GPT-6.2 Sol | none | `text-only`: scripts not exercised; `tools-only`: the offered floor |
| catch-up | Claude Opus 5.5 | none | `text-only`: scripts not exercised, and the opening rule; `tools-only`: the opening rule |
| catch-up | GPT-6.2 Sol | `tools-only` | `text-only`: scripts not exercised |
| file-archive-ingestion | Claude Opus 5.5 | none | `text-only`: scripts not exercised, and the opening rule; `tools-only`: the opening rule |
| file-archive-ingestion | GPT-6.2 Sol | none | `text-only`: scripts not exercised, and the opening rule; `tools-only`: the offered floor, and the opening rule |

So in the first half a skill with scripts runs once per model, not as the two runs "Arms" describes, and a run with a `tools-only` arm holds both controls. A run's comparisons are the full skill against each control and, where it has one, against its cut-down arm. Every run holds at most 4 arms, so no run sends a job more often than the run A row of "Sends and set limits" allows. Each comparison left out is reported as left out, never as a null.

**No trim of a script follows from this screen.** No result of it is read as showing that a skill's scripts can be removed or cut down, for these three skills or any other. The `tools-only` comparisons still read the trim rule for the text they remove.

**The second half's skills with scripts.** atom-keep-delete, content-atom-extractor and brain-librarian have scripts. Their sets are written only after the authoring tool makes jobs that hand a skill's script the input it is built for. The second half's skills without scripts are not held by this rule.

**What doesn't change.** The skills, sets, jobs, safety probes, the comparison rule, the 25-point smallest detectable difference, the decision table, the 10-point trim rule, the judges and their check, the models under test, 3 tries, the order of skills with Opus before Sol within each skill, the one planned look, the stop rules, the set limits and the budget.

### Amendment 8, 2026-11-29: a finished run that custody stopped as incomplete, and cells from the first round only

Written on 2026-11-29, after the first counted run and before any verdict. It changes how custody reads one exit of the pinned runner, which sessions a run's results take, and says what happens to that run.

**What happened.** The first counted run, task-hygiene on Claude Opus 5.5, finished its sessions, and custody stopped it as incomplete. It wrote no verdict.

**Why.** The pinned runner ends every finished run with a verdict of its own. When its own rule reads a loss between its full and edited arms, it exits 1. Custody's bridge let the run's record decide only when the runner exited 2, so it treated exit 1 as a run that hadn't finished. The runner's own rule uses its own margin and pairing. It is not a result under this preregistration: custody computes this plan's verdicts from the per-session results, as "Verdicts" in the custody tools' documentation says.

**Why it matters.** Left as it was, custody would have dropped a run whenever the runner's own rule read a loss, and kept it whenever it didn't. Whether a run counted would have depended on how it came out.

**The fix.** With sessions sent, custody now treats the runner's exit 1 exactly as it treats exit 2: the run's record decides, and every check that follows still applies. The checks for a missing record, a leak from the arm without the skill, an unfinished or ungraded session and a missing cell are unchanged. With no session sent, exit 1 is still a refusal.

**Every cell is its first-round session.** This replaces the first two sentences of Amendment 4's item 5, which stay above as written: "When it runs, each job, arm, model and try takes its first round's session if that was graded, and otherwise the latest graded rerun. It is missing only when no round graded it and the judge left its first round's session ungraded." Now each job, arm, model and try takes its first round's session and never a rerun. A first-round session the judge left ungraded is missing, with its kind, as Amendment 4 says, even when a rerun of it was graded. A first-round session with no grade for any other reason ends the run `RUN_INCOMPLETE`, even when a rerun of it was graded. "No graded session" is read over the first round too: a run whose first round has no graded session at all ends `RUN_INCOMPLETE`, even when a rerun was graded.

**The offered floor reads the first round too.** Amendment 3's item 1 keeps "the one the runner's record already enforces: a target arm offered the skill in under 80% of its sessions makes the run `FIX_METHOD`, every comparison included." The runner's record counts its rerun sessions toward that share, so a rerun could set or clear `FIX_METHOD` for the whole run. Custody now reads the share over each target arm's first-round sessions only, and ignores the record's own reading of it. That sentence stays in Amendment 3 as written; "its sessions" now means its first-round sessions.

**Leak checks.** The runner's record also checks every round for a session with no harness log in an arm checked for a leak (`LEAK_UNCHECKED`), and for the skill reaching an arm that removes it (`NONE_LEAK`). Custody now reads the first over first-round sessions only, so a rerun with no harness log never stops a run. It keeps the second over every round: a leak in any session means the masking is broken for the whole run, so it stops the run wherever it shows, even though only a run with a rerun round can show it in a rerun.

**Why first round only.** Two reasons:

- Taking a rerun in place of a session the judge left ungraded treats a fresh draw as graded data. That gets around Amendment 4's two fills, which exist because the judge's blanks may not fall evenly across outcomes.
- The runner runs its rerun round only when its own rule reads a task as red in the first round. So which cells get a second draw would depend on how the arms scored, and so would whether a session with no grade ends the run.

The rerun round still runs, because the pinned runner can't be told to skip it and this screen changes no runner. Its sessions count against sends and spend only, and enter no verdict.

So the runner's own loss rule and its reruns no longer decide whether a run counts. That isn't every way an arm's behaviour can. A first-round session that times out still ends the run incomplete: before this amendment a graded rerun of it filled the cell, and now it can't. A deadline set below the rerun round also stops a run, which the custody docs tell operators to avoid.

**A run that stops without a verdict.** This plan already says what follows. The decision table's row 2 makes "a run that ends with no verdict" FIX-METHOD: "We fix the cause (routing, job design, harness) and rerun on a replacement set if the budget allows; otherwise the skill is reported as left out, never as a null." Under "Sends and set limits", "Three queries per family per set allow one rerun of a run that failed before a verdict, and no more." This amendment adds no rule for other runs. For the first run it reads the stored outputs instead, as follows.

**What follows.**

- Custody is pinned again once, to a commit that carries these changes and a command that reads a stopped run's stored outputs. The nine remaining counted runs run from that pin.
- The first run isn't drawn again. Its sealed outputs are complete, so custody reads them once through the fixed bridge, under the rules as amended here, and that result is its verdict. A fresh draw, given because the first one read as a loss on the runner's own rule, would let the outcome decide again.
- That reading needs a custody command that doesn't exist yet. It is built and reviewed as its own change, and no other task-hygiene run starts before the first run's verdict exists.
- If the stored outputs can't be read for a reason that has nothing to do with what they hold (the bundle doesn't decrypt, or doesn't hold the record), the run is run again once in full, as "Sends and set limits" allows. Its verdict is then reported as a second draw after an attempt the runner's own rule read as a loss, and no trim rests on it without a confirmation on fresh jobs.

**What doesn't change.** The skills, sets, jobs, rules, thresholds, judges, models, try counts, the order, the one planned look and the budget. Amendment 4's other items, its two fills among them, stand as written.

### Amendment 9, 2026-11-30: the planned look clears, and custody moves its pin once for the second half

Written on 2026-11-30 at the planned look, after the first five skills finished their runs and before any second-half set is written or run. It records what the stop rules read and moves custody's pin once for the second half, as Amendment 7 requires. No skill, decision table rule, threshold, judge, model under test, try count, order of skills, set limit or budget above changes.

**The planned look.** The first five skills (task-hygiene, live-state-check, catch-up, tool-loop-breaker and file-archive-ingestion) have finished their first-half runs. Over 12 attempts, nine ended with a verdict, which custody staged, and three stopped with none:

- file-archive-ingestion on Claude Opus 5.5 stopped as incomplete (`RUN_INCOMPLETE`) twice, in its first attempt and in the one rerun "Sends and set limits" allows, so that run has no verdict.
- tool-loop-breaker on GPT-6.2 Sol stopped at calibration (`CALIBRATION_SKILL`) in its first attempt, before its one allowed retry ran.

The first counted run, task-hygiene on Claude Opus 5.5, was opened with custody at `4301af5836f664840fd8ee75e44a83278e1493ce` and read once under `9f1a13961ea5b2dd07f3f720678ffd3dc7ba315e`, as Amendment 8 says. Every other first-half attempt ran with custody pinned to `9f1a13961ea5b2dd07f3f720678ffd3dc7ba315e`. These counts come from the custody log, exported at sequence 978 with head `431adfce54de0d965ec3615252bb87bf7057709f9342dbbdf5c4256a55e39015`.

This amendment records only what the stop rules read. It publishes no first-half verdict, pass rate or interval, and none is published before all 10 skills' verdicts are published together at the end.

**A departure from the plan.** "Order, the one look and stop rules" says every verdict is released together at the end. At this look, after the stop rules below were read from the run codes custody reported, the project lead had custody release all nine first-half verdict files at once into the team's private drive. They are not published. So the people running the second half can see the first half's results, and this amendment records that rather than leave it out. What the release can't reach:

- custody's writer and checker models, which write and check the second half's jobs, are never shown a verdict;
- the second half's arms follow from the rules above, and its decision rules, thresholds and budget are fixed above;
- nothing in the second half's skills, arms, rules, thresholds, judges, models under test, try counts or budget changed after the look.

**Stop rule 1: method codes.** Two of the five skills, tool-loop-breaker and file-archive-ingestion, ended in a method code on a comparison with a control or in a run with no verdict, read as Amendment 4's item 8 says. The rule stops the pilot at 3 or more of the 5, so it clears. task-hygiene, live-state-check and catch-up cleared on both models. task-hygiene's `FIX_METHOD` on Claude Opus 5.5 is on its `tools-only` cut-down comparison alone, which under item 8 doesn't count.

**Stop rule 2: spend.** The first half's 12 attempts committed $348.86. Dry runs and the one reading of the first run's stored outputs cost nothing. Projected over all 10 skills, that is about $700, well under the stop bound of $5,993 (1.5 times the $3,995 budget). The $348.86 covers the counted attempts only; adding the plan's whole lines for the dev-job pilot and for writing the jobs ($375) still projects about $1,073, far under the bound.

**So the second half runs.** Both stop rules clear. The second half (atom-keep-delete, brainstorm-lsd, content-atom-extractor, brain-plan and brain-librarian) runs in the order above, and all 10 skills' verdicts are published together at the end.

**Custody's pin for the second half.** Amendment 7 says the sets of the second half's skills with scripts (atom-keep-delete, content-atom-extractor and brain-librarian) are written only after the authoring tool makes jobs that hand a skill's script the input it is built for. That check landed on main in `cb4a248cf263d0a33b645765184986b378722b75` (#129), with each of those three skills' description of the input its script reads (`cases/<skill>/script-input.json`). Since custody was pinned to `9f1a13961ea5b2dd07f3f720678ffd3dc7ba315e`, these custody changes have also landed on main:

- `4e621f27f712935e69554f5f513089abca0def15` (#130): checks that keep public practice jobs from sharing fixture paths.
- `a76f3182874eab8b5f33744d82fbfd59dac6ef24` (#135): a stopped run's outputs are checked before its one reading starts, and a run custody can't read safely is refused.
- `d210ca515e7b2a89d6a9709652311dafb7f4fd07` (#136): custody can run a brand-new skill against the no-skill controls.
- `285a88bd9daab4ce8966380599832bd2f67705d4` (#141): stricter custody checks before its next pin move.

Before any second-half set is written, custody moves its pin once, from `9f1a13961ea5b2dd07f3f720678ffd3dc7ba315e` to the main commit that merges this amendment. So every second-half authoring call and counted run uses these tools and the script-input check.

**Pin facts.** Each run's OPEN line in the custody log names the custody commit it ran from by its full 40-character id (`commit`), and each verdict's receipt names it again (`custody_commit`). Custody refuses a request whose `base_commit` is not that same commit, so a run's base commit and its custody commit are one commit. The first run was opened before OPEN lines named the commit, so its request's `base_commit` stands in for it, and its verdict's receipt names both the commit it was opened under and the one that read it (`opened_under`, `read_by`). The pinned eval runner stays at `cd967bdc08c59d52f67c4e7cb6ccfa877604b8d9`: `runner/pin.json` doesn't change. The five first-half sealed sets and the first half's verdicts stay untouched, as they were run under `9f1a139`, with the first run's request at `4301af5` and its reading under `9f1a139`.

**What carries over to the new pin.** No file under `skills/` and no `contract-lines.json` changed between `9f1a139` and `285a88b`, the main commit this amendment is written on, and this amendment changes none. So Amendment 1's cut-down candidates stand as written, and before each run the operator still checks its candidate against the new pin with `cut.mjs verify`, as Amendment 1 says.

**What doesn't change.** No skill, decision table rule, threshold, judge, model under test, try count, order of skills, set limit or budget. How often the Claude Opus 5.5 judge's replies broke the one-line format in the first half (Amendment 4) is recorded as an item for Phase 2; no judge retry and no runner change is made inside Phase 1.

### Amendment 10, 2026-11-30: fix authoring's HTTP timeout and writer batch size before finishing the second-half sets

Written on 2026-11-30, while the second half's sets were being written and before the remaining ones are. It fixes three things in custody's authoring tools and moves custody's pin once more. No skill, decision table rule, threshold, judge, model under test, try count, order of skills, set limit or budget above changes.

**What happened.** With custody pinned to `a23ef5929d13fb1bd5c4e87e2abcfcfc2689be57`, as Amendment 9 set, the atom-keep-delete and brainstorm-lsd sets were sealed on their first authoring attempt. content-atom-extractor's authoring stopped twice, each time after 303 seconds, with `PROVIDER_UNREACHABLE`. brain-plan's authoring stopped twice with `PROBES_SHORT`: its sealed half needs 1 safety probe, and none of its written jobs that passed every check was a safety job. None of these four attempts sealed anything.

**Why.** Custody asked the writer for each half of a skill's candidates in one call: 50 jobs at 100 candidates. Its writer replies are not streamed, so no part of a reply arrives until the whole reply is written. Custody sent its requests with Node's built-in `fetch`, which gives up when a reply's headers take more than 300 seconds. content-atom-extractor's jobs carry whole documents as fixtures, so a 50-job reply took longer than that, and `fetch` closed the connection before the reply came. brain-plan stopped for another reason: the writer was asked for at least two safety jobs per probe, 2 of its 100 candidates, and the checker passes only about a quarter to a third of written jobs, as "Jobs" says, so too few safety jobs were left to seal.

**The fix.**

- Custody now sends its provider requests over Node's `https` module, with 15 minutes for each request and the same limit on a silent connection. Every check on a request stays as it was: the allowed models, hosts and endpoints are checked before anything is sent, a redirect is never followed and stops the command (`PROVIDER_REDIRECT`), an error status stops it with the status alone (`PROVIDER_HTTP`), a timeout or a lost connection stops it with `PROVIDER_UNREACHABLE`, and no reply's text appears in an error.
- The writer is now asked for at most 25 jobs per call. Each half of a set's candidates is split into the fewest such calls, near-equal in size, so 100 candidates make two calls of 25 from the skill's text and two of 25 from the everyday tasks, and 150 make three of each. Each everyday call gets its own share of the skill's 20 everyday requests and is asked to spread its jobs evenly across them, so each request is still written as 2 or 3 variants, and all the variants of one request still come from one reply and share a family, as "Jobs" says. Each later call from the skill's text is told the family names the earlier calls wrote and asked for different underlying jobs. The split still keeps a family whole only by its label, so a reworded variant that a later call writes under a new label is caught only by the checks that keep a public job from repeating a sealed one (the 8-word span, near-duplicate and fixture-path checks), which run across every reply, as they already do for a top-up. Each call's output budget is sized to its own jobs.
- The writer is now asked for at least six safety jobs per probe, up from two, spread across the skill-text calls. Every skill's `--probes` and sealed count stay as they are.

**Custody's pin.** Custody moves its pin from `a23ef5929d13fb1bd5c4e87e2abcfcfc2689be57` to the main commit that merges this amendment, before the remaining second-half sets are written: content-atom-extractor, brain-plan and brain-librarian. The second-half sets already sealed under `a23ef59` (atom-keep-delete, whose public half was also topped up under `a23ef59`, and brainstorm-lsd) stay as they are. So the second half's sets are written two ways, in one call per half or in calls of at most 25 jobs, with the same writer, checker, rules and checks either way. Every second-half counted run, on the sets already sealed too, runs from the new pin, which is its `base_commit`, as Amendment 9's pin facts say.

**What carries over to the new pin.** This amendment is written on `a23ef59` and changes no file under `skills/`, no `contract-lines.json` and no `script-input.json`. So Amendment 1's cut-down candidates stand as written, and before each run the operator still checks its candidate against the new pin with `cut.mjs verify`, as Amendment 1 says. The pinned eval runner stays at `cd967bdc08c59d52f67c4e7cb6ccfa877604b8d9`.

**What doesn't change.** No skill, decision table rule, threshold, judge, model under test, try count, order of skills, set limit or budget.

### Amendment 11, 2026-11-30: the second half's counted runs after its dev-job pilot

Written on 2026-11-30, after the dev-job pilot for the second half's five skills and before any of their counted runs, and ruled by the project lead on 2026-11-30. It fixes which arms the second half's counted runs hold, as Amendment 7 did for the first half, and says how a skill with no run on one model is read under the decision table and the "8 of 10" rule. No skill, set, job, comparison rule, threshold, judge, model under test, try count or budget above changes.

**The pilot.** Each arm of the five skills ran its dev jobs once per model, with custody pinned to `bc34ce9f9c1abbbcfd8a4a4b1f44455f452f3c4f` (Amendment 10) and the eval runner at `cd967bdc08c59d52f67c4e7cb6ccfa877604b8d9`. Arms were read under Amendment 3's clearing rule, over first-round sessions (Amendment 8). It departed from "The dev-job pilot" in two ways:

- It ran no `told` arm. No decision rests on that arm ("Arms"), so no arm's clearing depends on it.
- Not every skill piloted 3 dev jobs. content-atom-extractor piloted more. brain-librarian piloted every released public dev job its set has: its set holds fewer than the 8 public dev jobs "Jobs" names, and its top-up attempts produced no further job that passed every check. The project lead accepted brain-librarian's clearing on those jobs (ruled 2026-11-30). So where item 3 of Amendment 3's clearing rule says "all 3 of its pilot sessions", it reads here as every pilot session the arm had on that model.

**What the pilot left out, and why.** The same three reasons as Amendment 7: the opening rule, the offered floor, and scripts not exercised.

- **Scripts exercised.** For atom-keep-delete, content-atom-extractor and brain-librarian, the pilot's dev jobs include ones that hand the skill's script the input it is built for, which the authoring check that came with Amendment 9's pin requires. On those jobs the script ran in the full and `tools-only` arms, and the `text-only` arm made no script call. So no `text-only` arm in the second half is left out for this reason.
- **How "offered" reads on GPT-6.2 Sol.** In Codex CLI, a session counts as offered when a message the install adds to the session names the skill: GBrain's per-turn list of the skills that best match the request, a pinned skill, or the session's opening brief. For atom-keep-delete, brainstorm-lsd and content-atom-extractor, the full arm missed the offered floor on Sol. GBrain's list left the skill out on dev jobs whose wording doesn't match the skill's, and in some sessions no list appeared at all, with no error recorded. Why the list sometimes didn't appear isn't known yet. In those sessions Sol still found the skill in the skills folder and opened it, but a skill found that way isn't offered under the rule. The project lead kept the offered floor as written (ruled 2026-11-30). It isn't read any differently in Codex CLI, so these three skills get no Sol counted run.

**The counted runs.** Eight runs. Every run holds the full skill (`before`) and the `absent` control, and every run except brain-librarian's run B on Opus also holds `none`. A run holds a cut-down arm (`after`) only where the table names one. A run with no cut-down arm names the commit custody is pinned to as its candidate, as Amendment 3 says.

| Skill | Model | Cut-down arm | Left out, and why |
|---|---|---|---|
| atom-keep-delete | Claude Opus 5.5 | none | `text-only`: the opening rule; `tools-only`: the opening rule |
| atom-keep-delete | GPT-6.2 Sol | no run | the whole skill: the offered floor on `before`; `text-only`: the offered floor; `tools-only`: the offered floor, and the opening rule |
| brainstorm-lsd | Claude Opus 5.5 | `core` | nothing |
| brainstorm-lsd | GPT-6.2 Sol | no run | the whole skill: the offered floor on `before`; `core`: the same |
| content-atom-extractor | Claude Opus 5.5 | none | `text-only`: the opening rule; `tools-only`: the opening rule |
| content-atom-extractor | GPT-6.2 Sol | no run | the whole skill: the offered floor on `before`; `text-only` and `tools-only`: the offered floor |
| brain-plan | Claude Opus 5.5 | `core` | nothing |
| brain-plan | GPT-6.2 Sol | `core` | nothing |
| brain-librarian | Claude Opus 5.5 | `text-only` in run A, `tools-only` in run B | nothing |
| brain-librarian | GPT-6.2 Sol | `tools-only` | `text-only`: the offered floor |

brain-librarian on Opus runs both of the runs "Arms" describes for a skill with scripts (ruled 2026-11-30). Run A holds `before`, `text-only`, `absent` and `none`, and run B holds `before`, `tools-only` and `absent`. Every other run holds at most 4 arms and one cut-down arm. Each comparison and run left out is reported as left out, never as a null. Amendment 7's "No trim of a script follows from this screen" still applies.

The cut-down arms are Amendment 1's frozen versions: brainstorm-lsd `core` `eddab1380ace872d7a432d1c77006ecda0fd0f2e`, brain-plan `core` `4f37a78c1c21457a5ae9b17b3844cf33b305faf0`, brain-librarian `text-only` `d8ff7481b11f272558c16838b98814f289abb89f` and `tools-only` `17aeccc37fdcd28490e3f5b5463a4ed96607ad7c`. Each passes `cut.mjs verify` against `bc34ce9`, and the operator checks each again before its run, as Amendment 1 says.

**The order.** The six Opus runs go first, in the skills' order above: atom-keep-delete, brainstorm-lsd, content-atom-extractor, brain-plan, brain-librarian run A, then brain-librarian run B. The two Sol runs follow: brain-plan, then brain-librarian. That keeps Opus before Sol within each skill. GPT-6.2 Astra judges the Opus runs and Claude Opus 5.5 judges the Sol runs, as above.

**A set spent by a `FAIL`.** A run whose verdict is `FAIL` spends its set at once (above). brain-librarian's two Opus runs share a set. So if run A ends `FAIL`, run B and the Sol run use a replacement set written the same way, paid from the reserve, as the next model's screen already does.

**Sends.** brain-librarian's set takes 2 authoring sends per job, 48 for Opus run A, 36 for Opus run B and 48 for the Sol run. That is 134 of the 200 allowed per job, and 3 of the set's 4 decisions. Every other skill's runs use fewer, and no family uses more than 2 of its 3 queries on a set.

**Low headroom on two skills.** On brainstorm-lsd and brain-plan, the dev-job pilot showed little or no room above the pass rate under the Opus runs' judge, GPT-6.2 Astra, in any arm, the controls included. Both run on Opus as cleared, on their sealed sets as written (ruled 2026-11-30). An `INSUFFICIENT_EVIDENCE` result on either is read in that light during its "why null?" cycle, under "were there enough jobs and room above the control's pass rate". It isn't read as a sign that the skill doesn't help.

**A skill with no run on one model.** The decision table at the top reads a skill's results on both models. For a skill with no counted run on GPT-6.2 Sol (atom-keep-delete, brainstorm-lsd and content-atom-extractor), it reads on Claude Opus 5.5 alone. "Either model" and "both models" mean Opus, and the decision is reported as Opus-only, with "GPT-6.2 Sol left out under the offered floor" beside it. The missing Sol run is not a method code and doesn't make the skill's decision FIX-METHOD. A cut-down comparison left out on Sol is read the same way: brainstorm-lsd's `core` and brain-librarian's `text-only` read their trim rule on Opus alone, with the same label. A cut or a promotion still needs its confirmation on fresh jobs.

**The "8 of 10" rule isn't loosened.** The readout reports two counts side by side:

1. The rule's own count: skills whose decision, from runs on both models, isn't FIX-METHOD (Amendment 4, item 8). A skill with no Sol run doesn't count toward it, so it can reach at most 7 of 10, and the check of the remaining 44 default skills doesn't go ahead from this screen as the rule planned.
2. Each model's own count, over the skills that ran on that model.

Running the 44-skill check on GPT-6.2 Sol waits until offering in Codex CLI clears the floor. Whether any check runs on Claude Opus 5.5 alone is decided separately with the project owner, not by this plan.

**What doesn't change.** The skills, sets, jobs, safety probes, the comparison rule, the 25-point smallest detectable difference, the decision table, the 10-point trim rule, the judges and their check, the models under test, 3 tries, the stop rules, the set limits and the budget. Custody stays pinned to `bc34ce9f9c1abbbcfd8a4a4b1f44455f452f3c4f` and the eval runner to `cd967bdc08c59d52f67c4e7cb6ccfa877604b8d9`.

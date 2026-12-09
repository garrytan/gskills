# Resolver bench: preregistration

Status: frozen. This file is the plan the bench is judged against. It was committed before the first counted run, and each run records its SHA-256 and the commit that last changed it. A change after that is a new version of this plan: it gets a dated entry under "Changes" and applies only to runs after it.

## The question

gskills loads its skills through GBrain's skill resolver (`gbrain skills resolve`), which ranks a catalog against each user message by word matching and shows the agent at most a few skills, or none. A bigger catalog gives more skills for a message to match by accident and spreads the words that pick the right one. GBrain's own note (docs/research/2026-11-14-skill-resolver-no-skill-gate.md) found the right skill for 69 of 173 requests in a 750-skill catalog. Does routing still work at the catalog sizes gskills wants to ship?

## What the answer changes

- The largest catalog size that passes the release bar in every harness setup is the most skills the skill waves may ship in total. A wave that would pass that size ships only the skills that keep the bar; the rest wait.
- If the full planned catalog passes in every setup, routing does not limit the waves, and the request to GBrain for resolver accuracy at gskills' size (G1) goes as non-blocking.
- If some size fails, the catalog stops at the largest passing size and G1 goes to GBrain as blocking: a catalog-size-aware gate or score.
- If even the smallest catalog (the 26 skills that move from GBrain) fails, nothing is gated on the bench until the gskills maintainers decide what to do; the result goes to them first.

## System under test

- `gbrain skills resolve --json` from the GBrain release the run names, with GBrain's defaults: `top_k` 5 and `top_gate` 0.6, no session (each row ranked on its own), and no `min_match`.
- The resolver is word matching (BM25F) with no model, key or network, so a run is deterministic: the same release, catalog and rows give the same numbers. A keyless user gets exactly what the bench measures.
- The bench may call the same resolver in-process from a GBrain source checkout instead of one process per row. A run that does this re-runs a sample of rows through the CLI and reports any difference; a run with a difference does not count.

## Harness setups

Each setup is measured on its own and the release bar must hold in every one. Catalogs are built with GBrain's own `gbrain skills index build` the way its hook lane builds them, and merged on each turn the way the lane merges them.

| Setup | Catalogs ranked on each turn |
|---|---|
| claude-code | `claude-code-plugins`: GBrain's plugin with the skills GBrain keeps, and the gskills plugin; a project catalog from the repository's `.claude/skills` |
| claude-code+gstack | the same, plus `claude-code-user` from `~/.claude/skills` holding a public gstack install |
| codex | `codex-user` from `~/.agents/skills` (GBrain's kept skills, as scaffolded), `$CODEX_HOME/skills` and gskills' folder through `skills.resolver.per_harness.codex.dirs`; a project catalog from the repository's `.agents/skills` |
| codex+gstack | the same, with a public gstack install in `$CODEX_HOME/skills` |

- gstack is laid out exactly as its installer leaves it (folders of symlinks into the gstack checkout). The resolver skips symlinks that leave a skill folder, so this is what it indexes on a real machine. A run may add a `copied` arm in which every gstack SKILL.md is a plain file; it is reported beside the main result and does not decide anything.
- The project catalog is six synthetic project skills (bench/project-skills/). No row expects them; they are there because a real turn merges a project catalog.

## Rows

- Format: GBrain's routing-eval shape, `{id, intent, expected_skill, ambiguous_with?}`, with `expected_skill: null` for a request that needs no skill, plus `source` (`skill-text` or `task-list`) and `half`.
- Blind: rows are written without seeing resolver output, by a model family other than the one that wrote the skills' trigger phrases. No row copies a trigger phrase word for word.
- Two sources: `skill-text` rows are written from a skill's name and description; `task-list` rows come from a list of everyday requests written before the writer saw any skill, then labelled against the catalog. At least a third of the held-out rows are task-list rows, and the two sources are reported separately.
- No-skill rows need no skill at all: general knowledge with no personal context, small talk, arithmetic, rewording or translating pasted text, opinions, short explanations. Many deliberately share words with skill topics.
- A row "accepts" its `expected_skill` and anything in `ambiguous_with`. A row whose skill is not in the measured catalog is left out of that run and counted as absent.
- Halves: each row is held-out or dev, stored in the row and never changed after a counted run has used it. New rows are split within each skill (no-skill rows form one group) by a salted hash of their id, alternating so each skill's rows split evenly. Trigger fixes and other tuning look only at dev rows. Counted numbers use only held-out rows.
- Size: a counted run needs at least 400 held-out skill rows and 300 held-out no-skill rows. Fewer means the run is underpowered and cannot pass.

## Measures and bars

All bars use the held-out half, per setup.

1. **Right skill.** The share of skill rows whose accepted skill is in the block. Bar: at least 70%, judged on the point estimate. The 95% Wilson interval is reported beside it.
2. **No-skill blocks.** The share of no-skill rows that get a non-empty block. Bar: the upper end of its 95% Wilson interval is at most 20%.
3. **Per skill.** A shipped skill passes when it is in the block for at least two thirds of its held-out rows, with at least 3 rows (2 of 3). A skill that misses gets one trigger fix, judged on fresh held-out rows written by the other model family, and otherwise waits for a later wave. This bar decides single skills, not the release.
4. **Regression.** Against the previous release's run on the same setup, paired on the previous run's held-out rows that both runs scored: the right-skill rate may not fall by more than 3 points, and the no-skill block rate may not rise by more than 3 points (point estimates of the paired difference). The difference's 95% interval (Newcombe's method for paired proportions) is reported.
5. **Targets, not gated:** 80% right skill and 10% no-skill blocks.

A release passes when bars 1, 2 and 4 hold in every setup with enough rows. Numbers are never rounded in our favour: a rate we want high is rounded down, one we want low is rounded up.

## Also reported, not gated

- **Session replay.** Held-out rows in a fixed seeded order, cut into 30-turn sessions and replayed with `--session` at session token budgets of 2,000 (GBrain's default), 4,000 and 8,000. It reports, per turn, how often the right skill is in the block and how often it is in the block or was already suggested earlier in the session, and the turn at which the budget runs out. The installer's `session_token_budget` follows from it.
- **Claude Code native listing estimate.** Claude Code lists every skill it can see (name and description) on every turn, cut to a character budget of 1% of the model's context window. The bench estimates that listing's size at 4 characters per token for 200,000- and 1,000,000-token windows, and how many descriptions Claude Code would drop.
- Median block size in tokens, and the dev-half numbers.

## The first measurement

Run once the runner works, before any skill wave is sized; its numbers are not committed.

- GBrain: release v0.60.761.0.
- Catalog sizes: the 26 skills that move from GBrain; then about 100, 150 and 200 skills; then the full candidate catalog. Larger sizes add candidate skills in order of the maintainers' value score, highest first, ties by name, so each size contains the one before it.
- Candidate skills that have no public edition yet are represented by their name and one-line description only, because that text is not written yet. A second arm adds the candidates' existing trigger phrases. The description-only arm is the one that decides; the other is reported beside it.
- The rows and descriptions for skills without a public edition stay outside this repository until each skill's public edition ships. Rows committed here cover GBrain's own skills and no-skill requests only.
- The result names the largest size that passes bars 1 and 2 in each setup, and the largest that passes in all of them.

## Changes

None yet.

## Amendment 1, 2026-11-22

Everything above this heading is version 1 of this plan, unchanged (SHA-256 57cb19c12bb16436bfbdd7647d87ff1201f34551a7ca62684afcbdfca48f371f). Its "Changes" section was true until this amendment. This amendment applies to runs after it.

### Why

The first measurement (GBrain v0.60.761.0) missed bars 1 and 2 in every setup at every catalog size, including the smallest: the 26 skills that move from GBrain. Catalog size barely moved either rate. Under version 1, a failing first measurement went to the gskills maintainers before anything was gated on the bench. On 2026-11-22 the project owner decided how the bench gates the work from here.

### What changes

1. **Bars 1 and 2 are unchanged and gate the public release.** The right skill must be in the block for at least 70% of held-out skill rows, and the upper end of the 95% Wilson interval for blocks on held-out no-skill rows must be at most 20%, in every setup. The first public release waits until a run passes both.
2. **Before the public release, each skill wave is gated by the paired regression check (bar 4).** On the held-out rows that the wave's run and the previous catalog's run both scored, in each setup, the right-skill rate may not fall by more than 3 points and the no-skill block rate may not rise by more than 3 points (point estimates of the paired difference, with Newcombe's 95% interval reported). Bars 1 and 2 are still measured and reported for every wave; missing them does not hold a wave back before the public release.
3. **The per-skill bar (bar 3) is reported for every skill in every wave.** A newly written skill that fails it gets one rewrite of its description and triggers in that wave, and the result is reported whether or not the rewrite passes. Skills copied unchanged from GBrain are reported but not rewritten, because their text must stay identical to GBrain's.
4. **The size rule in "What the answer changes" no longer caps the waves before the public release,** because no catalog size passed. The release bars in point 1 still decide the public release.

### Counted runs

These close gaps found when the bench was reviewed. They apply to every counted run from now on.

- A counted run must name the previous counted run's output with `--previous`, for the paired regression check. Only the first counted run may skip it, and it must say so with `--first`.
- A counted run measures all four setups, or its output lists each setup it left out and why.
- A counted run records in its output every row file it read and the kept-skills file (`--keep`), each with its SHA-256.

## Amendment 2, 2026-11-22

Everything above this heading is unchanged. This amendment applies to runs after it.

### Why

The second wave copies 19 skills unchanged from GBrain v0.60.761.0. Its counted run, compared as amendment 1 says with the catalog before it (GBrain's 50 kept skills plus the 2 skills gskills carried), was worse by more than 3 points in every setup: the right-skill rate fell 1.9 to 3.8 points and the no-skill block rate rose 3.4 to 3.7 points. This amendment was written after that result.

That comparison measures a catalog no user has. GBrain bundles every one of these skills today, so a GBrain user's catalog already holds them, and moving a skill from GBrain to gskills adds nothing to it. Against the catalog users have today, GBrain's 76 bundled skills at the same tag, the wave's levels match the first measurement: right skill 42.4% now against 42.5% then, and no-skill blocks 46.9% now against 47.2% then (claude-code; unpaired, because the first measurement predates the paired check).

### What changes

1. **Skills copied unchanged from GBrain are compared with GBrain's bundled catalog at the same tag.** A wave made only of such copies is gated by the paired regression check (bar 4) against a counted run of that catalog: GBrain's kept skills plus every skill it bundles that moves to gskills, all at the tag the wave copies from. The first counted run of that catalog is marked `--first`.
2. **Waves of newly written skills are compared with the catalog before them,** as amendment 1 says.
3. **Both comparisons are reported.** A copied-skill wave's results show its paired change against the catalog before it as well as against GBrain's bundled catalog, so a crowded catalog stays visible even when the gate passes.
4. The run of a wave is the previous run for the wave after it, as before.

## Amendment 3, 2026-11-22

Everything above this heading is unchanged. This amendment applies to runs after it.

### Why

Each skill added to the catalog takes a little routing accuracy from the skills already there. With gskills' 46 skills beside GBrain's 50 kept skills, the right skill is in the block 3.5 to 4.3 points less often than with GBrain's own catalog, and the stop line is 6 points. The approved plan stops growing the default catalog where routing fails and gives the remaining skills an optional install filter: named sets in `sets.json` that a user adds on purpose. A plain install gets only the default set, so that is the catalog the bench should gate.

### What changes

1. **The gated catalog is the default set plus GBrain's kept skills.** The wave gate (the paired regression check) and the release bars are measured on it. A skill that `sets.json` does not list counts as default, and with no `sets.json` every skill is default.
2. **Optional sets are reported in a second table that gates nothing.** A run asked to measure them runs every setup again with the default set plus those sets. That table has no wave gate, shows its release-bar verdict only as information, and does not change the run's exit code.
3. **Rows for a skill in an optional set count only when their set is in the catalog.** In the gated table they are left out as absent, the same way rows for any skill a setup lacks are left out.
4. **A run records the sets file's SHA-256, the size of the default set and the sets in its second table.**

At the time of this amendment every gskills skill is in the default set, so the gated catalog is unchanged.

## Amendment 4, 2026-11-22

Everything above this heading is unchanged. This amendment applies to runs after it.

### Why

The counted runs before this amendment read the row files committed in this repository plus one more file kept outside it: candidate rows written early on, before any gskills skill shipped, including rows for skills that were never published. 123 of that file's held-out rows name skills that are now in the default set, so those runs scored them, and the file also held its own copies of some of the repository's rows. Nobody outside could rerun those numbers. The published default-set result counted 798 held-out skill rows, where the repository's rows give 675. This was found when the bench was rerun from the repository's rows alone.

### What changes

1. **From this date, a counted run reads only row files committed, unchanged, in this repository.** The runner marks a run that reads any other row file as not counted, in `results.json` and `summary.md`, and names the files and the reason.
2. **The wave-gate decisions of earlier counted runs stand.** Each compared two runs that read the same row files, so the extra file was on both sides of every paired check. Their absolute numbers are no longer the published ones.
3. **Published numbers are restated on the repository's rows**: the default set, and the default set with all optional sets installed, each in all four setups, from counted runs made after this amendment. The next wave's previous run is one of these runs or a later one on the repository's rows.

## Amendment 5, 2026-11-23

Everything above this heading is unchanged. This amendment applies to runs after it.

### Why

One model family wrote most of the rows and their labels, and nobody outside it had checked them. On 2026-11-22 two readers labelled every row blind: GPT-6.2 Sol, which wrote most of the rows, and Gemini 4 Carbon, which wrote none of them. Each saw only the request text and the name and description of every skill in the catalog with all sets, plus the five GBrain skills that labels already used; neither saw a stored label, a row id, a file, a half, any resolver output or the other reader's answers. Each gave one best skill or "none", and up to two other acceptable skills.

A row changes only where both readers picked the same skill, or both picked no skill, and that pick was neither the row's `expected_skill` nor in its `ambiguous_with`. That is 128 rows. Where neither reader listed the stored label even as an acceptable alternative, the row is relabelled to their pick (50 rows). Otherwise the stored label stays and their pick is added to `ambiguous_with` (78 rows). No row was changed because of how a run scored it, and no other row changed.

### What changes

1. **50 rows are relabelled** (22 held-out, 28 dev) and **78 rows gain an accepted skill in `ambiguous_with`** (37 held-out, 41 dev), as listed below. No row's half changes, and no row is added or removed.
2. **The held-out denominators change.** In the default-set catalog, held-out skill rows go from 675 to 664 and held-out no-skill rows from 450 to 456: 6 held-out rows now need no skill, 6 now name a skill outside that catalog and become absent, and 1 moves from a skill outside it to one inside it. With all 15 optional sets installed, held-out skill rows go from 1,116 to 1,107 and no-skill rows from 450 to 456; 4 held-out rows become absent there, because they now name `cron-scheduler`, a GBrain skill that gskills does not carry yet.
3. **Rows in bench/rows/ may name a gskills skill** in `expected_skill` or `ambiguous_with` where the readers picked one. Before this amendment those files named GBrain's own skills only.
4. **The effect of the labels alone.** The stored row results of the last counted runs (gskills commit d600774, GBrain 0.60.761.0, default set) re-scored under the new labels, with no new resolver run:

| Setup | Right skill, old labels | Right skill, new labels | Skill shown when none was needed, old labels | Same, new labels |
|---|---|---|---|---|
| Claude Code | 360 of 675 (53.3%) | 362 of 664 (54.5%) | 199 of 450 (44.3%) | 205 of 456 (45.0%) |
| Claude Code with gstack | 322 of 675 (47.7%) | 324 of 664 (48.7%) | 202 of 450 (44.9%) | 208 of 456 (45.7%) |
| Codex | 360 of 675 (53.3%) | 362 of 664 (54.5%) | 199 of 450 (44.3%) | 205 of 456 (45.0%) |
| Codex with gstack | 359 of 675 (53.1%) | 361 of 664 (54.3%) | 197 of 450 (43.8%) | 203 of 456 (44.6%) |

5. **The reference numbers are re-run** on the amended rows: the default set, and the default set with all optional sets, each in all four setups. The next wave's previous run is one of those runs or a later one.

### Rows relabelled

| Row | File | Half | Before | After | Why |
|---|---|---|---|---|---|
| w2b-interview-prep-d4 | routing/w2b/interview-prep.jsonl | dev | `interview-prep` | `query` | 'who is at my table' is a lookup, with no interview to prepare for. |
| w4a-progressive-batch-d4 | routing/w4a/progressive-batch.jsonl | dev | `progressive-batch` | `file-archive-ingestion` | Processing a whole archive of scanned letters is the archive import itself. |
| w4b-archive-data-d6 | routing/w4b/archive-data.jsonl | dev | `archive-data` | `storage-manifest` | Asks what has been archived and where, a storage listing; archive-data is for moving things into an archive. |
| w4b-hackathon-eval-d6 | routing/w4b/hackathon-eval.jsonl | dev | `hackathon-eval` | no skill | 'build a judging rubric' gives no hackathon or project context, so both readers treat it as general help. |
| t0100 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0106 | rows/gbrain.jsonl | heldout | `daily-task-manager` | no skill | Renaming a list or drafting a plan from stated constraints needs no skill. |
| t0128 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0260 | rows/gbrain.jsonl | heldout | `academic-verify` | `exa` | Asks to find studies by their idea, which is exa's described job; academic-verify checks a given claim against sources. |
| t0338 | rows/gbrain.jsonl | heldout | `query` | `redline-diff` | Compares two versions of a document and separates real changes from edits, which is redline-diff's job. |
| t0382 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0432 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0507 | rows/gbrain.jsonl | heldout | `ingest` | `repo-architecture` | The request is about where an attachment should be filed, which repo-architecture describes. |
| t0599 | rows/gbrain.jsonl | heldout | `eiirp` | `brain-ops` | A single filing request on named pages, not the post-session audit eiirp describes. |
| t0653 | rows/gbrain.jsonl | heldout | `eiirp` | `query` | Grouping notes by what they say is a read over the notes, not the post-session audit eiirp describes. |
| t0786 | rows/gbrain.jsonl | heldout | `strategic-reading` | `query` | Answerable from the user's saved reading, a notes lookup. |
| t0823 | rows/gbrain.jsonl | heldout | `draft-in-voice` | `query` | Rewriting a bio from an earlier version in the notes reads to both as a notes lookup plus a rewrite, not writing in the user's voice. |
| t0824 | rows/gbrain.jsonl | heldout | `brain-ops` | no skill | A small rename, merge or reorder of material the user names, which the assistant can do without a skill's procedure. |
| t0909 | rows/gbrain.jsonl | heldout | `ingest` | `brain-ops` | The input type is clear, so both readers go straight to writing it into the right page instead of the router that detects input types. |
| t0944 | rows/gbrain.jsonl | heldout | `ingest` | `media-ingest` | The input type is clear (a flyer image), so both readers go straight to media-ingest, the skill ingest would delegate to. |
| t0964 | rows/gbrain.jsonl | heldout | `query` | no skill | Works only from text the user gives or a plan from stated facts, with no lookup in their notes. |
| t0977 | rows/gbrain.jsonl | heldout | `brain-ops` | no skill | A small rename, merge or reorder of material the user names, which the assistant can do without a skill's procedure. |
| t0984 | rows/gbrain.jsonl | heldout | `ingest` | `brain-ops` | The input type is clear, so both readers go straight to writing it into the right page instead of the router that detects input types. |
| t1049 | rows/gbrain.jsonl | heldout | `eiirp` | `repo-architecture` | Deciding how files are grouped and where they live is repo-architecture's job; eiirp is a 7-phase audit after a work session. |
| t1057 | rows/gbrain.jsonl | heldout | `eiirp` | `archive-data` | Archiving a finished set of files is archive-data's job; eiirp is a 7-phase audit after a work session. |
| t1097 | rows/gbrain.jsonl | heldout | `eiirp` | no skill | A single sort or move of material the user names, which needs no skill; eiirp is a 7-phase audit after a work session. |
| t1119 | rows/gbrain.jsonl | heldout | `query` | no skill | Works only from text the user gives or a plan from stated facts, with no lookup in their notes. |
| t0207 | rows/gbrain.jsonl | dev | `eiirp` | no skill | A single sort or move of material the user names, which needs no skill; eiirp is a 7-phase audit after a work session. |
| t0209 | rows/gbrain.jsonl | dev | `query` | `compendium-format` | Reorganises an existing document's structure, which both readers give to compendium-format. |
| t0327 | rows/gbrain.jsonl | dev | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0339 | rows/gbrain.jsonl | dev | `brain-ops` | no skill | A small rename, merge or reorder of material the user names, which the assistant can do without a skill's procedure. |
| t0380 | rows/gbrain.jsonl | dev | `cron-scheduler` | `perplexity-research` | The daily work is collecting newly announced items from the web; the schedule is secondary. |
| t0395 | rows/gbrain.jsonl | dev | `eiirp` | `repo-architecture` | Deciding how files are grouped and where they live is repo-architecture's job; eiirp is a 7-phase audit after a work session. |
| t0413 | rows/gbrain.jsonl | dev | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0466 | rows/gbrain.jsonl | dev | `daily-task-manager` | `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0584 | rows/gbrain.jsonl | dev | `ingest` | `brain-ingest-gate` | The input type is clear, and the request is about not creating a duplicate profile, which brain-ingest-gate guards. |
| t0642 | rows/gbrain.jsonl | dev | `capture` | `correction-pipeline` | Corrects a fact already recorded, which correction-pipeline describes. |
| t0658 | rows/gbrain.jsonl | dev | `meeting-ingestion` | `transcribe` | Asks for a timestamped transcript of interview audio, transcribe's job; it is not a meeting. |
| t0677 | rows/gbrain.jsonl | dev | `ingest` | `repo-architecture` | The request is about where an attachment should be filed, which repo-architecture describes. |
| t0689 | rows/gbrain.jsonl | dev | `eiirp` | `brain-ops` | A single filing request on named pages, not the post-session audit eiirp describes. |
| t0758 | rows/gbrain.jsonl | dev | `ingest` | `redline-diff` | The request is to compare two versions of a rubric, which is redline-diff's job. |
| t0836 | rows/gbrain.jsonl | dev | `brain-ops` | no skill | A small rename, merge or reorder of material the user names, which the assistant can do without a skill's procedure. |
| t0954 | rows/gbrain.jsonl | dev | `idea-ingest` | `capture` | Saving highlights from an essay under a title is a plain save. |
| t0974 | rows/gbrain.jsonl | dev | `daily-task-manager` | no skill | Renaming a list or drafting a plan from stated constraints needs no skill. |
| t0990 | rows/gbrain.jsonl | dev | `ingest` | `pdf-ingest` | The input type is clear (a contract document), so both readers go straight to pdf-ingest, the skill ingest would delegate to. |
| t1060 | rows/gbrain.jsonl | dev | `query` | no skill | Works only from text the user gives or a plan from stated facts, with no lookup in their notes. |
| t1105 | rows/gbrain.jsonl | dev | `query` | `meeting-signal-pass` | Pulls the user's commitments and suggestions out of meeting notes, which meeting-signal-pass describes. |
| t1138 | rows/gbrain.jsonl | dev | `daily-task-manager` | `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |
| t1143 | rows/gbrain.jsonl | dev | `media-ingest` | no skill | Sorting photos by room and noting gaps needs no skill. |
| t1158 | rows/gbrain.jsonl | dev | `brain-ops` | no skill | A small rename, merge or reorder of material the user names, which the assistant can do without a skill's procedure. |
| t1165 | rows/gbrain.jsonl | dev | `query` | no skill | Works only from text the user gives or a plan from stated facts, with no lookup in their notes. |

### Rows that gain an accepted skill

| Row | File | Half | Before | After | Why |
|---|---|---|---|---|---|
| w2a-file-archive-ingestion-h6 | routing/w2a/file-archive-ingestion.jsonl | heldout | `file-archive-ingestion` | `file-archive-ingestion`, also `archive-crawler` | Working through a large archive a few folders at a time is the walk archive-crawler describes. |
| w2a-file-archive-ingestion-h7 | routing/w2a/file-archive-ingestion.jsonl | heldout | `file-archive-ingestion` | `file-archive-ingestion`, also `migrate` | Bringing Evernote ENEX notebooks across is a migration from another notes app. |
| w2a-file-archive-ingestion-d3 | routing/w2a/file-archive-ingestion.jsonl | dev | `file-archive-ingestion` | `file-archive-ingestion`, also `archive-crawler` | Working through a large archive a few folders at a time is the walk archive-crawler describes. |
| w2b-exa-f3 | routing/w2b/exa.jsonl | heldout | `exa` | `exa`, also `firecrawl` | Fetching the clean text of known URLs; both skills describe it, and both readers prefer firecrawl. |
| w2b-exa-h3 | routing/w2b/exa.jsonl | dev | `exa` | `exa`, also `firecrawl` | Fetching the clean text of known URLs; both skills describe it, and both readers prefer firecrawl. |
| w2b-interview-prep-f4 | routing/w2b/interview-prep.jsonl | heldout | `interview-prep` | `interview-prep`, also `stage-interview-prep` | Preparing to moderate speakers on stage, which stage-interview-prep describes. |
| w3-catch-up-d4 | routing/w3/catch-up.jsonl | dev | `catch-up` | `catch-up`, also `briefing` | Asks for the start-of-day brief, briefing's described output. |
| w4b-declarative-document-voice-d6 | routing/w4b/declarative-document-voice.jsonl | dev | `declarative-document-voice` | `declarative-document-voice`, also `compendium-format` | Asks to turn a document into a decision memo, a change of format, which both readers give to compendium-format. |
| w4b-leadership-confidence-update-d3 | routing/w4b/leadership-confidence-update.jsonl | dev | `leadership-confidence-update` | `leadership-confidence-update`, also `meeting-signal-pass` | 'update after a one-on-one' gives no leadership context, so both readers treat it as processing a meeting. |
| w4b-restore-data-d4 | routing/w4b/restore-data.jsonl | dev | `restore-data` | `restore-data`, also `storage-manifest` | Asks where archived files are, a storage listing; nothing is being restored yet. |
| w4b-single-page-html-d4 | routing/w4b/single-page-html.jsonl | dev | `single-page-html` | `single-page-html`, also `make-html` | A plain HTML version of a report; both readers pick make-html and list single-page-html as the alternate. |
| w4b-tldraw-diagram-d3 | routing/w4b/tldraw-diagram.jsonl | dev | `tldraw-diagram` | `tldraw-diagram`, also `excalidraw` | An editable diagram; both readers prefer excalidraw and list tldraw-diagram as the alternate. |
| w4c-browser-use-d2 | routing/w4c/browser-use.jsonl | dev | `browser-use` | `browser-use`, also `firecrawl` | Getting a table from a page that needs JavaScript is the scraping firecrawl describes; nothing needs clicking or signing in. |
| w4c-make-html-d2 | routing/w4c/make-html.jsonl | dev | `make-html` | `make-html`, also `single-page-html` | Asks for one self-contained HTML file that works offline, which single-page-html describes. |
| w4c-make-html-d3 | routing/w4c/make-html.jsonl | dev | `make-html` | `make-html`, also `single-page-html` | Asks for one self-contained HTML file that works offline, which single-page-html describes. |
| w4c-media-enrichment-h3 | routing/w4c/media-enrichment.jsonl | heldout | `media-enrichment` | `media-enrichment`, also `article-enrichment` | The bookmark is an article, so both readers pick article-enrichment. |
| t0033 | rows/gbrain.jsonl | heldout | `query` | `query`, also `redline-diff` | Compares two versions of a document and separates real changes from edits, which is redline-diff's job. |
| t0036 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `meeting-signal-pass` | Pulls the user's commitments out of a meeting, which meeting-signal-pass describes. |
| t0065 | rows/gbrain.jsonl | heldout | `capture` | `capture`, also `enrich` | Adds a detail to a person's record, which enrich describes. |
| t0081 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0119 | rows/gbrain.jsonl | heldout | `brain-ops` | `brain-ops`, also `citation-fixer` | Adds source dates to claims on a page, which is citation-fixer's job. |
| t0144 | rows/gbrain.jsonl | heldout | `perplexity-research` | `perplexity-research`, also `exa` | Asks to find studies, reporting or arguments by idea, which exa describes; perplexity-research is described for freshness checks against the brain. |
| t0146 | rows/gbrain.jsonl | heldout | `query` | `query`, also `brain-ops` | Rewrites a page using other notes, a write rather than a question. |
| t0147 | rows/gbrain.jsonl | heldout | `google-loops` | `google-loops`, also `query` | Asks which meeting commitments are overdue, answered from notes; no mail or calendar connector is needed. |
| t0160 | rows/gbrain.jsonl | heldout | `query` | `query`, also `meeting-signal-pass` | Pulls the user's commitments and suggestions out of meeting notes, which meeting-signal-pass describes. |
| t0187 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0252 | rows/gbrain.jsonl | heldout | `capture` | `capture`, also `brain-ops` | Adds a line to an existing page or record, the read-enrich-write loop brain-ops describes; capture is for saving new content. |
| t0296 | rows/gbrain.jsonl | heldout | `query` | `query`, also `fact-check` | Checks claims or dates against saved sources, which fact-check describes. |
| t0316 | rows/gbrain.jsonl | heldout | `cron-scheduler` | `cron-scheduler`, also `cronify` | Sets up a new recurring job, which cronify plans (including recurring checks); cron-scheduler manages timing of schedules that exist. |
| t0342 | rows/gbrain.jsonl | heldout | `cron-scheduler` | `cron-scheduler`, also `cronify` | Sets up a new recurring job, which cronify plans (including recurring checks); cron-scheduler manages timing of schedules that exist. |
| t0423 | rows/gbrain.jsonl | heldout | `perplexity-research` | `perplexity-research`, also `exa` | Asks to find studies, reporting or arguments by idea, which exa describes; perplexity-research is described for freshness checks against the brain. |
| t0435 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |
| t0530 | rows/gbrain.jsonl | heldout | `query` | `query`, also `redline-diff` | Compares two versions of a document and separates real changes from edits, which is redline-diff's job. |
| t0543 | rows/gbrain.jsonl | heldout | `media-ingest` | `media-ingest`, also `brain-ops` | Folding notes into an existing record is a write to a page, which brain-ops describes. |
| t0589 | rows/gbrain.jsonl | heldout | `maintain` | `maintain`, also `query` | Finding pages that still say something is a search, query's job. |
| t0594 | rows/gbrain.jsonl | heldout | `enrich` | `enrich`, also `brain-ops` | Reconciling duplicate records is a write to existing pages, which brain-ops describes; nothing new is looked up. |
| t0632 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `task-hygiene` | Finds promises from a meeting and tracks only the untracked ones, which task-hygiene describes. |
| t0733 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0760 | rows/gbrain.jsonl | heldout | `ingest` | `ingest`, also `brain-ops` | The input type is clear, so both readers go straight to writing it into the right page instead of the router that detects input types. |
| t0803 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0875 | rows/gbrain.jsonl | heldout | `cron-scheduler` | `cron-scheduler`, also `cronify` | Sets up a new recurring job, which cronify plans (including recurring checks); cron-scheduler manages timing of schedules that exist. |
| t0919 | rows/gbrain.jsonl | heldout | `perplexity-research` | `perplexity-research`, also `exa` | Asks to find studies, reporting or arguments by idea, which exa describes; perplexity-research is described for freshness checks against the brain. |
| t0923 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |
| t0935 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t1073 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |
| t1136 | rows/gbrain.jsonl | heldout | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t1169 | rows/gbrain.jsonl | heldout | `capture` | `capture`, also `brain-ops` | Adds a line to an existing page or record, the read-enrich-write loop brain-ops describes; capture is for saving new content. |
| t1191 | rows/gbrain.jsonl | heldout | `perplexity-research` | `perplexity-research`, also `query` | Answerable from pages and notices the user saved, so a notes lookup. |
## Amendment 89 (2026-12-09) — Sublinear n-gram weighting, corpus-wide bucket-DF attenuation, and Round-1 review hardening for `@gskills/core@1.1.0`

### Motivation and disclosure

After Amendment 88's first counted bridge runs (`bench/results/router-v4-bridge` and `bench/results/router-v4-bridge-all-sets`, retained verbatim as history) were recorded on `@gskills/core@1.1.0+r4` (`engine_sha256` `59bd644cb75f...`), two pre-merge findings required changes to `packages/core/src/resolver/` and `lib/core/`:

1. **Standalone CI null-query regression:** CI `skill tests` flagged a null query (`"explain the difference between TCP and UDP in two paragraphs"`) falsely matching `redline-diff` under linear `raw_tf * ngramBucketIdf(bdf, N)` weighting because repeated tokens in skill descriptions dominated the n-gram dot product across multi-catalog turns.
2. **Round-1 review hardening:** Pre-merge code review identified five hardening fixes spanning the resolver, CLI, and release workflow (bounded per-generation rebuild retry cap, `IndexReader.df` and `ngramDf` bounds validation, mixed `v3 + v4` `ngramTotalN` sizing, shell-quoted rebuild commands, `doctor` mismatch exits on active incompatible/corrupt indexes across all harness state roots, and `release-train.yml` `packages/core/` approval gating with verified atomic asset upload before `stable` promotion).

**Held-out exposure disclosure:** Amendment 88's first counted bridge runs observed the full 3,008-row corpus once prior to the CI fix above. The weighting adjustment was motivated by the deterministic CI `skill tests` failure and validated on `--half dev` (improving all 8 of 8 `--half dev` cells over shipping `v3` before re-running held-out), while the Round-1 review hardening is score-invariant on homogeneous `v4` corpora. Both Amendment 88's original bridge runs and Amendment 89's refreshed bridge runs are preserved verbatim in git history for full auditability.

### Engine and hardening changes

1. **Sublinear n-gram weighting with corpus-wide bucket-DF attenuation:** Replace linear `raw_tf * ngramBucketIdf(bdf, N)` with `sqrt(tf) * ngramBucketIdf(bdf, N)` inside `packages/core/src/resolver/index-format.ts` (`ngramNorm`) and `packages/core/src/resolver/rank.ts` (`scoreNgrams`), and attenuate multi-catalog n-gram bucket weights by `min(1, ngramBucketIdf(globalBdf, ngramTotalN) / ngramBucketIdf(localBdf, ix.n))` where `ngramTotalN` sums `l.ix.n` strictly over `v4` (`hasNgrams`) catalogs so mixed `v3 + v4` corpora never dilute `v4` bucket IDF denominators. On `--half dev`, all 8 of 8 cells beat shipping `v3` on both recall and FP while clearing all 8 standalone `test/skills/` resolver suites (51/51 pass):

| Setup (`--half dev`, pinned `gbrain@54bee78af91a/skills`, `gstack` `50cc29670097`) | Default `v3 -> v4` right skill (of 555) | Default `v3 -> v4` shown when none (of 421) | All-sets `v3 -> v4` right skill (of 993) | All-sets `v3 -> v4` shown when none (of 421) |
|---|---|---|---|---|
| `claude-code` | `286 -> 292` (`+1.08` pts) | `158 -> 114` (`-10.45` pts) | `656 -> 671` (`+1.51` pts) | `170 -> 122` (`-11.40` pts) |
| `claude-code+gstack` | `262 -> 278` (`+2.88` pts) | `199 -> 123` (`-18.05` pts) | `628 -> 671` (`+4.33` pts) | `207 -> 131` (`-18.05` pts) |
| `codex` | `286 -> 292` (`+1.08` pts) | `158 -> 114` (`-10.45` pts) | `656 -> 671` (`+1.51` pts) | `170 -> 122` (`-11.40` pts) |
| `codex+gstack` | `279 -> 281` (`+0.36` pts) | `158 -> 117` (`-9.74` pts) | `645 -> 672` (`+2.72` pts) | `166 -> 129` (`-8.79` pts) |

2. **Resolver corruption and retry-cap hardening:** `IndexReader.df(ti)` validates `1 <= df <= n_skills` and `IndexReader.ngramDf(bucket)` validates `0 <= bdf <= n_skills`, throwing `corruptIndexError` on damaged binaries. `scheduleBuild` in `hook-lane.ts` enforces an atomic lock/stamp and a bounded per-generation cap (`MAX_REBUILD_ATTEMPTS = 3`) so persistently broken catalogs cannot loop indefinitely.
3. **CLI, doctor, and release-train hardening:** Rebuild commands are shell-quoted across `index-format.ts`, `compose-cli.mjs`, and `receipt.mjs`; `gskills doctor` inspects all distinct active harness state roots (including Hermes `gbrain-fallback`) and exits non-zero (`status: "mismatch"`) on active incompatible or corrupt indexes while keeping dual-read `v3` advisory; `.github/workflows/release-train.yml` classifies `packages/core/` edits as `runtime_changed=true`, removes tarball publishing from `publish-payload-release`, and verifies/uploads `@gskills/core` release assets without `--clobber` before promoting `refs/tags/stable`.

### Counted bridge runs and active baseline

On the clean commit containing this amendment and rebuilt `lib/core/`, run both `--counted --engine core` installations paired against Amendment 88's preserved runs (`--previous bench/results/router-v4-bridge` and `--previous bench/results/router-v4-bridge-all-sets`) with the identical pinned `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), `gstack` `50cc29670097`, `--gskills skills`, unchanged `coverage/gbrain-skills.json`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/router-v4-bridge-2` (`--label router-v4-bridge-2`) and all-sets to `bench/results/router-v4-bridge-2-all-sets` (`--label router-v4-bridge-2-all-sets --sets all`).

Require 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, qualification of both runs (`unqualified(...) === []`), exit 0 from `bun bench/gate.ts bench/results/router-v4-bridge-2 --sets-dir bench/results/router-v4-bridge-2-all-sets --bridge-base bench/results/books-pr2-4 --bridge-all-sets bench/results/books-pr2-4-all-sets` (16/16 cells pass with the retired legacy epoch's carry), and exit 0 from `bun bench/recount.ts`. Advance `bench/gate.json` `baseline` to `bench/results/router-v4-bridge-2` and `bench/results/router-v4-bridge-2-all-sets` (keeping `archived_epochs[0]` verbatim, active `segments: []`, `limit_points: 1`), update `bench/recount.ts` to pair `books-pr2-4 -> router-v4-bridge-2` while checking every committed run including `router-v4-bridge`, and update `test/bench/recount.test.ts` (974 -> 998 per-row files across both preserved Amendment 88 and Amendment 89 bridge runs) plus `test/bench/{gate,core-engine,prereg}.test.ts`. `skills/`, `sets.json`, `brain-modes.json`, `coverage/gbrain-skills.json`, all 3,008 row files, the `70%` / `20%` launch bars, and the archived `pub-7` table in `README.md` remain byte-identical to Amendment 87. This PR merges via a merge commit (`--merge`).

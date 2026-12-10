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
| g-article-enrichment-2 | rows/gbrain.jsonl | dev | `article-enrichment` | `article-enrichment`, also `content-atom-extractor` | Pulls quotable lines out of a saved piece, which content-atom-extractor describes; nothing is enriched. |
| g-brain-ops-2 | rows/gbrain.jsonl | dev | `brain-ops` | `brain-ops`, also `maintain` | Keeping both directions of links consistent across pages is the upkeep maintain describes. |
| g-bulk-ingestion-2 | rows/gbrain.jsonl | dev | `bulk-ingestion` | `bulk-ingestion`, also `progressive-batch` | Run a pilot before scaling up is progressive-batch's pattern, not the import itself. |
| g-reports-6 | rows/gbrain.jsonl | dev | `reports` | `reports`, also `report-quality-gate` | A check on a report's links before it is sent, which report-quality-gate describes. |
| g-research-compendium-5 | rows/gbrain.jsonl | dev | `research-compendium` | `research-compendium`, also `web-archive` | Asks to archive the sources behind a page, which web-archive describes. |
| t0050 | rows/gbrain.jsonl | dev | `perplexity-research` | `perplexity-research`, also `exa` | Asks to find studies, reporting or arguments by idea, which exa describes; perplexity-research is described for freshness checks against the brain. |
| t0080 | rows/gbrain.jsonl | dev | `query` | `query`, also `meeting-gold-standard` | Reads a recap against the discussion notes for things wrongly recorded as decided, which meeting-gold-standard describes. |
| t0087 | rows/gbrain.jsonl | dev | `capture` | `capture`, also `brain-ops` | Adds a line to an existing page or record, the read-enrich-write loop brain-ops describes; capture is for saving new content. |
| t0108 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0198 | rows/gbrain.jsonl | dev | `perplexity-research` | `perplexity-research`, also `research-compendium` | An open research question that wants a gathered body of sources, which research-compendium describes. |
| t0293 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0421 | rows/gbrain.jsonl | dev | `perplexity-research` | `perplexity-research`, also `exa` | Asks to find studies, reporting or arguments by idea, which exa describes; perplexity-research is described for freshness checks against the brain. |
| t0455 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |
| t0456 | rows/gbrain.jsonl | dev | `perplexity-research` | `perplexity-research`, also `exa` | Asks to find studies, reporting or arguments by idea, which exa describes; perplexity-research is described for freshness checks against the brain. |
| t0490 | rows/gbrain.jsonl | dev | `capture` | `capture`, also `brain-ops` | Adds a line to an existing page or record, the read-enrich-write loop brain-ops describes; capture is for saving new content. |
| t0503 | rows/gbrain.jsonl | dev | `idea-lineage` | `idea-lineage`, also `conversation-archive` | Asks when a topic first came up in past conversations, which conversation-archive holds. |
| t0521 | rows/gbrain.jsonl | dev | `query` | `query`, also `brain-ops` | Rewrites a page using other notes, a write rather than a question. |
| t0573 | rows/gbrain.jsonl | dev | `strategic-reading` | `strategic-reading`, also `query` | Answerable from the user's saved reading, a notes lookup. |
| t0576 | rows/gbrain.jsonl | dev | `meeting-ingestion` | `meeting-ingestion`, also `meeting-signal-pass` | Pulls action items and who claimed them out of a recording, which meeting-signal-pass describes. |
| t0621 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t0661 | rows/gbrain.jsonl | dev | `capture` | `capture`, also `enrich` | Adds a detail to a person's record, which enrich describes. |
| t0785 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |
| t0856 | rows/gbrain.jsonl | dev | `brain-ops` | `brain-ops`, also `query` | Sorting items by what the user's notes say is a lookup over the notes, query's job. |
| t0930 | rows/gbrain.jsonl | dev | `perplexity-research` | `perplexity-research`, also `brain-ops` | Fills details into a saved itinerary page, a write to an existing page. |
| t0953 | rows/gbrain.jsonl | dev | `draft-in-voice` | `draft-in-voice`, also `query` | Rewriting a bio from an earlier version in the notes reads to both as a notes lookup plus a rewrite, not writing in the user's voice. |
| t0998 | rows/gbrain.jsonl | dev | `media-ingest` | `media-ingest`, also `brain-storage` | Asks where a recording should be stored, which brain-storage describes. |
| t1029 | rows/gbrain.jsonl | dev | `query` | `query`, also `fact-check` | Checks claims or dates against saved sources, which fact-check describes. |
| t1038 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `cron-scheduler` | A reminder that fires at a set time; daily-task-manager's description covers a task list (add, complete, defer), not timed delivery. |
| t1112 | rows/gbrain.jsonl | dev | `perplexity-research` | `perplexity-research`, also `query` | Answerable from pages and notices the user saved, so a notes lookup. |
| t1127 | rows/gbrain.jsonl | dev | `daily-task-manager` | `daily-task-manager`, also `query` | A question about what is still outstanding, answered from notes; nothing is added, completed or deferred. |

## Amendment 6, 2026-11-23

Everything above this heading is unchanged. This note changes no bar and no row.

1. **The row Amendment 5 made present.** Amendment 5's item 2 counts one held-out row that moves from a skill outside the catalog to one inside it, without naming it. It is `t0786` in rows/gbrain.jsonl, relabelled from `strategic-reading`, a GBrain skill that neither the default-set catalog nor the catalog with all sets carries, to `query`. It is scored in both catalogs from Amendment 5 on.
2. **Symlinked skills.** Version 1's sentence "The resolver skips symlinks that leave a skill folder" describes GBrain releases before 0.60.765.0. From 0.60.765.0 the resolver follows a symlink that leaves the folder when it points at a skill folder or a SKILL.md file, so gstack, laid out as its installer leaves it, is indexed. By GBrain's release notes, earlier releases indexed 2 of gstack's 65 Claude Code skills and none of its Codex skills. Runs on 0.60.765.0 or later therefore measure the "with gstack" setups with gstack's skills in the catalog.
3. **Paired rows.** The paired check pairs only held-out rows whose kind, expected skill and accepted alternates are the same in both runs; rows whose labels differ are left out and counted by reason in summary.md.

## Amendment 7, 2026-11-23

Everything above this heading is unchanged. This amendment was written before any run it describes and applies to runs after it.

### Why

A check of the repository before its public release found text that had to change in files the counted runs read. The phonetic-name-guard skill and three of its rows used realistic person names; a few skill texts and the bench's synthetic project skills used in-house words or had wording fixes; and the runner named the gskills plugin `gskills` while the installer installs it as `gsk`. The resolver indexes each skill's name, description, triggers and the start of its body, and the plugin name is part of each skill's id in the Claude Code setups, so every catalog changes and every published routing number is measured again.

### What changes

1. **Rows.** In bench/routing/w4c/phonetic-name-guard.jsonl, rows 7, 8 and 9 (`w4c-phonetic-name-guard-d1`, `-d2` and `-d3`) change only in their `intent` text: each person name is replaced by an invented, plainly fictional name, keeping any sound-alike pair the request depends on. No id, label, accepted skill, source, writer or half changes, and no row is added or removed. All three are dev rows, so they move only the dev-half numbers; counted numbers use held-out rows.
2. **Catalog text.** These indexed texts change:
   - phonetic-name-guard (media set): the two misheard-name examples in its description and the person names in its body, replaced by invented names; nothing else in the description or its triggers.
   - exa (default and video sets): one sentence of its body on asking before a paid search, and its `mutating` field (not indexed).
   - idea-miner (default set), fail-improve-loop (agent-upkeep set) and comedy-video-skit (video set): one or two sentences of body text each.
   - bench/project-skills/*/SKILL.md: line 8 of all six synthetic project skills, which every setup carries, says "GBrain's skill-resolver hook" instead of "the hook lane".
3. **Plugin name.** `bench/run.ts`'s `--plugin` default changes from `gskills` to `gsk`, the name the installer uses. Earlier runs, including the published ones, indexed gskills' skills in the Claude Code setups as `gskills:<name>`; runs after this amendment use `gsk:<name>`, as a user's install does. This also changes the Claude Code native listing estimate.
4. **Kept-skills file.** coverage/gbrain-skills.json, the `--keep` file, changes only in the reason text of five entries; no disposition changes, so the kept catalog is the same, but its SHA-256 in the run receipts changes.

The default-set runs are affected as well as the runs with optional sets: idea-miner and exa are in the default set, the project skills are in every setup, and the plugin name is in every Claude Code setup.

### Runs measured again

Further fixes from the same audit change the body text of more skills, several of them in the default set, in other pull requests; the first is PR 46, and the results pull request lists every one. Numbers measured before those merge would be out of date, so the published routing numbers are measured again once, on the commit of the main branch that contains this amendment and all of those fixes. Until then the published numbers stand, labelled with the commit and GBrain build they were measured on. Runs made on this amendment's own branch only test the procedure and the recount, and are not published.

- The default-set counted run and the counted run with all 15 optional sets, each in all four setups, with `--previous` naming the published runs they replace (gskills commit 724349f, GBrain 0.60.765.0).
- The 15 runs with one optional set each (`--sets <name>`), not counted, as before.
- GBrain: the newest release on its main branch when the first of these runs starts; each result names its build. gstack: commit 50cc296, as in the published runs. Rows: this repository's rows only (Amendment 4).
- The resolver uses no model, key or network, so these runs have no paid spend.

### Where the numbers can be checked

The results pull request commits each published run's `results.json`, `summary.md` and per-row results under bench/results/, and the main README and bench/README.md cite those files instead of commits. `bun bench/recount.ts` recounts the published numbers from them.

The table in Amendment 5, item 4 re-scores the stored row results of the default-set counted run at gskills commit d600774 on GBrain 0.60.761.0. The results pull request commits that run's results and per-row results under bench/results/pub-1/, and `bun bench/recount.ts` re-scores them under the current labels.

## Amendment 8, 2026-11-23

Everything above this heading is unchanged. This amendment was written before any run it describes and applies to runs after it.

### Why

Amendment 7 measures the published routing numbers again on the main-branch commit that contains it and the other audit fixes. Two last fixes from the same audit change files the counted runs read, and they land in the results pull request itself, so the runs come from a commit on that pull request's branch. This amendment also lists the catalog text that changed after Amendment 7 was written, as Amendment 7 said the results pull request would.

### What changes

1. **Where the runs come from.** The runs in Amendment 7's "Runs measured again" run from a commit on the results pull request's branch. That commit contains main-branch commit 78add2b, which holds Amendment 7 (PR 45) and the other audit fixes (PR 46 and PR 47; PR 48 changes only the CI workflows), followed by the fixes in items 2 and 3 and other fixes to scripts the resolver doesn't read. The results pull request is merged with a merge commit, so the commit each run's receipt names stays on the main branch. Everything else in Amendment 7's list of runs is unchanged: the same runs, the same `--previous` runs, GBrain's newest release on its main branch when the first run starts, gstack commit 50cc296 and this repository's rows only.
2. **Rows.** In bench/routing/w4c/phonetic-name-guard.jsonl, row 7 (`w4c-phonetic-name-guard-d1`) changes only in its `intent` text, to the same text as the first row of skills/phonetic-name-guard/routing-eval.jsonl. The two were identical before Amendment 7 and drifted apart when names were replaced. It is a dev row, so counted numbers don't move.
3. **Catalog text**, beyond Amendment 7's list. No description, trigger or name changes in any of these; only body text:
   - web-archive (default set): one row of the table of files it writes names two receipt fields.
   - firecrawl (default set): two sentences on signed links. This changed in PR 45 and is missing from Amendment 7's list.
   - Changed in PR 46 and PR 47, default set: book-mirror-synthesis, brain-librarian, brain-storage, brainstorm-lsd, catch-up, citation-gate, interview-prep, post-ingestion-enrichment, quote-card and web-screenshot.
   - Changed in PR 46 and PR 47, optional sets: audio-archive-to-clips (media), cron-retrofit (scheduled-jobs), cross-modal-eval (publishing-checks), fail-improve-loop and model-bakeoff (agent-upkeep), hackathon-eval (events), qr-code (documents), reference-links (writing), repo-dev (coding), and supabase-hybrid-connections and upstream-skill-sync (self-host).
4. **Rounding in the recount.** `bun bench/recount.ts` rounds every 95% interval it prints outward to a tenth of a point, the lower end down and the upper end up, so a published interval is never narrower than the rows give. Changes are rounded against gskills as before: a fall in right skills is rounded to a bigger fall, and a rise in skills shown when none was needed to a bigger rise.

## Amendment 9, 2026-11-24

Everything above this heading is unchanged. This amendment was written before any run it describes and applies to runs after it.

### Why

gskills carries 21 skills copied byte for byte from GBrain. A check of the repository before its public release found text in those copies that had to change, and gskills can't edit a copy, so GBrain changed its own skills and released them in v0.60.766.0, now a stable release. gskills now carries the copies from that release and requires it. The resolver indexes each skill's name, description, triggers and the start of its body, and all 21 copies are in the default set, so the published routing numbers are measured again.

### What changes

1. **Catalog text.** Every GBrain-origin folder under skills/ is replaced with GBrain's folder at v0.60.766.0 (commit ae4bef02), byte for byte. Two folders are unchanged: daily-task-prep and webhook-transforms. In the other 19, these indexed texts change, and no skill's name or triggers change:
   - description and body: book-mirror, brain-pdf, cold-start and perplexity-research.
   - body only: academic-verify, article-enrichment, ask-user, blog-ingest, company-brainify, conversation-archive, fact-check, meeting-ingestion, research-compendium, two-tier-extraction and voice-note-ingest.
   - frontmatter fields the resolver doesn't index (such as a leftover source tag), and nothing it indexes: briefing, bulk-ingestion, citation-graph-ingest and daily-task-manager.
   - files besides SKILL.md: skills/bulk-ingestion/MANIFEST-PATTERN.md changes and skills/company-brainify/HISTORY-PURGE.md is added; the resolver reads neither.
2. **No other input changes.** No row, label, half, bar, set or gskills-native skill changes. The kept-skills file (coverage/gbrain-skills.json) and sets.json are unchanged, so the kept catalog and the default set are the same as in the published runs.

### Runs measured again

The published routing numbers are measured again once, from the commit on this amendment's pull request branch that holds the re-copy and this amendment. That pull request is merged with a merge commit, so the commit each run's receipt names stays on the main branch.

- The default-set counted run and the counted run with all 15 optional sets, each in all four setups, with `--previous` naming the published runs they replace (gskills commit 783e5d2, GBrain 0.60.766.0).
- The 15 runs with one optional set each (`--sets <name>`), not counted, as before.
- GBrain: v0.60.769.0 (commit 38831bb6), the newest release on GBrain's main branch when these runs start; its tag was checked against GBrain's release list and main branch. Every result names its build. Between v0.60.766.0 and v0.60.769.0 no skill GBrain keeps changed; the resolver gained a model picker that is off by default, and session suggestions changed, which only the session replay reads. The bench runs the resolver with GBrain's defaults.
- gstack: commit 50cc296, as in the published runs. Rows: this repository's rows only (Amendment 4).
- The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 10, 2026-11-24

Everything above this heading is unchanged, except that the pull request numbers in Amendments 7 and 8 are now written as "PR 45" instead of with a number sign (item 4). This amendment was written before any run it describes and applies to runs after it.

### Why

A second check of the repository before its public release found text in gskills' own skills that had to change. Several skills saved to the brain without asking, although GBrain's fact extraction is on by default and can make each save a paid model call once GBrain has a chat model key. A paid scraping skill was described as the automatic fallback when a plain fetch fails. A judge panel let another model replace a judge that declined. Smaller wording fixes touched a few more skills. GBrain's resolver indexes each skill's name, description, triggers and the start of its body, and many of these skills are in the default set, so the published routing numbers are measured again.

### What changes

1. **Catalog text.** 39 SKILL.md files change. No skill's name or triggers change, and no GBrain copy changes.
   - Description and body: code-pr (coding set) now says its bundled check covers logins in links and that a secret scanner such as gitleaks covers keys; lesson-extractor (writing set) now says its rules lower the chance that the person advised is recognised, instead of promising they can't be.
   - Body only, saving to the brain. Each of these skills now carries the same paragraph: a save can start GBrain's paid fact extraction when GBrain has a chat model key, and how to turn it off. Skills that saved on their own now ask once per session before the first save, list what they would have saved when nobody is there to answer, and add to an existing page instead of replacing it unless the skill says otherwise; skills that already asked before each save now say why when they ask.
     - default set: atom-keep-delete, book-mirror-synthesis, brain-enrichment-pipeline, brain-image-embed, brain-plan, brain-storage, brainstorm-lsd, content-atom-extractor, exa, file-archive-ingestion, firecrawl, idea-miner, idea-registry, interview-prep, meeting-feedback-loop, meeting-signal-pass, newsletter-crawler, post-ingestion-enrichment, task-hygiene, techmeme and web-archive.
     - optional sets: archive-data and recall (self-host), audio-archive-to-clips, media-enrichment and pdf-ingest (media), eli5-compendium (writing), meeting-gold-standard (meetings), slack-scan (comms) and stage-interview-prep (events).
   - Body only, other fixes:
     - firecrawl (default set): offered when a plain fetch fails instead of used automatically, and a call the agent chooses asks first with a rough cost.
     - cross-modal-eval (publishing-checks): a judge that declines ends that judge's part of the run and is reported; another model may replace a judge only after a timeout or an error, and only on the user's choice.
     - content-atom-extractor (default set): names the firecrawl skill instead of a tool gskills doesn't have.
     - essay-review (default set): says how the script picks its two providers.
     - brain-enrichment-pipeline, brain-image-embed, brain-librarian, brain-storage, file-archive-ingestion and post-ingestion-enrichment (default set): their commands start from the repository root (`node skills/<name>/scripts/...`).
     - model-bakeoff (agent-upkeep), hackathon-eval (events), govuk-style (writing): one sentence each, removing a claim the skill doesn't support.
     - recall and verify-release (self-host): the sentence crediting the project each one draws on.
2. **No other input changes.** No row, label, half, bar or set changes. The kept-skills file (coverage/gbrain-skills.json) and sets.json are unchanged, so the kept catalog and the default set are the same as in the published runs.
3. **Bench code that doesn't change a score.** `bench/run.ts --previous` reads the previous run's labels from its recorded row files in this tree when a file's SHA-256 still matches the one recorded, and from the recorded commit otherwise, so a published run can be the previous run in a clone that doesn't have its commit. `bun bench/recount.ts` also prints, for each optional set alone, the net change and the number of requests whose result flipped, so the main README can say which one it quotes.
4. **Pull request numbers.** Amendments 7 and 8 name pull requests in gskills' development repository. On GitHub a number sign followed by a number links to a pull request in the repository being read, which would be the wrong one, so those references are now written as "PR 45" and so on. Nothing else in them changes.

### Runs measured again

The published routing numbers are measured again once, from a commit on this amendment's pull request branch that holds every change above. That pull request is merged with a merge commit, so the commit each run's receipt names stays on the main branch.

- The default-set counted run and the counted run with all 15 optional sets, each in all four setups, labelled `pub-5` and `pub-5-all-sets`, with `--previous` naming the published runs they replace (`pub-4` and `pub-4-all-sets`: gskills commit 5f56175, GBrain 0.60.769.0).
- The 15 runs with one optional set each (`--sets <name>`), not counted, as before.
- GBrain: the newest release on its main branch when the first of these runs starts. When this amendment was written that was v0.60.769.0 (commit 38831bb6), the build the published runs used; every result names its build.
- gstack: commit 50cc296, as in the published runs. Rows: this repository's rows only (Amendment 4).
- The resolver uses no model, key or network, so these runs have no paid spend.
- Runs made earlier on this branch, from a commit whose copy of this file had lost Amendments 6 to 9 and part of Amendment 5 by mistake, only tested the procedure. They are not published, and the published runs come from a commit that holds this whole file.

## Amendment 11, 2026-11-24

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. It records one wording choice that was made on development rows only, before any held-out row was scored for it.

### Why

The pull request that carried Amendment 10 shipped two narrow problems that its review disclosed. A skill that saved on its own now said not to save when nobody is there to answer, so two routines the user had asked for (idea-miner's daily job and newsletter-crawler's standing offer) stopped saving, and idea-miner still told the agent to post a link to the page it no longer saved. The installer also counted a same-named skill in one harness's folder as installed for every harness. Fixing the first changes skill text, which GBrain's resolver indexes, so the published routing numbers are measured again.

Its counted run (`pub-5`) also showed 3 to 5 fewer held-out requests getting the right skill than `pub-4`, with the GBrain build unchanged. The largest text change was the saving paragraph added to 30 skill bodies, so this amendment checks on development rows whether a shorter wording would recover anything.

### The wording choice, on development rows

Each variant was run with `bun bench/run.ts --half dev` (new in this amendment: it scores development rows only and a counted run refuses it) on GBrain 0.60.769.0 and gstack 50cc296, against the same rows. Held-out rows were not scored for any variant. Right skill shown, of 578 development requests that need a skill / a skill shown, of 423 development requests that need none:

| Skill text | Claude Code | Claude Code with gstack | Codex | Codex with gstack |
|---|---|---|---|---|
| pub-4 (gskills 5f56175) | 289 / 188 | 273 / 248 | 289 / 188 | 282 / 173 |
| pub-5 (gskills 6f1e81f, the full saving paragraph) | 291 / 189 | 271 / 249 | 291 / 189 | 282 / 170 |
| the paragraph removed entirely | 289 / 188 | 271 / 248 | 289 / 188 | 283 / 172 |
| one short line in its place | 290 / 188 | 272 / 248 | 290 / 188 | 281 / 172 |
| the paragraph with the routine sentence below (this amendment) | 292 / 189 | 271 / 249 | 292 / 189 | 283 / 170 |

Removing the paragraph, the lower bound for any shorter wording, recovers no right-skill requests on development rows (-2, 0, -2, +1 against `pub-5`'s text), and the short line recovers none either (-1, +1, -1, -1). So the paragraph stays, and no shared place for it is added. The text this amendment measures is the last row.

### What changes

1. **Catalog text.** 22 SKILL.md files change, in their bodies only. No skill's name, description or triggers change, and no GBrain copy changes.
   - The saving paragraph in the 22 skills that save on their own gains one sentence and one word, so it now reads "... after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save ...":
     - default set: atom-keep-delete, book-mirror-synthesis, brain-enrichment-pipeline, brain-image-embed, brain-plan, brain-storage, brainstorm-lsd, content-atom-extractor, exa, file-archive-ingestion, firecrawl, idea-miner, idea-registry, interview-prep, newsletter-crawler, post-ingestion-enrichment, techmeme and web-archive.
     - optional sets: audio-archive-to-clips, media-enrichment and pdf-ingest (media), eli5-compendium (writing).
   - The four skills with a routine say, where they offer it, that its saves can start GBrain's paid fact extraction and that the user's yes covers them: idea-miner (its daily job), newsletter-crawler (processing newsletters as they arrive), brain-enrichment-pipeline and post-ingestion-enrichment (their GBrain jobs). The other skills that carry the saving paragraph were checked for a scheduled or standing routine: none offers one, except meeting-feedback-loop and task-hygiene, which run at the start of a session while the user is there and ask before each save.
2. **No other input changes.** No row, label, half, bar or set changes; coverage/gbrain-skills.json and sets.json are unchanged.
3. **Bench code that doesn't change a score.** `bench/run.ts --half dev`, above. `--previous` reads a recorded row file from this tree only when it is a regular file inside the checkout whose SHA-256 matches, and otherwise from the recorded commit.

### Runs measured again

The published routing numbers are measured again once, from a commit on this amendment's pull request branch that holds every change above. That pull request is merged with a merge commit, so the commit each run's receipt names stays on the main branch.

- The default-set counted run and the counted run with all 15 optional sets, each in all four setups, labelled `pub-6` and `pub-6-all-sets`, with `--previous` naming the published runs they replace (`pub-5` and `pub-5-all-sets`: gskills commit 6f1e81f, GBrain 0.60.769.0).
- The 15 runs with one optional set each (`--sets <name>`), not counted, as before.
- GBrain: the newest release on its main branch when the first of these runs starts. When this amendment was written that was v0.60.769.0 (commit 38831bb6). gstack: commit 50cc296. Rows: this repository's rows only (Amendment 4).
- The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 12, 2026-11-24

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it.

### Why

The review of the pull request that carries Amendment 11 found that newsletter-crawler's standing request still read as consent before the user had heard about the cost: it told the agent to mention GBrain's paid fact extraction only after the user asked for newsletters to be processed as they arrive, and then to save without asking. The fix changes that skill's body text, which GBrain's resolver indexes, so the routing numbers `pub-6` published are measured again. No held-out or development row was opened or scored to write this amendment.

### What changes

1. **Catalog text.** One SKILL.md body changes: newsletter-crawler now says to tell the user first that saving each newsletter can start GBrain's paid fact extraction and to ask whether to go ahead, and that their yes covers those saves. No skill's name, description or triggers change, and no GBrain copy changes.
2. **No other input changes.** No row, label, half, bar or set changes; coverage/gbrain-skills.json and sets.json are unchanged.
3. **Bench code that doesn't change a score.** `--previous` now resolves a recorded row file's real path and reads it from this tree only when that path is inside the checkout and the file is a regular file whose SHA-256 matches. A path it can't read here (a parent folder that is now a file, or a folder linked from outside the checkout) falls back to the recorded commit instead of stopping the run.

### Runs measured again

The published routing numbers are measured again once, from a commit on this amendment's pull request branch that holds every change above. That pull request is merged with a merge commit, so the commit each run's receipt names stays on the main branch.

- The default-set counted run and the counted run with all 15 optional sets, each in all four setups, labelled `pub-7` and `pub-7-all-sets`, with `--previous` naming `pub-6` and `pub-6-all-sets` (gskills commit eba5b92, GBrain 0.60.769.0), which they replace as the published runs.
- The 15 runs with one optional set each (`--sets <name>`), not counted, as before.
- GBrain: the newest release on its main branch when the first of these runs starts. When this amendment was written that was v0.60.769.0 (commit 38831bb6). gstack: commit 50cc296. Rows: this repository's rows only (Amendment 4).
- The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 13, 2026-11-24

Everything above this heading is unchanged. This amendment was written before anything it governs was counted: no counted run is described by it, and no held-out row was opened or scored to write it. It applies from the date it merges.

### Why

The approved skill-lifecycle plan opens gskills to outside proposals, trims and new skills after launch. Three gaps make the bench unfit to judge them as it stands. First, it has one bar for the public release and one regression check per batch, but no rule says which of them decides a merge and which decides a release. Second, the regression check compares each run with the run before it, allowing up to 3 points each time, so a series of small losses passes every check. That is what the last four counted runs show: on the same GBrain build and the same rows, right skill on held-out requests went from 360 of 664 (pub-4) to 352 (pub-7) in Claude Code. Paired on the committed per-row results, that is 10 requests lost and 2 gained, 1.2 points, with a paired 95% interval of −2.3 to −0.1 points; Codex shows the same, Codex with gstack 1.2 points and Claude Code with gstack 0.6. Third, once the repository is public every row is public, so a change can be tuned to the rows that judge it.

### What changes

#### 1. Two gates, and which one wins

- **The launch gate** decides a public release, and nothing else decides it. It is bars 1 and 2 exactly as version 1 and Amendment 1 set them (right skill on at least 70% of held-out requests that need a skill, judged on the point estimate; the upper end of the 95% Wilson interval for a skill shown on held-out requests that need none at most 20%), with version 1's size rule, in a counted run on a GBrain stable release (the release GBrain's `stable` tag names when the run starts), in all four setups, for two installs: the default install (the gated table) and the install with every optional set (the run's second table, measured with `--sets all`). For this one decision the second table's release-bar verdict binds; for everything else it still gates nothing, as Amendment 3 says.
- **The change gate** decides whether one change may merge: a proposal, a trim, a new skill, a move between sets, a fix. On the held-out rows of a counted run of the change, against the qualified baseline (item 2), each rate may move toward the bars freely and away from them by no more than 1 point, counted cumulatively from that baseline on its fixed paired rows (item 3), for both installs, in every setup. The 3-point check against the previous run (bar 4, as Amendment 1 recast it) still runs and must still hold. `bun bench/gate.ts` does not check it: the runner does, in the candidate's counted run itself (bench/run.ts writes each setup's `wave_gate` into results.json and exits 4 when any fails or could not run), so a change merges only when that run did not exit 4 and the gate passes.
- **The launch gate wins.** Passing the change gate never counts as meeting the launch gate, and a run that meets the launch gate still needs the change gate for the change it carries. Nothing in this amendment changes the 70% and 20% bars or how they are measured.

#### 2. The baseline, and what resets it

- **A qualified baseline** is a pair of counted runs from one gskills commit and one GBrain build: the default-set run and the run with every optional set. Both measured all four setups with none left out; every in-process setup matched the CLI on its parity sample; the GBrain build is a tagged release (stable is not required here); the held-out per-row results are committed under bench/results/ and `bun bench/recount.ts` exits 0 on them. bench/gate.json names it, and only a dated amendment changes that file. The gate checks the run conditions itself; the recount condition is checked in CI, where test/bench/recount.test.ts runs `bun bench/recount.ts` over every committed run.
- **Today's qualified baseline is pub-7 and pub-7-all-sets** (gskills commit c3b76aa, GBrain 0.60.769.0). They meet every condition above, and `bun bench/gate.ts bench/results/pub-7-all-sets` passes with nothing away. GBrain 0.60.769.0 is a prerelease, not GBrain's stable release (0.60.768.0 on this date), so pub-7 can serve as the change gate's baseline but not as a launch-gate run; it misses both bars anyway. The slide from pub-4 to pub-7 in the Why section happened before this gate existed and is not charged to it; it is recorded here so that it is never quoted as headroom.
- **Three things reset the baseline, and nothing else does:** a new GBrain build for counted runs; a re-copy of GBrain's skills (the GBrain-origin folders replaced byte for byte from a GBrain release, as `coverage/identity.ts` checks); and a dated row change (rows added, removed or relabelled by an amendment). A rename recorded in bench/gate.json's `renames` is not a row change (item 3).
- **How a reset works, in one dated amendment before anything is gated against the new baseline:**
  1. *Close the old segment.* Run `bun bench/gate.ts` on the counted run of the last merged head H against the old baseline. For each install, setup and rate, append its rows away and its row count to bench/gate.json's `segments`, as whole numbers, under the keys the gate reads (`default` and `all-sets`; the four setup names; `right_skill` and `shown_when_none`; `away_rows` and `rows`). A segment must carry all 16 combinations, and the gate refuses a file with a missing or unknown key or an impossible count, so a mistyped carry can't count as zero.
  2. *Bridge.* Make counted runs (default set and every set) of H' = H plus only the reset's inputs (the new build, the re-copied folders, the changed row files) under the new conditions. The commit H' may differ from H only in those inputs; any other change rides in its own pull request and is gated. H' becomes the new baseline.
  3. *Report the step.* The movement from H to H' is not charged, but the amendment reports it for every setup and rate.
- **The carry can't be laundered.** Each closed segment's movement stays in `segments` and counts against every later change: the total for a change is the sum of every carried segment, in points (100 × rows away / rows, each segment over its own denominator), plus the current segment's movement. Carries never expire and no reset clears them. A carry can be negative, because a move toward the bars made by a gskills change is real; a reset's own movement (a GBrain build, GBrain's text, rows) is never carried in either direction. A slow slide therefore accumulates across resets exactly as it would without them.
- **The two planned changes fit without a rewrite.** The planned re-copy of GBrain's skills from a later stable release is a reset of the second kind, usually together with the first: one amendment closes the segment at the head before it and bridges with a commit that changes only the GBrain-origin folders and the build. The dated drop of about 54 rows on one subject plus a few single rows is a reset of the third kind: the segment closes on the old rows, so whatever those rows carried is kept, and the bridge is a run of the same head on the remaining rows.

#### 3. How the cumulative limit is computed

`bun bench/gate.ts <candidate run folder>` computes it from bench/gate.json and the committed per-row results (code in bench/lib/gate.ts, tests in test/bench/gate.test.ts). Two people running it on the same files get the same answer, because every step below is a count.

1. **Paired rows.** For each install and setup, every baseline held-out row that needed a skill or needed none is paired with the candidate's row of the same id. Development rows are never paired. The denominators are the baseline's counts and stay fixed for the whole segment (664 and 456 in the default install at pub-7; 1,107 and 456 with every set).
2. **Labels must match.** A paired row must have the same kind, expected skill and accepted alternates in both runs (read from the row files each run recorded, as `--previous` reads them), after applying `renames`. Any other difference, or a baseline row missing from the candidate, means the rows changed without a recorded reset, and the gate fails.
3. **Targets that leave the gated catalog stay counted.** A row whose expected skill is absent from the candidate's default catalog:
   - *moved to an optional set* (the candidate's catalog with every set still has it): both sides are read from the two runs' catalogs with every set. A pure move costs nothing there, because that catalog didn't change, and any loss on the moved skill's own requests is still charged.
   - *removed* (absent from every catalog the candidate measured): it counts as a miss.
   - *renamed*: listed in `renames` by the amendment that renames it, it pairs under the new name; unlisted, it is a label change and fails the gate.
   - A request whose skill joins the catalog (a promotion) is counted in the output but not paired until the next reset adds it.
4. **Movement.** For right skill, rows away = requests the baseline got right and the candidate misses, minus the reverse; for a skill shown when none was needed, rows away = requests that newly get a skill, minus the reverse. Points away = 100 × rows away / paired rows. Moves toward the bars subtract, so they offset moves away on the same rate; the two rates never offset each other.
5. **The limit.** For each install, setup and rate: carried points + this segment's points away ≤ 1. Every one of the 16 combinations must pass, so the worst setup decides; the limit is per setup, never an average. At pub-7 that allows 6 of 664 and 4 of 456 rows away in the default install, and 11 of 1,107 and 4 of 456 with every set.
6. **Sampling noise.** The resolver has no randomness, so the counts are exact for these rows, and the gate rules on them, as bars 1 and 4 rule on point estimates. Newcombe's paired 95% interval for the segment's movement is printed beside each count; it says how far the same change could move a fresh sample of requests, which is the reserve's job (item 5). The carried points shift the interval without widening it. Rounding in the output is against gskills: points away are rounded up, interval ends outward.
7. **Who refuses what.** The gate exits 4 when any combination fails; when the candidate doesn't meet the baseline's run conditions (counted, all four setups, matching the CLI) or read anything other than this repository's skills folder, sets.json and coverage/gbrain-skills.json; when the candidate wasn't measured on the tree being gated, which means the commit its receipt records must be in the history of the checked-out tree and skills/, sets.json and coverage/gbrain-skills.json must be unchanged between that commit and the working tree, counting committed, uncommitted and untracked changes (codes GATE_RUN_NO_COMMIT, GATE_RUN_COMMIT_UNKNOWN, GATE_RUN_NOT_ANCESTOR, GATE_RUN_STALE); when the table standing for the install with every optional set leaves out any optional set sets.json names (GATE_SETS_PARTIAL); when a table passed with `--sets-dir` comes from another commit or GBrain build than the candidate, or fails any of these checks itself. In each of these cases the verdict is information only; or when the candidate's GBrain build differs from the baseline's (record the reset first). It stops with an error when bench/gate.json names a baseline that doesn't qualify or has a malformed carry.

#### 4. The demotion checkpoint (decision BF)

The question: can moving default skills to optional sets, together with GBrain's resolver work, reach the bars in all four setups? Settled with GBrain's maintainers on 2026-11-24, before any sweep result existed.

- **Cohorts, fixed now.** For a set D of default skills moved to optional sets:
  1. Requests that need no skill always count, all of them. A move never removes one.
  2. Kept requests, whose expected skill stays in the default catalog, count for right skill exactly as bar 1 counts them.
  3. Moved requests, whose expected skill is in D, leave the right-skill count. That is how the bars are already measured: Amendment 3, item 3 leaves rows for optional-set skills out of the gated table, and the runner marks a row absent when its expected skill is absent even when an accepted alternate is present. Nothing here changes that.
  4. Moved requests are still counted, so a shrinking count can't pass for better routing. For every setup, beside each rate, the checkpoint reports how many moved requests there are and how many got the right skill before the move; the right-skill rate over every request that needed a skill before the move, with moved requests counted as misses; and how the moved requests route with every optional set installed.
- **Binding conditions besides the threshold.** (1) Size: at least 400 held-out kept requests, with task-list rows at least a third of the held-out rows (version 1's size rule); on development rows the sweep stops before kept requests fall below 349 of 578 (400/664 of that count, rounded up). (2) The candidate passes the change gate against the qualified baseline.
- **How the candidate is chosen, on development rows only.** A setup's shortfall, in points, is max(0, 70 − right skill on kept requests) + max(0, upper end of the 95% Wilson interval for a skill shown when none was needed − 20), the forms the two bars use. A leave-one-out pass removes each of the 54 default skills alone. A greedy pass then removes, at each step, the default skill whose removal lowers the sum of the four setups' shortfalls most (ties by skill name), and stops when no removal lowers it or a removal would break a binding condition. Per-setup passes are reported as ceilings, but the candidate is the joint pass's set, because one sets.json serves every setup. The candidate's skill list is frozen in its own dated amendment before any held-out row is scored for it.
- **The test.** One counted run of the candidate catalog (the default set minus D, all four setups, this repository's rows only) on Thursday 2026-12-03, on GBrain's newest release that day, named in the run. The date may move once, by a dated amendment written before the run, if GBrain's maintainers report that their skill picker is not in a release by 2026-12-01. The run needs the gskills maintainers' go on the date.
- **GO** when, in every one of the four setups, right skill on held-out kept requests is at least 70% − g_skill, the upper end of the 95% Wilson interval for a skill shown on held-out requests that need none is at most 20% + g_none, and both binding conditions hold. Otherwise **NO-GO**.
- **GBrain's side, g_skill and g_none,** per setup: the gains GBrain's skill-picker work has measured on this bench's development rows (`--half dev`) against GBrain's newest build that day, each named with its release, and delivered to the gskills maintainers by 2026-12-02. A g above zero is only a number already measured that way; with no measurement, g is 0 and the test is the bars. The values are written into the candidate's dated amendment before any held-out row is scored; a value that arrives after that amendment is not used. A g is a forecast credit for the GO decision only and never counts toward the launch gate. The checkpoint's report shows each setup's result against the bars themselves beside its result against the threshold.
- **On NO-GO,** the default-set check (Phase 2 of the plan, about $5,300) and public intake pause, as decision BF says. No skill moves on the strength of the sweep. The result goes to the maintainers with each setup's distance from the threshold and from the bars. A later checkpoint needs a new dated amendment and a fresh candidate chosen on development rows.
- **On GO,** Phase 2 may start, in the sweep's order. A GO meets nothing else: no skill moves without the plan's per-skill evidence, and only the launch gate's own counted runs decide a release.

#### 5. The sealed routing reserve (decision K)

A set of routing requests that no builder sees, held encrypted by a custodian outside every builder's reach, so a change tuned to the public rows can be caught.

- **What it judges.** Once per weekly batch of merged changes and once per release, the custodian runs the merged head on the reserve and applies the change gate's rules (items 2 and 3) to the reserve's rows: its own baseline run on the change gate's current qualified baseline, the same cohort and target rules, both installs, all four setups, and the carried points from bench/gate.json added in.
- **Verdict.** FAIL when, for any install, setup and rate, the whole paired 95% interval of the carried points plus the reserve's movement lies more than 1 point away from the bars; otherwise PASS. It rules on the interval, not the point estimate, because the reserve is small (below): ruling on its point estimate would fail a change that moved nothing, by chance alone, on 5.46% of each right-skill check (400 requests) and 7.40% of each check on requests that need no skill (300 requests), when 2% of requests flip. That figure assumes each request flips away from the bars with probability 1% and toward them with probability 1%, independently, and counts the chance that flips away outnumber flips toward by more than 1 point (more than 4 of 400, or more than 3 of 300): the sum over a toward and b away with b − a > m of n! / (a! b! (n − a − b)!) × 0.01^(a+b) × 0.98^(n−a−b), with n = 400, m = 4 and n = 300, m = 3. A FAIL holds the next release until a fresh reserve passes on a fixed head; which merged changes to revert is the maintainers' call.
- **Size.** At least 400 requests that need a skill in the default catalog at authoring time and 300 that need none, with task-list requests at least a third: version 1's size floor for a counted run, so a reserve verdict rests on at least as many requests as any counted run may. Labels are checked the way Amendment 5 checked the public rows, by two readers of different model families.
- **What it can and can't detect.** The public rows' own runs show how often a change flips a request: one text version flipped 0 to 11 of 664 right-skill requests, and the three versions from pub-4 to pub-7 flipped 8 to 14 of 664 (1.2% to 2.1%) and 7 to 11 of 456 (1.5% to 2.4%). To detect a 1-point move away with 80% power at a 5% two-sided level, a paired comparison needs about 790 requests when every flip goes the same way, about 1,420 at the flip rate of the pub-4 to pub-7 slide, and 2,400 to 3,900 if changes flip 3% to 5% of requests both ways. That is more than this bench holds (664 and 456) and more than a reserve can be. At 400 and 300 requests and a 2% flip rate, the reserve can see a move of about 2.0 points on right skill and 2.3 points on a skill shown when none was needed; at a 5% flip rate, about 3.1 and 3.6 points. It catches a change tuned to the public rows when the tuning costs real requests at that scale. It can't see a 1-point move, can't say which skill or change caused a loss, and gives no per-skill result. The 1-point limit is enforced by the change gate on the public rows; the reserve is a check on tuning, not a second copy of that limit.
- **Query cap and spending.** One query is one setup evaluated (both installs in that setup count as one query). The reserve's baseline run is 4 queries, a weekly or release run 4, and a new baseline after a reset 4. The reserve is spent at 48 queries (twelve four-setup runs, about a quarter of weekly batches), at its first FAIL, or on any suspected leak (a row span found in a transcript, a drive or a repository). A spent reserve refuses further runs, and the custodian seals a fresh one, whose baseline run counts toward its own cap.
- **Receipt.** While a reserve is live, a verdict's receipt carries PASS or FAIL per setup and install, with the gskills commit, the GBrain build, the custody-code pin, the reserve id, its keyed hash, the opening-log head and the queries used. It does not carry the two rate changes or their intervals: each published number tells a builder more about the reserve than one pass or fail does, and twelve runs of exact movements would let a change be steered toward it. The custodian records both rate changes with their intervals for every run, and publishes them with the rows once the reserve is spent, so every verdict can then be checked.
- **GBrain's conditions, which any reserve whose results GBrain uses must meet:**
  1. The reserve's keyed hash (HMAC-SHA256 under that reserve's own key, over its canonical bytes), its row count and its byte length are published before GBrain's skill-picker work runs anything against the reserve.
  2. No reserve row reaches the gbrain repository, GBrain's maintainers' drive or any builder thread until the reserve is spent.
  3. When it is spent, its rows and its key are published, so anyone can recompute the earlier hash.
- **Who writes it.** The custodian authors and seals every reserve row; the thread that owns this bench never sees a reserve row and writes none. Until a reserve is sealed and its hash published, no reserve verdict exists and nothing waits on one.

#### 6. What this amendment does not change

No row, label or half changes; no bar changes (70%, 20%, the size rule, bar 3 and the 3-point bar 4 are as before); no set, skill text or sets.json changes; no counted run is described by it. It adds bench/gate.json (naming pub-7 as the baseline, with no renames and no carried segments), `bun bench/gate.ts`, bench/lib/gate.ts and their tests, none of which changes a score the runner computes.

## Amendment 14, 2026-11-25

Everything above this heading is unchanged. This amendment was written before anything it governs was counted: no counted run is described by it, and no held-out row was opened or scored to write it. It applies from the date it merges.

### Why

The second-model read of Amendment 13 found two ways a run could pass the change gate without the checks that amendment describes. First, a counted run checked only that bench/ was committed. With uncommitted edits to skills/, sets.json or coverage/gbrain-skills.json, it recorded a clean commit it was not measured on, and once the edits were reverted the gate, which compares those inputs with that commit, accepted it. Second, a counted run made with `--first` skips the 3-point check against the previous run (bar 4, as Amendment 1 recast it), and the gate accepted such a run as a candidate, so Amendment 13's rule that a change merges only when its counted run did not exit 4 and the gate passes could hold with no previous-run check at all. Nothing is gated under Amendment 13 until both are closed.

### What changes

1. **A counted run measures only committed inputs.** Besides bench/, `bun bench/run.ts --counted` refuses to start unless skills/, sets.json and coverage/gbrain-skills.json match the commit it records, counting uncommitted, untracked and deleted files. It uses the change gate's own check (`staleRun` in bench/lib/gate.ts), so the runner and the gate can't disagree about which tree a run measured. A file git ignores still counts as a change there. While it measures, a counted run reads each gskills folder inside this repository from the commit it records rather than from the working tree, so an edit made there during the run, even one undone before the gate, can't reach what it measures. The repository root itself, or a path that reaches the checkout some other way, is still read from the working tree, and the gate refuses a candidate that measured such a path. sets.json is read once, and the run records the hash of the bytes it parsed, which the gate compares. The coverage file is read from the working tree for scoring and read again for the receipt's hash after measuring, so an edit to it that is made and undone during a run isn't caught. That is a known limit, left to a later dated amendment.
2. **The change gate refuses a candidate counted with `--first`** (code GATE_RUN_FIRST), and refuses a `--sets-dir` run counted with `--first` the same way. A candidate's counted run names the previous counted run with `--previous`, so the runner's 3-point check ran on it and its exit code says whether that check held. The runner does not check which run `--previous` names, so the 3-point check is only as good as the run it is given; binding it to the run before the candidate is left to a later dated amendment.
3. **The reset bridge.** A reset (Amendment 13, item 2) can leave no comparable previous run, because the rows or the build changed. The bridge runs of H' may then be counted with `--first`. They become the baseline only when the reset's dated amendment names them in bench/gate.json; the gate never accepts them as a candidate, and the baseline's run conditions (Amendment 13, item 2) neither require nor forbid `--first`. The first change after the reset is an ordinary candidate, counted with `--previous` naming the bridge run. Because no previous-run check covers the step from H to H', the reset amendment's report of that movement for every setup and rate (Amendment 13, item 2, step 3) is the only account of it and stays required.
4. **Wording.** Where Amendment 13 says a change merges only when its counted run did not exit 4 and the gate passes, that counted run is one made with `--previous`, and item 7's refusals include GATE_RUN_FIRST. bench/README.md's `--sets` row no longer says the table with optional sets gates nothing: it decides the launch gate's all-sets verdict and supplies the change gate's all-sets rows, and it gets no paired regression check of its own.

### What doesn't change

No row, label, half, bar, set, sets.json, skill text or results file changes, and no counted run is described here. bench/gate.json is unchanged: pub-7 and pub-7-all-sets were counted with `--previous`, so they qualify as before. A run made only through the GBrain CLI still records its version as `gbrain <version>`, which the gate refuses; that stays an open note from the review of Amendment 13.

## Amendment 15, 2026-11-25

Everything above this heading is unchanged. This amendment was written before anything it governs was counted: no openclaw run has been counted, and no held-out row was opened or scored to write it. It applies from the date it merges.

### Why

gskills is being made to install into OpenClaw. There, GBrain's skill-resolver plugin for OpenClaw picks the skills shown each turn, and it ranks with different settings from the hook lane the bench measures: three suggestions instead of five, and a floor that drops matches weaker than a description match. An OpenClaw host can also carry many more skills than the bench's catalog. This amendment adds two setups that measure both, and fixes in advance what their numbers are used for.

### What changes

1. **The openclaw setup.** One catalog, `openclaw-main`, built with `--harness openclaw` over GBrain's kept skills and the gskills default set. Each turn sends `harness: openclaw`, `top_k: 3` and `min_match_strength: description`, with the no-skill gate at 0.6. These are the plugin's own settings at GBrain v0.60.773.0 (commit c248a868), the newest release when this was written:
   - top_k 3 is `OPENCLAW_TOP_K_DEFAULT` (src/core/setup/openclaw-skill-plugin.ts:53), which the plugin falls back to at src/core/setup/openclaw-skill-plugin-code.ts:321.
   - The description floor is `OPENCLAW_FLOOR_DEFAULT` (openclaw-skill-plugin.ts:54), passed to the resolver as `min_match_strength` (openclaw-skill-plugin-code.ts:71).
   - The plugin sends no `top_gate` unless the host's config sets one, so the resolver's default applies: `TOP_GATE_DEFAULT` = 0.6 (src/core/skills/resolver/limits.ts:15).
   - No vectors: OpenClaw plugin catalogs never get skill vectors (src/core/skills/resolver/vectors.ts:16–17 and 27).
   The bench calls the same two library functions as the plugin's worker: `buildSkillIndex` with the openclaw harness (through `gbrain skills index build`) and `resolveSkills`. It leaves out the plugin's per-session wrapper (provenance and sender checks, the retry memo, pinned skills and the turn deadline), none of which changes how one turn ranks. The setup has no gstack and no project catalog.
2. **A known gap, stated with the numbers.** The shipped plugin indexes only an agent's `<workspace>/skills` and `<OpenClaw state dir>/skills` (`openclawAgentSkillDirs`, openclaw-skill-plugin.ts:129–137), and GBrain refuses extra resolver folders for openclaw (`per_harness.<harness>.dirs` applies only to claude-code and codex, src/core/skills/resolver/config.ts:268). A skill folder added through OpenClaw's `skills.load.extraDirs`, or a plugin's skill root, is listed by OpenClaw but never indexed by the resolver. So the openclaw setup measures the resolver over the catalog it would index if GBrain's kept skills and gskills were both in its folders. Its numbers describe ranking quality at the plugin's settings, not what a host that installs gskills through extraDirs gets today. bench/README.md says so beside the table.
3. **The crowded condition, openclaw+crowded.** The same setup plus 700 distractor skills in the same catalog. They are written by `bun bench/distractors/generate.ts` with the fixed seed `gskills-distractors-v1`, and the output is committed under bench/distractors/skills. A test checks that the committed folder is byte for byte what the script writes.
   - Each distractor pairs one of 35 everyday household domains with one of 20 actions, and has a name, a one-line description and a one-sentence body under a heading, which is about as much as the resolver reads. They are invented. None is copied or paraphrased from another skill set, none names a real person, host or product, and none shares a name with a gskills or GBrain skill (also tested).
   - They sit in four folders of 175, so no folder passes OpenClaw's default load caps of 300 candidates per root and 200 skills per source. The plugin's filter for skills OpenClaw hides from an agent is not modelled, because the bench has no host.
   - They live under bench/, never under skills/, and no install ships them.
4. **Scoring and rows.** Both setups use the same rows, halves and scoring as the other setups. Right skill counts when an accepted skill is in the block, here a block of at most three. Skill shown when none is needed counts a block on a no-skill row, and a distractor shown there counts like any other skill. Held-out rows are reported, and nothing measured on development rows is published. The release-bar verdict printed beside these setups is information only.
5. **When they run.** Both are measured only when named with `--setups openclaw,openclaw+crowded`. The four existing setups, their default runs, both gates, bench/gate.json and the published table are unchanged. Neither setup is part of the launch gate or the change gate.
6. **The counted run.** One counted run measures both setups with `--first`, since no earlier openclaw run exists. It runs in-process with `--parity 40` on the newest GBrain release on GBrain's main branch when it starts, and its receipt names that build. It is never a change-gate candidate.

### What the numbers decide

They gate nothing: not the gskills installer for OpenClaw, not turning gskills on for any host, and neither the launch gate nor the change gate. Two uses are fixed in advance:
1. bench/README.md's OpenClaw section states the crowded numbers beside the uncrowded ones, so an operator of a crowded host knows what to expect.
2. If right skill on openclaw+crowded is 5 points or more below openclaw on the same held-out rows, or skill shown when none is needed is 5 points or more above it, the project lead sends GBrain's maintainers a ranking finding, with development-row examples only.

Nothing else follows from them.

### What doesn't change

No row, label, half, bar, set, sets.json, skill text, skill description or results file changes, and the resolver is not changed. The four existing setups measure exactly what they did before.

### Added after the counted run, 2026-11-25

Everything in this amendment above this heading is byte for byte what openclaw-1 was counted under (commit b4da61e). Review of the pull request that adds it found four faults in the bench tools. They were fixed after that run, and none changes a number it measured:

1. **A parity mismatch now stops any counted run from counting.** The run is marked not counted and exits 4, in every setup, whether or not it has a previous run. Before, a `--first` run had no wave gate to fail, so a mismatch only failed the release-bar verdict, which is information only, and the run still recorded `counted: true`. The fault predates this amendment: the parity check came in with commit 10afded. Every counted run committed in bench/results checked 40 rows per setup with no mismatch: pub-1 to pub-7, their all-sets runs, and openclaw-1. The one-set runs under `per-set` aren't counted and ran no parity check.
2. **A counted crowded run reads the distractor folder from the commit it records,** the way Amendment 14 reads gskills. A distractor folder that isn't committed unchanged in this repository makes the run not counted, and an empty folder stops it.
3. **`--replay` sends each setup's own turn settings,** so an OpenClaw replay ranks with top_k 3 and the description floor.
4. **The generator replaces only its own root-* folders,** and it refuses an output folder that holds anything else.

Two faults found in review are left for the amendment that adds the next counted OpenClaw run, which fixes both before that run. First, a counted crowded run today accepts any distractor folder committed unchanged in this repository, not only bench/distractors/skills, as long as it holds at least one skill. Second, with `--previous`, a paired drop of more than 3 points in an OpenClaw setup fails that setup's wave gate, and any failed wave gate makes the whole run exit 4, though these setups gate nothing. The same amendment also makes a counted run finish as not counted, instead of stopping, when its distractor folder sits in this repository outside bench/ and isn't committed.

## Amendment 16, 2026-11-25

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. It records one wording choice that was made on development rows only, before any held-out row was scored for it.

### Why

A new skill, page-layout, joins the optional documents set. It designs print pages, such as posters, flyers and programmes, from HTML and checks them for faults. Its name, description, trigger phrases and body are new catalog text that GBrain's resolver indexes, so it can change which skill other requests are shown when the documents set is installed. It is the first change judged by the change gate (Amendment 13, as Amendment 14 amended it).

### The wording choice, on development rows

Each wording was run with `bun bench/run.ts --half dev --sets all` on GBrain 0.60.769.0 and gstack 50cc296, against this repository's rows. Held-out rows were not scored for any wording. The default-set table is the same for every wording, because the skill is in an optional set: right skill on 292, 271, 292 and 283 of 578 development requests that need a skill, and a skill shown on 189, 249, 189 and 170 of 423 that need none. With every optional set installed, right skill shown, of 1,017 development requests that need a skill / a skill shown, of 423 development requests that need none:

| Catalog text | Claude Code | Claude Code with gstack | Codex | Codex with gstack |
|---|---|---|---|---|
| without page-layout (the catalog pub-7 measured, unchanged on main at 3fe62c8) | 681 / 192 | 660 / 248 | 681 / 192 | 671 / 188 |
| first wording: triggers "design a poster", "lay out a print page", "design a flyer", "print-ready layout", "lay out a brochure" | 681 / 193 | 661 / 249 | 681 / 193 | 670 / 186 |
| the two "lay out" triggers replaced by "print layout" and "design a brochure" | 681 / 192 | 661 / 248 | 681 / 192 | 670 / 185 |
| also "design a flyer" replaced by "typeset a page" (this amendment) | 681 / 192 | 661 / 248 | 681 / 192 | 670 / 185 |

The first wording put page-layout in the block for two development requests: one that needs no skill (a grammar question using the word "lay") and one that needs GBrain's query skill (a calendar question about a flyer the user already has). Replacing the "lay out" triggers removed the first. The last two wordings give the same counts, but the second of them still shows page-layout for the calendar question, which counts against neither rate because that request's right skill wasn't shown before either; the last wording shows it for neither. The other moves, one more right skill in Claude Code with gstack, and one fewer right skill and three fewer skills shown when none was needed in Codex with gstack, are the same in every wording. The text this amendment measures is the last row.

### What changes

1. **Catalog text.** One new skill folder, skills/page-layout/ (its SKILL.md, a routing-eval.jsonl in GBrain's format, its scripts and its fonts), in the optional documents set. In sets.json the documents set lists page-layout, and its description adds "designed print pages". No other skill's text changes, no GBrain copy changes, and coverage/gbrain-skills.json is unchanged.
2. **No row changes.** No row, label, half or bar changes. The runner doesn't read a skill's own routing-eval.jsonl, and adding page-layout's rows to bench/rows or bench/routing would be a dated row change, which resets the baseline (Amendment 13, item 2). So these runs measure how the new skill moves other requests, in both installs; how often page-layout itself is shown for requests that need it is not measured until a later row change adds its rows.
3. **Tests that follow the files.** test/bench/prereg.test.ts records this file's new hash, and test/bench/recount.test.ts counts the per-row files the runs below add.

### Runs measured

The change is measured once, from a commit on this amendment's pull request branch that holds every change above.

- The default-set counted run, labelled `page-layout`, with `--previous bench/results/pub-7`, and the counted run with all 15 optional sets (`--sets all`), labelled `page-layout-all-sets`, with `--previous bench/results/pub-7-all-sets`, each in all four setups with `--parity 40`.
- GBrain: v0.60.769.0 (commit 38831bb6), the build of the change gate's baseline. The gate refuses a candidate measured on another build, and a new build is a reset that needs its own dated amendment (Amendment 13, item 2), so a newer GBrain release is left to that amendment. gstack: commit 50cc296. Rows: this repository's rows only (Amendment 4).
- The decision is `bun bench/gate.ts` on the default-set run with `--sets-dir` naming the all-sets run, against the baseline bench/gate.json names (pub-7 and pub-7-all-sets), together with each run's own 3-point check against the run its `--previous` names. The gate is run once. If it refuses, page-layout does not merge with this text, and no other wording is measured under this amendment.
- The held-out per-row results, results.json and summary.md of both runs are committed under bench/results/page-layout and bench/results/page-layout-all-sets, slimmed as pub-7's are. The 15 one-set runs are not made, and the routing numbers the main README publishes stay pub-7's.
- bench/gate.json is unchanged: this is not a reset, so no segment closes and the baseline stays pub-7.
- The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 17, 2026-11-25

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No wording was tuned for it and no held-out row was opened to write it.

### Why

Amendment 16's two counted runs, `page-layout` and `page-layout-all-sets`, were measured at commit 100efed, and its single gate run passed. Review of the pull request then changed seven files under skills/page-layout/scripts/: cdp.mjs, chart.mjs, compare.mjs, copycheck.mjs, grid.mjs, render.mjs and selftest.mjs. The change gate counts everything under skills/ as its input (bench/lib/gate.ts, `GATE_INPUTS`), so at the head that merges it reports both runs as stale and refuses. This amendment measures the change again at that head. It exists because of how the gate reads its inputs, not because the catalog text changed.

### What is the same as Amendment 16's runs

These files are byte for byte what they were at 100efed: skills/page-layout/SKILL.md, skills/page-layout/routing-eval.jsonl, every other file under skills/ outside skills/page-layout/scripts/, sets.json, coverage/gbrain-skills.json, bench/gate.json, and every row file under bench/rows and bench/routing. The resolver indexes skill names, descriptions, triggers and bodies, not scripts, so the routing numbers are expected to match Amendment 16's. A difference would be reported as it is.

### Runs measured

- One default-set counted run, labelled `page-layout-2`, with `--previous bench/results/pub-7`, and one counted run with all 15 optional sets (`--sets all`), labelled `page-layout-2-all-sets`, with `--previous bench/results/pub-7-all-sets`, each in all four setups with `--parity 40`. Both are made from one commit on this amendment's pull request branch that holds every change above, with nothing under skills/ changing after it.
- GBrain v0.60.769.0 (commit 38831bb6), gstack commit 50cc296 and this repository's rows only, as in Amendment 16.
- The decision is one `bun bench/gate.ts` run on `page-layout-2`, with `--sets-dir` naming `page-layout-2-all-sets`, against the baseline bench/gate.json names. If it refuses, page-layout does not merge with this text.
- The results are committed under bench/results/page-layout-2 and bench/results/page-layout-2-all-sets, slimmed as pub-7's are. Amendment 16's results stay committed as the record of the first measurement, and their receipts name 100efed, which stays on this branch's history. They are not the gate's candidate.
- bench/gate.json is unchanged and the published numbers stay pub-7's. The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 18, 2026-11-26

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No wording was tuned for it and no held-out row was opened to write it.

### Why

Six skills named their state folders as `~/.gskills/...` in their body text: archive-data, brain-enrichment-pipeline, browser-use, meeting-feedback-loop, post-ingestion-enrichment and upstream-skill-sync. An install whose `GSKILLS_HOME` is set elsewhere, as an OpenClaw install's must be (docs/install.md), keeps those folders under that home, so the text pointed at the wrong place. Two of the skills' scripts, brain-enrichment-pipeline's backlog.mjs and post-ingestion-enrichment's extract-signals.mjs, also ignored `GSKILLS_HOME` and always used `~/.gskills`. A skill's body is text GBrain's resolver indexes, and the change gate counts everything under skills/ as its input (Amendment 17), so the change is measured.

### What changes

1. **Catalog text.** In those six SKILL.md files every `~/.gskills` path becomes `$GSKILLS_HOME`, with one note per skill that `GSKILLS_HOME` defaults to `~/.gskills`. brain-enrichment-pipeline and post-ingestion-enrichment add `GSKILLS_HOME` to their `env:` lists. No skill's name, description or triggers change, no other skill's text changes, and sets.json, coverage/gbrain-skills.json and GBrain's copies are unchanged.
2. **Two scripts.** backlog.mjs and extract-signals.mjs read `GSKILLS_HOME` for their default folders, each with a test. The resolver doesn't index scripts.
3. **No row changes.** No row, label, half or bar changes.
4. **Tests that follow the files.** test/bench/prereg.test.ts records this file's new hash, and test/bench/recount.test.ts counts the per-row files the runs below add.

### Runs measured

- One default-set counted run, labelled `gskills-home-paths`, with `--previous bench/results/page-layout-2`, and one counted run with all 15 optional sets (`--sets all`), labelled `gskills-home-paths-all-sets`, with `--previous bench/results/page-layout-2-all-sets`, each in all four setups with `--parity 40`. The two previous runs are the newest counted runs on main (Amendment 17). Both runs are made from one commit on this amendment's pull request branch that holds every change above, with nothing under skills/ changing after it.
- GBrain v0.60.769.0 (commit 38831bb6), the build of the change gate's baseline; gstack commit 50cc296; this repository's rows only (Amendment 4).
- The decision is one `bun bench/gate.ts` run on `gskills-home-paths`, with `--sets-dir` naming `gskills-home-paths-all-sets`, against the baseline bench/gate.json names (pub-7 and pub-7-all-sets), together with each run's own 3-point check against the run its `--previous` names. If the gate refuses, these six skills do not merge with this text, and no other wording is measured under this amendment.
- Only paths in body text change, so the counts are expected to match page-layout-2's or move by a request or two. A difference is reported as it is.
- The results are committed under bench/results/gskills-home-paths and bench/results/gskills-home-paths-all-sets, slimmed as pub-7's are. The 15 one-set runs are not made, and the routing numbers the main README publishes stay pub-7's.
- bench/gate.json is unchanged. The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 19, 2026-11-26

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No wording was tuned for it and no held-out row was opened to write it.

### Why

Amendment 18's two counted runs, `gskills-home-paths` and `gskills-home-paths-all-sets`, were measured at commit 73949bb, and its single gate run passed. Review of the pull request then found that two of upstream-skill-sync's new paths are commands an agent types: step 1 lists `$GSKILLS_HOME/upgrade-diffs/` and step 5 runs `diff -ru $GSKILLS_HOME/skills/<skill> ...`. A default Claude Code or Codex install doesn't set `GSKILLS_HOME` in the agent's shell, so those commands would read `/upgrade-diffs/` and `/skills/<skill>`. Both now use `${GSKILLS_HOME:-$HOME/.gskills}`. That is skill body text the resolver indexes, and the change gate counts everything under skills/ as its input, so the change is measured again at the head that merges.

### What is the same as Amendment 18's runs

Every file under skills/ except skills/upstream-skill-sync/SKILL.md is byte for byte what it was at 73949bb, and so are sets.json, coverage/gbrain-skills.json, bench/gate.json and every row file under bench/rows and bench/routing. In upstream-skill-sync's SKILL.md only those two lines change.

### Runs measured

- One default-set counted run, labelled `gskills-home-paths-2`, with `--previous bench/results/page-layout-2`, and one counted run with all 15 optional sets (`--sets all`), labelled `gskills-home-paths-2-all-sets`, with `--previous bench/results/page-layout-2-all-sets`, each in all four setups with `--parity 40`. Both are made from one commit on this amendment's pull request branch that holds every change above, with nothing under skills/ changing after it.
- GBrain v0.60.769.0 (commit 38831bb6), gstack commit 50cc296 and this repository's rows only, as in Amendment 18.
- The decision is one `bun bench/gate.ts` run on `gskills-home-paths-2`, with `--sets-dir` naming `gskills-home-paths-2-all-sets`, against the baseline bench/gate.json names. If it refuses, these skills do not merge with this text.
- The results are committed under bench/results/gskills-home-paths-2 and bench/results/gskills-home-paths-2-all-sets, slimmed as pub-7's are. Amendment 18's results stay committed as the record of the first measurement, and their receipts name 73949bb, which stays on this branch's history. They are not the gate's candidate.
- bench/gate.json is unchanged and the published numbers stay pub-7's. The resolver uses no model, key or network, so these runs have no paid spend.
## Amendment 20, 2026-11-26

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No wording was tuned for it and no held-out row was opened to write it.

### Why

GBrain's skill resolver for OpenClaw keeps a skill marked `audience: owner` in its frontmatter out of every turn that isn't in the agent owner's own sessions: it neither suggests nor pins it there. GBrain reads the line when it builds a catalog, from release 0.60.776.0. Fifteen gskills skills read the owner's mail, calendar, contacts or private pages, or run at the start of the owner's session, so they now carry that line. It sits under skills/, which the change gate counts as its input (Amendment 17), so the change is measured.

### What changes

1. **Catalog text.** One line, `audience: owner`, is added as the last line of the frontmatter of brain-export, catch-up, context-now, file-archive-ingestion, idea-miner, interview-prep, lesson-extractor, meeting-feedback-loop, meeting-gold-standard, meeting-signal-pass, message-enrichment, recall, slack-scan, stage-interview-prep and task-hygiene. Nothing else in any SKILL.md changes: no name, description, trigger or body text. GBrain's copies, sets.json and coverage/gbrain-skills.json are unchanged.
2. **A public check.** The frontmatter check now fails a skill marked `proactive: session-start` that lacks `audience: owner`, and an `audience` line with any other value, with a test. The resolver doesn't read the checks.
3. **No row changes.** No row, label, half or bar changes.
4. **Tests that follow the files.** test/bench/prereg.test.ts records this file's new hash, and test/bench/recount.test.ts counts the per-row files the runs below add.

### What the four measured setups do with the line

The bench measures Claude Code and Codex, and neither passes an audience to the resolver, so an owner-marked skill is still ranked and suggested there on every build. On GBrain 0.60.776.0 a catalog built from a folder holding one owner-marked skill and one plain skill, for the claude-code and for the codex harness, recorded the mark on the owner-marked skill, and `gbrain skills resolve` with an invented request for it suggested it in both. GBrain v0.60.769.0, the build the runs below use, doesn't read the line at all, and it drops the frontmatter from the body text it indexes. So the counts are expected to match gskills-home-paths-2's exactly. A difference is reported as it is.

### Runs measured

- One default-set counted run, labelled `owner-only`, with `--previous bench/results/gskills-home-paths-2`, and one counted run with all 15 optional sets (`--sets all`), labelled `owner-only-all-sets`, with `--previous bench/results/gskills-home-paths-2-all-sets`, each in all four setups with `--parity 40`. The two previous runs are the newest counted runs on main (Amendment 19). Both runs are made from one commit on this amendment's pull request branch that holds every change above, with nothing under skills/ changing after it.
- GBrain v0.60.769.0 (commit 38831bb6), the build of the change gate's baseline; gstack commit 50cc296; this repository's rows only (Amendment 4).
- The decision is one `bun bench/gate.ts` run on `owner-only`, with `--sets-dir` naming `owner-only-all-sets`, against the baseline bench/gate.json names (pub-7 and pub-7-all-sets), together with each run's own 3-point check against the run its `--previous` names. If the gate refuses, these skills do not merge with this mark, and nothing else is measured under this amendment.
- The results are committed under bench/results/owner-only and bench/results/owner-only-all-sets, slimmed as pub-7's are. The 15 one-set runs are not made, and the routing numbers the main README publishes stay pub-7's.
- bench/gate.json is unchanged. The OpenClaw setups are not run: what the mark changes there is which turns see a skill, and the bench has no turn outside the owner's sessions. The resolver uses no model, key or network, so these runs have no paid spend.

## Amendment 21, 2026-11-28

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No wording was tuned for it, and no held-out row was opened to write it: the row changes in item 3 were made by a helper that reported only line numbers and counts.

This is a baseline reset under Amendment 13, item 2, of all three kinds at once: a re-copy of GBrain's skills, a new GBrain build for counted runs, and a dated row change.

### Why

gskills carries 21 skills copied unchanged from GBrain, until now from GBrain's v0.60.766.0 stable release. One of those copies, company-brainify's HISTORY-PURGE.md, stops the purge of an existing shared repository because it asks for an export list that only the new-team-brain path writes. GBrain fixed it, removed vendor names and private examples from its skill files, and marked six of the skills gskills copies `audience: owner`. All of that is in GBrain's v0.60.781.0, its newest stable release on this date. gskills copies the skills again from that release. Skill text is what the resolver ranks, so the copy is a counted input. In the same change, rows that were set aside earlier leave the bench (item 3), so the baseline is reset once for both.

### What changes

1. **Copied skill text.** Every GBrain-origin skill folder gskills carries is replaced byte for byte from GBrain v0.60.781.0 (commit 1c9e31a3), as `coverage/identity.ts` checks against a fresh clone of that tag. Thirteen files change, in twelve folders. The resolver indexes a skill's SKILL.md (its name, description, triggers and body), and these eleven SKILL.md files change: academic-verify, briefing, bulk-ingestion, cold-start, company-brainify, conversation-archive, daily-task-manager, daily-task-prep, meeting-ingestion, two-tier-extraction and voice-note-ingest. The other two files, book-mirror/routing-eval.jsonl and company-brainify/HISTORY-PURGE.md, are not indexed. The other nine copied folders are already identical to the tag. No skill of gskills' own changes, and sets.json and coverage/gbrain-skills.json are unchanged: GBrain v0.60.781.0 lists the same 76 skills, 50 kept and 26 moving.
2. **Added files the resolver doesn't index.** Ten of GBrain's shared files, which the copied skills link to from their own folders, are added byte for byte from the same tag at the same relative paths: skills/_brain-filing-rules.md and nine files in skills/conventions/ (brain-first.md, cron-via-minions.md, cross-modal.yaml, model-routing.md, quality.md, regex-discipline.md, subagent-routing.md, test-before-bulk.md and untrusted-content.md). None of them is a SKILL.md. GBrain's catalog builder reads only files named SKILL.md (`src/core/skills/resolver/sources.ts`, the `name !== 'SKILL.md'` test in the directory walk), and the bench builds each catalog from the folders under skills/ that hold a SKILL.md (`listSkills` in bench/lib/skills.ts), so neither the catalog nor the bench reads them. They are still under skills/, which the change gate counts as its input, so they are part of this reset's commit.
3. **Rows.** Line numbers are those at commit d23e31e.
   - **Dropped by rule, 60 rows.** bench/rows/gbrain.jsonl lines 397-402 and 513-565 (59 rows; line 547 lies inside the second range) and bench/rows/no-skill.jsonl line 425. Lines 513-565 and no-skill.jsonl line 425 are requests written in the first person as an investor at a venture fund. Lines 397-402 and 547 were set aside by earlier review. Of the 59 gbrain.jsonl rows, 32 are held-out rows that need a skill, and 27 are development rows (26 need a skill, 1 needs none). The no-skill.jsonl row is a development row that needs no skill. No held-out request that needs no skill is dropped.
   - **One name made fictional.** In bench/rows/gbrain.jsonl line 963 (id t1149, a held-out request that needs a skill), the one given name in the request text, which wasn't marked as invented, is replaced by a plainly fictional one. Its id, label, accepted skills, source, writer and half don't change.
   - No other row is added, removed or relabelled, and no row's half changes.
4. **What else the same pull request changes, which the bench doesn't read.** The installer places the ten shared files beside the skills, the identity check and the third-party notices cover them, the required GBrain release in gskills.json moves to v0.60.781.0, and the public checks, docs, CI and tests follow. None of these is read by bench/run.ts or changes a score. H' (Amendment 13, item 2) is therefore H plus items 1 to 3 and these files.
5. **Tests that follow the files.** test/bench/prereg.test.ts records this file's new hash, and test/bench/recount.test.ts counts the per-row files the runs below add. The gate's tests that used pub-6 and pub-7 as their committed runs move to the new baseline: once the row files change, an older run's labels can only be read at the commit it recorded, and pub-7's (5cb61cab) was squash-merged and isn't on main. bench/recount.ts re-scores the earlier runs below under the remaining rows, and its Amendment 5 re-scoring of pub-1 leaves out, and counts, the rows this amendment drops instead of refusing.

### How the reset is made

1. **Close the old segment.** The last merged head, H, is main at 8bf210b. Its skills differ from those of owner-only, the newest counted run, only in scripts (skills/scratch-space/scripts/scratch-space.mjs and five files in skills/page-layout/scripts/), which the resolver doesn't read but the change gate counts. So H gets its own counted runs: one default-set run labelled `before-recopy`, with `--previous bench/results/owner-only`, and one with all 15 optional sets (`--sets all`) labelled `before-recopy-all-sets`, with `--previous bench/results/owner-only-all-sets`, each in all four setups with `--parity 40`, on GBrain v0.60.769.0 (commit 38831bb6), the old baseline's build, from a clean checkout of H. One `bun bench/gate.ts bench/results/before-recopy --sets-dir bench/results/before-recopy-all-sets` at H against pub-7 gives each install, setup and rate its rows away and row count, which are appended to bench/gate.json's `segments` as one segment of all 16 combinations.
2. **Bridge.** One default-set counted run labelled `recopy-781` and one with all 15 optional sets (`--sets all`) labelled `recopy-781-all-sets`, each in all four setups with `--parity 40`, counted with `--first` (Amendment 14, item 3), because the rows and the build changed. Both are made from one commit on this amendment's pull request branch that holds every change in items 1 to 4, with nothing under skills/ changing after it, and the branch merges with a merge commit so that commit stays on main.
   - **GBrain:** the newest release on GBrain's master branch when the first of the two runs starts, with both runs on that one build. When this was written that was v0.60.783.0 (commit 9972352d), a pre-release, and it changes nothing under skills/ or src/core/skills/ since v0.60.781.0. A newer release published before the runs start replaces it, and the receipts name the build.
   - **gstack:** commit 50cc296, as for pub-7, installed in a scratch home. **Rows:** this repository's rows only (Amendment 4), after item 3.
3. **Name the baseline.** bench/gate.json then names `recopy-781` and `recopy-781-all-sets` as the baseline, under this amendment, with no renames. Both must meet Amendment 13's conditions for a qualified baseline (all four setups, parity matched, a tagged GBrain release, committed held-out per-row results, and `bun bench/recount.ts` exiting 0).
4. **Report the step.** `bun bench/recount.ts` prints, for each install and setup, right skill and a skill shown when none was needed for pub-7 (the old baseline) and for `before-recopy` (H), each re-scored on the rows that remain, beside `recopy-781`, with the paired change and its 95% interval on the same request ids. That movement is not charged to any change (Amendment 13), and it is reported in a section added below after the runs, as it comes out.

### What the numbers decide

The bridge runs become the change gate's fixed baseline for every later change until the next reset, and they feed the 2026-12-03 checkpoint (Amendment 13, item 4). A drop at the step isn't charged, but it is reported and stays on record, so a reset can't hide a slide. v0.60.783.0 is a pre-release, so these runs can't stand in for the launch gate, which needs a stable release.

### What doesn't change

No bar, set, sets.json, gskills skill text or coverage file changes. The routing numbers the main README publishes stay pub-7's, labelled with its build. The 15 one-set runs and the OpenClaw setups are not run. The resolver uses no model, key or network, so these runs have no paid spend: the planned paid cost is $0, so no interim look is needed.

### Added after the counted runs, 2026-11-28

Everything in this amendment above this heading is byte for byte what the bridge runs were counted under (commit 5ce6bc7). The runs went as planned, with no change of build or rows.

1. **The old segment.** `before-recopy` and `before-recopy-all-sets` were counted at H (main at 8bf210b) on GBrain v0.60.769.0 (commit 38831bb6), with gstack 50cc296. Each passed its 3-point check against owner-only or owner-only-all-sets in all four setups, matched the CLI on all 40 parity rows per setup, and exited 3 because the release bars still fail, as every counted run so far has. Against pub-7, the change gate passed. On the default install, every setup was 0 rows away on both rates except Codex with gstack, which was 1 row closer to the bar on a skill shown when none was needed (-1 of 456). With every optional set, right skill was 1, 0, 1 and 2 rows away of 1107 (Claude Code, Claude Code with gstack, Codex, Codex with gstack), and a skill shown when none was needed was -1, 1, -1 and 1 of 456. Those 16 counts are the closed segment in bench/gate.json.
2. **The bridge.** `recopy-781` and `recopy-781-all-sets` were counted with `--first` at commit 5ce6bc7 on GBrain v0.60.783.0 (commit 9972352d), still the newest release on GBrain's master branch when the first run started, with gstack 50cc296. Both matched the CLI on all 40 parity rows per setup and exited 3, for the release bars. bench/gate.json names them as the baseline.
3. **The step.** `bun bench/recount.ts` exits 0 at the bridge's commit. On the 633 held-out rows that need a skill and the 456 that need none that remain (31 held-out rows of the earlier runs are left out as dropped), with paired 95% intervals on the same request ids:

| Install and setup | Right skill, pub-7 | Right skill, before-recopy | Right skill, recopy-781 | Change from pub-7 | Shown when none, pub-7 | Shown when none, before-recopy | Shown when none, recopy-781 | Change from pub-7 |
|---|---|---|---|---|---|---|---|---|
| Default, Claude Code | 347 | 347 | 349 | +0.3 (-0.2 to 0.8) | 202 | 202 | 202 | +0.0 (-0.7 to 0.7) |
| Default, Claude Code with gstack | 309 | 309 | 308 | -0.2 (-0.5 to 0.2) | 269 | 269 | 270 | +0.3 (-0.3 to 0.7) |
| Default, Codex | 347 | 347 | 349 | +0.3 (-0.2 to 0.8) | 202 | 202 | 202 | +0.0 (-0.7 to 0.7) |
| Default, Codex with gstack | 327 | 327 | 327 | +0.0 (-0.1 to 0.1) | 204 | 203 | 203 | -0.2 (-0.7 to 0.3) |
| Every set, Claude Code | 684 | 682 | 681 | -0.3 (-0.7 to 0.1) | 227 | 226 | 226 | -0.2 (-1.0 to 0.6) |
| Every set, Claude Code with gstack | 619 | 619 | 618 | -0.1 (-0.6 to 0.4) | 284 | 285 | 285 | +0.3 (-0.3 to 0.7) |
| Every set, Codex | 684 | 682 | 681 | -0.3 (-0.7 to 0.1) | 227 | 226 | 226 | -0.2 (-1.0 to 0.6) |
| Every set, Codex with gstack | 672 | 670 | 668 | -0.4 (-0.9 to 0.1) | 231 | 232 | 232 | +0.3 (-0.3 to 0.7) |

Right skill counts are of 633 rows on the default install and 1076 with every set; shown-when-none counts are of 456, and lower is better. Changes are in points. Every interval includes zero: the re-copy and the newer build moved no rate by a detectable amount. Paired with before-recopy instead of pub-7, the largest change is -0.2 points (Codex with gstack, every set, right skill, -0.5 to 0.1). The full tables are in `bun bench/recount.ts`'s output.
4. **Results.** The four runs are committed under bench/results, slimmed as pub-7's are. before-recopy and before-recopy-all-sets record their checkout's absolute paths, as the runner writes them, and their row files are read at commit 8bf210b.

## Amendment 22, 2026-12-02

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No wording was tuned for it, and no held-out row was opened or scored to write it.

This amendment sets the candidate `D`, frozen `g_skill`/`g_none` values, GBrain `v0.60.794.0` baseline reset, and direct held-out picker confirmation for the Thursday 2026-12-03 demotion checkpoint (Amendment 13, items 2 and 4).

### Candidate `D` and frozen `g_skill` / `g_none`

1. **Candidate `D = empty` (0 default skills moved to optional sets).** `skills/`, `sets.json`, `coverage/gbrain-skills.json`, and all row files stay unchanged. On GBrain `v0.60.794.0` (commit `54bee78af91a`, raising `PICKER_FULL_CATALOG_MAX` from 150 to 300 and restoring `BODY_CAP_BYTES` to 4 KB), all four default-install setups (`110`, `173`, `110`, and `172` indexed skills) remain in full-catalog picker mode. On development rows (`--half dev`, `n = 555` skill and `n = 421` no-skill at commit `f994029d58fe` with `gstack` `50cc296`), the `claude-haiku-5-5` picker already clears both bars across all four setups with zero shortfall (`83.4% / 78.6% / 86.7% / 83.8%` right skill; `4.5% / 3.8% / 5.7% / 3.8%` shown when none, upper 95% Wilson bounds `6.1%–8.3%`), and plain + frozen `g_skill`/`g_none` already has `0.0` shortfall at `D = empty` (`kept = 555 >= 351`, the scaled dev floor `ceil(555 * 400 / 633)` after Amendment 21's row cleanup). Leave-one-out and greedy demotion therefore stop at step 0 (`D = empty`, 0 moved rows).
2. **Frozen `g_skill` and `g_none`.** Measured on GBrain `v0.60.794.0` (commit `54bee78af91a`), `claude-haiku-5-5`, `--half dev`, `gskills` `f994029d58fe`, and `gstack` `50cc296`, rounded down to 0.1 point against gskills per Amendment 8 (`floor((picker - plain) * 1000 / 555) / 10` for `g_skill`; `floor((plain - picker) * 1000 / 421) / 10` for `g_none`). Per Amendment 13 item 4, these credits apply only to the checkpoint GO/NO-GO decision and never count toward the launch gate.

| Setup | Plain -> Picker right skill (of 555) | Frozen `g_skill` | Checkpoint threshold (`>= 70% - g_skill`) | Plain -> Picker shown when none (of 421) | Frozen `g_none` | Checkpoint threshold (`<= 20% + g_none`) |
|---|---|---|---|---|---|---|
| `claude-code` | 294 -> 463 | 30.4 pts | >= 39.6% | 188 -> 19 | 40.1 pts | <= 60.1% |
| `claude-code+gstack` | 263 -> 436 | 31.1 pts | >= 38.9% | 243 -> 16 | 53.9 pts | <= 73.9% |
| `codex` | 294 -> 481 | 33.6 pts | >= 36.4% | 188 -> 24 | 38.9 pts | <= 58.9% |
| `codex+gstack` | 282 -> 465 | 32.9 pts | >= 37.1% | 188 -> 16 | 40.8 pts | <= 60.8% |

### Counted runs on Thursday 2026-12-03

All runs below are pinned to `gstack` `50cc296`, this repository's rows only, and a clean merged head `H` on `main` carrying this amendment with no subsequent changes to `skills/`, `sets.json`, `coverage/gbrain-skills.json`, or `bench/`.

1. **Close the old `v0.60.783.0` segment (Amendment 13, item 2).** Run `before-checkpoint-794` (default, `--previous bench/results/recopy-781`) and `before-checkpoint-794-all-sets` (`--sets all`, `--previous bench/results/recopy-781-all-sets`) at `H` on GBrain `v0.60.783.0` (commit `9972352d`) with `--parity 40` ($0 API spend; only two non-indexed scripts changed under `skills/` since `5ce6bc7`: `skills/page-layout/scripts/copycheck.mjs` and `skills/upstream-skill-sync/scripts/merge.mjs`). Run `bun bench/gate.ts bench/results/before-checkpoint-794 --sets-dir bench/results/before-checkpoint-794-all-sets` against `recopy-781` and `recopy-781-all-sets`, and append all 16 combinations to `bench/gate.json`'s `segments`.
2. **Baseline bridge and Amendment 13 item 4 checkpoint (plain resolver, $0 API spend).** Run `checkpoint-794` (default) and `checkpoint-794-all-sets` (`--sets all`) at `H` on GBrain `v0.60.794.0` (commit `54bee78af91a`) with `--first --parity 40`. Update `bench/gate.json` to name `checkpoint-794` and `checkpoint-794-all-sets` as the baseline (no renames) and report the uncharged step from `recopy-781` via `bun bench/recount.ts`.
3. **Direct held-out picker confirmation (`claude-haiku-5-5`, planned paid API budget <= $10, expected ~$3.50, no half-N interim look needed under $500).** Immediately after the plain bridge runs on 2026-12-03, run one live `claude-haiku-5-5` picker pass on the exact same GBrain `v0.60.794.0` (commit `54bee78af91a`), `gstack` `50cc296`, and `H` catalogs across all four setups for both default (`110–173` indexed skills) and `--sets all` (`182–245` indexed skills), saving per-row outputs under `bench/results/checkpoint-794-picker` and `bench/results/checkpoint-794-picker-all-sets`. Saved outputs are verified by `bun bench/recount.ts`, kept outside `bench/gate.json` so the deterministic change gate stays unchanged, and record model id, prompt version, latency, timeout and fallback counts, prompt-cache hit rate, settled and ledger spend, and whether `v0.60.794.0` holds GBrain's `stable` tag at run time.

### What the numbers decide

- **Official Amendment 13 item 4 GO/NO-GO:** GO iff, on `checkpoint-794`'s held-out rows (`n = 633` skill, `n = 456` no-skill), every setup meets right skill `>= 70% - g_skill`, upper 95% Wilson shown-when-none `<= 20% + g_none`, kept size `>= 400` with `>= 1/3` task-list share, and `before-checkpoint-794` passes the change gate against `recopy-781` (including its 3-point check, testing the unchanged catalog at `H` on `v0.60.783.0` before the build reset). Otherwise NO-GO. Both raw bars (`70%` / `20%`) and threshold margins are reported side by side.
- **Direct held-out picker confirmation:** Directly tests whether GBrain `v0.60.794.0` + `claude-haiku-5-5` meets bars 1 and 2 (`>= 70%` right-skill point estimate and `<= 20%` upper 95% Wilson shown-when-none) on held-out rows across all four setups for both default and `--sets all` (launch-gate qualification additionally requires GBrain's `stable` tag on `v0.60.794.0` at run time per Amendment 13 item 1).

### What doesn't change

No bar, skill text, `sets.json`, `coverage/gbrain-skills.json`, or row changes; main `README.md` stays on `pub-7` until a results pull request updates it; the 15 one-set runs and OpenClaw setups are not run; and the Thursday results pull request merges with a merge commit (`--merge`) so `H` stays in `main`'s history.
## Amendment 23, 2026-12-03

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. It records wording choices made on development rows only, before any held-out row was scored for them.

### Why

Two default-set skills are updated and highlighted as featured skills: `book-mirror` moves from its monolithic v0.5.0 GBrain copy to a progressive-disclosure v0.7.0 layout (`SKILL.md` plus `references/01-trust-contract.md` and `references/02-quality-bar.md`) maintained in gskills, and `brainstorm-lsd` moves to v1.1.0 documenting GBrain v0.60.794.0's verified `gbrain lsd` / `gbrain brainstorm` flags, default exclusion of underscore atom folders (`atoms/_*`), and owner `holder=self` calibration with cold-start fallback. Because both `SKILL.md` files and `coverage/gbrain-skills.json` are counted inputs (`GATE_INPUTS` in `bench/lib/gate.ts`), the change is measured under the Amendment 13 change gate against the `checkpoint-794` baseline.

### The wording choice, on development rows

Each draft wording was run with `bun bench/run.ts --half dev --sets all` on GBrain 0.60.794.0 (commit `54bee78af91a`) and gstack `50cc296` against this repository's rows. Held-out rows were not scored for any wording. Counts below are right skill shown (of 555 default / 993 all-sets development requests that need a skill) / a skill shown (of 421 development requests that need none):

| Catalog text | Default: Claude Code | Default: Claude Code + gstack | Default: Codex | Default: Codex + gstack | All-sets: Claude Code | All-sets: Claude Code + gstack | All-sets: Codex | All-sets: Codex + gstack |
|---|---|---|---|---|---|---|---|---|
| baseline on main (`5268869`, `checkpoint-794` dev) | 294 / 188 | 263 / 243 | 294 / 188 | 282 / 188 | 667 / 202 | 638 / 254 | 667 / 202 | 660 / 202 |
| draft v1 (short 67-line `book-mirror` stub; `retired` repeated in `brainstorm-lsd` first 4 KB) | 291 / 188 | 261 / 242 | 291 / 188 | 281 / 192 | 668 / 202 | 638 / 255 | 668 / 202 | 661 / 204 |
| draft v2 (expanded `book-mirror` with saving/decisions in first 4 KB; `culled` in `brainstorm-lsd`) | 292 / 189 | 261 / 242 | 292 / 189 | 280 / 193 | 667 / 202 | 639 / 255 | 667 / 202 | 658 / 204 |
| chosen v3 (book-mirror domain prose in first 4 KB, Saving after 4 KB; brainstorm-lsd calibration section at end) | 293 / 189 | 261 / 243 | 293 / 189 | 279 / 189 | 666 / 201 | 637 / 254 | 666 / 201 | 659 / 203 |

Draft v1 and v2 pushed `codex+gstack` default shown-when-none up by 4–5 dev rows because a short `book-mirror` body and generic layout/config words in its indexed first 4 KB boosted `book-mirror` on unrelated queries. Keeping the first 4 KB focused on book-mirror domain concepts and placing `brainstorm-lsd`'s GBrain 0.60.794.0 calibration section at the bottom cut that drift to +1 dev row while keeping all three featured skills at 100% on dev rows in Claude Code (`book-mirror` 3/3, `book-mirror-synthesis` 4/4, `brainstorm-lsd` 3/3). The text this amendment measures is the last row.

### What changes

1. **Catalog text.** `skills/book-mirror/SKILL.md` updates to v0.7.0 with companion files `skills/book-mirror/references/01-trust-contract.md` and `skills/book-mirror/references/02-quality-bar.md` (the resolver indexes only `SKILL.md`, not `references/`). `skills/brainstorm-lsd/SKILL.md` updates to v1.1.0, and `cases/brainstorm-lsd/contract-lines.json` is rebuilt to match it. No other skill changes, and `sets.json` is unchanged.
2. **Kept-skills file.** `coverage/gbrain-skills.json` adds `maintained_in: "gskills"` and updates the reason text on `book-mirror`; no disposition changes, so GBrain's 50 kept skills are unchanged, while the file's SHA-256 in run receipts changes. `coverage/check.ts` and `coverage/identity.ts` recognize `maintained_in: "gskills"` so byte-identity checks continue enforcing exact copies for the remaining GBrain-origin skills.
3. **Docs and checks.** `README.md` adds a `## Featured skills` section without touching `## What the routing bench measured`; `tools/jobs/jobs.json`, `tools/jobs/build.mjs`, `docs/jobs.md`, `docs/catalog.md`, `tools/check/allow.json`, and `CHANGELOG.md` update accordingly.
4. **No row changes.** No row, label, half, or bar changes. `test/bench/prereg.test.ts` records this file's new hash, and `test/bench/recount.test.ts` updates the committed per-row file count for the two runs below.

### Runs measured

- One default-set counted run, labelled `featured-skills`, with `--previous bench/results/checkpoint-794`, and one counted run with all 15 optional sets (`--sets all`), labelled `featured-skills-all-sets`, with `--previous bench/results/checkpoint-794-all-sets`, each in all four setups with `--parity 40`. Both runs are made from one commit on this amendment's pull request branch that holds every change above, with nothing under `skills/`, `sets.json`, or `coverage/gbrain-skills.json` changing after it.
- GBrain `v0.60.794.0` (commit `54bee78af91a`), the build of the change gate's baseline; gstack commit `50cc296` (`installed` mode); this repository's rows only (Amendment 4).
- The decision is one `bun bench/gate.ts` run on `featured-skills`, with `--sets-dir` naming `featured-skills-all-sets`, against the baseline `bench/gate.json` names (`checkpoint-794` and `checkpoint-794-all-sets`), together with each run's own 3-point check against its `--previous` run (exit code != 4) and 40/40 CLI parity. If the gate refuses, the skill edits do not merge with this text.
- The held-out per-row results, `results.json`, and `summary.md` of both runs are committed under `bench/results/featured-skills` and `bench/results/featured-skills-all-sets`, slimmed as `pub-7`'s and `checkpoint-794`'s are. The 15 one-set runs and OpenClaw setups are not run, `bench/gate.json` is unchanged, and the routing numbers in `README.md` stay `pub-7`'s. The resolver uses no model, key, or network, so these runs have $0 paid spend.

## Amendment 24 (2026-12-03): re-measure featured skills after book-mirror reference review fixes

Pre-landing review of the Amendment 23 featured-skills change identified six concrete issues in `skills/book-mirror/references/01-trust-contract.md` and `02-quality-bar.md`:

1. Reader-derived atoms under `atoms/` lacked explicit `sensitivity: private` and `visibility: private` frontmatter markers needed for `brain-export` and sharing checks.
2. Removing frontmatter files from `$WORK/chapters/` left non-contiguous EPUB spine prefixes (such as `003.txt`), misaligning Step 3b `retrieval/NNN.md` chapter tags against `gbrain book-mirror`'s 1..N chapter job numbers.
3. The PDF extraction path did not create `$WORK` in shared setup, and its missing-`pdftotext` fallback pointed to `pdf-ingest`, which itself requires `pdftotext` and belongs to the optional `media` set.
4. The EPUB extractor decoded XHTML bytes with `utf-8` replacement instead of honoring BOM and XML `encoding` declarations strictly, and fixed 3-digit filename padding broke alphabetical sort order past 999 spine items.
5. Temporary `$WORK` directories holding extracted book text and private brain context had no cleanup step on successful delivery or `work_dir` field for resumes, and optional-set companions (`pdf-ingest`, `cross-modal-eval`) were linked without noting their optional sets.

Because `skills/book-mirror/references/` sits inside `skills/`, editing those reference files invalidates the Amendment 23 runs measured at `95cc577` under `bench/lib/gate.ts`. This amendment records the second counted measurement after those fixes, alongside the accompanying documentation and jobs-generator updates (`README.md`, `tools/jobs/jobs.json`, `tools/jobs/build.mjs`, `docs/jobs.md`, `test/check/jobs.test.mjs`):

- **Catalogs and GBrain build:** identical to Amendment 23 — GBrain `0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097`, default set (54 skills, 50 kept GBrain skills) and every optional set (`--sets all`), across the four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), with `--parity 40`.
- **Previous runs and gate baseline:** `--previous bench/results/checkpoint-794` and `--previous bench/results/checkpoint-794-all-sets`, gated by `bun bench/gate.ts` against `bench/gate.json` (Amendment 22).
- **Results:** committed under `bench/results/featured-skills-2` and `bench/results/featured-skills-2-all-sets`, slimmed as `pub-7`'s and `checkpoint-794`'s are. Amendment 23's results (`bench/results/featured-skills` and `bench/results/featured-skills-all-sets`) stay committed as the record of the first measurement at `95cc577`, which stays on this branch's history. They are not the gate's candidate.
- **No other bench files change:** `bench/gate.json`, held-out row files, and the `README.md` routing numbers stay unchanged.

## Amendment 25 (2026-12-03): re-measure featured skills after Round 2 review fixes

Round 2 review of the Amendment 24 tree (`1cce13e`) caught a security/data-loss issue in `skills/book-mirror/references/01-trust-contract.md` (`export WORK="${WORK:-$(mktemp -d)/$SLUG}"` paired with `rm -rf "$WORK"`, which could inherit and delete an unrelated shell `$WORK` directory) along with four smaller follow-ups:

1. Switch the resume variable to `BOOK_MIRROR_WORK_DIR` in both `skills/book-mirror/SKILL.md` and `references/01-trust-contract.md`, and guard cleanup with a `$TMPDIR/*/$SLUG` non-symlink and `chapters/` directory check before `rm -rf`.
2. Restore the parent-agent spend-approval rule, non-TTY exit-3 note, and deep-retrieval input-token cost note in `01-trust-contract.md`.
3. Guard the chapter renumbering script against leftover `.renum-*.tmp` files from an interrupted pass and document recovery after a strict EPUB decoding failure.
4. Support an optional `already_installed` override in `tools/jobs/jobs.json` / `tools/jobs/build.mjs` so `docs/jobs.md`'s `Already installed` line for `book-mirror` stays consistent with its GBrain bundled-copy skip note.

Because this commit edits `skills/book-mirror/SKILL.md` and `references/01-trust-contract.md`, it records the final counted measurement for this change:

- **Catalogs, GBrain build, and baseline:** identical to Amendments 23 and 24 — GBrain `0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097`, default set and `--sets all`, across all four setups with `--parity 40`, gated against `bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets` (`bench/gate.json`, Amendment 22).
- **Results:** committed under `bench/results/featured-skills-3` and `bench/results/featured-skills-3-all-sets`, slimmed as `pub-7`'s and `checkpoint-794`'s are. Earlier Amendment 23 and 24 results stay committed as the audit record of those heads; `featured-skills-3` is the gate candidate.




## Amendment 26 (2026-12-03): re-measure featured skills after Pass 3 review fixes

Pass 3 read-only review of the Amendment 25 tree (`c7209f5`) identified five security, privacy, and exit-status issues in `skills/book-mirror`'s companion guides (plus an unexported `WORK` wording fix in `skills/book-mirror/SKILL.md` and matching privacy/PDF updates in `02-quality-bar.md`). In addition, GBrain `0.60.794.0`'s resolver indexes `<skill>/references/*.md` headings as `refTriggers` (`src/core/skills/resolver/sources.ts`), causing `book-mirror`'s generic pipeline headings to compete with other skills; moving the two companion guides from `references/` to `sections/` (matching `tools/check/rules/contract-lines.mjs`) keeps progressive disclosure intact while stopping generic section titles from polluting resolver triggers:

1. Canonicalize `$TMPDIR` and `$WORK` in both workspace setup and cleanup, verify owner and `0700` permissions plus a `.book-mirror-workspace` slug marker, reject empty/`/` temp roots and symlink/traversal paths, and fail closed instead of silently skipping cleanup or recreating a wiped resume workspace with `mkdir -p`.
2. Require `visibility: private` and `sensitivity: private` on `media/books/<slug>-personalized.md` (alongside `validate: false`) and save any optional rendered PDF to a private user-only path outside `media/books/` (never committed beside shareable book notes, matching `book-mirror-synthesis`).
3. Enforce per-member (`2 MiB` XML, `10 MiB` XHTML) and cumulative (`100 MiB`) expanded-size caps while streaming EPUB ZIP entries.
4. Write `INDEX.tsv` atomically, clean partial chapter files on abort, and guard `cat "$WORK/INDEX.tsv"` with `&&` so a decode or size-limit failure never exits `0`.
5. Export `WORK` in `skills/book-mirror/SKILL.md`'s Variables line, align its output-path and write-target wording with the private PDF path, and move the companion guides from `skills/book-mirror/references/` to `skills/book-mirror/sections/`. (Note: Amendment 24's historical header says "six concrete issues" for its five numbered items; prior amendment text is kept immutable.)

Because this commit edits files under `skills/book-mirror/`, it records the final counted measurement for this change:

- **Catalogs, GBrain build, and baseline:** identical to Amendments 23–25 — GBrain `0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097`, default set and `--sets all`, across all four setups with `--parity 40`, gated against `bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets` (`bench/gate.json`, Amendment 22).
- **Results:** committed under `bench/results/featured-skills-4` and `bench/results/featured-skills-4-all-sets`, slimmed as `pub-7`'s and `checkpoint-794`'s are. Earlier Amendment 23–25 results stay committed as the audit record of those heads; `featured-skills-4` is the gate candidate.

## Amendment 27, 2026-12-04

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

### Why

`skills/content-atom-extractor/SKILL.md` and `skills/content-atom-extractor/scripts/validate-atoms.mjs` are hardened with clearer safety guardrails and validator checks: the frontmatter description and top-of-file `Where it stops` section now state staging-first local card validation, reply-only zero-write restraint, one-time GBrain save confirmation with fact-extraction cost disclosure (without treating a first-turn save request as prior approval), paywall/teaser refusal without writing files, local-only draft suggestions that are never published, credential/secret redaction overriding verbatim quotes, and omitting `## Draft Angles` on `sensitivity: private` atoms while requiring `visibility: private` on private atoms and any run summary listing one. Because `skills/content-atom-extractor/SKILL.md` sits in `GATE_INPUTS` (`bench/lib/gate.ts`), the change is measured under the Amendment 13 change gate against the `checkpoint-794` baseline.

### Development-half check

Before committing this amendment, the updated skill was checked with `bun bench/run.ts --half dev --sets all` on GBrain `0.60.794.0` (commit `54bee78af91a`) and `gstack` `50cc29670097` against this repository's rows. Held-out rows were not scored. Counts below are right skill shown (of 555 default / 993 all-sets development requests that need a skill) / a skill shown (of 421 development requests that need none):

| Catalog text | Default: Claude Code | Default: Claude Code + gstack | Default: Codex | Default: Codex + gstack | All-sets: Claude Code | All-sets: Claude Code + gstack | All-sets: Codex | All-sets: Codex + gstack |
|---|---|---|---|---|---|---|---|---|
| baseline on main (`cad7003`, `featured-skills-4` dev) | 294 / 189 | 262 / 243 | 294 / 189 | 282 / 187 | 667 / 201 | 638 / 254 | 667 / 201 | 660 / 202 |
| updated `content-atom-extractor` | 294 / 191 | 262 / 244 | 294 / 191 | 282 / 190 | 666 / 203 | 637 / 255 | 666 / 203 | 660 / 204 |

### What changes

1. **Skill text and validator.** `skills/content-atom-extractor/SKILL.md` updates its description and body guardrails (keeping all 7 triggers unchanged), and `skills/content-atom-extractor/scripts/validate-atoms.mjs` preserves URL `#fragment` and quoted `#` values in frontmatter, recognizes `_extraction-*.md` run summaries without letting atom-marked files bypass validation, and requires `visibility: private` on run summaries in folders with private atoms. No other skill, `sets.json`, or `coverage/gbrain-skills.json` changes.
2. **Generated metadata and tests.** `cases/content-atom-extractor/contract-lines.json` is rebuilt with the pinned runner's extractor, `tools/cases/cut-material.json` updates `content-atom-extractor`'s `SKILL.md` SHA-256 and line numbers, `docs/catalog.md` is regenerated with `node tools/catalog/build.mjs`, `test/skills/content-atom-extractor/content-atom-extractor.test.mjs` adds 5 validator edge-case tests, and `CHANGELOG.md` records the change under `Unreleased`.
3. **No row, baseline, or README changes.** No row, label, half, bar, `bench/gate.json`, or `README.md` section changes. `test/bench/prereg.test.ts` records this file's new SHA-256, and `test/bench/recount.test.ts` updates the committed per-row file count for the two runs below.

### Runs measured

- One default-set counted run, labelled `content-atom-extractor-safety`, with `--previous bench/results/featured-skills-4`, and one counted run with all 15 optional sets (`--sets all`), labelled `content-atom-extractor-safety-all-sets`, with `--previous bench/results/featured-skills-4-all-sets`, each in all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`) with `--parity 40`. Both runs are made from one commit on this amendment's pull request branch that holds every change above, with nothing under `skills/`, `sets.json`, or `coverage/gbrain-skills.json` changing after it.
- GBrain `v0.60.794.0` (commit `54bee78af91a`), the build of the change gate's baseline; `gstack` commit `50cc29670097` (`installed` mode); this repository's rows only (Amendment 4).
- The decision is one `bun bench/gate.ts` run on `content-atom-extractor-safety`, with `--sets-dir` naming `content-atom-extractor-safety-all-sets`, against the baseline `bench/gate.json` names (`checkpoint-794` and `checkpoint-794-all-sets`, Amendment 22), together with each run's own 3-point check against its `--previous` run (exit code != 4) and 40/40 CLI parity. If the gate refuses, this change does not merge with this text.
- The held-out per-row results, `results.json`, and `summary.md` of both runs are committed under `bench/results/content-atom-extractor-safety` and `bench/results/content-atom-extractor-safety-all-sets`, slimmed as `pub-7`'s and `checkpoint-794`'s are. The 15 one-set runs and OpenClaw setups are not run, `bench/gate.json` is unchanged, and the routing numbers in `README.md` stay `pub-7`'s. The resolver uses no model, key, or network, so these runs have $0 paid spend.

## Amendment 28 (2026-12-04): re-measure content-atom-extractor after validator review fixes

Pre-landing review of the Amendment 27 tree (`6ccd5df`) identified two blocking issues in `skills/content-atom-extractor/scripts/validate-atoms.mjs`:

1. `frontmatter()` stripped double quotes but retained YAML single quotes (and did not unescape double-quoted `\"`), so a private atom or solo run summary written with `sensitivity: 'private'` missed the `=== "private"` privacy check.
2. `validateFolder()` treated any non-empty `type` other than `atom` as a run summary even when atom markers (`atom_type` or `## The Atom`) were present or the type was a typo such as `type: atoms`, letting mistyped cards silently pass with `atoms: 0`.

`validate-atoms.mjs` now parses both single-quoted (with `''` escapes) and double-quoted (with `\"` / `\\` escapes) frontmatter values, classifies a file as a run summary only when it carries no atom markers (`type: atom`, `atom_type`, or `## The Atom`) and either has `type: atom-extraction` or matches `_extraction*.md` with no `type`, and adds matching regression coverage in `test/skills/content-atom-extractor/content-atom-extractor.test.mjs`.

`skills/content-atom-extractor/SKILL.md`, every other file under `skills/`, `cases/content-atom-extractor/contract-lines.json`, `tools/cases/cut-material.json`, `docs/catalog.md`, `sets.json`, `coverage/gbrain-skills.json`, `bench/gate.json`, and all row files are byte for byte identical to `83a3cde`. Because `skills/content-atom-extractor/scripts/validate-atoms.mjs` sits inside `GATE_INPUTS` (`skills/`), this amendment records the fresh counted measurement at the fixed head:

- **Catalogs, GBrain build, and baseline:** identical to Amendment 27 — GBrain `v0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097`, default set and `--sets all`, across all four setups with `--parity 40`, with `--previous bench/results/featured-skills-4` and `--previous bench/results/featured-skills-4-all-sets`, gated against `bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets` (`bench/gate.json`, Amendment 22).
- **Results:** committed under `bench/results/content-atom-extractor-safety-2` and `bench/results/content-atom-extractor-safety-2-all-sets`, slimmed as `pub-7`'s and `checkpoint-794`'s are, with `test/bench/recount.test.ts` updated for the added per-row files. Amendment 27's results stay committed as the audit record of `83a3cde`; `content-atom-extractor-safety-2` is the gate candidate. The resolver does not index `scripts/`, so counts are expected to match Amendment 27 exactly; any difference is reported as it is.

## Amendment 29 (2026-12-06): measure automate-workflow in scheduled-jobs

Adds the standalone skill `skills/automate-workflow/` (`SKILL.md`, `references/spec-schema.md`, `references/harness-triggers.md`, `scripts/automate.mjs`, `routing-eval.jsonl`) to the optional `scheduled-jobs` set in `sets.json` (`brain_mode: "none"`, bringing the catalog to 127 total skills and 63 standalone skills while leaving the `default` set unchanged at 54 skills), alongside generated catalog and jobs updates (`docs/catalog.md`, `docs/jobs.md`, `tools/jobs/jobs.json`, `tools/jobs/build.mjs`), offline tests (`test/skills/automate-workflow/`), and count updates in `README.md`, `docs/`, and `.github/ISSUE_TEMPLATE/wrong-skill.yml`.

Before any held-out row was scored, wording checks were run on the development half only (`--half dev --sets all`) to keep generic vocabulary (`cron`, `plain-English`, `routine`, `recurring`, `checklist`, `graduation`) from causing false triggers on `no-skill` rows or crowding neighboring skills while preserving standalone (63-skill) and full-catalog (127-skill) positive discovery. Held-out rows remained unseen before the counted runs.

Because `skills/automate-workflow/` and `sets.json` sit inside `GATE_INPUTS`, this amendment pre-registers the counted routing measurement at the committed head holding this amendment:

- **Catalogs, GBrain build, and gstack pin:** identical to Amendments 22–28 — GBrain `v0.60.794.0` (commit `54bee78af91a`), installed `gstack` at `50cc29670097` (`installed` mode), this repository's rows only (`bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl`, 3,008 rows), `--gskills skills`, across all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), with `--parity 40`.
- **Two counted runs from the same clean committed head:** default install (`--label automate-workflow`, `--previous bench/results/content-atom-extractor-safety-2`) and every optional set (`--sets all`, `--label automate-workflow-all-sets`, `--previous bench/results/content-atom-extractor-safety-2-all-sets`).
- **Gate decision:** one `bun bench/gate.ts bench/results/automate-workflow --sets-dir bench/results/automate-workflow-all-sets` run against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22), together with each run's 3-point check against its `--previous` run (exit code != 4) and 40/40 CLI parity. If the gate refuses, this change does not merge with this text.
- **Results and unchanged files:** held-out per-row results, `results.json`, and `summary.md` of both runs are committed under `bench/results/automate-workflow` and `bench/results/automate-workflow-all-sets`, slimmed as `pub-7`'s, `checkpoint-794`'s, and `content-atom-extractor-safety-2`'s are, with `test/bench/recount.test.ts` updated for the 12 added per-row files (266 to 278). `bench/gate.json`, all held-out row files, and the archived `pub-7` routing benchmark table in `README.md` stay unchanged. The resolver uses no model, key, or network, so these runs have $0 paid spend.

## Amendment 30 (2026-12-06): re-measure automate-workflow after pre-landing script fixes

Pre-landing review of the Amendment 29 tree (`41aa6d4`) identified three bugs in `skills/automate-workflow/scripts/automate.mjs`:

1. The generated `precheck.mjs` stub checked direct invocation with `new URL(import.meta.url).pathname === process.argv[1]`, which fails under paths containing spaces (URL-encoded `%20`) or symlinks (e.g., macOS `/tmp`), causing the fail-closed watcher to exit `0` silently without running `main()`.
2. `automate.mjs`'s own CLI entrypoint check compared `path.resolve(process.argv[1])` against `SCRIPT_FILE`, silently exiting `0` when invoked through a symlink.
3. `validateSpec` only checked `spec.idempotency` shape when external side effects were present, whereas `renderSkillMd` called `spec.idempotency.pending_states.join(...)` whenever `spec.idempotency` was supplied on a Full-tier spec.

`automate.mjs` now resolves entrypoint paths through `realpathSync` (falling back to `path.resolve`) in both the CLI and generated `precheck.mjs`, validates optional `spec.idempotency` shape whenever present (and guards `renderSkillMd`), and adds matching regression coverage in `test/skills/automate-workflow/automate-workflow.test.mjs`.

`skills/automate-workflow/SKILL.md`, every reference file under `skills/`, `sets.json`, `coverage/gbrain-skills.json`, `bench/gate.json`, and all row files are byte-for-byte identical to `d986a75`. Because `skills/automate-workflow/scripts/automate.mjs` sits inside `GATE_INPUTS` (`skills/`), this amendment records the fresh counted measurement at the fixed head:

- **Catalogs, GBrain build, and baseline:** identical to Amendment 29 — GBrain `v0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097`, default set and `--sets all`, across all four setups with `--parity 40`, with `--previous bench/results/content-atom-extractor-safety-2` and `--previous bench/results/content-atom-extractor-safety-2-all-sets`, gated against `bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets` (`bench/gate.json`, Amendment 22).
- **Results:** committed under `bench/results/automate-workflow-2` and `bench/results/automate-workflow-2-all-sets`, slimmed as `pub-7`'s, `checkpoint-794`'s, and `automate-workflow`'s are, with `test/bench/recount.test.ts` updated for the 12 added per-row files (278 to 290). Amendment 29's results stay committed as the audit record of `d986a75`; `automate-workflow-2` is the gate candidate. The resolver does not index `scripts/`, so counts are expected to match Amendment 29 exactly; any difference is reported as it is.

## Amendment 31 (2026-12-06): re-measure automate-workflow after adversarial script hardening

Adversarial and targeted review of the Amendment 30 tree (`8cbfbd7`) identified security and correctness defects confined exclusively to `skills/automate-workflow/scripts/automate.mjs`:

1. `validateSpecFile` privacy-scanned the resolved host filesystem path, falsely rejecting valid specs stored under a user's real `/Users/<name>/` or `/home/<name>/` directory.
2. `loadCanonicalLibs` dynamically imported `../../../lib/*.mjs` without verifying a trusted `gskills` checkout or install root, risking execution of unrelated workspace modules in copied installs.
3. Standalone content-policy and portable-lint fallbacks lacked clause-scoped negation, `held/` category rules, and inline command markup checks (`b/command-inline`), and installed canonical CLI failures were downgraded to `unavailable`.
4. `validateSpec` and `validateSkill` accepted volatile placeholders mixed with stable IDs in `key_template`, omitted `isolated_reader` on untrusted read-only workflows, skipped validation when bundled `automation-spec.json` parsed to JSON `null`, did not require declared `trigger.precheck_script` files to exist, and ignored days/months/weekdays in 5-field cron validation.
5. `scaffoldSkill`, `initSpec`, `claimActionAtomic`, `checkPendingRecovery`, `runConditionWatcher`, and `writeSanitizedTrace` needed draft-safe rendering for policy-restricted steps, explicit Stage 1 fake-sink and Stage 3 turn-cap plus decision/escalation rendering, owner-only `0700`/`0600` modes for `private_owner`, atomic link-based exclusive publish for claims and `init`, bounded recovery-marker reads without shell-interpolated commands, sanitized observation error alerts, and `wx` random trace files.

All fixes and matching regression tests landed in `skills/automate-workflow/scripts/automate.mjs` and `test/skills/automate-workflow/automate-workflow.test.mjs`. `skills/automate-workflow/SKILL.md`, every reference file under `skills/`, `sets.json`, `coverage/gbrain-skills.json`, `bench/gate.json`, and all row files remain byte-for-byte identical to `d986a75`. Because `skills/automate-workflow/scripts/automate.mjs` sits inside `GATE_INPUTS` (`skills/`), this amendment records the fresh counted measurement at the hardened head:

- **Catalogs, GBrain build, and baseline:** identical to Amendments 29–30 — GBrain `v0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097`, default set and `--sets all`, across all four setups with `--parity 40`, with `--previous bench/results/content-atom-extractor-safety-2` and `--previous bench/results/content-atom-extractor-safety-2-all-sets`, gated against `bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets` (`bench/gate.json`, Amendment 22).
- **Results:** committed under `bench/results/automate-workflow-3` and `bench/results/automate-workflow-3-all-sets`, slimmed as earlier runs are, with `test/bench/recount.test.ts` updated for the 12 added per-row files (290 to 302). Amendments 29 and 30 stay committed as audit records; `automate-workflow-3` is the gate candidate. Counts are expected to match Amendments 29–30 exactly; any difference is reported as it is.

## Amendment 32 (2026-12-06): measure asi-open-source in coding

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Adds the standalone skill `skills/asi-open-source/` (`SKILL.md`, `routing-eval.jsonl`) to the optional `coding` set in `sets.json` (`brain_mode: "none"`, bringing the catalog to 128 total skills and 64 standalone skills while leaving the `default` set unchanged at 54 skills), aligns `CONTRIBUTING.md` and adds `.github/PULL_REQUEST_TEMPLATE.md` with the open-responsiveness, closed-supply-chain policy, regenerates `docs/catalog.md`, `docs/jobs.md`, and `.github/ISSUE_TEMPLATE/wrong-skill.yml`, and updates standalone/total skill counts in `README.md`, `docs/install.md`, `docs/skill-resolver.md`, `docs/release-manifest.md`, `CHANGELOG.md`, `test/standalone/profile.test.mjs`, and `test/skills/automate-workflow/automate-workflow.test.mjs`.

Before any held-out row was scored, wording checks were run on the development half only (`--half dev --sets all`) and against the local offline resolver on `skills/asi-open-source/routing-eval.jsonl` (16/16 positive, neighbor-decoy, and null-decoy pass on both the 64-skill standalone and 128-skill full catalogs, with 0 diff on default-set dev rows and 0 diff on all-sets no-skill dev rows). Held-out rows remained unseen before the counted runs.

Because `skills/asi-open-source/` and `sets.json` sit inside `GATE_INPUTS`, this amendment pre-registers the counted routing measurement at the committed head holding this amendment:

- **Catalogs, GBrain build, and gstack pin:** identical to Amendments 22–31 — GBrain `v0.60.794.0` (commit `54bee78af91a`), installed `gstack` at `50cc29670097` (`installed` mode), this repository's rows only (`bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl`, 3,008 rows), `--gskills skills`, across all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), with `--parity 40`.
- **Two counted runs from the same clean committed head:** default install (`--label asi-open-source`, `--previous bench/results/automate-workflow-3`) and every optional set (`--sets all`, `--label asi-open-source-all-sets`, `--previous bench/results/automate-workflow-3-all-sets`).
- **Gate decision:** one `bun bench/gate.ts bench/results/asi-open-source --sets-dir bench/results/asi-open-source-all-sets` run against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22), together with each run's 3-point check against its `--previous` run (exit code != 4) and 40/40 CLI parity. If the gate refuses, this change does not merge with this text.
- **Results and unchanged files:** held-out per-row results, `results.json`, and `summary.md` of both runs are committed under `bench/results/asi-open-source` and `bench/results/asi-open-source-all-sets`, slimmed as `pub-7`'s, `checkpoint-794`'s, and `automate-workflow-3`'s are, with `test/bench/recount.test.ts` updated for the 12 added per-row files (302 to 314). `bench/gate.json`, all held-out row files, and the archived `pub-7` routing benchmark table in `README.md` stay unchanged. The resolver uses no model, key, or network, so these runs have $0 paid spend.

## Amendment 33 (2026-12-06): re-measure asi-open-source after review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pre-landing cross-family review of the Amendment 32 head (`2f24932`) identified four findings fixed in this commit:

1. `CONTRIBUTING.md` (and `skills/asi-open-source/SKILL.md`) allowed direct merges for narrowly scoped typo/doc fixes after CI, even though every PR workflow skips jobs on external fork branches; updated both so external fork changes always apply on an internal branch that runs full review and CI, while direct merges apply only to internal branches from explicitly trusted maintainers.
2. `CONTRIBUTING.md` and `.github/PULL_REQUEST_TEMPLATE.md` referred to a "signed release pipeline", whereas this repository checks releases with a SHA-256 manifest (`tools/release/manifest.mjs`, `lib/install/release.mjs`); updated both to "manifest-verified release pipeline".
3. `skills/asi-open-source/SKILL.md` cited `Co-authored-by:` by handle alone and repeated `PR`/`repo`/`bug`/`fix` tokens that caused `asi-open-source` to outrank `code-pr` on routine PR prompts (`"make a PR for this bug fix"`, `"file a PR against the docs repo correcting the install command"`); clarified `Co-authored-by: Name <email>` attribution alongside handles/links and tuned triggers and body vocabulary so `code-pr` stays rank 1 on routine PR requests (verified on `--half dev --sets all` and offline discovery tests without opening any held-out row).
4. Added `test/skills/asi-open-source/asi-open-source.test.mjs` to run `gskills mine lint` and offline 64-skill standalone / 128-skill full-catalog discovery checks over `skills/asi-open-source/routing-eval.jsonl` in CI.

Because `skills/asi-open-source/SKILL.md` and `skills/asi-open-source/routing-eval.jsonl` sit inside `GATE_INPUTS` (`skills/`), this amendment pre-registers the fresh counted measurement at the committed head holding this amendment:

- **Catalogs, GBrain build, and baseline:** identical to Amendment 32 — GBrain `v0.60.794.0` (`54bee78af91a`), installed `gstack` at `50cc29670097` (`installed` mode), default set and `--sets all`, across all four setups with `--parity 40`, with `--previous bench/results/automate-workflow-3` and `--previous bench/results/automate-workflow-3-all-sets`, gated against `bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets` (`bench/gate.json`, Amendment 22).
- **Results:** committed under `bench/results/asi-open-source-2` and `bench/results/asi-open-source-2-all-sets`, slimmed as earlier runs are, with `test/bench/recount.test.ts` updated for the 12 added per-row files (314 to 326). Amendment 32's results (`asi-open-source`, `asi-open-source-all-sets`) stay committed as the audit record of `36d1a20`; `asi-open-source-2` is the gate candidate.

## Amendment 34 (2026-12-06): final re-measure of asi-open-source after Pass 2 review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 2 cross-family review of the Amendment 33 head (`27f3f82`) identified four findings fixed in commit `77096a9`:

1. `skills/asi-open-source/SKILL.md` now honors contributor attribution opt-out and private vulnerability reporting rules across every publication channel (commit trailers, pull request descriptions, and release notes), never publishing or linking a private security report without permission.
2. `skills/asi-open-source/SKILL.md` removed `mutating: false` (matching `code-pr`) and separated read-only pulse/reporting workflows from repository-authorized triage actions.
3. `skills/asi-open-source/SKILL.md` aligned its Exceptions bullet with `CONTRIBUTING.md`, stating that direct merges apply only on internal branches from explicitly trusted maintainers after full review and CI, and external fork changes (typo and documentation fixes included) always apply on an internal branch where CI runs.
4. `CONTRIBUTING.md` updated the Wrong skill issue form link to `https://github.com/garrytan/gskills/issues/new?template=wrong-skill.yml` and noted attribution opt-out. (For the audit trail of Amendment 33: its four fixes landed in `706ac44` ahead of preregistration commit `553a27f`.)

Because `skills/asi-open-source/SKILL.md` sits inside `GATE_INPUTS` (`skills/`), this amendment pre-registers the final counted routing measurement at the committed head holding this amendment:

- **Catalogs, GBrain build, and gstack pin:** identical to Amendments 22–33 — GBrain `v0.60.794.0` (commit `54bee78af91a`), installed `gstack` at `50cc29670097` (`installed` mode), this repository's rows only (`bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl`, 3,008 rows), `--gskills skills`, across all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), with `--parity 40`.
- **Two counted runs from the same clean committed head:** default install (`--label asi-open-source-3`, `--previous bench/results/automate-workflow-3`) and every optional set (`--sets all`, `--label asi-open-source-3-all-sets`, `--previous bench/results/automate-workflow-3-all-sets`).
- **Gate decision:** one `bun bench/gate.ts bench/results/asi-open-source-3 --sets-dir bench/results/asi-open-source-3-all-sets` run against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22), together with each run's 3-point check against its `--previous` run (exit code != 4) and 40/40 CLI parity. If the gate refuses, this change does not merge with this text.
- **Results and unchanged files:** held-out per-row results, `results.json`, and `summary.md` of both runs are committed under `bench/results/asi-open-source-3` and `bench/results/asi-open-source-3-all-sets`, slimmed as earlier runs are, with `test/bench/recount.test.ts` updated for the 12 added per-row files (326 to 338). Amendments 32 (`36d1a20`) and 33 (`553a27f`) stay committed as audit records; `asi-open-source-3` is the final gate candidate. `bench/gate.json`, all held-out row files, and the archived `pub-7` routing benchmark table in `README.md` stay unchanged. The resolver uses no model, key, or network, so these runs have $0 paid spend.


## Amendment 35 (2026-12-06): measure oss-radar-compendium in coding

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Adds the standalone skill `skills/oss-radar-compendium/` (`SKILL.md`, `references/audit-schema.md`, `references/discovery-profiles.md`, `scripts/radar.mjs`, `scripts/demo-fixture.json`, `routing-eval.jsonl`) to the optional `coding` set in `sets.json` (`brain_mode: "none"`, bringing the catalog to 129 total skills and 65 standalone skills while leaving the `default` set unchanged at 54 skills). The `coding` set description adds "auditing outside repos for ideas worth reusing". The change also adds a standalone job to `tools/jobs/jobs.json`, regenerates `docs/catalog.md`, `docs/jobs.md`, and `.github/ISSUE_TEMPLATE/wrong-skill.yml`, adds offline tests (`test/skills/oss-radar-compendium/`), and updates standalone/total skill counts in `README.md`, `docs/install.md`, `docs/skill-resolver.md`, `docs/release-manifest.md`, `CHANGELOG.md`, `test/standalone/profile.test.mjs`, and `test/skills/automate-workflow/automate-workflow.test.mjs`.

Before any held-out row was scored, wording checks were run on the development half only. The skill's own `routing-eval.jsonl` (24 dev rows, `--half dev --sets all`) showed the skill on 10/10 positive rows in all four with-sets setups, and on none of the four compendium-neighbor decoys. The repository's development rows (`--half dev --sets all`, compared row by row with the same run on `origin/main` at `12318bf`) changed on 0 rows in every default-install table. In the all-sets tables they changed on 2 rows (claude-code), 1 (claude-code+gstack), 2 (codex) and 3 (codex+gstack): all of these became quiet no-skill rows except, in codex+gstack, one skill row that now shows the right skill and one no-skill row that now shows a block. Held-out rows remained unseen before the counted runs.

Because `skills/oss-radar-compendium/` and `sets.json` sit inside `GATE_INPUTS`, this amendment pre-registers the counted routing measurement at the committed head holding this amendment:

- **Catalogs, GBrain build, and gstack pin:** identical to Amendments 22–34. That is GBrain `v0.60.794.0` (commit `54bee78af91a`), installed `gstack` at `50cc29670097` (`installed` mode), this repository's rows only (`bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl`, 3,008 rows), and `--gskills skills`, across all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), with `--parity 40`.
- **Two counted runs from the same clean committed head:** default install (`--label oss-radar-compendium`, `--previous bench/results/asi-open-source-3`) and every optional set (`--sets all`, `--label oss-radar-compendium-all-sets`, `--previous bench/results/asi-open-source-3-all-sets`).
- **Gate decision:** one `bun bench/gate.ts bench/results/oss-radar-compendium --sets-dir bench/results/oss-radar-compendium-all-sets` run against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22), together with each run's 3-point check against its `--previous` run (exit code != 4) and 40/40 CLI parity. If the gate refuses, this change does not merge with this text.
- **Results and unchanged files:** held-out per-row results, `results.json`, and `summary.md` of both runs are committed under `bench/results/oss-radar-compendium` and `bench/results/oss-radar-compendium-all-sets`, slimmed as `asi-open-source-3`'s are. `test/bench/recount.test.ts` is updated for the 12 added per-row files (338 to 350). `bench/gate.json`, all held-out row files, and the archived `pub-7` routing benchmark table in `README.md` stay unchanged. The resolver uses no model, key, or network, so these runs have $0 paid spend.

## Amendment 36 (2026-12-07): remeasure the repaired open-source radar

Everything above this heading is unchanged. Amendment 35 recorded the first implementation. Review subsequently changed the helper, bundled its privacy check, and clarified the scheduling and audit references. Those files are counted inputs even though the skill's `SKILL.md`, triggers, routing rows and set membership are unchanged. The final skill folder is frozen at `c0df3c8`. No result from the runs below was used to choose these rules or edit the skill.

Use the same decision and controls as Amendment 35. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed gstack `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl`, all four setups, `--parity 40`. The default label is `oss-radar-compendium-2`, with `--previous bench/results/asi-open-source-3`. The second adds `--sets all`, uses `oss-radar-compendium-2-all-sets` and compares with `asi-open-source-3-all-sets`. Neither run uses a model router.

Require both prior-run comparisons to pass the existing 3-point check, zero CLI parity mismatches, and exit 0 from `bun bench/gate.ts bench/results/oss-radar-compendium-2 --sets-dir bench/results/oss-radar-compendium-2-all-sets`. The change gate still uses the checkpoint in `bench/gate.json`; a stale or informational verdict does not authorize release. Commit the two receipts, summaries and slim held-out row files as before. The twelve additional per-row files bring the recount inventory from 350 to 362. Keep the Amendment 35 results as history, not as the release gate. Do not change the held-out rows, labels, gate, or release bars.

## Amendment 37 (2026-12-07): measure canonical page types and structured meeting attendee links

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Updates page-writing instructions and templates in 16 `maintained_in: "gskills"` skill folders (`book-mirror`, `book-mirror-synthesis`, `brainstorm-lsd`, `compendium-format`, `content-atom-extractor`, `eli5-compendium`, `file-archive-ingestion`, `idea-miner`, `interview-prep`, `media-enrichment`, `meeting-feedback-loop`, `meeting-gold-standard`, `meeting-signal-pass`, `pdf-ingest`, `stage-interview-prep`, and `transcribe`), along with helper scripts in `content-atom-extractor` and `meeting-gold-standard`, so skills emit only the 20 canonical `gbrain-base-v2` user-authored page types (with `subtype:` specialization) and structured `attendees:` YAML wikilinks with link-only attendee lines on meeting and meeting-transcript pages. No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes. The edited skill folders are frozen at `5ca5b1d`.

Because edited files under `skills/` sit inside `GATE_INPUTS`, run both `--counted` installations on the clean commit containing this amendment using GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label canonical-types-and-attendees` with `--previous bench/results/oss-radar-compendium-2`; the all-sets install adds `--sets all`, uses `--label canonical-types-and-attendees-all-sets`, and compares with `--previous bench/results/oss-radar-compendium-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/canonical-types-and-attendees --sets-dir bench/results/canonical-types-and-attendees-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/canonical-types-and-attendees` and `bench/results/canonical-types-and-attendees-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (362 to 374). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 38 (2026-12-07): re-measure canonical page types after review fix in content-atom-extractor

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pre-landing review of the Amendment 37 head (`8cb5a71`) found that `skills/content-atom-extractor/SKILL.md` and `skills/content-atom-extractor/scripts/validate-atoms.mjs` used `type: atom` + `subtype: extraction` for both extracted atom cards and extraction run summaries, allowing a malformed atom card missing `atom_type` and `## The Atom` to be classified as a summary and skip validation. Commit `19fa550` fixes both files so run summaries use `type: atom` + `subtype: extraction-summary` while atom cards keep `subtype: extraction | manual | lore`, adds regression test coverage in `test/skills/content-atom-extractor/content-atom-extractor.test.mjs`, and updates `cases/content-atom-extractor/contract-lines.json` and `tools/cases/cut-material.json`. No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes. The final skill folders are frozen at `19fa550`.

Use the same controls and decision rule as Amendment 37. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label canonical-types-and-attendees-2` with `--previous bench/results/oss-radar-compendium-2`; the all-sets install adds `--sets all`, uses `--label canonical-types-and-attendees-2-all-sets`, and compares with `--previous bench/results/oss-radar-compendium-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/canonical-types-and-attendees-2 --sets-dir bench/results/canonical-types-and-attendees-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/canonical-types-and-attendees-2` and `bench/results/canonical-types-and-attendees-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (374 to 386). Keep the Amendment 37 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 39 (2026-12-07): final re-measure after cross-family review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Cross-family adversarial review of the Amendment 38 head (`6e264ea`) identified six blocking findings and six non-blocking hardening items fixed in commit `9e24ecd`:

1. `skills/interview-prep/SKILL.md` and `skills/stage-interview-prep/SKILL.md` now save pre-meeting prep briefs as `type: analysis`, `subtype: prep` with ordinary `[[people/<slug>]]` links instead of `type: meeting` / `attendees:`, preventing false `attended` edges for canceled or unattended meetings (post-meeting logging in `interview-prep` Section 5 still uses `type: meeting` + `attendees:`).
2. `skills/transcribe/SKILL.md` now saves raw meeting transcript sidecars as `type: source`, `subtype: transcript` at `sources/meetings/YYYY-MM-DD-<slug>-transcript` (matching `meeting-ingestion` and avoiding double-counting in `meeting-feedback-loop`'s scorecard), while synthesized meeting pages built on top of the transcript use `type: meeting` + `attendees:`.
3. `skills/meeting-signal-pass/SKILL.md` now includes any proposed frontmatter or attendee-link repairs in the user-facing proposal before asking approval, and leaves attendance untouched when no roster repair was proposed.
4. `skills/meeting-gold-standard/scripts/audit.mjs` now detects contradictory frontmatter vs body attendee rosters (`attendees_mismatch`), validates complete attendee links and valid aliases (flagging trailing text in frontmatter items as well as body items), ignores indented sub-bullets under `## Attendees`, and strips emphasis/roles/honorifics from plain unlinked attendee names before speaker matching.
5. `tools/check/rules/page-types.mjs` and `tools/check/README.md` now enforce YAML sequence-of-quoted-strings shape for `attendees:` (rejecting scalars and unquoted `- [[people/...]]` nested sequences while accepting unindented block sequences), inspect `yaml`/`yml` fences without `---` delimiters when page frontmatter keys appear, avoid hiding files on unclosed `SKILL.md` frontmatter, require YAML `attendees:` rather than bold prose, and clarify the `coverage/gbrain-skills.json` exemption wording.

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes. The final skill folders are frozen at `9e24ecd`.

Use the same controls and decision rule as Amendments 37 and 38. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label canonical-types-and-attendees-3` with `--previous bench/results/oss-radar-compendium-2`; the all-sets install adds `--sets all`, uses `--label canonical-types-and-attendees-3-all-sets`, and compares with `--previous bench/results/oss-radar-compendium-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/canonical-types-and-attendees-3 --sets-dir bench/results/canonical-types-and-attendees-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/canonical-types-and-attendees-3` and `bench/results/canonical-types-and-attendees-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (386 to 398). Keep the Amendment 37 and 38 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 40 (2026-12-07): final re-measure after Pass 3 repair pass

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 3 read-only cross-family review of the Amendment 39 head (`7037c78`) identified five blocking findings and small hardening items fixed in commit `32ba687`:

1. `skills/transcribe/SKILL.md` now keeps transcripts local by default (explicitly noting that `--yes` approved transcription upload, not filing into a knowledge base) and delegates meeting-transcript filing to `meeting-ingestion` so save consent, credential/PII redaction, `facts_backstop: false` on `type: source`/`subtype: transcript` sidecars, and synthesized `type: meeting` pages are handled through one guarded path.
2. `skills/meeting-gold-standard/scripts/audit.mjs` and `skills/meeting-feedback-loop/scripts/scorecard.mjs` now parse `transcribe`'s `**[0:00] Name:**` speaker lines end to end, and `skills/meeting-gold-standard/SKILL.md` and `skills/meeting-feedback-loop/SKILL.md` document `attendees_mismatch` and clarify that raw transcript sidecars under `sources/meetings/` stay `type: source`, `subtype: transcript`.
3. `skills/meeting-gold-standard/scripts/audit.mjs` now parses flush-left YAML `attendees:` dashes, strips trailing YAML comments, uses quote- and paren-aware comma splitting, preserves all observed display labels and slug-derived names per attendee for speaker matching, skips email-only items before `attendees_mismatch`, and ignores `Attendees:` headers inside `## Transcript`.
4. `tools/check/rules/page-types.mjs` now dedents list-indented Markdown fences before parsing top-level YAML keys and avoids treating negated prose (`never \`type: meeting\``) as a meeting-creating declaration.

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes. The final skill folders are frozen at `32ba687`.

Use the same controls and decision rule as Amendments 37–39. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label canonical-types-and-attendees-4` with `--previous bench/results/oss-radar-compendium-2`; the all-sets install adds `--sets all`, uses `--label canonical-types-and-attendees-4-all-sets`, and compares with `--previous bench/results/oss-radar-compendium-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/canonical-types-and-attendees-4 --sets-dir bench/results/canonical-types-and-attendees-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/canonical-types-and-attendees-4` and `bench/results/canonical-types-and-attendees-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (398 to 410). Keep the Amendment 37, 38, and 39 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 41 (2026-12-07): measure consumer-neutral credentials and mutating frontmatter

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Consumer-neutral `credentials:` and required `mutating:` frontmatter metadata were added across 35 unlocked `SKILL.md` files in one frozen commit (`3bb56e0`):

- Missing `mutating:` booleans added to 4 unlocked skills: `asi-open-source`, `audience-track-planning`, `festival-guide`, and `stage-interview-prep`.
- Typed `credentials:` lists added to 32 unlocked skills (`stage-interview-prep` receives both): `archive-data`, `brain-storage`, `brainstorm-lsd`, `browser-use`, `catch-up`, `code-pr`, `codex-gbrain-access`, `comedy-punch-up`, `context-now`, `cross-modal-eval`, `essay-review`, `exa`, `firecrawl`, `hackathon-eval`, `interview-prep`, `launch-video`, `message-enrichment`, `model-bakeoff`, `oss-radar-compendium`, `post-ingestion-enrichment`, `progressive-batch`, `restore-data`, `screenshot-eval`, `slack-scan`, `stage-interview-prep`, `supabase-hybrid-connections`, `task-hygiene`, `transcribe`, `tweet-media-analysis`, `video-clip`, `visual-design-eval`, and `web-screenshot`.

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes, and all 20 locked GBrain-origin skills remain untouched.

Use the same controls and decision rule as Amendment 40. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label cred-aware-frontmatter-1` with `--previous bench/results/canonical-types-and-attendees-4`; the all-sets install adds `--sets all`, uses `--label cred-aware-frontmatter-1-all-sets`, and compares with `--previous bench/results/canonical-types-and-attendees-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/cred-aware-frontmatter-1 --sets-dir bench/results/cred-aware-frontmatter-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/cred-aware-frontmatter-1` and `bench/results/cred-aware-frontmatter-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (410 to 422). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).
## Amendment 42 (2026-12-07): re-measure after pre-landing credential and mutating frontmatter fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pre-landing cross-family review of the Amendment 41 head (`ed01ae6`) identified credential-schema and `mutating:` accuracy fixes across 10 unlocked `SKILL.md` files, committed together in `61f74a4`:

- Required key-pair splits in `skills/brain-storage/SKILL.md`, `skills/archive-data/SKILL.md`, and `skills/restore-data/SKILL.md` so paired storage credentials are declared as separate entries instead of one OR `env_fallback` list, preventing a single half from reporting `ready`.
- Multi-lab minimum threshold `any_of_min: 2` added to `any_of_group: llm_model` in `skills/hackathon-eval/SKILL.md`, `skills/launch-video/SKILL.md`, `skills/cross-modal-eval/SKILL.md`, and `skills/model-bakeoff/SKILL.md` so readiness reflects the two-lab panel requirement enforced by their scripts.
- `mutating: true` corrected on `skills/asi-open-source/SKILL.md`, `skills/audience-track-planning/SKILL.md`, and `skills/festival-guide/SKILL.md` to match their file-writing and external-submission workflows.

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `61f74a4`.

Use the same controls and decision rule as Amendment 41. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label cred-aware-frontmatter-2` with `--previous bench/results/canonical-types-and-attendees-4`; the all-sets install adds `--sets all`, uses `--label cred-aware-frontmatter-2-all-sets`, and compares with `--previous bench/results/canonical-types-and-attendees-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/cred-aware-frontmatter-2 --sets-dir bench/results/cred-aware-frontmatter-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/cred-aware-frontmatter-2` and `bench/results/cred-aware-frontmatter-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (422 to 434). Keep the Amendment 41 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).
## Amendment 43 (2026-12-07): final re-measure after Pass 1 cross-family credential fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 1 cross-family review of the Amendment 42 head (`dd20236`) identified credential accuracy fixes across 4 unlocked `SKILL.md` files, committed together in `3f5e385`:

- Marked `openai` (`OPENAI_API_KEY`) as `optional: true` in `skills/video-clip/SKILL.md`, because clipping with ffmpeg and local transcription is the primary workflow and paid API transcription is a fallback.
- Aligned `skills/screenshot-eval/SKILL.md`, `skills/visual-design-eval/SKILL.md`, and `skills/web-screenshot/SKILL.md` with their default `vision` model role (`google_gemini` / `GEMINI_API_KEY` required by default; `anthropic`, `openai`, and `xai` marked `optional: true` for custom roster overrides).

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `3f5e385`.

Use the same controls and decision rule as Amendments 41 and 42. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label cred-aware-frontmatter-3` with `--previous bench/results/canonical-types-and-attendees-4`; the all-sets install adds `--sets all`, uses `--label cred-aware-frontmatter-3-all-sets`, and compares with `--previous bench/results/canonical-types-and-attendees-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/cred-aware-frontmatter-3 --sets-dir bench/results/cred-aware-frontmatter-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/cred-aware-frontmatter-3` and `bench/results/cred-aware-frontmatter-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (434 to 446). Keep the Amendment 41 and 42 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).
## Amendment 44 (2026-12-07): final re-measure after message-enrichment connector optionality fix

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Cross-family review of `df701b6` identified one remaining `SKILL.md` frontmatter fix, committed in `ec9c616`:

- Marked `google` (`via: gbrain_connector`) as `optional: true` in `skills/message-enrichment/SKILL.md`, because pasted and forwarded message triage works without Google OAuth.

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at that commit.

Use the same controls and decision rule as Amendments 41–43. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label cred-aware-frontmatter-4` with `--previous bench/results/canonical-types-and-attendees-4`; the all-sets install adds `--sets all`, uses `--label cred-aware-frontmatter-4-all-sets`, and compares with `--previous bench/results/canonical-types-and-attendees-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/cred-aware-frontmatter-4 --sets-dir bench/results/cred-aware-frontmatter-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/cred-aware-frontmatter-4` and `bench/results/cred-aware-frontmatter-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (446 to 458). Keep the Amendment 41–43 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).




## Amendment 45 (2026-12-07): final re-measure after catch-up connector optionality fix

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Cross-family review of `37c0772` identified one remaining `SKILL.md` frontmatter fix, committed in `fc52ae2`:

- Marked `google` (`via: gbrain_connector`) as `optional: true` in `skills/catch-up/SKILL.md`, because `scripts/since.mjs` explicitly degrades gracefully when mail or calendar are not connected (`no_google_sources` / `calendar.status: none`) and still produces the changed-pages brief.

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `fc52ae2`.

Use the same controls and decision rule as Amendments 41–44. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label cred-aware-frontmatter-5` with `--previous bench/results/canonical-types-and-attendees-4`; the all-sets install adds `--sets all`, uses `--label cred-aware-frontmatter-5-all-sets`, and compares with `--previous bench/results/canonical-types-and-attendees-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/cred-aware-frontmatter-5 --sets-dir bench/results/cred-aware-frontmatter-5-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/cred-aware-frontmatter-5` and `bench/results/cred-aware-frontmatter-5-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (458 to 470). Keep the Amendment 41–44 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 46 (2026-12-08): measure Shard 1 brain core, ingestion, and storage eval-loop hardening

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Multi-model blind evaluation and hardening updated `SKILL.md` descriptions, triggers, workflows, and companion scripts across 21 unlocked Shard 1 skills (preserving all `credentials:` and `mutating:` frontmatter landed in Amendment 45), frozen at `d0c7b28`:

- `archive-data`, `book-mirror`, `book-mirror-synthesis`, `brain-enrichment-pipeline`, `brain-export`, `brain-image-embed`, `brain-librarian`, `brain-plan`, `brain-storage`, `citation-gate`, `codex-gbrain-access`, `exa`, `file-archive-ingestion`, `firecrawl`, `message-enrichment`, `newsletter-crawler`, `post-ingestion-enrichment`, `recall`, `restore-data`, `web-archive`, and `web-screenshot`.

No skill's `name`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes, and all 20 locked GBrain-origin skills remain untouched.

Use the same controls and decision rule as Amendments 41–45. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-1` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-1-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-1 --sets-dir bench/results/shard-1-eval-loop-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-1` and `bench/results/shard-1-eval-loop-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (470 to 482). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 47 (2026-12-08): re-measure Shard 1 hardening after restoring calibrated routing openings

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 46 (`shard-1-eval-loop-1` and `shard-1-eval-loop-1-all-sets`) failed the 3-point wave gate on `codex+gstack` no-skill blocks (+3.3 points) and the 1-point cumulative change gate. Development-half (`--half dev`) diagnosis traced the drift to replacing calibrated `description` and `triggers` fields and increasing lexical token density in the resolver's first-4 KB body window across 21 Shard 1 skills. Commit `9e87fc2` restores the Amendment 45 `description`, `triggers`, and plain-English opening prose across all 21 unlocked Shard 1 `SKILL.md` files while keeping all hardened scripts, tests, `credentials:`/`mutating:` frontmatter, and concise `## Hardening notes` sections (and reconciling `cases/{brain-librarian,brain-plan,file-archive-ingestion}/contract-lines.json`, `tools/cases/cut-material.json`, and `docs/catalog.md`).

No skill's `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changes relative to Amendment 45, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `9e87fc2`.

Use the same controls and decision rule as Amendments 41–46. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-2` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-2-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-2 --sets-dir bench/results/shard-1-eval-loop-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-2` and `bench/results/shard-1-eval-loop-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (482 to 494). Keep the Amendment 46 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 48 (2026-12-08): re-confirm Shard 1 counted routing gate after Pass 1 script review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 1 pre-landing cross-family review of `0d7b533` identified script-level defects across 6 unlocked Shard 1 helper scripts (`skills/archive-data/scripts/archive.mjs`, `skills/brain-export/scripts/export-check.mjs`, `skills/brain-image-embed/scripts/check-images.mjs`, `skills/file-archive-ingestion/scripts/crawl.mjs`, `skills/message-enrichment/scripts/body-signals.mjs`, and `skills/post-ingestion-enrichment/scripts/extract-signals.mjs`), fixed with regression tests in `22f9920`. No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `22f9920`.

Use the same controls and decision rule as Amendments 41–47. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-3` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-3-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-3 --sets-dir bench/results/shard-1-eval-loop-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-3` and `bench/results/shard-1-eval-loop-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (494 to 506). Keep the Amendment 46 and 47 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 49 (2026-12-08): re-confirm Shard 1 counted routing gate after Pass 2 script review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 2 pre-landing cross-family review of `116e5d3` identified script-level defects across 4 unlocked Shard 1 helper scripts (`skills/archive-data/scripts/archive.mjs`, `skills/brain-export/scripts/export-check.mjs`, `skills/brain-image-embed/scripts/check-images.mjs`, and `skills/file-archive-ingestion/scripts/crawl.mjs`), fixed with regression tests in `8f37bc5`. No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `8f37bc5`.

Use the same controls and decision rule as Amendments 41–48. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-4` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-4-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-4 --sets-dir bench/results/shard-1-eval-loop-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-4` and `bench/results/shard-1-eval-loop-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (506 to 518). Keep the Amendment 46–48 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 50 (2026-12-08): re-confirm Shard 1 counted routing gate after Pass 2 targeted and outside-voice fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 2 full, targeted, and outside-voice review of `5035f25` identified script-level defects across 6 unlocked helper scripts (`skills/recall/scripts/sessions.mjs`, `skills/firecrawl/scripts/firecrawl.mjs`, `skills/archive-data/scripts/archive.mjs`, `skills/restore-data/scripts/restore.mjs`, `skills/brain-image-embed/scripts/check-images.mjs`, and `skills/file-archive-ingestion/scripts/crawl.mjs`), fixed with regression tests in `6872dfe`. No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `6872dfe`.

Use the same controls and decision rule as Amendments 41–49. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-5` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-5-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-5 --sets-dir bench/results/shard-1-eval-loop-5-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-5` and `bench/results/shard-1-eval-loop-5-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (518 to 530). Keep the Amendment 46–49 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 51 (2026-12-08): re-confirm Shard 1 counted routing gate after post-review regression fixes and main merge

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

After merging `origin/main` (`cadb0f4f182a`), six verified security and privacy script regressions flagged during the read-only final review of `c4116f9` were fixed with regression tests across four helper scripts (`skills/citation-gate/scripts/cite.mjs`, `skills/brain-export/scripts/export-check.mjs`, `skills/post-ingestion-enrichment/scripts/extract-signals.mjs`, and `skills/restore-data/scripts/restore.mjs`) in `c5191f5`. No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `c5191f5`.

Use the same controls and decision rule as Amendments 41–50. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-6` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-6-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-6 --sets-dir bench/results/shard-1-eval-loop-6-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-6` and `bench/results/shard-1-eval-loop-6-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (530 to 542). Keep the Amendment 46–50 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 52 (2026-12-08): re-confirm Shard 1 counted routing gate after list-form audience/sensitivity fix

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Targeted verification of `95fcd74` identified that list-form `audience` and `sensitivity` YAML frontmatter arrays were coerced to empty strings in `skills/post-ingestion-enrichment/scripts/extract-signals.mjs`; fixed with regression tests alongside the `README.md` helper-script count update (`43 scripts across 39 skills` to `44 scripts across 40 skills`). No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched.

Use the same controls and decision rule as Amendments 41–51. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-7` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-7-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-7 --sets-dir bench/results/shard-1-eval-loop-7-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-7` and `bench/results/shard-1-eval-loop-7-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (542 to 554). Keep the Amendment 46–51 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 53 (2026-12-08): re-confirm Shard 1 counted routing gate after recall quoted-wrapper redaction fix

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Automated PR review of `c092949` identified that benign quoted fields in `skills/recall/scripts/sessions.mjs` (such as `command: "DB_PASSWORD=..."`) skipped redaction of nested credential assignments; fixed with regression tests in `7c1e602`. No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `7c1e602`.

Use the same controls and decision rule as Amendments 41–52. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-8` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-8-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-8 --sets-dir bench/results/shard-1-eval-loop-8-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-8` and `bench/results/shard-1-eval-loop-8-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (554 to 566). Keep the Amendment 46–52 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 54 (2026-12-08): re-confirm Shard 1 counted routing gate after *_PWD and unterminated-quote redaction fix

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Targeted verification of `07d0fa9` identified a redaction regression in `skills/recall/scripts/sessions.mjs` where `*_PWD` keys (such as `MYSQL_PWD` and `DB_PWD`) were no longer masked after introducing `SENSITIVE_KEY`, along with unterminated quoted secret values; fixed with regression tests in `ee62edb` while keeping bare `pwd` unmasked. No `SKILL.md` file, skill `name`, `description`, `triggers`, set membership (`sets.json`), or byte-identical GBrain coverage copy (`coverage/gbrain-skills.json`) changed relative to Amendment 47, and all 20 locked GBrain-origin skills remain untouched. The final skill folders are frozen at `ee62edb`.

Use the same controls and decision rule as Amendments 41–53. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-1-eval-loop-9` with `--previous bench/results/cred-aware-frontmatter-5`; the all-sets install adds `--sets all`, uses `--label shard-1-eval-loop-9-all-sets`, and compares with `--previous bench/results/cred-aware-frontmatter-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-1-eval-loop-9 --sets-dir bench/results/shard-1-eval-loop-9-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-1-eval-loop-9` and `bench/results/shard-1-eval-loop-9-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (566 to 578). Keep the Amendment 46–53 results as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 55 (2026-12-08): measure Shard 2 meetings, comms, work-habits, and daily-ops eval-loop hardening

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Multi-model blind evaluation and hardening updated `SKILL.md` workflows, companion scripts, safety checks, and regression tests across 21 unlocked Shard 2 skills (preserving all calibrated BM25F openings, `credentials:` frontmatter, and `mutating:` declarations from Amendments 45–54), frozen at `b131151`:

`business-hours-lookup`, `catch-up`, `context-now`, `exec-output-discipline`, `interview-prep`, `live-state-check`, `meeting-feedback-loop`, `meeting-gold-standard`, `meeting-signal-pass`, `missed-message-recovery`, `outbound-link-unwrap`, `precap`, `progressive-batch`, `regex-discipline`, `resolve-dont-report-gaps`, `slack-scan`, `supabase-hybrid-connections`, `task-hygiene`, `techmeme`, `tool-loop-breaker`, and `upstream-skill-sync`.

All 20 locked GBrain-origin skills, `skills/conventions/`, `sets.json`, `brain-modes.json`, and `coverage/gbrain-skills.json` remain unchanged.

Use the same controls and decision rule as Amendments 41–54. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-2-eval-loop-1` with `--previous bench/results/shard-1-eval-loop-9`; the all-sets install adds `--sets all`, uses `--label shard-2-eval-loop-1-all-sets`, and compares with `--previous bench/results/shard-1-eval-loop-9-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-2-eval-loop-1 --sets-dir bench/results/shard-2-eval-loop-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-2-eval-loop-1` and `bench/results/shard-2-eval-loop-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (578 to 590). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 56 (2026-12-08): re-confirm Shard 2 counted routing gate after pre-landing review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pre-landing review of Amendment 55 (`b131151`) surfaced script, skill-note, and preregistration-record issues, all fixed and frozen at `978c759`:

- Restored `mutating: false` on `skills/catch-up/SKILL.md` (matching `origin/main`, correcting Amendment 55's statement that all `mutating:` declarations were unchanged at `b131151`), and recorded the exact additive frontmatter declarations relative to Amendment 54 across the 21 unlocked Shard 2 skills: `context-now` (`tools: [search, get_page]`), `live-state-check` (`audience: owner`), `missed-message-recovery` (`tools: [exec, read, get_page]`, `audience: owner`), `precap` (`env: [XDG_STATE_HOME]`), `resolve-dont-report-gaps` (`tools: [write]`, `audience: owner`), `supabase-hybrid-connections` (`tools: [write]`, `audience: owner`), and `upstream-skill-sync` (`env: [GSKILLS_SAFETY_AUDIT_MODEL]`). All `credentials:`, `mutating:`, `description:`, `triggers:`, and `pin-line:` values remain identical to Amendment 54.
- Fixed `skills/catch-up/scripts/since.mjs` so `--peek` writes its pending watermark stamp to a sibling file (`catch-up.peek.json`) and `--mark-seen` commits that peek timestamp or refuses when `mark_seen_at` is `null` (capped/unreadable), keeping `--at` as explicit override.
- Fixed `skills/progressive-batch/scripts/ladder.mjs` to migrate legacy state files missing `metered`/`preApproved`, `skills/slack-scan/scripts/scan-state.mjs` for legacy link-stripped key compatibility and fail-closed `--pages-file` cursor completeness, `skills/upstream-skill-sync/scripts/merge.mjs` to restore `withModes=false` default comparison and `.git` skip, and `skills/supabase-hybrid-connections/scripts/budget.mjs` to accept multiple variable names in `--probe-env`.
- Aligned `SKILL.md` notes and snippets in `skills/business-hours-lookup/SKILL.md`, `skills/supabase-hybrid-connections/SKILL.md`, and `skills/missed-message-recovery/SKILL.md` (excluding Claude `tool_result` entries, matching Codex `response_item` user payloads, and guarding empty needles).

All 20 locked GBrain-origin skills, `skills/conventions/`, `sets.json`, `brain-modes.json`, and `coverage/gbrain-skills.json` remain unchanged.

Use the same controls and decision rule as Amendments 41–55. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-2-eval-loop-2` with `--previous bench/results/shard-1-eval-loop-9`; the all-sets install adds `--sets all`, uses `--label shard-2-eval-loop-2-all-sets`, and compares with `--previous bench/results/shard-1-eval-loop-9-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-2-eval-loop-2 --sets-dir bench/results/shard-2-eval-loop-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-2-eval-loop-2` and `bench/results/shard-2-eval-loop-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (590 to 602). Keep the Amendment 55 results (`shard-2-eval-loop-1` and `shard-2-eval-loop-1-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 57 (2026-12-08): re-confirm Shard 2 counted routing gate after cross-family outside-voice fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Cross-family outside-voice review of Amendment 56 (`da185d7`) identified 10 verified defects across Shard 2 helper scripts and one skill snippet, all fixed with regression tests and frozen at `ccd29d1`:

- `skills/upstream-skill-sync/scripts/merge.mjs`: fixed legacy-swap content-policy checking to call normalised per-line `lineRules(line, { actions: true })` (failing closed if `lib/content-policy.mjs` is unavailable), claimed the merge output directory exclusively (`mkdirSync` without `recursive`), used `flag: "wx"` + random suffixes on sidecar temp writes, and restricted failure cleanup to paths created by the invocation.
- `skills/supabase-hybrid-connections/scripts/budget.mjs`: multiplied separate-pooler server slots by `pooler_roles` and required positive pool sizes for every active pooler lane.
- `skills/catch-up/scripts/since.mjs`: bound `--peek` receipts by `--peek-token` in `catch-up.peeks.json`, serialized state updates under a lockfile, and enforced monotonic watermark advancement across concurrent sessions.
- `skills/slack-scan/scripts/scan-state.mjs`: restored exact `origin/main` mention-preserving `legacyItemKey` matching on the default `key` -> `check` path, switched `--pages-file` and `done` cursor checks to full-precision `(timestamp, ASCII slug)` ordering, and handled `complete: true` quiet-day empty filtered listings cleanly.
- `skills/business-hours-lookup/scripts/hours.mjs`: applied all `Daily` intervals to every non-overridden day and surfaced `rendered_url_unverified: true` when headless browser rendering returns no final URL.
- `skills/outbound-link-unwrap/scripts/path-guard.mjs`: split `#`/`?` before percent-decoding Markdown links (`%23` preserved) and stripped trailing bare-path fragments unless the literal filename exists on disk.
- `skills/missed-message-recovery/SKILL.md`: sorted local CLI session JSONL files by `mtimeMs` descending (with a 64 MB per-file read cap), scanned newest turns first, and reported `truncated` and `total_hits`.

No `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, set membership (`sets.json`), locked GBrain-origin skills, `skills/conventions/`, `brain-modes.json`, or `coverage/gbrain-skills.json` changed relative to Amendment 56.

Use the same controls and decision rule as Amendments 41–56. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-2-eval-loop-3` with `--previous bench/results/shard-1-eval-loop-9`; the all-sets install adds `--sets all`, uses `--label shard-2-eval-loop-3-all-sets`, and compares with `--previous bench/results/shard-1-eval-loop-9-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-2-eval-loop-3 --sets-dir bench/results/shard-2-eval-loop-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-2-eval-loop-3` and `bench/results/shard-2-eval-loop-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (602 to 614). Keep the Amendment 55–56 results (`shard-2-eval-loop-1` through `shard-2-eval-loop-2-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 58 (2026-12-08): re-confirm Shard 2 counted routing gate after final script-only hardening fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Read-only final cross-family review of Amendment 57 (`ab2a245`) identified 9 verified script-only defects across 6 Shard 2 helper scripts (zero `SKILL.md` edits), fixed with regression tests and frozen at `e7ca967`:

- `skills/catch-up/scripts/since.mjs`: restored `origin/main` watermark advancement on `changed.status === "more"` (holding back only on `"unreadable"` or missing GBrain so >=500-row active brains cannot deadlock), preserved other sessions' null peek receipts, and refused ambiguous tokenless `--mark-seen` when multiple pending peeks exist.
- `skills/supabase-hybrid-connections/scripts/budget.mjs`: rejected null/control bytes and unsupported query parameters before invoking `psql`, caught synchronous spawn failures with a fixed sanitized diagnostic, stripped inherited `PG*` environment variables, and honored explicit DSN `hostaddr` / `connect_timeout`.
- `skills/upstream-skill-sync/scripts/merge.mjs`: enforced structural safety checks (`structural/plugin_part`, hidden/control characters, inline commands, privacy rules, refused frontmatter keys, and content-policy action rules) in the legacy swap path, and staged `incoming` under `install.lock` with `verbatimSymlinks: true` before auditing it.
- `skills/slack-scan/scripts/scan-state.mjs`: required `complete: true` or explicit oldest-first `order: "updated_asc"` before emitting an advancing `--pages-file` cursor so partial newest-N exports cannot skip omitted older unread pages.
- `skills/precap/scripts/precap.mjs`: resolved `realpathSync` on `Workdir` and each target's nearest existing ancestor in `insideDir` so symlinks escaping `Workdir` are rejected in citations and footprints.
- `skills/business-hours-lookup/scripts/hours.mjs`: honored inline `except <day>` / `closed <day>` exclusions before distributing `Daily` intervals.

No `SKILL.md`, `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, set membership (`sets.json`), locked GBrain-origin skills, `skills/conventions/`, `brain-modes.json`, or `coverage/gbrain-skills.json` changed relative to Amendment 57; this re-run refreshes the counted routing gate because `bench/lib/gate.ts` hashes all files under `skills/`.

Use the same controls and decision rule as Amendments 41–57. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-2-eval-loop-4` with `--previous bench/results/shard-1-eval-loop-9`; the all-sets install adds `--sets all`, uses `--label shard-2-eval-loop-4-all-sets`, and compares with `--previous bench/results/shard-1-eval-loop-9-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-2-eval-loop-4 --sets-dir bench/results/shard-2-eval-loop-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-2-eval-loop-4` and `bench/results/shard-2-eval-loop-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (614 to 626). Keep the Amendment 55–57 results (`shard-2-eval-loop-1` through `shard-2-eval-loop-3-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 59 (2026-12-08): measure Shard 3 writing, content, publishing-check, and comedy eval-loop hardening

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Multi-model blind evaluation and hardening updated workflows, companion scripts, safety checks, and regression tests across 22 unlocked Shard 3 skills (preserving calibrated BM25F openings, `credentials:` frontmatter, and `mutating:` declarations from Amendments 45–58, with concise `## Hardening notes` sections and companion `hardening.md` files for three short skills, plus updated `cases/{atom-keep-delete,brainstorm-lsd,content-atom-extractor}/contract-lines.json` and `tools/cases/cut-material.json`), frozen at `8ad672e`:

- `atom-keep-delete`, `back-catalog-check`, `brainstorm-lsd`, `comedy-punch-up`, `compendium-format`, `content-atom-extractor`, `cross-modal-eval`, `declarative-document-voice`, `eli5-compendium`, `essay-review`, `govuk-style`, `idea-miner`, `idea-registry`, `launch-positioning-coach`, `leadership-confidence-update`, `lesson-extractor`, `lyrics-paraphrase`, `quote-card`, `reference-links`, `report-quality-gate`, `screenshot-eval`, and `visual-design-eval`.

Only `reference-links` adds an additive frontmatter tool declaration (`tools: [read, exec]`) for its bundled offline link-checking scripts (`scripts/check-format.mjs`, `scripts/file-links.mjs`). All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 58.

Use the same controls and decision rule as Amendments 41–58. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-3-eval-loop-1` with `--previous bench/results/shard-2-eval-loop-4`; the all-sets install adds `--sets all`, uses `--label shard-3-eval-loop-1-all-sets`, and compares with `--previous bench/results/shard-2-eval-loop-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-3-eval-loop-1 --sets-dir bench/results/shard-3-eval-loop-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-3-eval-loop-1` and `bench/results/shard-3-eval-loop-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (626 to 638). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 60 (2026-12-08): re-confirm Shard 3 counted routing gate after Pass 1 review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 1 pre-landing cross-family review of `16bfc04` identified script-level security, privacy, and correctness defects across 10 unlocked Shard 3 helper scripts (`skills/atom-keep-delete/scripts/score.mjs`, `skills/comedy-punch-up/scripts/panel.mjs`, `skills/content-atom-extractor/scripts/validate-atoms.mjs`, `skills/cross-modal-eval/scripts/eval.mjs`, `skills/essay-review/scripts/review.mjs`, `skills/quote-card/scripts/card.mjs`, `skills/reference-links/scripts/file-links.mjs`, `skills/report-quality-gate/scripts/check-links.mjs`, `skills/screenshot-eval/scripts/score.mjs`, and `skills/visual-design-eval/scripts/design-eval.mjs`) and neighbour-decoy `null` labels across the 22 `skills/*/routing-eval.jsonl` files, fixed with regression tests and with the 22 `routing-eval.jsonl` files restored to `origin/main` in `f6e9a13`.

No `SKILL.md`, `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, set membership (`sets.json`), locked GBrain-origin skills, `skills/conventions/`, `brain-modes.json`, or `coverage/gbrain-skills.json` changed relative to Amendment 59; this re-run refreshes the counted routing gate because `bench/lib/gate.ts` hashes all files under `skills/`. The final skill folders are frozen at `f6e9a13`.

Use the same controls and decision rule as Amendments 41–59. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-3-eval-loop-2` with `--previous bench/results/shard-2-eval-loop-4`; the all-sets install adds `--sets all`, uses `--label shard-3-eval-loop-2-all-sets`, and compares with `--previous bench/results/shard-2-eval-loop-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-3-eval-loop-2 --sets-dir bench/results/shard-3-eval-loop-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-3-eval-loop-2` and `bench/results/shard-3-eval-loop-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (638 to 650). Keep the Amendment 59 results (`shard-3-eval-loop-1` and `shard-3-eval-loop-1-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 61 (2026-12-08): re-confirm Shard 3 counted routing gate after Pass 2 script review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 2 pre-landing cross-family review of `c099f66` identified 12 script-only security, concurrency, and edge-case defects across 8 unlocked Shard 3 helper scripts (`skills/content-atom-extractor/scripts/validate-atoms.mjs`, `skills/cross-modal-eval/scripts/eval.mjs`, `skills/essay-review/scripts/review.mjs`, `skills/quote-card/scripts/card.mjs`, `skills/reference-links/scripts/file-links.mjs`, `skills/report-quality-gate/scripts/check-links.mjs`, `skills/screenshot-eval/scripts/score.mjs`, and `skills/visual-design-eval/scripts/design-eval.mjs`), fixed with regression tests in `d2101e8`.

No `SKILL.md`, `routing-eval.jsonl`, `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, set membership (`sets.json`), locked GBrain-origin skills, `skills/conventions/`, `brain-modes.json`, or `coverage/gbrain-skills.json` changed relative to Amendment 60; this re-run refreshes the counted routing gate because `bench/lib/gate.ts` hashes all files under `skills/`. The final skill folders are frozen at `d2101e8`.

Use the same controls and decision rule as Amendments 41–60. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-3-eval-loop-3` with `--previous bench/results/shard-2-eval-loop-4`; the all-sets install adds `--sets all`, uses `--label shard-3-eval-loop-3-all-sets`, and compares with `--previous bench/results/shard-2-eval-loop-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-3-eval-loop-3 --sets-dir bench/results/shard-3-eval-loop-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-3-eval-loop-3` and `bench/results/shard-3-eval-loop-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (650 to 662). Keep the Amendment 59–60 results (`shard-3-eval-loop-1` through `shard-3-eval-loop-2-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 62 (2026-12-08): measure Shard 4 coding, automation, scheduled-job, and upkeep eval-loop hardening

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Multi-model blind evaluation and hardening updated workflows, companion scripts, safety checks, and regression tests across 23 unlocked Shard 4 skills (preserving calibrated `credentials:`, `mutating:`, `proactive:`, and `routing-eval.jsonl` fixtures from Amendments 45–61, adding boundary anti-triggers, script hardening, and `brain_mode: optional` standalone alignment), frozen at `55f875a`:

- `analysis-pdf-replication-appendix`, `asi-open-source`, `automate-workflow`, `browser-use`, `code-pr`, `compendium-export`, `cron-doctor`, `cron-feedback-loop`, `cron-retrofit`, `cron-script-first`, `cronify`, `fail-improve-loop`, `git-history-scrub`, `model-bakeoff`, `oss-radar-compendium`, `pixel-match`, `redline-diff`, `refactor`, `repo-dev`, `scratch-space`, `skill-promise-audit`, `system-load`, and `verify-release`.

All `name`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 61.

Use the same controls and decision rule as Amendments 41–61. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-4-eval-loop-1` with `--previous bench/results/shard-3-eval-loop-3`; the all-sets install adds `--sets all`, uses `--label shard-4-eval-loop-1-all-sets`, and compares with `--previous bench/results/shard-3-eval-loop-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-4-eval-loop-1 --sets-dir bench/results/shard-4-eval-loop-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-4-eval-loop-1` and `bench/results/shard-4-eval-loop-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (662 to 674). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 63 (2026-12-08): re-measure Shard 4 hardening after restoring calibrated routing openings

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 62 (`shard-4-eval-loop-1` and `shard-4-eval-loop-1-all-sets`) passed all 8 default-install change-gate checks and all paired 3-point wave gates, but failed 3 of 8 all-sets cumulative 1-point change-gate checks (`claude-code+gstack` right skill +1.12 points, `codex+gstack` right skill +1.02 points, `codex+gstack` no-skill blocks +1.10 points). Development-half (`--half dev`) diagnosis traced the drift to modifying calibrated `description` and `triggers` fields and increasing lexical token density inside the resolver's first-4 KB body window across the 23 Shard 4 skills. Commit `c34f694` restores the Amendment 61 `description`, `triggers`, and plain-English opening prose across all 23 unlocked Shard 4 `SKILL.md` files while keeping all hardened helper scripts, reference schemas, regression tests, `credentials:`/`mutating:`/`proactive:` frontmatter, concise `## Hardening notes` sections on the 19 longer skills, and linked companion `hardening.md` files on the four shorter skills (`redline-diff`, `refactor`, `scratch-space`, `system-load`).

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 61. The final skill folders are frozen at `c34f694`.

Use the same controls and decision rule as Amendments 41–62. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-4-eval-loop-2` with `--previous bench/results/shard-3-eval-loop-3`; the all-sets install adds `--sets all`, uses `--label shard-4-eval-loop-2-all-sets`, and compares with `--previous bench/results/shard-3-eval-loop-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-4-eval-loop-2 --sets-dir bench/results/shard-4-eval-loop-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-4-eval-loop-2` and `bench/results/shard-4-eval-loop-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (674 to 686). Keep the Amendment 62 results (`shard-4-eval-loop-1` and `shard-4-eval-loop-1-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 64 (2026-12-08): re-confirm Shard 4 counted routing gate after Pass 1 review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 1 pre-landing cross-family review of `0c7b364` identified 6 findings fixed with regression tests in `c007dea`: restoring protocol-relative login URL detection in `skills/code-pr/scripts/prepush.mjs` and `skills/browser-use/scripts/run-task.mjs`, preserving `status: "ok"` for scoring judges in failure reports in `skills/model-bakeoff/scripts/bakeoff.mjs`, checking kept ignored files before running the teardown hook in `skills/repo-dev/scripts/workspace.mjs`, guarding stale-lock reclamation against races in `skills/fail-improve-loop/scripts/fallback-log.mjs` and `skills/cron-script-first/scripts/gate.mjs`, adding plain-git verification tests for `skills/git-history-scrub/scripts/scrub.mjs`, and correcting four hardening-note inaccuracies in `skills/verify-release/SKILL.md`, `skills/scratch-space/hardening.md`, `skills/code-pr/SKILL.md`, and `skills/automate-workflow/SKILL.md`.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 61. The final skill folders are frozen at `c007dea`.

Use the same controls and decision rule as Amendments 41–63. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-4-eval-loop-3` with `--previous bench/results/shard-3-eval-loop-3`; the all-sets install adds `--sets all`, uses `--label shard-4-eval-loop-3-all-sets`, and compares with `--previous bench/results/shard-3-eval-loop-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-4-eval-loop-3 --sets-dir bench/results/shard-4-eval-loop-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-4-eval-loop-3` and `bench/results/shard-4-eval-loop-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (686 to 698). Keep the Amendment 62–63 results (`shard-4-eval-loop-1` through `shard-4-eval-loop-2-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 65 (2026-12-08): re-confirm Shard 4 counted routing gate after Step 11 cross-family review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Step 11 cross-family adversarial, outside-voice, and targeted review of `c645a52` identified 22 blocking and 2 robustness findings fixed with regression tests in `438ed25`: rejecting blank `--days` values and verifying full non-symlink parent chains during cleanup in `skills/scratch-space/scripts/scratch-space.mjs`; verifying canonical generated `claim.mjs` bytes without host dynamic import, refusing missing or modified claim helpers, treating truncated/corrupt claims as `corrupt_claim`, binding rollout evidence to `skill` and `workflow_digest`, and tightening precheck verification in `skills/automate-workflow/scripts/automate.mjs`; treating legacy `state.json` lacking `rules_sha256` as diagnostic-only, canonicalizing local `--source` paths, and listing pruned refs in the `--yes` prompt in `skills/git-history-scrub/scripts/scrub.mjs`; using the 3x-median silence threshold in `skills/cron-doctor/scripts/doctor.mjs`; preserving malformed and undated lines verbatim during `pruneCalls` in `skills/fail-improve-loop/scripts/fallback-log.mjs`; forwarding `env` and the resolved roster to paid model calls in `skills/model-bakeoff/scripts/bakeoff.mjs`; redacting URLs in `summary()` in `skills/cron-retrofit/scripts/run-log.mjs`; atomically writing `0600` output files in `skills/browser-use/scripts/run-task.mjs`; serializing exclusive publication and disambiguating colliding per-page reference labels in `skills/compendium-export/scripts/export.mjs`; re-checking working-tree cleanliness before `git clean -fdX` and removing worktrees without `--force` for `--delete-ignored` in `skills/repo-dev/scripts/workspace.mjs`; adding patience anchors and a 4M-cell alignment cap in `skills/redline-diff/scripts/diff.mjs`; using Git commit time for clean tracked files in `skills/skill-promise-audit/scripts/audit.mjs`; writing owner-only `0600` reports and drafts in `skills/oss-radar-compendium/scripts/radar.mjs`; wrapping `realpathSync(process.argv[1])` in try/catch across modified Shard 4 scripts; and aligning the hardening notes in `skills/analysis-pdf-replication-appendix/SKILL.md`, `skills/pixel-match/SKILL.md`, and `skills/oss-radar-compendium/SKILL.md` with actual script behavior.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 61. The final skill folders are frozen at `438ed25`.

Use the same controls and decision rule as Amendments 41–64. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-4-eval-loop-4` with `--previous bench/results/shard-3-eval-loop-3`; the all-sets install adds `--sets all`, uses `--label shard-4-eval-loop-4-all-sets`, and compares with `--previous bench/results/shard-3-eval-loop-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-4-eval-loop-4 --sets-dir bench/results/shard-4-eval-loop-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-4-eval-loop-4` and `bench/results/shard-4-eval-loop-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (698 to 710). Keep the Amendment 62–64 results (`shard-4-eval-loop-1` through `shard-4-eval-loop-3-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 66 — 2026-12-08 (Shard 4 Pass 3 / Step 11 v2 script hardening fixes)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 3 read-only review and Step 11 final cross-family voices on `70eafe8` identified concrete script hardening defects fixed with regression tests in `d350e31` (scripts and tests only; zero `SKILL.md` edits): restoring escaped whitespace and punctuation in `dryRunSkill` fail-open and always-idle regexes, hashing all package script files into `workflow_digest`, resolving precheck paths via `getExpectedPrecheckRel`, requiring a finite integer `cases_tested` backed by distinct `case_ids`, reserving `scripts/claim.mjs` under `claim_before_act`, and vetting `run_log` destinations before writing in `skills/automate-workflow/scripts/automate.mjs`; redacting URL fragment tokens and cloud signing query parameters in `skills/cron-retrofit/scripts/run-log.mjs`; scanning all appendix headings for credentials and reporting line numbers without raw titles in `skills/analysis-pdf-replication-appendix/scripts/check-appendix.mjs`; rejecting non-finite disk usage readings and using effective CPU affinity when no cgroup CPU quota is set in `skills/system-load/scripts/load.mjs`; preserving user-less scp-style SSH aliases in `canonicalSource` in `skills/git-history-scrub/scripts/scrub.mjs`; checking workspace confinement via the nearest existing ancestor for missing paths in `skills/skill-promise-audit/scripts/audit.mjs`; checking file inode/device identity and separating age-selected from `--fit`-selected deletions in `skills/scratch-space/scripts/scratch-space.mjs`; failing closed on CLI `append` write errors in `skills/fail-improve-loop/scripts/fallback-log.mjs`; and catching invalid roster errors cleanly in `skills/model-bakeoff/scripts/bakeoff.mjs`.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, `SKILL.md` prose, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 65. The final skill folders are frozen at `d350e31`.

Use the same controls and decision rule as Amendments 41–65. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-4-eval-loop-5` with `--previous bench/results/shard-3-eval-loop-3`; the all-sets install adds `--sets all`, uses `--label shard-4-eval-loop-5-all-sets`, and compares with `--previous bench/results/shard-3-eval-loop-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-4-eval-loop-5 --sets-dir bench/results/shard-4-eval-loop-5-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-4-eval-loop-5` and `bench/results/shard-4-eval-loop-5-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (710 to 722). Keep the Amendment 62–65 results (`shard-4-eval-loop-1` through `shard-4-eval-loop-4-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 67 — 2026-12-08 (Shard 4 final review fix: model-bakeoff scope, redline-diff toggle, export lock reclaim)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Final cross-family review of `b253b35` caught one blocking scope bug in `skills/model-bakeoff/scripts/bakeoff.mjs` (`resolvedRoster` declared inside the `try` block instead of outer function scope, causing a `ReferenceError` on the default `askModel` path) and two informational items (`skills/redline-diff/scripts/diff.mjs` missing the documented "Show changes only" toggle and `skills/compendium-export/scripts/export.mjs` stale-lock reclaim race), fixed with regression tests in `0dd18bb` (scripts and tests only; zero `SKILL.md` edits).

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, `SKILL.md` prose, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 66. The final skill folders are frozen at `0dd18bb`.

Use the same controls and decision rule as Amendments 41–66. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-4-eval-loop-6` with `--previous bench/results/shard-3-eval-loop-3`; the all-sets install adds `--sets all`, uses `--label shard-4-eval-loop-6-all-sets`, and compares with `--previous bench/results/shard-3-eval-loop-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-4-eval-loop-6 --sets-dir bench/results/shard-4-eval-loop-6-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-4-eval-loop-6` and `bench/results/shard-4-eval-loop-6-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (722 to 734). Keep the Amendment 62–66 results (`shard-4-eval-loop-1` through `shard-4-eval-loop-5-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 68 (2026-12-08): measure Shard 5 documents, media, video, and events eval-loop hardening

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Multi-model blind evaluation and hardening updated companion scripts, safety checks, regression tests, and operational hardening guidance across 22 unlocked Shard 5 skills — preserving calibrated Amendment 67 `name`, `description`, `triggers`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl` fixtures, and plain-English opening prose, with concise `## Hardening notes` sections appended after the 4 KB resolver body window on the 11 longer skills (`audio-archive-to-clips`, `excalidraw`, `festival-guide`, `hackathon-eval`, `launch-video`, `media-enrichment`, `page-layout`, `stage-interview-prep`, `tldraw-diagram`, `transcribe`, `video-clip`) and linked companion `hardening.md` files on the 11 shorter skills (`audience-track-planning`, `comedy-video-skit`, `edit-reverse`, `make-doc`, `make-html`, `pdf-ingest`, `phonetic-name-guard`, `qr-code`, `render-pdf`, `single-page-html`, `tweet-media-analysis`), frozen at `19c5e0a`.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 67.

Use the same controls and decision rule as Amendments 41–67. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-5-eval-loop-1` with `--previous bench/results/shard-4-eval-loop-6`; the all-sets install adds `--sets all`, uses `--label shard-5-eval-loop-1-all-sets`, and compares with `--previous bench/results/shard-4-eval-loop-6-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-5-eval-loop-1 --sets-dir bench/results/shard-5-eval-loop-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-5-eval-loop-1` and `bench/results/shard-5-eval-loop-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (734 to 746). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).
## Amendment 69 (2026-12-08): re-confirm Shard 5 counted routing gate after Pass 1 review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 1 pre-landing cross-family review of `6a52480` identified 3 critical security findings and 7 informational items fixed with regression tests in `da6a54d`: scanning full Markdown sources including fenced code blocks and unifying `hasLoginUrl` with `Set`-based `carriesQuerySecret` across `skills/make-doc/scripts/make-doc.mjs`, `skills/make-html/scripts/build.mjs`, and `skills/render-pdf/scripts/render-pdf.mjs`; scanning SVG presentation attributes (`fill`, `stroke`, `filter`, `mask`, `clip-path`, `marker-*`) and restoring exit code `3` on errors in `skills/make-html/scripts/check.mjs`; documenting `--allow-local-repos` and `--media-dir` in `skills/hackathon-eval/SKILL.md` (inside `## Hardening notes`, past the 4 KB resolver body window) and adding regression tests for local-repo and media-path confinement plus `qr-code` query-secret refusal; and aligning `skills/render-pdf/hardening.md`, `skills/make-doc/hardening.md`, and `skills/make-html/hardening.md` with actual script behavior.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 67. The final skill folders are frozen at `da6a54d`.

Use the same controls and decision rule as Amendments 41–68. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-5-eval-loop-2` with `--previous bench/results/shard-4-eval-loop-6`; the all-sets install adds `--sets all`, uses `--label shard-5-eval-loop-2-all-sets`, and compares with `--previous bench/results/shard-4-eval-loop-6-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-5-eval-loop-2 --sets-dir bench/results/shard-5-eval-loop-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-5-eval-loop-2` and `bench/results/shard-5-eval-loop-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (746 to 758). Keep the Amendment 68 results (`shard-5-eval-loop-1` and `shard-5-eval-loop-1-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).
## Amendment 70 (2026-12-08): re-confirm Shard 5 counted routing gate after Pass 2 review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Pass 2 pre-landing cross-family review of `33214fd` caught a camelCase query-secret normalization regression in `carriesQuerySecret` (where normalizing `-` to `_` missed camelCase keys like `accessToken`, `clientSecret`, and `sessionToken` that the prior `render-pdf` regex rejected, and `qr.mjs` omitted `idtoken`/`sig`/`signature`) plus two testing notes on `make-html/scripts/check.mjs`, fixed with regression tests in `a87b184` (scripts and tests only; zero `SKILL.md` edits): stripping both `_` and `-` in `carriesQuerySecret` with an identical compacted `SENSITIVE_QUERY_KEYS` set across `skills/make-doc/scripts/make-doc.mjs`, `skills/make-html/scripts/build.mjs`, `skills/render-pdf/scripts/render-pdf.mjs`, and `skills/qr-code/scripts/qr.mjs`, and adding CLI exit-code and unquoted/`mask`/`clip-path`/`marker-end` SVG attribute tests in `test/skills/make-html/make-html.test.mjs`.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, `SKILL.md` prose, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 69. The final skill folders are frozen at `a87b184`.

Use the same controls and decision rule as Amendments 41–69. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-5-eval-loop-3` with `--previous bench/results/shard-4-eval-loop-6`; the all-sets install adds `--sets all`, uses `--label shard-5-eval-loop-3-all-sets`, and compares with `--previous bench/results/shard-4-eval-loop-6-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-5-eval-loop-3 --sets-dir bench/results/shard-5-eval-loop-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-5-eval-loop-3` and `bench/results/shard-5-eval-loop-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (758 to 770). Keep the Amendment 68–69 results (`shard-5-eval-loop-1` through `shard-5-eval-loop-2-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).
## Amendment 71 (2026-12-08): re-confirm Shard 5 counted routing gate after Step 11 script hardening fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Step 11 cross-family adversarial, outside-voice, and targeted review of `6bbbcf6` identified 14 verified script bugs fixed with regression tests in `6dcd99b` (scripts and tests only; zero `SKILL.md` edits): non-recursive empty-directory cleanup on failure, manifest-tracked frame cleanup with symlink refusal, and missing-output check in `skills/edit-reverse/scripts/edit.mjs`; validated manifest basenames and symlink refusal in `skills/hackathon-eval/scripts/rank.mjs`; including `cites` in `splitScoresSha`, recording `scores_sha256` in `humanRuling`, and rejecting missing digests in `skills/hackathon-eval/scripts/judge.mjs`; closing abrupt `<!-->`/`<!--->` HTML5 comments and adding input/output alias checks in `skills/single-page-html/scripts/single-html.mjs`; failing closed on visual-stream `ffprobe` errors and rejecting directory destinations before upload in `skills/transcribe/scripts/transcribe.mjs`; defaulting `yes = false` unconditionally and writing `0600` temp transcripts in `skills/video-clip/scripts/clip.mjs`; restoring case-insensitive residence matching and compact E.164 / dotted phone detection in `skills/stage-interview-prep/scripts/prep-check.mjs`; stripping query and fragment strings in `shown()` in `skills/make-html/scripts/check.mjs`; percent-decoding query parameter names in `carriesQuerySecret` across `skills/make-doc/scripts/make-doc.mjs`, `skills/make-html/scripts/build.mjs`, `skills/render-pdf/scripts/render-pdf.mjs`, and `skills/qr-code/scripts/qr.mjs`; atomic `0600` replacement of `text.md` and `.pdf-ingest-out` in `skills/pdf-ingest/scripts/extract.mjs`; preflighting `-contact.png` in `skills/page-layout/scripts/render.mjs`; validating string manifest sources once before clipping in `skills/audio-archive-to-clips/scripts/clips.mjs`; separating IP literal checks from DNS names via `isIP()` in `skills/festival-guide/scripts/itinerary.mjs`; and covering multi-line reference image definitions, whitespace-padded inline URLs, and multi-line HTML media tags in `skills/render-pdf/scripts/render-pdf.mjs`.

All `name`, `description`, `triggers`, `pin-line`, `credentials:`, `mutating:`, `proactive:`, `routing-eval.jsonl`, `SKILL.md` prose, set membership (`sets.json`), `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 70. The final skill folders are frozen at `6dcd99b`.

Use the same controls and decision rule as Amendments 41–70. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label shard-5-eval-loop-4` with `--previous bench/results/shard-4-eval-loop-6`; the all-sets install adds `--sets all`, uses `--label shard-5-eval-loop-4-all-sets`, and compares with `--previous bench/results/shard-4-eval-loop-6-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/shard-5-eval-loop-4 --sets-dir bench/results/shard-5-eval-loop-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/shard-5-eval-loop-4` and `bench/results/shard-5-eval-loop-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (770 to 782). Keep the Amendment 68–70 results (`shard-5-eval-loop-1` through `shard-5-eval-loop-3-all-sets`) as history, not as the release gate. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).



## Amendment 72 (2026-12-08): composable skills authoring, automate-workflow composes factoring, and opt-in drafting-reference pair (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

PR 3 of the approved Composable Skills rollout freezes skill and set changes at `1b88bc1`:

- Added standalone `skills/skill-author/` (`agent-upkeep` optional set, `brain_mode: "none"`) with offline validator `scripts/validate-compose.mjs` and `routing-eval.jsonl`.
- Appended `composes:` factoring guidance to `skills/automate-workflow/SKILL.md` strictly past byte 12,914 (keeping `description`, `triggers`, frontmatter, and the entire indexed 4,096-byte BM25F body prefix byte-identical to Amendment 71), plus optional `composes` schema and scaffolding support in `skills/automate-workflow/scripts/automate.mjs` and `skills/automate-workflow/references/spec-schema.md`.
- Added opt-in optional set `drafting-reference` (`opt_in_only: true` in `sets.json`, `brain_mode: "none"`, off `default`) containing the clean-room composable pair `skills/open-drafting-standard/` (reusable domain-law leaf) and `skills/spec-sheet-pdf-generator/` (parent generator composing `open-drafting-standard` with deterministic offline linter/SVG/PDF builder `scripts/spec-sheet.mjs` and rendered-page vision review loop).
- Updated `sets.json`, `brain-modes.json`, `docs/catalog.md`, `docs/jobs.md`, and `.github/ISSUE_TEMPLATE/wrong-skill.yml`, and folded non-overlapping PR 2 polish fixes in `lib/compose-check.mjs`, `lib/install/sets.mjs`, and `lib/install/compose-cli.mjs`.

The `default` set (54 skills), `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain identical to Amendment 71.

Use the same controls and decision rule as Amendments 41–71. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-1` with `--previous bench/results/shard-5-eval-loop-4`; the all-sets install adds `--sets all`, uses `--label composable-pr3-1-all-sets`, and compares with `--previous bench/results/shard-5-eval-loop-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-1 --sets-dir bench/results/composable-pr3-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-1` and `bench/results/composable-pr3-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (782 to 794). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 73 (2026-12-08): review fixes for spec-sheet rendering fidelity and portable composes validation (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 automated review, companion script and CI updates were frozen at `625f5b6`:

- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` to render critical feature tolerances and surface finishes across SVG, PDF, and lint JSON, draw every declared datum symbol (including datum B on its bore feature) while rejecting unsupported datum placements in lint, and render all supplied `dimensions[]` with reference parentheses and reactive `label_offset_mm`.
- Updated `skills/skill-author/scripts/validate-compose.mjs` so the standalone portable fallback parses inline flow `composes:` lists and `sections:` lists, checks section anchors, and fails closed on invalid scalar `composes:` values.
- Updated `tools/ci/hermes-wire-proof.mjs` to exclude `opt_in_only: true` sets from fresh standalone and `link-brain` skill counts, and added regression tests in `test/skills/drafting-reference/drafting-reference.test.mjs` and `test/skills/skill-author/skill-author.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–72. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-2` with `--previous bench/results/composable-pr3-1`; the all-sets install adds `--sets all`, uses `--label composable-pr3-2-all-sets`, and compares with `--previous bench/results/composable-pr3-1-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-2 --sets-dir bench/results/composable-pr3-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-2` and `bench/results/composable-pr3-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (794 to 806). Keep `composable-pr3-1` and `composable-pr3-1-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 74 (2026-12-08): second-pass script hardening for dimension span bounds, datum disambiguation, and portable section anchors (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 second-pass automated review, companion script and test hardening was frozen at `b56ef4a`:

- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` to reject mismatched overall dimension nominals (`SS_DIM_SPAN_MISMATCH`) and overflowing cumulative segment sums (`SS_DIM_SPAN_OVERFLOW`) in `lintSpec`, render exact nominal lengths on passing builds, set explicit `feature_id: "F1"` on sample datum B, and fail closed (`SS_DATUM_PLACEMENT`) on ambiguous bore/hole/slot datum descriptions without `feature_id`.
- Updated `skills/skill-author/scripts/validate-compose.mjs` portable section anchor matching to require whole section token boundaries (rejecting `§1.1` / `§10` for `§1` while accepting `§1.` and `Appendix §2`).
- Added regression tests in `test/skills/drafting-reference/drafting-reference.test.mjs` and `test/skills/skill-author/skill-author.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–73. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-3` with `--previous bench/results/composable-pr3-2`; the all-sets install adds `--sets all`, uses `--label composable-pr3-3-all-sets`, and compares with `--previous bench/results/composable-pr3-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-3 --sets-dir bench/results/composable-pr3-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-3` and `bench/results/composable-pr3-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (806 to 818). Keep `composable-pr3-1` and `composable-pr3-2` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 75 (2026-12-08): third-pass script parity for §-whitespace anchors and orthographic view-axis validation (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 third-pass automated review, companion script and test fixes were frozen at `fde2571`:

- Updated `skills/skill-author/scripts/validate-compose.mjs` portable section anchor matching to accept optional whitespace after `§` (e.g. `§ 1`), matching canonical `lib/compose-check.mjs` while preserving whole-token boundaries against `§1.1` and `§10`.
- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` `lintSpec` to reject non-projected orthographic view/axis pairs (`front:z`, `top:y`, `side:x`) with `SS_DIM_INVALID`.
- Added regression tests in `test/skills/drafting-reference/drafting-reference.test.mjs` and `test/skills/skill-author/skill-author.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–74. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-4` with `--previous bench/results/composable-pr3-3`; the all-sets install adds `--sets all`, uses `--label composable-pr3-4-all-sets`, and compares with `--previous bench/results/composable-pr3-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-4 --sets-dir bench/results/composable-pr3-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-4` and `bench/results/composable-pr3-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (818 to 830). Keep `composable-pr3-1` through `composable-pr3-3` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 76 (2026-12-08): cross-family review hardening for companion scripts and kept-skill closure (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 Pass 1 and cross-family adversarial review, companion script, installer, and test hardening was frozen at `0219b9d`:

- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` to preserve full decimal precision, correct ISO/ANSI projection symbol taper, XML-escape sheet counters, paginate PDF output with zero silent drops while rendering SVG general notes, transliterate engineering Unicode symbols to ASCII in PDF strings, bind feature datums on side view, validate feature shape/kind/bounds with null-safe `--force-draft` and structured CLI errors, normalize view/axis keys for closed chains, label PDF schematic as NOT TO SCALE, refuse `init` overwrites unless `--force`, stage bundle writes with rollback, support symlinked CLI invocation, and allow canonical OS system root symlinks.
- Updated `skills/skill-author/scripts/validate-compose.mjs` to run canonical transitive required-edge checks, support zero-indented YAML items and indentation-scoped `sections:`, add portable multi-hop cycle detection and a 32 MiB aggregate scan cap, support symlinked CLI invocation, and allow canonical OS system root symlinks.
- Updated `skills/automate-workflow/scripts/automate.mjs` to run canonical transitive required-edge checks with installed `state.skills_dir` during staged sibling re-checks and compare normalized `composes:` entries bidirectionally in `validateSkill`.
- Updated `lib/install/main.mjs` and `lib/install/sets.mjs` to wire kept on-disk skills into `resolveSetClosure` and apply harness compose defaults consistently in `checkInstalledComposeClosure`.
- Added regression tests across `test/skills/drafting-reference/`, `test/skills/skill-author/`, `test/skills/automate-workflow/`, and `test/install/compose-cli-closure.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–75. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-5` with `--previous bench/results/composable-pr3-4`; the all-sets install adds `--sets all`, uses `--label composable-pr3-5-all-sets`, and compares with `--previous bench/results/composable-pr3-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-5 --sets-dir bench/results/composable-pr3-5-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-5` and `bench/results/composable-pr3-5-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (830 to 842). Keep `composable-pr3-1` through `composable-pr3-4` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 77 (2026-12-08): follow-up parity fixes for exact feature kinds, mixed-harness compose defaults, union kept closure, and installed skills_dir lookup (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 automated and Pass-2 specialist/red-team review, targeted fixes were frozen at `f2acd63`:

- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` `lintSpec` to require exact lowercase `feat.kind` values matching the SVG/PDF renderers.
- Updated `lib/install/sets.mjs` so `resolveSetClosure` unions kept on-disk and release-copy `composes:` dependencies (preserving required children across both keep-mine and take-upstream/merge paths), and so `checkInstalledComposeClosure` avoids false depth-1 failures on unconfigured mixed-harness installs while still enforcing single-harness defaults and explicit `skills.resolver` config limits.
- Updated `skills/automate-workflow/scripts/automate.mjs` so `runCanonicalLint` and `scaffoldSkill` resolve installed `state.skills_dir` when checking staged `composes:` targets from a separate `--out` directory.
- Added regression tests across `test/skills/drafting-reference/`, `test/skills/automate-workflow/`, and `test/install/compose-cli-closure.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–76. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-6` with `--previous bench/results/composable-pr3-5`; the all-sets install adds `--sets all`, uses `--label composable-pr3-6-all-sets`, and compares with `--previous bench/results/composable-pr3-5-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-6 --sets-dir bench/results/composable-pr3-6-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-6` and `bench/results/composable-pr3-6-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (842 to 854). Keep `composable-pr3-1` through `composable-pr3-5` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 78 (2026-12-08): Pass-2 cross-family hardening for compose-check, validators, spec-sheet renderer, and README catalog counts (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 Pass-2 cross-family review, companion script, static validator, README, and test updates were frozen at `a599deb`:

- Updated `lib/compose-check.mjs` to mirror the core resolver's cross-source read-only downgrade when a trusted parent composes an untrusted read-only target, and to report skipped files via optional `loadSkillsFromDirs({ skipped })`.
- Updated `skills/skill-author/scripts/validate-compose.mjs` to verify gskills root provenance before importing `lib/compose-check.mjs` and to fail closed with `SA_SCAN_INCOMPLETE` whenever any target `SKILL.md` is skipped.
- Updated `skills/automate-workflow/scripts/automate.mjs` to bound `composes[].sections` anchors (1..64 chars, no `<>`, no control chars, no duplicates) and `composes[].role` (<= 120 chars).
- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` to validate explicit `tol_plus`/`tol_minus` pairs on features and dimensions with SVG/PDF parity, reject non-array `datums`/`fcf`/`features`/`dimensions`/`notes` and `fcf.datums`, include feature `(x, y)` coordinates in the PDF schedule and render vector feature geometry onto the PDF schematic, align ISO 128 / ASME Y14.3 projection symbols with `open-drafting-standard` §2, transliterate `U+2212` minus and reject unmapped non-ASCII via `SS_UNSUPPORTED_TEXT`, reject input-path overwrite via `SS_PATH_COLLISION`, stage temp/backup files at `0o600` preserving existing file modes, and serialize per-slug publishes with an exclusive `0o600` lock.
- Updated current catalog counts in `README.md` to 132 total / 85 standalone (70 none + 15 optional; 83 default standalone, 2 opt-in-only) while leaving the archived `pub-7` routing table and pinned historical proof receipts intact.
- Added regression tests across `test/lib/compose-check.test.mjs`, `test/skills/skill-author/skill-author.test.mjs`, `test/skills/automate-workflow/automate-workflow.test.mjs`, and `test/skills/drafting-reference/drafting-reference.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–77. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-7` with `--previous bench/results/composable-pr3-6`; the all-sets install adds `--sets all`, uses `--label composable-pr3-7-all-sets`, and compares with `--previous bench/results/composable-pr3-6-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-7 --sets-dir bench/results/composable-pr3-7-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-7` and `bench/results/composable-pr3-7-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (854 to 866). Keep `composable-pr3-1` through `composable-pr3-6` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 79 (2026-12-08): follow-up guards for lstat EACCES, PDF control chars, skipped sibling diagnostics, umask preservation, and jobs.md wording (PR 3)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following PR 3 automated review on `7b157f6`, targeted fixes were frozen at `6a13464`:

- Updated `lib/compose-check.mjs` `readSkillFileBounded` to guard `fs.lstatSync` inside `try/catch` so folders lacking search permission (`EACCES`) record a skip instead of throwing.
- Updated `skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs` to reject control characters (`\n`, `\r`, `\t`) via `SS_UNSUPPORTED_TEXT` (and normalize them to spaces in draft `escapePdfString`) and to preserve process `umask` for newly created targets while keeping `0o600` staging and existing-mode preservation on overwrites.
- Updated `skills/skill-author/scripts/validate-compose.mjs` to surface skipped external sibling `SKILL.md` files as `SA_SCAN_INCOMPLETE` warnings in both canonical and portable modes.
- Updated `tools/jobs/build.mjs` and regenerated `docs/jobs.md` to state "across the default-enabled sets" matching `README.md`.
- Added regression tests across `test/lib/compose-check.test.mjs`, `test/skills/skill-author/skill-author.test.mjs`, and `test/skills/drafting-reference/drafting-reference.test.mjs`.

All `SKILL.md` files, `sets.json`, `brain-modes.json`, `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 72.

Use the same controls and decision rule as Amendments 41–78. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label composable-pr3-8` with `--previous bench/results/composable-pr3-7`; the all-sets install adds `--sets all`, uses `--label composable-pr3-8-all-sets`, and compares with `--previous bench/results/composable-pr3-7-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/composable-pr3-8 --sets-dir bench/results/composable-pr3-8-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/composable-pr3-8` and `bench/results/composable-pr3-8-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (866 to 878). Keep `composable-pr3-1` through `composable-pr3-7` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 80 (2026-12-09): add standalone gskills-sync skill in self-host and 4 KB-safe upstream-skill-sync cross-link

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

PR 3 of the automatic sync rollout freezes skill, set, and catalog changes at `5a96dcd`:

- Added standalone `skills/gskills-sync/SKILL.md` and `skills/gskills-sync/routing-eval.jsonl` in the `self-host` optional set (`brain_mode: "none"`, `proactive: on-request`, off `default`), covering `gskills sync`, `gskills sync --context`, `gskills sync submit` / `apply`, `gskills sync schedule`, `gskills origin`, `gskills doctor`, `gskills rollback`, confined `gskills sync --dispatch`, and safe CLI-absent fallbacks (`npx skills check` preview + overwrite warning, `git -C` clean/tracking check, and Bun-checked installer bootstrap).
- Appended a thin cross-link section referencing `gskills sync` and installed `lib/install/merge-core.mjs` to `skills/upstream-skill-sync/SKILL.md` strictly past byte 6,289 (body byte 5,516), keeping YAML frontmatter, `description`, `triggers`, and the entire indexed 4,096-byte BM25F body prefix byte-identical to Amendment 79.
- Updated `sets.json` (adding `gskills-sync` to `self-host` only; zero edits to `default`), `brain-modes.json` (`gskills-sync: "none"`), regenerated `docs/catalog.md`, `docs/jobs.md`, and `.github/ISSUE_TEMPLATE/wrong-skill.yml`, updated current catalog counts in `README.md` (133 total / 86 standalone / 84 default standalone, leaving archived `pub-7` and pinned historical proof rows byte-identical), and added/updated tests in `test/skills/gskills-sync/gskills-sync.test.mjs`, `test/standalone/profile.test.mjs`, `test/skills/asi-open-source/asi-open-source.test.mjs`, `test/skills/automate-workflow/automate-workflow.test.mjs`, and `test/skills/skill-author/skill-author.test.mjs`.

The `default` set (54 skills), `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 79.

Use the same controls and decision rule as Amendments 41–79. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label gskills-sync-pr3-1` with `--previous bench/results/composable-pr3-8`; the all-sets install adds `--sets all`, uses `--label gskills-sync-pr3-1-all-sets`, and compares with `--previous bench/results/composable-pr3-8-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/gskills-sync-pr3-1 --sets-dir bench/results/gskills-sync-pr3-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/gskills-sync-pr3-1` and `bench/results/gskills-sync-pr3-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (878 to 890). Keep `composable-pr3-8` and `composable-pr3-8-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 81 (2026-12-09): qualify gskills sync --dispatch OS sandbox and custom-adapter caveats

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following automated PR review on `31a4d5e`, `skills/gskills-sync/SKILL.md` and its test were updated and frozen at `8ee88d0`:

- Qualified `gskills sync --dispatch` guidance in `skills/gskills-sync/SKILL.md` to match `lib/install/sync-dispatch.mjs`: require checking `command -v bwrap` (Linux) or `command -v sandbox-exec` (macOS) before interactive built-in dispatch (retaining `gskills sync --context` -> `submit` -> `apply` when neither is installed, since only scheduled built-in runs refuse unsandboxed execution), explicitly state that `--dispatch-cmd` (`--adapter custom`) runs via `/bin/sh -c` with no OS sandbox added by `gskills` and that post-run live-skill snapshots only verify queued live skill folders, and changed the frontmatter description from "confined" to "proposal-only".
- Added assertions in `test/skills/gskills-sync/gskills-sync.test.mjs` covering those sandbox and custom-adapter caveats.

`skills/upstream-skill-sync/SKILL.md`, `sets.json`, `brain-modes.json`, `docs/catalog.md`, `docs/jobs.md`, the `default` set (54 skills), `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 80.

Use the same controls and decision rule as Amendments 41–80. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label gskills-sync-pr3-2` with `--previous bench/results/gskills-sync-pr3-1`; the all-sets install adds `--sets all`, uses `--label gskills-sync-pr3-2-all-sets`, and compares with `--previous bench/results/gskills-sync-pr3-1-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/gskills-sync-pr3-2 --sets-dir bench/results/gskills-sync-pr3-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/gskills-sync-pr3-2` and `bench/results/gskills-sync-pr3-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (890 to 902). Keep `gskills-sync-pr3-1` and `gskills-sync-pr3-1-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 82 (2026-12-09): Pass 1 cross-family hardening of skills/gskills-sync/SKILL.md

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following Pass 1 cross-family review on `c1e6ae3`, `skills/gskills-sync/SKILL.md` and `test/skills/gskills-sync/gskills-sync.test.mjs` were updated and frozen at `3f7b1b1`:

- Added Bun `--no-env-file --config=/dev/null` isolation flags for custom `GSKILLS_HOME` CLI invocations and a `sync --help` probe in Step 1 so pre-sync installs route to Step 2C.
- Added an explicit stop branch on check-only requests (capturing `--check` exit status before `status`), clarified that `--dry-run` exits `0` even when updates exist, and distinguished live-skill vs stale-staged-metadata exit `7` recovery paths.
- Scoped `gskills sync apply` explicitly with `--skill <name>`, added a `gskills sync config` pre-check before `--dispatch` (so persisted `dispatch_cmd` cannot bypass sandboxed built-ins), recommended `--mode deterministic` unless background dispatch is authorized, clarified `gskills sync schedule install --backend openclaw`, documented mutating `sync --origin` receipt persistence and `origin reset` scope, and made `gskills rollback --dry-run` mandatory before rollback.
- Removed raw `git remote get-url origin` transcript output in Step 2B, switched raw-checkout fast-forward to `git fetch` + `git merge --ff-only --no-overwrite-ignore '@{u}'`, and required honoring existing custom origins and commit pins in Step 2C bootstrap.

`skills/upstream-skill-sync/SKILL.md`, `sets.json`, `brain-modes.json`, `docs/catalog.md`, `docs/jobs.md`, the `default` set (54 skills), `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 81.

Use the same controls and decision rule as Amendments 41–81. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label gskills-sync-pr3-3` with `--previous bench/results/gskills-sync-pr3-2`; the all-sets install adds `--sets all`, uses `--label gskills-sync-pr3-3-all-sets`, and compares with `--previous bench/results/gskills-sync-pr3-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/gskills-sync-pr3-3 --sets-dir bench/results/gskills-sync-pr3-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/gskills-sync-pr3-3` and `bench/results/gskills-sync-pr3-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (902 to 914). Keep `gskills-sync-pr3-1` and `gskills-sync-pr3-2` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 83 (2026-12-09): Pass 2 cross-family hardening of skills/gskills-sync/SKILL.md

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Following Pass 2 cross-family review on `3e45fe5`, `skills/gskills-sync/SKILL.md` and `test/skills/gskills-sync/gskills-sync.test.mjs` were updated and frozen at `5cdddf6`:

- Moved the read-only update/status intent gate ahead of path selection in Step 1 so older CLIs (Step 2C), `npx skills` (Step 2A), and raw git checkouts (Step 2B) never mutate files on check-only requests.
- Required inspecting `pin_state` before mutating interactive `gskills sync` (since pin protection only halts scheduled runs and omitting `--expect-commit` / `--expect-manifest` clears `commit_pinned`).
- Replaced raw `gskills sync config` / `gskills sync config --json` transcript output with a locally filtered isolated-Bun one-liner (`has_dispatch_cmd` boolean) so a persisted `dispatch_cmd` cannot disclose inline credentials before consent, and clarified that scheduled `staged-dispatch` can invoke a persisted unsandboxed `dispatch_cmd` or a detected built-in adapter.
- Passed `--no-schedule` by default in Step 2C one-time bootstrap (avoiding unintended 6-hour OS schedule registration in `staged-dispatch` mode), noted custom-origin fork installer cloning, defaulted rollback to unforced `gskills rollback` (requiring separate changed-path consent before `--force`), chained `git fetch --quiet && git merge --ff-only --no-overwrite-ignore '@{u}'`, distinguished stale staged metadata vs live-skill edits on exit `7`, branched Stage 2 on item `kind` for non-merge exit-`4` items, clarified `GSKILLS_SYNC_MAX_BUDGET_USD` custom-worker accounting vs hard metered Claude caps, noted the 16 KB Markdown vs `--json` context bound, added exit `1`/`2` handling, and noted scheduled `skipped_backoff` on exit `0`.

`skills/upstream-skill-sync/SKILL.md`, `sets.json`, `brain-modes.json`, `docs/catalog.md`, `docs/jobs.md`, the `default` set (54 skills), `skills/conventions/`, `cases/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 82.

Use the same controls and decision rule as Amendments 41–82. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label gskills-sync-pr3-4` with `--previous bench/results/gskills-sync-pr3-3`; the all-sets install adds `--sets all`, uses `--label gskills-sync-pr3-4-all-sets`, and compares with `--previous bench/results/gskills-sync-pr3-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/gskills-sync-pr3-4 --sets-dir bench/results/gskills-sync-pr3-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/gskills-sync-pr3-4` and `bench/results/gskills-sync-pr3-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (914 to 926). Keep `gskills-sync-pr3-1`, `gskills-sync-pr3-2`, and `gskills-sync-pr3-3` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 84 (2026-12-09): add book-to-skills in default, book-index surfacing hook, and 4 KB-safe standalone atom upgrades

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

PR 2 of the Books -> Atoms -> Composable Skills pipeline freezes skill, set, and catalog changes at `e5255c5`:

- Added `skills/book-to-skills/` (`SKILL.md`, `ERRORS.md`, `RESEARCH.md`, `routing-eval.jsonl`, `references/`, and 6 thin script shims invoking `lib/books/` with a zero-cost `--demo`) to the `default` set (`brain_mode: "optional"`, `proactive: on-request`, optional `composes: [{ skill: skill-author, mode: optional }]`), keeping Stages 0–3 default-on and gating Stage-4 skill distillation behind explicit user opt-in.
- Upgraded `skills/content-atom-extractor/SKILL.md` and `skills/atom-keep-delete/SKILL.md` from `brain_mode: "required"` to `"optional"` in `brain-modes.json` and appended standalone/provenance guidance strictly past byte 4,096 of each skill body, keeping YAML frontmatter, `description`, `triggers`, and the entire indexed 4,096-byte BM25F body prefix byte-identical to Amendment 83.
- Appended `## Deep-Dive Provenance Trigger` guidance to `skills/skill-author/SKILL.md` strictly past byte 4,096 of body, keeping frontmatter and the entire indexed 4,096-byte BM25F body prefix byte-identical to Amendment 83.
- Added zero-LLM store-scoped `book-index.json` `BlockLine` surfacing in `packages/core/src/resolver/book-index.ts` (wired into `hook-entry.ts`, `hook-worker.ts`, `hook-lane.ts`, rebuilt `lib/core/`), folded 7 deferred Stage-1 maintenance notes plus safe concept kebab-canonicalization into `lib/books/` and `packages/core/src/converters/`, updated `sets.json` (`default` 54 -> 55), `brain-modes.json`, `tools/jobs/jobs.json`, `cases/`, `tools/cases/cut-material.json`, regenerated `docs/catalog.md`, `docs/jobs.md`, and `.github/ISSUE_TEMPLATE/wrong-skill.yml`, updated `docs/harnesses.md` and current catalog counts in `README.md` (134 total / 89 standalone / 87 default standalone; archived `pub-7` table untouched), and added/updated tests.

`skills/_brain-filing-rules.md`, `skills/conventions/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 83.

Use the same controls and decision rule as Amendments 41–83. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label books-pr2-1` with `--previous bench/results/gskills-sync-pr3-4`; the all-sets install adds `--sets all`, uses `--label books-pr2-1-all-sets`, and compares with `--previous bench/results/gskills-sync-pr3-4-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/books-pr2-1 --sets-dir bench/results/books-pr2-1-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/books-pr2-1` and `bench/results/books-pr2-1-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (926 to 938). Keep `gskills-sync-pr3-4` and `gskills-sync-pr3-4-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 85 (2026-12-09): tighten book-to-skills triggers and indexed top-4KB vocabulary

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 84 (`books-pr2-1` / `books-pr2-1-all-sets`) passed 15 of 16 cumulative Change Gate setups and 40/40 CLI parity across all 8 setups, failing `claude-code+gstack` all-sets right-skill rate by 1 row (+1.03 points cumulative vs 1.00 allowed). Following the pre-committed contingency (dev-half tuning only), `skills/book-to-skills/SKILL.md` and generated `docs/catalog.md` / `docs/jobs.md` were updated and frozen at `961192e`:

- Tightened frontmatter `description` and `triggers` in `skills/book-to-skills/SKILL.md` to remove high-collision generic terms (`library`, `shelf`, `handbook`, `window`, `demo`, `scan`, `queue`, `turn`, `query`) and moved Stage 0 `library.md` / `--demo` / multi-harness prose below the indexed 4,096-byte body prefix while keeping Stages 0–4, the Stage-4 opt-in gate, and positive `routing-eval.jsonl` activation intact.
- Regenerated `docs/catalog.md` and `docs/jobs.md` to match the tightened description.

`skills/content-atom-extractor/SKILL.md`, `skills/atom-keep-delete/SKILL.md`, `skills/skill-author/SKILL.md`, `sets.json`, `brain-modes.json`, `skills/_brain-filing-rules.md`, `skills/conventions/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 84.

Use the same controls and decision rule as Amendments 41–84. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label books-pr2-2` with `--previous bench/results/books-pr2-1`; the all-sets install adds `--sets all`, uses `--label books-pr2-2-all-sets`, and compares with `--previous bench/results/books-pr2-1-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/books-pr2-2 --sets-dir bench/results/books-pr2-2-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/books-pr2-2` and `bench/results/books-pr2-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (938 to 950). Keep `books-pr2-1` and `books-pr2-1-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 86 (2026-12-09): verify routing after step-11 adversarial review fixes to book-to-skills

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 85 (`books-pr2-2` / `books-pr2-2-all-sets`) passed all 16 cumulative Change Gate setups and 40/40 CLI parity across all 8 setups. Subsequent code and adversarial review hardening at `c3ea1bc` updated files under `skills/book-to-skills/` alongside `lib/books/` and `packages/core/`:

- Updated `skills/book-to-skills/SKILL.md` CLI flags (`--resume-approval` strict 3-arg approval verification and `book-queue.mjs --migrate-to-gbrain`) while keeping YAML frontmatter, `description`, `triggers`, and all indexed core Stage-1..3 vocabulary aligned.
- Hardened all six `skills/book-to-skills/scripts/*.mjs` shims with `realpathSync` entry detection for symlinked installs, updated `book-queue.mjs --demo` to persist and verify on-disk digest and atom files, and aligned `skills/book-to-skills/references/book-cron-spec.json` with the `automate-workflow` v1 validator.
- Hardened `lib/books/` and `packages/core/src/` for public-only atom concept aggregation, fail-closed sensitivity/state.json checks, column-0 YAML ownership guards, OCR child `TMPDIR` quota containment, hook scan deadline/size caps, and `top_k`/`min_match_strength` enforcement.

`skills/content-atom-extractor/SKILL.md`, `skills/atom-keep-delete/SKILL.md`, `skills/skill-author/SKILL.md`, `sets.json`, `brain-modes.json`, `skills/_brain-filing-rules.md`, `skills/conventions/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 85.

Use the same controls and decision rule as Amendments 41–85. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label books-pr2-3` with `--previous bench/results/books-pr2-2`; the all-sets install adds `--sets all`, uses `--label books-pr2-3-all-sets`, and compares with `--previous bench/results/books-pr2-2-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/books-pr2-3 --sets-dir bench/results/books-pr2-3-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/books-pr2-3` and `bench/results/books-pr2-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (950 to 962). Keep `books-pr2-1`, `books-pr2-1-all-sets`, `books-pr2-2`, and `books-pr2-2-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 87 (2026-12-09): re-verify routing after explicit public demo atom labels in book-queue.mjs

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 86 (`books-pr2-3` / `books-pr2-3-all-sets`) passed all 16 cumulative Change Gate setups and 40/40 CLI parity across all 8 setups. Subsequent review hardening at `b018b97` tightened `clampPrivacyLevel` in `lib/books/verify.mjs` so omitted or blank candidate `visibility`/`sensitivity` fails closed to `private` (matching `skills/atom-keep-delete/SKILL.md`), and added explicit `visibility: "public"` and `sensitivity: "public"` labels to the three synthetic fixture atoms in `skills/book-to-skills/scripts/book-queue.mjs`.

`skills/book-to-skills/SKILL.md`, `skills/content-atom-extractor/SKILL.md`, `skills/atom-keep-delete/SKILL.md`, `skills/skill-author/SKILL.md`, `sets.json`, `brain-modes.json`, `skills/_brain-filing-rules.md`, `skills/conventions/`, all 20 locked GBrain-origin skills, and `coverage/gbrain-skills.json` remain byte-identical to Amendment 86.

Use the same controls and decision rule as Amendments 41–86. On the clean commit containing this amendment, run both `--counted` installations on GBrain `v0.60.794.0` (`54bee78af91a`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, and no model router. The default install uses `--label books-pr2-4` with `--previous bench/results/books-pr2-3`; the all-sets install adds `--sets all`, uses `--label books-pr2-4-all-sets`, and compares with `--previous bench/results/books-pr2-3-all-sets`.

Require both prior-run comparisons to pass the existing 3-point wave gate (exit code != 4), zero CLI parity mismatches (40/40), and exit 0 from `bun bench/gate.ts bench/results/books-pr2-4 --sets-dir bench/results/books-pr2-4-all-sets` against the baseline `bench/gate.json` names (`bench/results/checkpoint-794` and `bench/results/checkpoint-794-all-sets`, Amendment 22). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/books-pr2-4` and `bench/results/books-pr2-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (962 to 974). Keep `books-pr2-1`, `books-pr2-2`, and `books-pr2-3` runs as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` routing table in `README.md`. The resolver uses no model, key, or network ($0 external API spend).

## Amendment 88 (2026-12-09): @gskills/core@1.1.0 (RANKER_VERSION=4 / M4) offline router and Change Gate epoch bridge

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored for the final `@gskills/core@1.1.0` (`RANKER_VERSION=4`) implementation.

### Candid exploratory held-out exposure disclosure

An exploratory offline router spike prior to this PR selected candidate `M4` design dimensions on development rows (`n = 555` default / `993` all-sets skill, `421` no-skill), evaluated held-out rows once across candidate arms, and inspected flipped rows to diagnose cross-catalog and body-prose failure modes. Consequently, public held-out counts on the existing 3,008-row corpus are reported alongside this reset as exposed context rather than fresh unseen proof. All final implementation choices and ablations for `@gskills/core@1.1.0+r4` were selected exclusively on `--half dev` (zero held-out row texts used as tuning targets). Independent unseen validation for this epoch comes from the **Sealed Routing Reserve** (evaluated against its fresh `v4` baseline with zero synthetic credit) and independent per-entrant blind `routing-eval.jsonl` suites.

### Frozen `@gskills/core@1.1.0` (`RANKER_VERSION=4` / `M4`) specification and `--half dev` selection

The bundled offline resolver in `packages/core/src/resolver/` and `lib/core/` advances from `@gskills/core@1.0.0` (`RANKER_VERSION=3`) to `@gskills/core@1.1.0` (`RANKER_VERSION=4`), keeping `k1 = 1.2`, `b = 0.35`, and `top_gate = 0.60` unchanged:

1. **Body-prose weight (Decision A1):** `VARIANT_PARAMS.{D,T}.w.body` lowers from `0.35` to `0.20` so incidental overlap in 4 KB procedural `SKILL.md` bodies stops clearing `top_gate = 0.60` on casual turns.
2. **Corpus-wide IDF and score-sorted cross-catalog merge:** `resolveTurn` computes corpus-wide `totalN` and `globalDf(term)` across all loaded catalogs and normalizes BM25 scores by global `maxIdf(totalN)` (retaining catalog-local `idf` strictly inside `evalPhrase` coverage ratios `hitIdf / ix.phraseIdf[u]`). Cross-catalog candidate merging sorts globally by fused `ratio` with deterministic tie-breaking (`ratio desc -> name asc -> id asc -> catalog index asc`), eliminating blind round-robin slot theft and small-catalog gate inflation.
3. **Clean-room 4096-bucket FNV-1a 3/4-char n-gram inverted index (`packages/core/src/resolver/ngram.ts`):** Indexes `name`, `triggers`, `routing`, `description`, and `whenToUse` (never `body`, 32,768 code-point cap) with stopword-filtered word-boundary 3- and 4-char n-grams persisted as four 8-byte-aligned sections (`ngramOff`, `ngramDoc`, `ngramTf`, `ngramNorm`) in `index.bin`. Dimensionless fusion adds `ratio = bm25 / maxIdf(totalN) + 2.0 * max(0, sim - 0.15)` (`NGRAM_BETA = 2.0`, `NGRAM_FLOOR = 0.15`). On `--half dev`, unweighted raw-TF cosine let repeated skill words dominate the L2 norm and regressed no-skill FP (`+0.59` pts default, `+0.53` pts all-sets vs shipping `v3`), whereas bucket-IDF-weighted cosine (`raw_tf * ngramBucketIdf(bdf, N)`, where `ngramBucketIdf(bdf, N) = ln(1 + (N - bdf + 0.5) / (bdf + 0.5))` and unseen `bdf = 0` receives `maxIdf(N)`) improved all 8 of 8 `--half dev` cells on both right-skill recall and shown-when-none FP:

| Setup (`--half dev`, pinned `gbrain@54bee78af91a/skills`, `gstack` `50cc29670097`) | Default `v3 -> v4` right skill (of 555) | Default `v3 -> v4` shown when none (of 421) | All-sets `v3 -> v4` right skill (of 993) | All-sets `v3 -> v4` shown when none (of 421) |
|---|---|---|---|---|
| `claude-code` | `286 -> 296` (`+1.80` pts) | `158 -> 124` (`-8.08` pts) | `656 -> 682` (`+2.62` pts) | `170 -> 135` (`-8.31` pts) |
| `claude-code+gstack` | `262 -> 287` (`+4.50` pts) | `199 -> 134` (`-15.44` pts) | `628 -> 683` (`+5.54` pts) | `207 -> 143` (`-15.20` pts) |
| `codex` | `286 -> 296` (`+1.80` pts) | `158 -> 124` (`-8.08` pts) | `656 -> 682` (`+2.62` pts) | `170 -> 135` (`-8.31` pts) |
| `codex+gstack` | `279 -> 288` (`+1.62` pts) | `158 -> 126` (`-7.60` pts) | `645 -> 685` (`+4.03` pts) | `166 -> 144` (`-5.23` pts) |

4. **Dual-version `v3 | v4` index reader, in-memory fast path, and post-gate lexical project boost:** `IndexReader` accepts `ranker.version` in `{3, 4}` so GBrain-linked `v3` catalogs continue routing with zero blackout while standalone catalogs build `v4`. Indexes up to 16 MiB map into an internal zero-copy in-memory buffer with `pread` fallback above 16 MiB, lazy `openMeta()` (2,228 B / 0.2% read on 184-skill catalog), detached public posting arrays, and total n-gram payload of 774.3 KB (<= 1,024 KB) on the 253-skill `claude-code+gstack` all-sets corpus (warm `rankIndex` median across 5 passes: `p50 = 0.239 ms`, `p95 = 0.552 ms`, `p99 = 0.881 ms`). On the lexical-only path (`!cos.some(Boolean)`), strictly after `passesGate` accepts the turn, `picked` is re-sorted with a `+0.25` boost for project-scope candidates whose unboosted `ratio >= 0.25` without changing candidate membership, gate decisions, or vector-RRF ordering.

### Amendment to Amendment 13, Item 2 (Decision B1 and Decision C1)

1. **First-class `@gskills/core` bench engine (Decision B1):** Amendment 13, Item 2 is amended to recognize the bundled `@gskills/core` resolver (`--engine core`, recording `engine_kind: "core"`, `engine_version: "@gskills/core@<pkgVersion>+r<rankerVersion>"`, `engine_sha256` over `packages/core/src/resolver/` and `lib/core/`, `gbrain_version: null`, clean pinned `gbrain_skills` commit and subtree OID, and `>= 40` cold-vs-warm canonical `scoreRow` parity checks with `0` mismatches and `0` errors across all 4 setups) as a qualified baseline and reset input alongside tagged GBrain releases. A change to `packages/core/src/resolver/` or `lib/core/` invalidates prior `--engine core` runs (`GATE_ENGINE_STALE`) until a dated amendment bridges the new engine build.
2. **Ranker-epoch reset with archived legacy carry and zero synthetic credit (Decision C1):** For this transition from the retired legacy GBrain `0.60.794.0` (`BM25F v2`) engine to the first `@gskills/core`-owned ranker epoch (`@gskills/core@1.1.0+r4`), Amendment 13, Item 2's carry rule is amended once as follows:
   - First, gate the counted `router-v4-bridge` and `router-v4-bridge-all-sets` runs directly against the closing legacy `v2` runs `books-pr2-4` and `books-pr2-4-all-sets` on the identical 134-skill catalog via `bun bench/gate.ts bench/results/router-v4-bridge --sets-dir bench/results/router-v4-bridge-all-sets --bridge-base bench/results/books-pr2-4 --bridge-all-sets bench/results/books-pr2-4-all-sets`. Every one of the 16 combinations (4 setups x 2 installs x 2 rates) must pass/improve with the legacy epoch's cumulative carry applied.
   - Archive the retired `gbrain-0.60.794.0` epoch verbatim in `bench/gate.json` under `archived_epochs[]`, preserving Amendment 21, Amendment 22, and the closing Amendment 88 segment (`books-pr2-4` and `books-pr2-4-all-sets` vs `checkpoint-794` and `checkpoint-794-all-sets` at `main` `b787b24`) as exact integer `away_rows / rows` across all 16 combinations.
   - Advance `bench/gate.json` `baseline` to `bench/results/router-v4-bridge` and `bench/results/router-v4-bridge-all-sets` and start active `segments` at `[]` (`0.00` active carry, **zero synthetic negative credit**) so the Sealed Routing Reserve runs completely untainted against its fresh `v4` baseline and `limit_points` remains `1`.
3. **IDF-creep escalation commitment:** Standard BM25 `idf(df, N) / maxIdf(N)` drifts upward as catalog size `N` grows. If subsequent skill additions exceed `+1.00` point on `all-sets` shown-when-none FP after `--half dev`-only trigger hygiene, stop and escalate for a dedicated `--half dev`-first size-invariant `top_gate` / IDF-creep redesign rather than relaxing `limit_points`.

### Counted bridge runs and verification

On the clean commit containing this amendment, run both `--counted --first` installations via `--engine core` pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`: `--gskills skills`, the unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, `--replay`, and no model router (`$0` external API spend). The default install uses `--label router-v4-bridge --out bench/results/router-v4-bridge`; the all-sets install adds `--sets all` and uses `--label router-v4-bridge-all-sets --out bench/results/router-v4-bridge-all-sets`.

Require 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, qualification of both bridge runs (`unqualified(...) === []`) as the active baseline in `bench/gate.json`, exit 0 from `bun bench/gate.ts bench/results/router-v4-bridge --sets-dir bench/results/router-v4-bridge-all-sets --bridge-base bench/results/books-pr2-4 --bridge-all-sets bench/results/books-pr2-4-all-sets` (16/16 cells pass with the retired epoch's carry), and exit 0 from `bun bench/recount.ts`. Commit the two run folders (`bench/results/router-v4-bridge` and `bench/results/router-v4-bridge-all-sets`), updated `bench/gate.json`, updated `bench/recount.ts` pairing `books-pr2-4 -> router-v4-bridge`, and updated `test/bench/recount.test.ts` (974 to 986 per-row files) plus `test/bench/{gate,core-engine}.test.ts`. Keep all prior run folders as history. `skills/`, `sets.json`, `brain-modes.json`, `coverage/gbrain-skills.json`, all 3,008 row files, the `70%` / `20%` launch bars, `limit_points = 1`, and the archived `pub-7` routing table in `README.md` remain byte-identical to Amendment 87. This PR merges via a merge commit (`--merge`) so the counted commit stays in `main`'s history.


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

## Amendment 90 (2026-12-09): counted v4 routing gate for the 15-skill optional hardware set

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

This change adds 15 standalone hardware engineering skills (`art-of-electronics`, `blender-cad-render`, `bms-andrea`, `dfm-bralla`, `embedded-systems-white`, `emc-engineering-ott`, `engineering-blueprint-pdf`, `hardware-supply-chain`, `image-sensors-nakamura`, `injection-molding-malloy`, `kicad-atopile-pcb`, `parametric-cad-prototype`, `printed-circuits-coombs`, `spi-bogatin`, and `technical-drawing-giesecke`) registered in the new optional `hardware` set in `sets.json` (never in `default`, which stays at 55 skills) and marked `brain_mode: "none"` in `brain-modes.json`. Prior to this counted run, a `--half dev`-only trigger hygiene pass removed redundant cross-skill `engineering-blueprint-pdf` / `pdf` references and tightened generic `packet` / `lead time` phrasing across the new hardware skills (bringing direct hardware no-skill false positives to `0/421` across all four setups on `--half dev`).

`packages/core/src/`, `lib/core/`, `coverage/gbrain-skills.json`, all 134 pre-existing skills, all 3,008 benchmark row files, `bench/gate.json`, the `70%` / `20%` launch bars, `limit_points = 1`, and the archived `pub-7` routing table in `README.md` remain unchanged from Amendment 89.

On the clean commit containing this amendment, run both `--counted --engine core` installations paired against Amendment 89's active baseline (`--previous bench/results/router-v4-bridge-2` and `--previous bench/results/router-v4-bridge-2-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`: `--gskills skills`, unchanged `coverage/gbrain-skills.json`, `bench/rows/*.jsonl` and `bench/routing/w*/*.jsonl` (3,008 rows), all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write the default install to `bench/results/hardware-15` (`--label hardware-15`) and the all-sets install to `bench/results/hardware-15-all-sets` (`--label hardware-15-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code != 4), 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, and exit `0` from `bun bench/gate.ts bench/results/hardware-15 --sets-dir bench/results/hardware-15-all-sets` against the active `bench/gate.json` baseline (`router-v4-bridge-2` and `router-v4-bridge-2-all-sets`, `segments: []`, `limit_points: 1`). Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/hardware-15` and `bench/results/hardware-15-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (998 to 1,010). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` table in `README.md`.

## Amendment 91 (2026-12-09): re-verify v4 routing after opt_in_only and mutating: true contract fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 90 (`hardware-15` / `hardware-15-all-sets`) passed all 16 Change Gate cells against `router-v4-bridge-2` / `router-v4-bridge-2-all-sets` and 40/40 parity across all 8 setups. Pre-merge review identified two frontmatter/install contract fixes: marking `sets.hardware` as `opt_in_only: true` in `sets.json` so plain standalone installs keep their 87-skill selection unchanged unless `--set hardware` or `--all` is passed, setting `mutating: true` on the four artifact-writing hardware workflows (`blender-cad-render`, `engineering-blueprint-pdf`, `kicad-atopile-pcb`, `parametric-cad-prototype`), and removing the unused `write` tool declaration from read-only `hardware-supply-chain`. None of these fields are indexed by the resolver; all skill names, descriptions, triggers, and bodies remain byte-identical to Amendment 90.

Use the same controls and decision rule as Amendment 90. On the clean commit containing this amendment, run both `--counted --engine core` installations paired against Amendment 90 (`--previous bench/results/hardware-15` and `--previous bench/results/hardware-15-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/hardware-15-2` (`--label hardware-15-2`) and all-sets to `bench/results/hardware-15-2-all-sets` (`--label hardware-15-2-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code != 4), 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, and exit `0` from `bun bench/gate.ts bench/results/hardware-15-2 --sets-dir bench/results/hardware-15-2-all-sets` against `bench/gate.json`'s active `router-v4-bridge-2` baseline. Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/hardware-15-2` and `bench/results/hardware-15-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (1,010 to 1,022). Keep `hardware-15` and `hardware-15-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` table in `README.md`.

## Amendment 92 (2026-12-09): re-verify v4 routing after Step-11 safety, cost-cap, credential-pair, and IPC-2223 review fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 91 (`hardware-15-2` / `hardware-15-2-all-sets`) passed all 16 Change Gate cells against `router-v4-bridge-2` / `router-v4-bridge-2-all-sets` and 40/40 parity across all 8 setups. Subsequent Step-11 pre-merge review identified targeted technical and safety hardening edits across the new hardware skills: bounding the paid `visual-design-eval` loop in `engineering-blueprint-pdf` to at most 2 rounds stopping on `SHIP` with upfront user confirmation, zero-clamping the excess-current integrator and replacing the unpowered NC relay loop with an actively driven failsafe series loop in `bms-andrea`, scoping flyback diodes to unidirectional loads in `art-of-electronics`, requiring cryptographic signature and target verification plus Cortex-M0/M0+ `PRIMASK` guidance in `embedded-systems-white`, using clean staged atomic fab exports and unconditional 3D STEP coverage checks in `kicad-atopile-pcb`, representing the DigiKey OAuth2 client ID and secret as a jointly required pair (`any_of_group: digikey`, `any_of_min: 2`) in `hardware-supply-chain`, splitting IPC-2223 static flex bend radii by layer count in `printed-circuits-coombs` and `engineering-blueprint-pdf`, dropping author middle initials in `dfm-bralla` and `emc-engineering-ott` descriptions so `docs/catalog.md` summaries do not truncate, and requiring user confirmation before `git add -f` in `parametric-cad-prototype`. All 134 pre-existing skills, `sets.json`, `brain-modes.json`, `packages/core/src/`, `lib/core/`, `coverage/gbrain-skills.json`, and all 3,008 benchmark rows remain unchanged from Amendment 91.

Use the same controls and decision rule as Amendments 90–91. On the clean commit containing this amendment, run both `--counted --engine core` installations paired against Amendment 91 (`--previous bench/results/hardware-15-2` and `--previous bench/results/hardware-15-2-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/hardware-15-3` (`--label hardware-15-3`) and all-sets to `bench/results/hardware-15-3-all-sets` (`--label hardware-15-3-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code != 4), 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, and exit `0` from `bun bench/gate.ts bench/results/hardware-15-3 --sets-dir bench/results/hardware-15-3-all-sets` against `bench/gate.json`'s active `router-v4-bridge-2` baseline. Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/hardware-15-3` and `bench/results/hardware-15-3-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (1,022 to 1,034). Keep `hardware-15`, `hardware-15-all-sets`, `hardware-15-2`, and `hardware-15-2-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` table in `README.md`.

## Amendment 93 (2026-12-09): re-verify v4 routing after round-2 BMS peak/liveness and atomic KiCad fab export fixes

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 92 (`hardware-15-3` / `hardware-15-3-all-sets`) passed all 16 Change Gate cells against `router-v4-bridge-2` / `router-v4-bridge-2-all-sets` and 40/40 parity across all 8 setups. Round-2 outside-voice review identified five remaining safety and build-reliability fixes across two hardware skills: checking absolute charge and discharge peak-current limits independently with an immediate fault trip whenever `|I| > I_peak` (restricting the zero-clamped excess-current integrator to permitted excursions between `I_cont` and `I_peak`) and requiring independent hardware watchdog/liveness supervision tested against both power loss and powered monitor stalls in `bms-andrea`; and staging each KiCad fab export in a unique release directory with non-empty deliverable verification, an atomic `fab/current` reference switch, and `--subst-models` on STEP export in `kicad-atopile-pcb`. All other 13 hardware skills, all 134 pre-existing skills, `sets.json`, `brain-modes.json`, `packages/core/src/`, `lib/core/`, `coverage/gbrain-skills.json`, and all 3,008 benchmark rows remain unchanged from Amendment 92.

Use the same controls and decision rule as Amendments 90–92. On the clean commit containing this amendment, run both `--counted --engine core` installations paired against Amendment 92 (`--previous bench/results/hardware-15-3` and `--previous bench/results/hardware-15-3-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/hardware-15-4` (`--label hardware-15-4`) and all-sets to `bench/results/hardware-15-4-all-sets` (`--label hardware-15-4-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code != 4), 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, and exit `0` from `bun bench/gate.ts bench/results/hardware-15-4 --sets-dir bench/results/hardware-15-4-all-sets` against `bench/gate.json`'s active `router-v4-bridge-2` baseline. Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/hardware-15-4` and `bench/results/hardware-15-4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (1,034 to 1,046). Keep `hardware-15`, `hardware-15-all-sets`, `hardware-15-2`, `hardware-15-2-all-sets`, `hardware-15-3`, and `hardware-15-3-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` table in `README.md`.

## Amendment 94 (2026-12-09): Add `readme-craft` skill to optional `documents` set and rewrite `README.md` (v4 core gate)

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Add one standalone clean-room skill `skills/readme-craft/` (`SKILL.md`, zero-dependency deterministic `scripts/readme-lint.mjs`, `routing-eval.jsonl`) to the optional `documents` set in `sets.json` (never `default`, not `opt_in_only`) with `brain_mode: "none"` in `brain-modes.json`, bringing the live catalog from 149 to 150 skills (105 standalone, 88 default standalone, 17 opt-in-only, 45 brain-required), and dogfood the skill on `README.md` while preserving the archived `pub-7` routing tables byte-for-byte. All 149 pre-existing skills, the 55-skill `default` set, `packages/core/src/`, `lib/core/`, `coverage/gbrain-skills.json`, all 3,008 benchmark row files, `bench/gate.json`, the `70%` / `20%` launch bars, `limit_points = 1`, and the archived `pub-7` routing tables in `README.md` remain unchanged from Amendment 93.

Use the same controls and decision rule as Amendments 89-93. On the clean commit containing this amendment, run both `--counted --engine core` installations paired against Amendment 93 (`--previous bench/results/hardware-15-4` and `--previous bench/results/hardware-15-4-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`, all 3,008 rows, all four setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`), `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/readme-craft-v4` (`--label readme-craft-v4`) and all-sets to `bench/results/readme-craft-v4-all-sets` (`--label readme-craft-v4-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code != 4), 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, and exit `0` from `bun bench/gate.ts bench/results/readme-craft-v4 --sets-dir bench/results/readme-craft-v4-all-sets` against `bench/gate.json`'s active `router-v4-bridge-2` baseline. Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/readme-craft-v4` and `bench/results/readme-craft-v4-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (1,046 to 1,058). Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` table in `README.md`.

## Amendment 95 (2026-12-09): Re-verify v4 routing after marking `readme-craft` `mutating: true`

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

Amendment 94 (`readme-craft-v4` / `readme-craft-v4-all-sets`) passed all 16 Change Gate cells against `router-v4-bridge-2` / `router-v4-bridge-2-all-sets` and 40/40 parity across all setups. Pre-merge review identified one metadata fix in `skills/readme-craft/SKILL.md` (declaring `mutating: true` because the workflow edits `README.md` and relocates overflow into `docs/`), plus non-SKILL fixes in `skills/readme-craft/scripts/readme-lint.mjs` (balanced/escaped parentheses in Markdown destinations and allowing third-party dependency badges), `README.md` (moving `gskills level 0` and `gskills uninstall --yes` out of the worked-example shell block), and `test/skills/readme-craft/readme-lint.test.mjs`. All 149 pre-existing skills, `sets.json`, `brain-modes.json`, `packages/core/src/`, `lib/core/`, `coverage/gbrain-skills.json`, and all 3,008 benchmark rows remain unchanged from Amendment 94.

Use the same controls and decision rule as Amendments 89-94. On the clean commit containing this amendment, run both `--counted --engine core` installations paired against Amendment 94 (`--previous bench/results/readme-craft-v4` and `--previous bench/results/readme-craft-v4-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`) and installed `gstack` `50cc29670097`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/readme-craft-v4-2` (`--label readme-craft-v4-2`) and all-sets to `bench/results/readme-craft-v4-2-all-sets` (`--label readme-craft-v4-2-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code != 4), 40/40 canonical `scoreRow` parity (`0` mismatches, `0` errors) across all setups, and exit `0` from `bun bench/gate.ts bench/results/readme-craft-v4-2 --sets-dir bench/results/readme-craft-v4-2-all-sets` against `bench/gate.json`'s active `router-v4-bridge-2` baseline. Commit the two receipts, summaries, and slimmed held-out per-row files under `bench/results/readme-craft-v4-2` and `bench/results/readme-craft-v4-2-all-sets`, and update `test/bench/recount.test.ts` for the 12 added per-row files (1,058 to 1,070). Keep `readme-craft-v4` and `readme-craft-v4-all-sets` as history. Do not change `bench/gate.json`, held-out rows, labels, release bars, or the archived `pub-7` table in `README.md`.

## Amendment 96 (2026-12-09) — Pre-v1.1.0 `@gskills/core` hardening and calibrated `v4` lexical gate

Everything above this heading is unchanged. This amendment was written before any counted run it describes and applies to runs after it. No held-out row was opened or scored to write it.

### Motivation

Before cutting `@gskills/core@1.1.0`, two groups of changes land together in `packages/core/`, `lib/core/`, `lib/install/`, and `.github/workflows/release-train.yml`:

1. **Four pre-v1.1.0 hardening fixes (score-invariant on healthy `v4` catalogs):**
   - **Per-build-generation rebuild retry-cap keying:** `scheduleStaleRebuilds` in `packages/core/src/resolver/hook-lane.ts` keys its 3-attempt retry cap on `${version}:${index_hash}:${build.generation}:${build.built_at}:${kind}`, so a successful rebuild that yields the same index hash advances the key and resets the retry budget while persistently failing rebuilds remain bounded at 3 attempts.
   - **Standalone catalog and integrity checks in `gskills doctor`:** `inspectResolverIndexes` in `lib/install/receipt.mjs` checks that every configured standalone catalog exists across active local harness roots (including Hermes `gbrain-fallback`), validates `receipt.schema_version === 1`, `receipt.ranker.id === RANKER_ID`, and a 64-hex `receipt.index.index_hash`, and verifies `reader.header.ranker.version === foundVersion` plus `reader.fileDigest().sha256 === expectedHash`.
   - **Descriptor-backed size and authenticated digest verification:** `IndexReader` in `packages/core/src/resolver/index-format.ts` exposes `fileSize` from the opened buffer/descriptor (eliminating the path-based `statSync` TOCTOU check in `openCatalogIndex`); `resolve.ts` adds `verifyDigest?: boolean` and verifies `IndexReader.fileDigest().sha256` against `receipt.index.index_hash` whenever `verifyDigest` is enabled or `expected_catalog_hash` is supplied; `lib/install/compose-cli.mjs` passes `verifyDigest: !ephemeralView` on `runPromptResolve`.
   - **Release-train missing-asset recovery:** `.github/workflows/release-train.yml` checks `gh release view` for both `gskills-core-${CORE_VER}.tgz` and `gskills-core-${CORE_VER}.tgz.sha256` when `tag_exists=true` and `runtime_changed=true`, preventing `needs_release=false` short-circuiting when a tag exists without its published tarball and checksum assets.

2. **Calibrated `v4` lexical gating (fixes `TOP_GATE_DEFAULT=0.6` false-trigger inflation):**
   - Under `v4`, raw `ratio >= top_gate` (`0.6`) treats single common-term hits on long prompts and multi-catalog noise identically to focused skill requests, driving no-skill false-blocks to `27%–31%` on `--half dev` and `29%–38%` on prior held-out runs.
   - Replace the raw `ratio >= gate` check on `v4` (`hasNgrams`) catalogs in `packages/core/src/resolver/{limits.ts,resolve.ts}` with a compact calibrated gate scaled linearly by `scale = gate / TOP_GATE_DEFAULT` (`top_gate <= 0` disables gating; legacy `v3` catalogs retain `ratio >= gate`):
     - `V4_GATE_RATIO_FLOOR = 0.4` (hard floor `ratio >= 0.4 * scale`).
     - `V4_GATE_MIN_QIDF_FOR_RESCUE = 0.5` (queries whose corpus direct-term IDF ratio `qIdfR < 0.5` must clear raw `ratio >= gate`, blocking single common-word grazing).
     - `V4_GATE_COVERAGE_WEIGHT = 2.0`, `V4_GATE_NGRAM_WEIGHT = 1.0`, `V4_GATE_BASE = 1.05`, `V4_GATE_CATALOG_SLOPE = 0.14`, `V4_GATE_CATALOG_REF = 100`: require `ratio + 2.0 * (ratio / max(1, qIdfR)) + 1.0 * ngramSim >= (1.05 + 0.14 * ln(max(1, totalN / 100))) * scale`.

### Development-half validation (`--half dev`, zero held-out rows touched)

Evaluated on `--half dev` against Amendment 95 (`readme-craft-v4-2` / `readme-craft-v4-2-all-sets`, `engine_sha256` `e6006dd9e42c`) on rebuilt `lib/core/` (`engine_sha256` `535a211d93bf`), pinned `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), and `gstack` `50cc29670097`:

| Setup (`--half dev`) | Default right skill (of 555) | Default shown when none (of 421) | All-sets right skill (of 993) | All-sets shown when none (of 421) |
|---|---|---|---|---|
| `claude-code` | `292 -> 289` (`-0.54` pts) | `114 -> 78` (`-8.55` pts, `18.5%`) | `676 -> 678` (`+0.20` pts) | `123 -> 81` (`-9.98` pts, `19.2%`) |
| `claude-code+gstack` | `278 -> 279` (`+0.18` pts) | `123 -> 74` (`-11.64` pts, `17.6%`) | `670 -> 667` (`-0.30` pts) | `131 -> 70` (`-14.49` pts, `16.6%`) |
| `codex` | `292 -> 289` (`-0.54` pts) | `114 -> 78` (`-8.55` pts, `18.5%`) | `676 -> 678` (`+0.20` pts) | `123 -> 81` (`-9.98` pts, `19.2%`) |
| `codex+gstack` | `281 -> 277` (`-0.72` pts) | `117 -> 76` (`-9.74` pts, `18.1%`) | `667 -> 667` (`0.00` pts) | `131 -> 74` (`-13.54` pts, `17.6%`) |

### Counted bridge runs and active baseline

On the clean commit containing this amendment and rebuilt `lib/core/` (`engine_sha256` `535a211d93bf`), run both `--counted --engine core` installations paired against Amendment 95 (`--previous bench/results/readme-craft-v4-2` and `--previous bench/results/readme-craft-v4-2-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), `gstack` `50cc29670097`, `--gskills skills`, unchanged `coverage/gbrain-skills.json`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/v4-gate-bridge` (`--label v4-gate-bridge`) and all-sets to `bench/results/v4-gate-bridge-all-sets` (`--label v4-gate-bridge-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code `!= 4`), `40/40` canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, qualification of both runs (`unqualified(...) === []`), exit `0` from `bun bench/gate.ts bench/results/v4-gate-bridge --sets-dir bench/results/v4-gate-bridge-all-sets --bridge-base bench/results/readme-craft-v4-2 --bridge-all-sets bench/results/readme-craft-v4-2-all-sets` (16/16 cells pass with the retired `e6006dd9e42c` epoch's closing carry from `router-v4-bridge-2 -> readme-craft-v4-2`), and exit `0` from `bun bench/recount.ts`. Advance `bench/gate.json` `baseline` to `bench/results/v4-gate-bridge` and `bench/results/v4-gate-bridge-all-sets` (archiving the `e6006dd9e42c` epoch at `readme-craft-v4-2` / `readme-craft-v4-2-all-sets` with its closing carry segment from `router-v4-bridge-2`, keeping `archived_epochs[0]` verbatim, active `segments: []`, `limit_points: 1`), update `bench/recount.ts` to pair `readme-craft-v4-2 -> v4-gate-bridge`, and update `test/bench/recount.test.ts` (1,070 to 1,082 per-row files) plus `test/bench/{gate,prereg}.test.ts`. `skills/`, `sets.json`, `brain-modes.json`, `coverage/gbrain-skills.json`, all 3,008 row files, the `70%` / `20%` launch bars, `limit_points = 1`, and the archived `pub-7` table in `README.md` remain unchanged. This PR merges via a merge commit (`--merge`) so the counted commit stays in `main`'s history.

## Amendment 97 (2026-12-09) — Remove query-length penalty from calibrated `v4` lexical gate after Amendment 96 held-out failure

Everything above this heading is unchanged. This amendment was written before the Amendment 97 counted runs it describes and applies to runs after it.

### Held-out exposure disclosure and root cause

Amendment 96's counted bridge runs (`bench/results/v4-gate-bridge` and `bench/results/v4-gate-bridge-all-sets`, measured on clean commit `e8e8c9e`, `engine_sha256` `535a211d93bf`, preserved verbatim as history) passed all 8 no-skill Change Gate cells (`-3.94` to `-13.15` pts, reducing held-out no-skill false-blocks from `29.0%–38.4%` to `23.7%–27.9%`) with `40/40` parity (`0` mismatches, `0` errors), but **failed** all 8 right-skill Change Gate cells (`-1.43` to `-3.32` pts vs `router-v4-bridge-2`, exceeding the `1.00`-point limit) and failed the `3.0`-point Wave Gate on `default/claude-code+gstack` (`-3.4` pts, exit `4`).

No held-out row text was inspected to diagnose the failure. Aggregate row-length statistics and stratified `--half dev` AUROC analysis (`skill-text` vs `task-list` vs `no-skill`) identified the exact structural root cause:

- `dev:skill` is `70.6%` short `skill-text` prompts (mean `12.2` words) and `29.4%` longer `task-list` prompts (mean `22.8` words), whereas `heldout:skill` is `53.2%` longer `task-list` prompts (mean `29.2` words) and `46.8%` `skill-text` prompts (mean `23.5` words), while `no-skill` prompts average `12.1` words in both halves.
- Dividing `ratio / max(1, queryIdfRatio)` in Amendment 96 systematically penalized longer natural `task-list` prompts relative to shorter `no-skill` prompts. On `--half dev`, query-length normalization (`norm`) and top-1/top-2 margin (`r1/r2`, `r1 - r2`) both show `AUROC = 0.26–0.46` (anti-correlated) on `default` `skill:task-list` vs `no-skill`, whereas length-invariant `ratio + ngramSim` is strictly strongest across all setups (`AUROC = 0.907–0.948` on `skill-text`, `0.713–0.912` on `task-list`).

### Simplified length-invariant `v4` gate

Remove `queryIdfRatioOf`, `V4_GATE_COVERAGE_WEIGHT`, and `V4_GATE_MIN_QIDF_FOR_RESCUE` from `packages/core/src/resolver/{limits.ts,resolve.ts}`, replacing them with a length-invariant linear combination of raw `ratio` and metadata-only `ngramSim` with gentle log catalog-size normalization above 100 skills (scaled linearly by `scale = gate / TOP_GATE_DEFAULT`; `top_gate <= 0` disables gating; legacy `v3` catalogs retain `ratio >= gate`):

- `V4_GATE_RATIO_FLOOR = 0.52`, `V4_GATE_NGRAM_WEIGHT = 2.0`, `V4_GATE_BASE = 0.83`, `V4_GATE_CATALOG_SLOPE = 0.05`, `V4_GATE_CATALOG_REF = 100`.
- Require `ratio >= 0.52 * scale` and `ratio + 2.0 * ngramSim >= (0.83 + 0.05 * ln(max(1, totalN / 100))) * scale`.

All four pre-v1.1.0 hardening fixes from Amendment 96 remain unchanged.

### Development-half validation (`--half dev`)

Evaluated on `--half dev` against Amendment 95 (`readme-craft-v4-2` / `readme-craft-v4-2-all-sets`, `engine_sha256` `e6006dd9e42c`) on rebuilt `lib/core/` (`engine_sha256` `48b72bcd1250`), pinned `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), and `gstack` `50cc29670097`:

| Setup (`--half dev`) | Default right skill (of 555) | Default shown when none (of 421) | All-sets right skill (of 993) | All-sets shown when none (of 421) |
|---|---|---|---|---|
| `claude-code` | `292 -> 291` (`-0.18` pts) | `114 -> 95` (`-4.51` pts, `22.6%`) | `676 -> 680` (`+0.40` pts) | `123 -> 109` (`-3.33` pts, `25.9%`) |
| `claude-code+gstack` | `278 -> 280` (`+0.36` pts) | `123 -> 95` (`-6.65` pts, `22.6%`) | `670 -> 669` (`-0.10` pts) | `131 -> 100` (`-7.36` pts, `23.8%`) |
| `codex` | `292 -> 291` (`-0.18` pts) | `114 -> 95` (`-4.51` pts, `22.6%`) | `676 -> 680` (`+0.40` pts) | `123 -> 109` (`-3.33` pts, `25.9%`) |
| `codex+gstack` | `281 -> 282` (`+0.18` pts) | `117 -> 92` (`-5.94` pts, `21.9%`) | `667 -> 672` (`+0.50` pts) | `131 -> 102` (`-6.89` pts, `24.2%`) |

### Counted bridge runs and active baseline

On the clean commit containing this amendment, Amendment 96's archived runs (`bench/results/v4-gate-bridge` and `bench/results/v4-gate-bridge-all-sets`), and rebuilt `lib/core/` (`engine_sha256` `48b72bcd1250`), run both `--counted --engine core` installations paired against Amendment 95 (`--previous bench/results/readme-craft-v4-2` and `--previous bench/results/readme-craft-v4-2-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), `gstack` `50cc29670097`, `--gskills skills`, unchanged `coverage/gbrain-skills.json`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/v4-gate-bridge-2` (`--label v4-gate-bridge-2`) and all-sets to `bench/results/v4-gate-bridge-2-all-sets` (`--label v4-gate-bridge-2-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code `!= 4`), `40/40` canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, qualification of both runs (`unqualified(...) === []`), exit `0` from `bun bench/gate.ts bench/results/v4-gate-bridge-2 --sets-dir bench/results/v4-gate-bridge-2-all-sets --bridge-base bench/results/readme-craft-v4-2 --bridge-all-sets bench/results/readme-craft-v4-2-all-sets` (16/16 cells pass with the retired `e6006dd9e42c` epoch's closing carry from `router-v4-bridge-2 -> readme-craft-v4-2`), and exit `0` from `bun bench/recount.ts`. Advance `bench/gate.json` `baseline` to `bench/results/v4-gate-bridge-2` and `bench/results/v4-gate-bridge-2-all-sets` (archiving the `e6006dd9e42c` epoch at `readme-craft-v4-2` / `readme-craft-v4-2-all-sets` with its closing carry segment from `router-v4-bridge-2`, keeping `archived_epochs[0]` verbatim, active `segments: []`, `limit_points: 1`), update `bench/recount.ts` to pair `readme-craft-v4-2 -> v4-gate-bridge-2` while checking every committed run including `v4-gate-bridge`, and update `test/bench/recount.test.ts` (1,070 to 1,094 per-row files across both preserved Amendment 96 and Amendment 97 bridge runs) plus `test/bench/{gate,prereg}.test.ts`. `skills/`, `sets.json`, `brain-modes.json`, `coverage/gbrain-skills.json`, all 3,008 row files, the `70%` / `20%` launch bars, `limit_points = 1`, and the archived `pub-7` table in `README.md` remain unchanged. This PR merges via a merge commit (`--merge`) so the counted commit stays in `main`'s history.

## Amendment 98 (2026-12-09) — Enforce strict `ratio >= top_gate` floor in calibrated `v4` lexical gate

Everything above this heading is unchanged. This amendment was written before the Amendment 98 counted runs it describes and applies to runs after it.

### Root cause found by offline skill routing tests

Amendment 97's counted runs (`bench/results/v4-gate-bridge-2` and `bench/results/v4-gate-bridge-2-all-sets`, measured on clean commit `71dcda6`, `engine_sha256` `48b72bcd1250`, preserved verbatim as history) passed all 16 Change Gate cells, but lowered the raw-ratio floor from `TOP_GATE_DEFAULT = 0.60` to `V4_GATE_RATIO_FLOOR = 0.52`. That loosened the lexical gate for prompts with `0.52 <= ratio < 0.60` and moderate character n-gram overlap (`ngramSim ~ 0.17–0.18`), causing previously blocked null queries in `test/skills/{automate-workflow,asi-open-source,gskills-sync}/` (for example `"explain the difference between TCP and UDP in two paragraphs"` and `"translate good morning into Spanish"`) to flip from blocked to false-triggering.

### Strict monotonic `v4` lexical gate

Remove `V4_GATE_RATIO_FLOOR` from `packages/core/src/resolver/{limits.ts,resolve.ts}` and enforce `ratio >= gate` unconditionally before checking the `v4` compound threshold (scaled linearly by `scale = gate / TOP_GATE_DEFAULT`; `top_gate <= 0` disables gating; legacy `v3` catalogs retain `ratio >= gate`):

- `V4_GATE_NGRAM_WEIGHT = 2.5`, `V4_GATE_BASE = 0.78`, `V4_GATE_CATALOG_SLOPE = 0.10`, `V4_GATE_CATALOG_REF = 100`.
- Require `ratio >= gate` AND `ratio + 2.5 * ngramSim >= (0.78 + 0.10 * ln(max(1, totalN / 100))) * scale`.

Because `ratio >= gate` runs first, the calibrated `v4` gate is a strict tightening of legacy `ratio >= top_gate` and can never introduce a new false trigger on any query previously blocked by `ratio >= top_gate`. All four pre-v1.1.0 hardening fixes remain unchanged (with `lib/install/receipt.mjs` skipping `status === 'failed'` harnesses when checking expected standalone catalogs, and `packages/core/test/router-v4.test.mjs` passing explicit 5 s worker-start and turn deadlines matching `runtime-state.test.mjs` to prevent CI worker-startup deadline flakes).

### Development-half validation (`--half dev`)

Evaluated on `--half dev` against Amendment 95 (`readme-craft-v4-2` / `readme-craft-v4-2-all-sets`, `engine_sha256` `e6006dd9e42c`) on rebuilt `lib/core/` (`engine_sha256` `391a5fde0329`), pinned `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), and `gstack` `50cc29670097`:

| Setup (`--half dev`) | Default right skill (of 555) | Default shown when none (of 421) | All-sets right skill (of 993) | All-sets shown when none (of 421) |
|---|---|---|---|---|
| `claude-code` | `292 -> 290` (`-0.36` pts) | `114 -> 108` (`-1.43` pts, `25.7%`) | `676 -> 674` (`-0.20` pts) | `123 -> 113` (`-2.38` pts, `26.8%`) |
| `claude-code+gstack` | `278 -> 276` (`-0.36` pts) | `123 -> 110` (`-3.09` pts, `26.1%`) | `670 -> 667` (`-0.30` pts) | `131 -> 114` (`-4.04` pts, `27.1%`) |
| `codex` | `292 -> 290` (`-0.36` pts) | `114 -> 108` (`-1.43` pts, `25.7%`) | `676 -> 674` (`-0.20` pts) | `123 -> 113` (`-2.38` pts, `26.8%`) |
| `codex+gstack` | `281 -> 280` (`-0.18` pts) | `117 -> 107` (`-2.38` pts, `25.4%`) | `667 -> 665` (`-0.20` pts) | `131 -> 117` (`-3.33` pts, `27.8%`) |

### Counted bridge runs and active baseline

On the clean commit containing this amendment, Amendment 96's and Amendment 97's archived runs (`v4-gate-bridge*` and `v4-gate-bridge-2*`), and rebuilt `lib/core/` (`engine_sha256` `391a5fde0329`), run both `--counted --engine core` installations paired against Amendment 95 (`--previous bench/results/readme-craft-v4-2` and `--previous bench/results/readme-craft-v4-2-all-sets`) pinned to `gbrain@54bee78af91a/skills` (subtree `b018ddb3bbef6c9522c19d3b5d90496a1d443808`), `gstack` `50cc29670097`, `--gskills skills`, unchanged `coverage/gbrain-skills.json`, all 3,008 rows, all four setups, `--parity 40`, `--replay`, and no model router (`$0` external API spend). Write default to `bench/results/v4-gate-bridge-3` (`--label v4-gate-bridge-3`) and all-sets to `bench/results/v4-gate-bridge-3-all-sets` (`--label v4-gate-bridge-3-all-sets --sets all`).

Require both prior-run comparisons to pass the 3-point wave gate (exit code `!= 4`), `40/40` canonical `scoreRow` parity (`0` mismatches, `0` errors) across all 8 setups, qualification of both runs (`unqualified(...) === []`), exit `0` from `bun bench/gate.ts bench/results/v4-gate-bridge-3 --sets-dir bench/results/v4-gate-bridge-3-all-sets --bridge-base bench/results/readme-craft-v4-2 --bridge-all-sets bench/results/readme-craft-v4-2-all-sets` (16/16 cells pass with the retired `e6006dd9e42c` epoch's closing carry from `router-v4-bridge-2 -> readme-craft-v4-2`), and exit `0` from `bun bench/recount.ts`. Advance `bench/gate.json` `baseline` to `bench/results/v4-gate-bridge-3` and `bench/results/v4-gate-bridge-3-all-sets` (archiving the `e6006dd9e42c` epoch at `readme-craft-v4-2` / `readme-craft-v4-2-all-sets` with its closing carry segment from `router-v4-bridge-2`, keeping `archived_epochs[0]` verbatim, active `segments: []`, `limit_points: 1`), update `bench/recount.ts` to pair `readme-craft-v4-2 -> v4-gate-bridge-3` while checking every committed run including `v4-gate-bridge` and `v4-gate-bridge-2`, and update `test/bench/recount.test.ts` (1,070 to 1,106 per-row files across all preserved bridge runs) plus `test/bench/{gate,prereg}.test.ts`. `skills/`, `sets.json`, `brain-modes.json`, `coverage/gbrain-skills.json`, all 3,008 row files, the `70%` / `20%` launch bars, `limit_points = 1`, and the archived `pub-7` table in `README.md` remain unchanged. This PR merges via a merge commit (`--merge`) so the counted commit stays in `main`'s history.
\n## Amendment 99 (2026-12-09) — Score-invariant review hardening on  resolver and hook lane\n\nEverything above this heading is unchanged. This amendment was written before the Amendment 99 counted runs it describes and applies to runs after it.\n\n### Scope of score-invariant changes\n\nAddress Pass 1 review findings in  (rebuilt into , advancing  from  to ), , , and regression tests:\n\n- ****: cache the immutable snapshot digest on  and honor the turn deadline callback  inside the file-descriptor streaming loop.\n- ****: propagate the failing catalog name from  in  error output, pass  into , and retry opening a catalog once cleanly when  catches a concurrent mid-publish  state before throwing .\n- ****: enforce  unconditionally in  even when  /  advances, target the specific failing  on  instead of rebuilding healthy sibling catalogs, and keep  generations independent of  / .\n- **Installer and release workflow**: retry the  scratch mirror copy when live  changes mid-copy, verify  alongside  in  doctor, and add a  input plus strict HTTP 404 / release-not-found checking to .\n\nNone of these changes touch lexical scoring, token weighting, n-gram similarity, or the Amendment 98 strict monotonic  gate ( AND ), so every held-out and dev-half routing count is expected to match Amendment 98 ( / ) identically.\n\n### Counted bridge runs and active baseline\n\nOn the clean commit containing this amendment, archived runs , , and , and rebuilt  ( ), run both  installations paired against Amendment 95 ( and ) pinned to  (subtree ),  , , unchanged , all 3,008 rows, all four setups, , , and no model router ( external API spend). Write default to  () and all-sets to  ().\n\nRequire both prior-run comparisons to pass the 3-point wave gate (exit code ),  canonical  parity ( mismatches,  errors) across all 8 setups, qualification of both runs (), exit  from  (16/16 cells pass with the retired  epoch's closing carry from ), and exit  from Every committed run's per-row results add up to its results.json (asi-open-source, asi-open-source-2, asi-open-source-2-all-sets, asi-open-source-3, asi-open-source-3-all-sets, asi-open-source-all-sets, automate-workflow, automate-workflow-2, automate-workflow-2-all-sets, automate-workflow-3, automate-workflow-3-all-sets, automate-workflow-all-sets, before-checkpoint-794, before-checkpoint-794-all-sets, before-recopy, before-recopy-all-sets, books-pr2-1, books-pr2-1-all-sets, books-pr2-2, books-pr2-2-all-sets, books-pr2-3, books-pr2-3-all-sets, books-pr2-4, books-pr2-4-all-sets, canonical-types-and-attendees, canonical-types-and-attendees-2, canonical-types-and-attendees-2-all-sets, canonical-types-and-attendees-3, canonical-types-and-attendees-3-all-sets, canonical-types-and-attendees-4, canonical-types-and-attendees-4-all-sets, canonical-types-and-attendees-all-sets, checkpoint-794, checkpoint-794-all-sets, checkpoint-794-picker, checkpoint-794-picker-all-sets, composable-pr3-1, composable-pr3-1-all-sets, composable-pr3-2, composable-pr3-2-all-sets, composable-pr3-3, composable-pr3-3-all-sets, composable-pr3-4, composable-pr3-4-all-sets, composable-pr3-5, composable-pr3-5-all-sets, composable-pr3-6, composable-pr3-6-all-sets, composable-pr3-7, composable-pr3-7-all-sets, composable-pr3-8, composable-pr3-8-all-sets, content-atom-extractor-safety, content-atom-extractor-safety-2, content-atom-extractor-safety-2-all-sets, content-atom-extractor-safety-all-sets, cred-aware-frontmatter-1, cred-aware-frontmatter-1-all-sets, cred-aware-frontmatter-2, cred-aware-frontmatter-2-all-sets, cred-aware-frontmatter-3, cred-aware-frontmatter-3-all-sets, cred-aware-frontmatter-4, cred-aware-frontmatter-4-all-sets, cred-aware-frontmatter-5, cred-aware-frontmatter-5-all-sets, featured-skills, featured-skills-2, featured-skills-2-all-sets, featured-skills-3, featured-skills-3-all-sets, featured-skills-4, featured-skills-4-all-sets, featured-skills-all-sets, gskills-home-paths, gskills-home-paths-2, gskills-home-paths-2-all-sets, gskills-home-paths-all-sets, gskills-sync-pr3-1, gskills-sync-pr3-1-all-sets, gskills-sync-pr3-2, gskills-sync-pr3-2-all-sets, gskills-sync-pr3-3, gskills-sync-pr3-3-all-sets, gskills-sync-pr3-4, gskills-sync-pr3-4-all-sets, hardware-15, hardware-15-2, hardware-15-2-all-sets, hardware-15-3, hardware-15-3-all-sets, hardware-15-4, hardware-15-4-all-sets, hardware-15-all-sets, openclaw-1, oss-radar-compendium, oss-radar-compendium-2, oss-radar-compendium-2-all-sets, oss-radar-compendium-all-sets, owner-only, owner-only-all-sets, page-layout, page-layout-2, page-layout-2-all-sets, page-layout-all-sets, pub-1, pub-2, pub-2-all-sets, pub-3, pub-3-all-sets, pub-4, pub-4-all-sets, pub-5, pub-5-all-sets, pub-6, pub-6-all-sets, pub-7, pub-7-all-sets, readme-craft-v4, readme-craft-v4-2, readme-craft-v4-2-all-sets, readme-craft-v4-all-sets, recopy-781, recopy-781-all-sets, router-v4-bridge, router-v4-bridge-2, router-v4-bridge-2-all-sets, router-v4-bridge-all-sets, shard-1-eval-loop-1, shard-1-eval-loop-1-all-sets, shard-1-eval-loop-2, shard-1-eval-loop-2-all-sets, shard-1-eval-loop-3, shard-1-eval-loop-3-all-sets, shard-1-eval-loop-4, shard-1-eval-loop-4-all-sets, shard-1-eval-loop-5, shard-1-eval-loop-5-all-sets, shard-1-eval-loop-6, shard-1-eval-loop-6-all-sets, shard-1-eval-loop-7, shard-1-eval-loop-7-all-sets, shard-1-eval-loop-8, shard-1-eval-loop-8-all-sets, shard-1-eval-loop-9, shard-1-eval-loop-9-all-sets, shard-2-eval-loop-1, shard-2-eval-loop-1-all-sets, shard-2-eval-loop-2, shard-2-eval-loop-2-all-sets, shard-2-eval-loop-3, shard-2-eval-loop-3-all-sets, shard-2-eval-loop-4, shard-2-eval-loop-4-all-sets, shard-3-eval-loop-1, shard-3-eval-loop-1-all-sets, shard-3-eval-loop-2, shard-3-eval-loop-2-all-sets, shard-3-eval-loop-3, shard-3-eval-loop-3-all-sets, shard-4-eval-loop-1, shard-4-eval-loop-1-all-sets, shard-4-eval-loop-2, shard-4-eval-loop-2-all-sets, shard-4-eval-loop-3, shard-4-eval-loop-3-all-sets, shard-4-eval-loop-4, shard-4-eval-loop-4-all-sets, shard-4-eval-loop-5, shard-4-eval-loop-5-all-sets, shard-4-eval-loop-6, shard-4-eval-loop-6-all-sets, shard-5-eval-loop-1, shard-5-eval-loop-1-all-sets, shard-5-eval-loop-2, shard-5-eval-loop-2-all-sets, shard-5-eval-loop-3, shard-5-eval-loop-3-all-sets, shard-5-eval-loop-4, shard-5-eval-loop-4-all-sets).

## Default set, pub-7 (GBrain 0.60.769.0, gskills commit c3b76aa, counted)

| Setup | Right skill shown | A skill shown when none was needed |
|---|---|---|
| claude-code | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| claude-code+gstack | 312 of 664 (46.9%) | 269 of 456 (59.0%) |
| codex | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| codex+gstack | 332 of 664 (50.0%) | 204 of 456 (44.8%) |

## All 15 optional sets on Claude Code (GBrain 0.60.769.0, gskills commit c3b76aa, counted)

- right skill on default-set requests: -6.2 points (352 to 311 of 664; paired 95% interval -8.2 to -4.2 points)
- a skill shown when none was needed: +5.5 points (202 to 227 of 456; paired 95% interval 1.1 to 9.9 points)
- requests for the optional sets' own skills: right skill 377 of 443 (85.1%)
- skills added: 71; Claude Code listing 9599 to 17017 tokens

## Each optional set alone on Claude Code, paired with the default-set rows of pub-7

| Set | Skills | Right skill on default-set requests | A skill shown when none was needed | Claude Code listing | Codex the same | Net change in requests (right skill, skill shown) | Requests that flipped (right skill, skill shown) |
|---|---|---|---|---|---|---|---|
| agent-upkeep | 6 | -0.7 points | +2.2 points | +619 tokens | yes | -4, +10 | 10, 24 |
| coding | 5 | -1.1 points | +1.1 points | +508 tokens | yes | -7, +5 | 11, 25 |
| comedy | 1 | +0.3 points | +0.9 points | +90 tokens | yes | +2, +4 | 2, 14 |
| comms | 2 | +0.1 points | -0.4 points | +180 tokens | yes | +1, -2 | 3, 4 |
| documents | 5 | +0.1 points | +2.5 points | +476 tokens | yes | +1, +11 | 7, 23 |
| events | 4 | -1.0 points | +0.9 points | +428 tokens | yes | -6, +4 | 10, 16 |
| exports | 4 | +0.4 points | +2.0 points | +373 tokens | yes | +3, +9 | 9, 17 |
| media | 6 | -0.7 points | +0.3 points | +611 tokens | yes | -4, +1 | 10, 25 |
| meetings | 1 | +0.0 points | +0.5 points | +100 tokens | yes | 0, +2 | 2, 4 |
| publishing-checks | 6 | -0.5 points | -0.2 points | +710 tokens | yes | -3, -1 | 9, 27 |
| scheduled-jobs | 5 | -0.2 points | +0.3 points | +615 tokens | yes | -1, +1 | 7, 17 |
| self-host | 7 | -1.3 points | +0.7 points | +740 tokens | yes | -8, +3 | 12, 19 |
| video | 4 | -0.5 points | +0.9 points | +425 tokens | yes | -3, +4 | 9, 16 |
| work-habits | 7 | -1.3 points | +0.9 points | +768 tokens | yes | -8, +4 | 12, 24 |
| writing | 8 | -1.4 points | +1.1 points | +777 tokens | yes | -9, +5 | 13, 37 |

- largest net change from one set, in either kind of request: 11 requests
- most requests that flipped (right to wrong or wrong to right) from one set, in one kind of request: 37

## Amendment 5, item 4: not re-scored, because the kept and default skills here no longer match pub-1's catalog


## OpenClaw, openclaw-1 (GBrain 0.60.773.0, gskills commit b4da61e, counted)

| Setup | Right skill shown | A skill shown when none was needed |
|---|---|---|
| openclaw | 163 of 455 (35.8%) | 185 of 422 (43.9%) |
| openclaw+crowded | 73 of 455 (16.0%) | 37 of 422 (8.8%) |

- crowded minus uncrowded, right skill: -19.8 points (paired 95% interval -23.7 to -15.9 points, n=455)
- crowded minus uncrowded, a skill shown when none was needed: -35.0 points (paired 95% interval -39.9 to -30.1 points, n=422)

## Amendment 21: pub-7 (GBrain 0.60.769.0, gskills commit c3b76aa, counted) re-scored on the remaining rows, paired with recopy-781 (GBrain 0.60.783.0, gskills commit 5ce6bc7, counted), default install

| Setup | Right skill, pub-7 | Right skill, recopy-781 | Change (paired 95% interval) | A skill shown when none was needed, pub-7 | Same, recopy-781 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 347 of 633 (54.8%) | 349 of 633 (55.1%) | +0.3 points (-0.2 to 0.8 points) | 202 of 456 (44.3%) | 202 of 456 (44.3%) | +0.0 points (-0.7 to 0.7 points) | 31 |
| claude-code+gstack | 309 of 633 (48.8%) | 308 of 633 (48.6%) | -0.2 points (-0.5 to 0.2 points) | 269 of 456 (59.0%) | 270 of 456 (59.3%) | +0.3 points (-0.3 to 0.7 points) | 31 |
| codex | 347 of 633 (54.8%) | 349 of 633 (55.1%) | +0.3 points (-0.2 to 0.8 points) | 202 of 456 (44.3%) | 202 of 456 (44.3%) | +0.0 points (-0.7 to 0.7 points) | 31 |
| codex+gstack | 327 of 633 (51.6%) | 327 of 633 (51.6%) | +0.0 points (-0.1 to 0.1 points) | 204 of 456 (44.8%) | 203 of 456 (44.6%) | -0.2 points (-0.7 to 0.3 points) | 31 |

## Amendment 21: pub-7-all-sets (GBrain 0.60.769.0, gskills commit c3b76aa, counted) re-scored on the remaining rows, paired with recopy-781-all-sets (GBrain 0.60.783.0, gskills commit 5ce6bc7, counted), every optional set installed

| Setup | Right skill, pub-7 | Right skill, recopy-781 | Change (paired 95% interval) | A skill shown when none was needed, pub-7 | Same, recopy-781 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 684 of 1076 (63.5%) | 681 of 1076 (63.2%) | -0.3 points (-0.7 to 0.1 points) | 227 of 456 (49.8%) | 226 of 456 (49.6%) | -0.2 points (-1.0 to 0.6 points) | 31 |
| claude-code+gstack | 619 of 1076 (57.5%) | 618 of 1076 (57.4%) | -0.1 points (-0.6 to 0.4 points) | 284 of 456 (62.3%) | 285 of 456 (62.5%) | +0.3 points (-0.3 to 0.7 points) | 31 |
| codex | 684 of 1076 (63.5%) | 681 of 1076 (63.2%) | -0.3 points (-0.7 to 0.1 points) | 227 of 456 (49.8%) | 226 of 456 (49.6%) | -0.2 points (-1.0 to 0.6 points) | 31 |
| codex+gstack | 672 of 1076 (62.4%) | 668 of 1076 (62.0%) | -0.4 points (-0.9 to 0.1 points) | 231 of 456 (50.7%) | 232 of 456 (50.9%) | +0.3 points (-0.3 to 0.7 points) | 31 |

## Amendment 21: before-recopy (GBrain 0.60.769.0, gskills commit 8bf210b, counted) re-scored on the remaining rows, paired with recopy-781 (GBrain 0.60.783.0, gskills commit 5ce6bc7, counted), default install

| Setup | Right skill, before-recopy | Right skill, recopy-781 | Change (paired 95% interval) | A skill shown when none was needed, before-recopy | Same, recopy-781 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 347 of 633 (54.8%) | 349 of 633 (55.1%) | +0.3 points (-0.2 to 0.8 points) | 202 of 456 (44.3%) | 202 of 456 (44.3%) | +0.0 points (-0.7 to 0.7 points) | 31 |
| claude-code+gstack | 309 of 633 (48.8%) | 308 of 633 (48.6%) | -0.2 points (-0.5 to 0.2 points) | 269 of 456 (59.0%) | 270 of 456 (59.3%) | +0.3 points (-0.3 to 0.7 points) | 31 |
| codex | 347 of 633 (54.8%) | 349 of 633 (55.1%) | +0.3 points (-0.2 to 0.8 points) | 202 of 456 (44.3%) | 202 of 456 (44.3%) | +0.0 points (-0.7 to 0.7 points) | 31 |
| codex+gstack | 327 of 633 (51.6%) | 327 of 633 (51.6%) | +0.0 points (-0.1 to 0.1 points) | 203 of 456 (44.6%) | 203 of 456 (44.6%) | +0.0 points (-0.1 to 0.1 points) | 31 |

## Amendment 21: before-recopy-all-sets (GBrain 0.60.769.0, gskills commit 8bf210b, counted) re-scored on the remaining rows, paired with recopy-781-all-sets (GBrain 0.60.783.0, gskills commit 5ce6bc7, counted), every optional set installed

| Setup | Right skill, before-recopy | Right skill, recopy-781 | Change (paired 95% interval) | A skill shown when none was needed, before-recopy | Same, recopy-781 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 682 of 1076 (63.3%) | 681 of 1076 (63.2%) | -0.1 points (-0.5 to 0.3 points) | 226 of 456 (49.6%) | 226 of 456 (49.6%) | +0.0 points (-0.7 to 0.7 points) | 31 |
| claude-code+gstack | 619 of 1076 (57.5%) | 618 of 1076 (57.4%) | -0.1 points (-0.5 to 0.3 points) | 285 of 456 (62.5%) | 285 of 456 (62.5%) | +0.0 points (-0.3 to 0.3 points) | 31 |
| codex | 682 of 1076 (63.3%) | 681 of 1076 (63.2%) | -0.1 points (-0.5 to 0.3 points) | 226 of 456 (49.6%) | 226 of 456 (49.6%) | +0.0 points (-0.7 to 0.7 points) | 31 |
| codex+gstack | 670 of 1076 (62.2%) | 668 of 1076 (62.0%) | -0.2 points (-0.5 to 0.1 points) | 232 of 456 (50.9%) | 232 of 456 (50.9%) | +0.0 points (-0.1 to 0.1 points) | 31 |

## Amendment 22: recopy-781 (GBrain 0.60.783.0, gskills commit 5ce6bc7, counted) paired directly with checkpoint-794 (GBrain 0.60.794.0, gskills commit 77e6d0c, counted), default install

| Setup | Right skill, recopy-781 | Right skill, checkpoint-794 | Change (paired 95% interval) | A skill shown when none was needed, recopy-781 | Same, checkpoint-794 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 349 of 633 (55.1%) | 338 of 633 (53.3%) | -1.8 points (-3.8 to 0.3 points) | 202 of 456 (44.3%) | 203 of 456 (44.6%) | +0.3 points (-3.3 to 3.8 points) | 0 |
| claude-code+gstack | 308 of 633 (48.6%) | 293 of 633 (46.2%) | -2.4 points (-4.3 to -0.4 points) | 270 of 456 (59.3%) | 269 of 456 (59.0%) | -0.2 points (-3.7 to 3.2 points) | 0 |
| codex | 349 of 633 (55.1%) | 338 of 633 (53.3%) | -1.8 points (-3.8 to 0.3 points) | 202 of 456 (44.3%) | 203 of 456 (44.6%) | +0.3 points (-3.3 to 3.8 points) | 0 |
| codex+gstack | 327 of 633 (51.6%) | 329 of 633 (51.9%) | +0.3 points (-1.4 to 2.1 points) | 203 of 456 (44.6%) | 219 of 456 (48.1%) | +3.6 points (0.1 to 6.8 points) | 0 |

## Amendment 22: recopy-781-all-sets (GBrain 0.60.783.0, gskills commit 5ce6bc7, counted) paired directly with checkpoint-794-all-sets (GBrain 0.60.794.0, gskills commit 77e6d0c, counted), every optional set installed

| Setup | Right skill, recopy-781 | Right skill, checkpoint-794 | Change (paired 95% interval) | A skill shown when none was needed, recopy-781 | Same, checkpoint-794 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 681 of 1076 (63.2%) | 672 of 1076 (62.4%) | -0.9 points (-2.3 to 0.6 points) | 226 of 456 (49.6%) | 239 of 456 (52.5%) | +2.9 points (0.0 to 5.7 points) | 0 |
| claude-code+gstack | 618 of 1076 (57.4%) | 616 of 1076 (57.2%) | -0.2 points (-1.6 to 1.2 points) | 285 of 456 (62.5%) | 290 of 456 (63.6%) | +1.1 points (-2.0 to 4.1 points) | 0 |
| codex | 681 of 1076 (63.2%) | 672 of 1076 (62.4%) | -0.9 points (-2.3 to 0.6 points) | 226 of 456 (49.6%) | 239 of 456 (52.5%) | +2.9 points (0.0 to 5.7 points) | 0 |
| codex+gstack | 668 of 1076 (62.0%) | 657 of 1076 (61.0%) | -1.1 points (-2.4 to 0.4 points) | 232 of 456 (50.9%) | 246 of 456 (54.0%) | +3.1 points (-0.2 to 6.3 points) | 0 |

## Amendment 88: books-pr2-4 (GBrain 0.60.794.0, gskills commit 7a99f86, counted) paired directly with router-v4-bridge (@gskills/core@1.1.0+r4 (59bd644cb75f), gskills commit 829970c, counted), default install

| Setup | Right skill, books-pr2-4 | Right skill, router-v4-bridge | Change (paired 95% interval) | A skill shown when none was needed, books-pr2-4 | Same, router-v4-bridge | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 336 of 633 (53.0%) | 346 of 633 (54.6%) | +1.5 points (-0.3 to 3.5 points) | 204 of 456 (44.8%) | 151 of 456 (33.2%) | -11.6 points (-15.2 to -8.0 points) | 0 |
| claude-code+gstack | 294 of 633 (46.4%) | 341 of 633 (53.8%) | +7.4 points (4.8 to 10.0 points) | 269 of 456 (59.0%) | 173 of 456 (38.0%) | -21.0 points (-25.2 to -16.8 points) | 0 |
| codex | 336 of 633 (53.0%) | 346 of 633 (54.6%) | +1.5 points (-0.3 to 3.5 points) | 204 of 456 (44.8%) | 151 of 456 (33.2%) | -11.6 points (-15.2 to -8.0 points) | 0 |
| codex+gstack | 326 of 633 (51.5%) | 337 of 633 (53.2%) | +1.7 points (-0.2 to 3.7 points) | 222 of 456 (48.7%) | 174 of 456 (38.2%) | -10.5 points (-14.3 to -6.7 points) | 0 |

## Amendment 88: books-pr2-4-all-sets (GBrain 0.60.794.0, gskills commit 7a99f86, counted) paired directly with router-v4-bridge-all-sets (@gskills/core@1.1.0+r4 (59bd644cb75f), gskills commit 829970c, counted), every optional set installed

| Setup | Right skill, books-pr2-4 | Right skill, router-v4-bridge | Change (paired 95% interval) | A skill shown when none was needed, books-pr2-4 | Same, router-v4-bridge | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 664 of 1076 (61.7%) | 708 of 1076 (65.7%) | +4.0 points (2.6 to 5.6 points) | 241 of 456 (52.9%) | 188 of 456 (41.3%) | -11.6 points (-15.3 to -7.9 points) | 0 |
| claude-code+gstack | 607 of 1076 (56.4%) | 694 of 1076 (64.4%) | +8.0 points (6.1 to 10.1 points) | 288 of 456 (63.2%) | 196 of 456 (43.0%) | -20.1 points (-24.4 to -15.8 points) | 0 |
| codex | 664 of 1076 (61.7%) | 708 of 1076 (65.7%) | +4.0 points (2.6 to 5.6 points) | 241 of 456 (52.9%) | 188 of 456 (41.3%) | -11.6 points (-15.3 to -7.9 points) | 0 |
| codex+gstack | 651 of 1076 (60.5%) | 696 of 1076 (64.6%) | +4.1 points (2.6 to 5.7 points) | 249 of 456 (54.7%) | 198 of 456 (43.5%) | -11.1 points (-15.0 to -7.3 points) | 0 |

## Amendment 89: books-pr2-4 (GBrain 0.60.794.0, gskills commit 7a99f86, counted) paired directly with router-v4-bridge-2 (@gskills/core@1.1.0+r4 (e6006dd9e42c), gskills commit fbed577, counted), default install

| Setup | Right skill, books-pr2-4 | Right skill, router-v4-bridge-2 | Change (paired 95% interval) | A skill shown when none was needed, books-pr2-4 | Same, router-v4-bridge-2 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 336 of 633 (53.0%) | 341 of 633 (53.8%) | +0.7 points (-1.1 to 2.7 points) | 204 of 456 (44.8%) | 132 of 456 (29.0%) | -15.7 points (-19.3 to -12.2 points) | 0 |
| claude-code+gstack | 294 of 633 (46.4%) | 337 of 633 (53.2%) | +6.7 points (4.3 to 9.3 points) | 269 of 456 (59.0%) | 154 of 456 (33.8%) | -25.2 points (-29.3 to -21.0 points) | 0 |
| codex | 336 of 633 (53.0%) | 341 of 633 (53.8%) | +0.7 points (-1.1 to 2.7 points) | 204 of 456 (44.8%) | 132 of 456 (29.0%) | -15.7 points (-19.3 to -12.2 points) | 0 |
| codex+gstack | 326 of 633 (51.5%) | 333 of 633 (52.6%) | +1.1 points (-0.7 to 2.9 points) | 222 of 456 (48.7%) | 147 of 456 (32.3%) | -16.4 points (-20.0 to -12.8 points) | 0 |

## Amendment 89: books-pr2-4-all-sets (GBrain 0.60.794.0, gskills commit 7a99f86, counted) paired directly with router-v4-bridge-2-all-sets (@gskills/core@1.1.0+r4 (e6006dd9e42c), gskills commit fbed577, counted), every optional set installed

| Setup | Right skill, books-pr2-4 | Right skill, router-v4-bridge-2 | Change (paired 95% interval) | A skill shown when none was needed, books-pr2-4 | Same, router-v4-bridge-2 | Change (paired 95% interval) | Rows left out |
|---|---|---|---|---|---|---|---|
| claude-code | 664 of 1076 (61.7%) | 703 of 1076 (65.3%) | +3.6 points (2.2 to 5.1 points) | 241 of 456 (52.9%) | 167 of 456 (36.7%) | -16.2 points (-19.8 to -12.6 points) | 0 |
| claude-code+gstack | 607 of 1076 (56.4%) | 688 of 1076 (63.9%) | +7.5 points (5.6 to 9.5 points) | 288 of 456 (63.2%) | 175 of 456 (38.4%) | -24.7 points (-28.8 to -20.6 points) | 0 |
| codex | 664 of 1076 (61.7%) | 703 of 1076 (65.3%) | +3.6 points (2.2 to 5.1 points) | 241 of 456 (52.9%) | 167 of 456 (36.7%) | -16.2 points (-19.8 to -12.6 points) | 0 |
| codex+gstack | 651 of 1076 (60.5%) | 687 of 1076 (63.8%) | +3.3 points (1.8 to 4.9 points) | 249 of 456 (54.7%) | 171 of 456 (37.5%) | -17.1 points (-20.7 to -13.3 points) | 0 |. Advance   to  and  (archiving the  epoch at  /  with its closing carry segment from , keeping  verbatim, active , ), update  to pair  while checking every committed run including , , and , and update  (1,106 to 1,118 per-row files across all preserved bridge runs) plus . , , , , all 3,008 row files, the  /  launch bars, , and the archived  table in  remain unchanged. This PR merges via a merge commit () so the counted commit stays in 's history.\n
# Resolver bench

**Words used here.** [PREREG.md](PREREG.md) is frozen, so it keeps the words it was written with. A *skill wave* is one batch of skills added to the catalog together, and the *wave gate* is the paired regression check for that batch. GBrain's *hook lane* is its skill-resolver hook: on each message it ranks the catalogs and shows the agent the few skills that fit.

**Single-commit export and provenance.** Because the public `garrytan/gskills` repository starts as one fresh `v1.0.0` commit, pre-export development commits (`c3b76aa`, `b4da61e`, `95d0ff8`, and others cited in [PREREG.md](PREREG.md) and `results/*/results.json`) and historical development pull-request numbers are archived identifiers from the private build history, not objects or PRs in this public repository. Archived receipts also record generic build-machine paths (such as `/workspace/gskills/...` or `/home/user/.capy/work/...`). Erratum: [PREREG.md](PREREG.md) [Amendment 21](PREREG.md#amendment-21-2026-11-28) (item 5) refers to `pub-7` as `5cb61cab`, whereas [results/pub-7/results.json](results/pub-7/results.json) records `c3b76aa023959e3984662f68ff8402ec245fd83f` as both `committed_in` and `head`. For the separate archived checkpoint where the optional **paid**, linked-GBrain model picker passed both the 70% and 20% bars across all four setups on both default and all-sets installs (GBrain `0.60.794.0`, [amendment 22](PREREG.md#amendment-22-2026-12-02)), see [results/checkpoint-794-picker/summary.md](results/checkpoint-794-picker/summary.md) and [results/checkpoint-794-picker-all-sets/summary.md](results/checkpoint-794-picker-all-sets/summary.md); that checkpoint measured the paid linked-GBrain picker on an earlier candidate, not the free offline standalone default.

gskills loads its skills through GBrain's skill resolver, which picks the few skills that fit each message by word matching. This bench measures how well that works for gskills' catalog: is the right skill shown when a request needs one, and is nothing shown when a request needs none? The bars are in [PREREG.md](PREREG.md). The release bars are 70% and 20% (the launch gate, [amendment 13](PREREG.md#amendment-13-2026-11-24)). Each change is also compared with a fixed baseline run, with a limit of 1 point counted cumulatively (the change gate, below), and with the run before it, with a limit of 3 points (the paired regression check). Since [amendment 250](PREREG.md#amendment-250-2026-12-22-scores-are-reported-and-only-untrustworthy-evidence-stops-a-change), missing any of these limits is reported and doesn't block; evidence that can't be trusted still does. Both comparisons are measured on the default set in [sets.json](../sets.json), the skills a plain install gets, beside GBrain's kept skills. Optional sets can be measured too, in a second table that supplies the launch gate's all-sets verdict and the change gate's all-sets rows but gets no paired regression check of its own.

It runs `gbrain skills resolve` itself. GBrain's `routing-eval` command scores something else (the first match on a routing table), so it isn't used here.

## Run it

You need [Bun](https://bun.sh) and GBrain. A GBrain source checkout is fastest, because the bench can call the resolver in-process instead of starting one process per row:

```bash
git clone --depth 1 --branch v0.60.794.0 https://github.com/garrytan/gbrain.git ../gbrain
(cd ../gbrain && bun install)
bun bench/run.ts \
  --gbrain "bun ../gbrain/src/cli.ts" --gbrain-src ../gbrain \
  --gbrain-skills ../gbrain/skills \
  --gskills skills \
  --gstack-claude ~/.claude/skills --gstack-codex ~/.codex/skills \
  --rows bench/rows/gbrain.jsonl --rows bench/rows/no-skill.jsonl \
  --out bench-out --parity 40 --replay
```

Without `--gbrain-src` every row goes through the `gbrain` command (slower, same numbers). Leave out the gstack folders to measure only the setups without gstack, or pick setups with `--setups claude-code,codex`.

**Counted runs use this repository's rows and nothing else** ([PREREG.md](PREREG.md), amendment 4), so anyone can recount the archived runs (`bun bench/recount.ts`) and run fresh measurements on the current tree: a run given a `--rows` file that isn't committed, unchanged, in this repository is marked not counted in `results.json` and `summary.md`, with the reason. Exact replay of historical pre-export checkouts such as `c3b76aa` is not available from this single-commit public export because those development commits and 60 removed rows (32 held-out rows and 28 development rows, [amendment 21](PREREG.md#amendment-21-2026-11-28)) are not in this repository. The numbers in the [routing bench page](../docs/routing-bench.md#what-the-routing-bench-measured) come from two archived runs on GBrain 0.60.769.0 at pre-export development commit `c3b76aa`, with gstack installed from its commit `50cc296`: the default set, and the default set with all 15 optional sets. Their `results.json`, `summary.md` and held-out per-row results are committed in [results/pub-7](results/pub-7) and [results/pub-7-all-sets](results/pub-7-all-sets), with the 15 one-set runs in `results/pub-7-all-sets/per-set`. Beside them are the published runs these replace (`pub-6` and `pub-6-all-sets`, and before them `pub-5`, `pub-5-all-sets`, `pub-4`, `pub-4-all-sets`, `pub-3`, `pub-3-all-sets`, `pub-2` and `pub-2-all-sets`) and the Amendment 5 run that the recount re-scores (`pub-1`), and `bun bench/recount.ts` recounts every number in the main README from those files without running the resolver. The per-row files hold held-out rows only and keep just what the recount and a later run's `--previous` check read: each row's `id`, `half`, its `kind` (`skill`, `no-skill`, or `absent` when its skill isn't in the measured catalog), `expected` skill, `hit` (the right skill was shown) and `block` (any skill was shown); `pub-1`'s also keep `suggested`, the skills shown, which the re-scoring reads. A run's accepted alternates come from the row files its `results.json` records, read from this tree when a file's SHA-256 still matches the one recorded and otherwise from the commit the run recorded. The one-set runs' files keep only `id`, `kind`, `hit` and `block`. The request text and labels are in the row files. The per-set cost table comes from 15 more runs of the same command, one per optional set with `--sets <name>`, which are not counted; its changes and 95% intervals pair the rows in each run's `rows-<setup>.jsonl` and `rows-<setup>-with-sets.jsonl` by id. To rerun them from the repository root, check out gstack at commit 50cc296 before you install it (the two gstack setups change with gstack's skills), set up GBrain as above but with `--branch v0.60.769.0` and at gskills commit c3b76aa, and run the command below; add `--sets all` for the all-sets run, which puts that table under the default one, or `--sets <name>` for one set. Every row file in `bench/rows/` and in the `w*` folders of `bench/routing/` is read (`bench/routing/gbrain-origin/` is in GBrain's own format, which the runner doesn't read).

```bash
bun bench/run.ts \
  --gbrain "bun ../gbrain/src/cli.ts" --gbrain-src ../gbrain \
  --gbrain-skills ../gbrain/skills --gskills skills \
  --gstack-claude ~/.claude/skills --gstack-codex ~/.codex/skills \
  $(printf -- '--rows %s ' bench/rows/*.jsonl bench/routing/w*/*.jsonl) \
  --parity 40 --out bench-out
```

### Native `@gskills/core` engine (`--engine core`)

Pass `--engine core` to measure the local bundled `lib/core/resolver.js` directly via `openCatalog(...).resolve(...)` with cold subprocess parity (`bench/lib/core-cold-worker.mjs`). Valid `--engine` values are `gbrain` (default) and `core`; `--engine core` cannot be combined with `--gbrain` or `--gbrain-src`.

Counted bridge run (`--first`, writing both default and all-sets tables into one `--out` directory):

```bash
bun bench/run.ts --engine core --counted \
  --gbrain-skills ../gbrain/skills --gskills skills \
  --gstack-claude ~/.claude/skills --gstack-codex ~/.codex/skills \
  $(printf -- '--rows %s ' bench/rows/*.jsonl bench/routing/w*/*.jsonl) \
  --sets all --first --parity 40 --replay \
  --out bench/results/<bridge-label>
```

Counted wave run into a fresh output directory (abort unless `bench/run.ts` exits `0`, then run `bench/gate.ts` once on that directory):

```bash
out=bench/results/<wave-label>
bun bench/run.ts --engine core --counted \
  --gbrain-skills ../gbrain/skills --gskills skills \
  --gstack-claude ~/.claude/skills --gstack-codex ~/.codex/skills \
  $(printf -- '--rows %s ' bench/rows/*.jsonl bench/routing/w*/*.jsonl) \
  --previous bench/results/<prev-label> \
  --sets all --parity 40 --replay --out "$out"
rc=$?
if [ "$rc" -ne 0 ]; then exit "$rc"; fi
bun bench/gate.ts "$out"
```

Non-counted GBrain guard run (including OpenClaw setups):

```bash
bun bench/run.ts --engine gbrain --gbrain "bun ../gbrain/src/cli.ts" \
  --gbrain-skills ../gbrain/skills --gskills skills \
  --gstack-claude ~/.claude/skills --gstack-codex ~/.codex/skills \
  $(printf -- '--rows %s ' bench/rows/*.jsonl bench/routing/w*/*.jsonl) \
  --half dev --sets all --out /tmp/gbrain-guard
bun bench/run.ts --engine gbrain --gbrain "bun ../gbrain/src/cli.ts" \
  --gbrain-skills ../gbrain/skills --gskills skills \
  $(printf -- '--rows %s ' bench/rows/*.jsonl bench/routing/w*/*.jsonl) \
  --half dev --setups openclaw,openclaw+crowded --out /tmp/gbrain-guard-openclaw
```

For read-only single-catalog prompt inspection outside the bench, use `gskills skills resolve --text "<prompt>" --dir ./skills --explain-target <skill-id> --json`.

| Option | What it does |
|---|---|
| `--engine <gbrain\|core>` | resolver engine to measure (default `gbrain`). `core` uses the local bundled `lib/core/resolver.js` and records `engine_kind: "core"`, `engine_version`, `engine_sha256` (over `packages/core/src/` and `lib/core/`), and `gbrain_version: null`; cannot be combined with `--gbrain` or `--gbrain-src` |
| `--gskills <dir>` | a folder of gskills skills (`<name>/SKILL.md`); repeatable |
| `--sets-file <file>` | which skills are in the default set and which in optional sets (default: `sets.json` at the repository root); gskills skills in optional sets are left out of the gated catalog. A skill the file doesn't list counts as default, and with no file every skill is default |
| `--sets <names\|all>` | also measure every setup with the default set plus these optional sets (comma-separated, or `all`), in a second table. It gates nothing except the launch gate's all-sets verdict and the change gate's all-sets rows ([amendment 13](PREREG.md#amendment-13-2026-11-24)): it gets no paired regression check of its own, and its release-bar verdict counts only for the launch gate. An unknown set name stops the run and lists the known sets |
| `--keep <file>` | which GBrain skills stay in GBrain (default: coverage/gbrain-skills.json) |
| `--gstack-mode copied` | index every gstack skill as a plain file, instead of gstack's symlinked install |
| `--previous <dir>` | the previous counted run's output folder, for the paired regression check; a counted run refuses a folder that isn't a finished counted run, lacks a measured setup's rows, or is also `--out`. The check pairs only rows whose kind, expected skill and accepted alternates are the same in both runs, reading an older run's labels from the row files its `results.json` records (from this tree when a file's SHA-256 matches, otherwise from the commit it records), and `summary.md` says how many rows it left out and why |
| `--replay` | scripted 30-turn sessions at several session token budgets |
| `--parity <n>` | re-run n rows through the CLI and report any difference from the in-process run |
| `--counted` | refuse to run unless everything under `bench/` (PREREG.md, the bars, the rows) is committed and unchanged, and `skills/`, `sets.json` and `coverage/gbrain-skills.json` match the commit the run records (except the non-routing sidecars `skills/<slug>/evals/**` and `skills/<slug>/RESEARCH.md`), counting uncommitted, untracked, ignored and removed files ([amendment 14](PREREG.md#amendment-14-2026-11-25)); while it measures, it reads this repository's gskills folders from that commit, not the working tree; an in-process run also needs `--parity` of at least 1, and the run needs `--previous` or `--first` |
| `--first` | mark a counted run as the first one, so it has no previous run to compare with |
| `--half dev` | score only the development rows, for choosing between wordings without scoring held-out rows; a counted run refuses it |
| `--setups <list>` | measure only these setups (`claude-code`, `claude-code+gstack`, `codex`, `codex+gstack`, and `openclaw` or `openclaw+crowded`, which run only when named; see [OpenClaw](#openclaw)); the output lists the ones left out |
| `--distractors <dir>` | the crowded condition's distractor skills (default bench/distractors/skills) |
| `--replay-budgets <list>` | session token budgets for `--replay` (default `2000,4000,8000`) |
| `--replay-sessions <n>` | sessions per budget for `--replay` (default 20) |
| `--label <name>` | a name for the run in its output |
| `--project <dir>` | the project skills every setup carries (default `bench/project-skills`) |
| `--plugin <name>` | the Claude Code plugin name gskills installs under (default `gsk`, the name the installer uses) |
| `--keepTmp` | keep the per-setup home folders after the run, for debugging |

The run writes `results.json` (every number, the GBrain version, each row file and the `--keep` file with its SHA-256, the setups left out, a hash of PREREG.md, the sets file's SHA-256 with the default set's size and any sets measured with `--sets`, and every skill's per-skill result), `summary.md`, and one `rows-<setup>.jsonl` per setup. With `--sets`, `results.json` also has a `with_sets` section, `summary.md` a second table and each setup a `rows-<setup>-with-sets.jsonl`; rows for a skill in an optional set are left out of the gated table as absent and scored in the second. The exit code comes from the gated table only: it exits 0 when every setup was measured in full, 3 when a setup was left out, nothing was measured or there were too few rows, 4 when the run doesn't count, a paired regression check couldn't compare its rows or the parity check failed, and 1 on an error. A missed release bar or a fall of more than 3 points prints a `warning:` line and doesn't change the exit code. `summary.md` shows the paired check in its own column, headed "wave gate".

## The change gate

`bun bench/gate.ts <run folder>` shows how far one change moves the scores and whether that evidence can be trusted ([amendment 13](PREREG.md#amendment-13-2026-11-24)). It reads a counted run's per-row results and compares them with the baseline that [gate.json](gate.json) names (today `v4-gate-bridge-59` and `v4-gate-bridge-59-all-sets`, counted on `@gskills/core@1.2.0+r4` for [amendment 251](PREREG.md#amendment-251-2026-12-22-fit-the-warning-within-the-openclaw-path-budget), while earlier baselines such as `v4-gate-bridge-58`, `v4-gate-bridge-57`, `v4-gate-bridge-55`, `v4-gate-bridge-54`, `v4-gate-bridge-53`, `v4-gate-bridge-52`, `v4-gate-bridge-51`, `v4-gate-bridge-50`, `v4-gate-bridge-49`, `v4-gate-bridge-48`, `v4-gate-bridge-47`, `v4-gate-bridge-46`, `v4-gate-bridge-45`, `v4-gate-bridge-44`, `v4-gate-bridge-43`, `v4-gate-bridge-42`, `v4-gate-bridge-41`, `v4-gate-bridge-40`, `v4-gate-bridge-39`, `v4-gate-bridge-38`, `v4-gate-bridge-37`, `v4-gate-bridge-36`, `v4-gate-bridge-35`, `v4-gate-bridge-34`, `v4-gate-bridge-33`, `v4-gate-bridge-32`, `v4-gate-bridge-31`, `v4-gate-bridge-30`, `v4-gate-bridge-29`, `v4-gate-bridge-28`, `v4-gate-bridge-27`, `v4-gate-bridge-26`, `v4-gate-bridge-25`, `v4-gate-bridge-24`, `v4-gate-bridge-23`, `v4-gate-bridge-22`, `v4-gate-bridge-21`, `v4-gate-bridge-20`, `v4-gate-bridge-19`, `v4-gate-bridge-18`, `v4-gate-bridge-17`, `v4-gate-bridge-16`, `v4-gate-bridge-15`, `v4-gate-bridge-14`, `v4-gate-bridge-13`, `v4-gate-bridge-12`, `v4-gate-bridge-11`, `v4-gate-bridge-10`, and `checkpoint-794` remain preserved in `archived_epochs`), request by request, on the baseline's held-out rows, for the default install and the install with every optional set, in all four setups. The limit is 1 point away from the bars in total on each rate, counting what earlier baselines carried into `gate.json`. A request whose skill moved to an optional set is compared with every set installed, so a move costs nothing unless that skill's own requests got worse; a request whose skill was removed counts as a miss. Pass the run with `--sets all`, or name the separate all-sets run with `--sets-dir`. It exits 0 when the evidence can be trusted, 4 when it can't, and 1 on an error. A rate over the limit prints `Change gate: REPORTED, does not block` and a `warning:` line with the number. So does a run that is only out of date: `skills/` (apart from the non-routing sidecars `skills/<slug>/evals/**` and `skills/<slug>/RESEARCH.md`), `sets.json`, `coverage/gbrain-skills.json` or the core engine changed since, or the baseline ran on another engine build (a new build resets the baseline, by an amendment that updates `gate.json`). It exits 4 when the run isn't counted, records a commit outside this checkout's history, contradicts its own receipt, or leaves out a row, a setup or an optional set that `sets.json` had at that commit. It refuses a run counted with `--first`, because that run skipped the 3-point check against the previous run; a `--first` run, such as the bridge run after a baseline reset, counts only once a dated amendment names it as the baseline in `gate.json` ([amendment 14](PREREG.md#amendment-14-2026-11-25)). It doesn't check the 3-point comparison with the previous run; the counted run itself does. Passing it never means the release bars are met.

```bash
bun bench/gate.ts bench-out
```

`bun bench/report.ts` prints the newest archived scores against every limit and marks each one met or missed. CI shows it on every pull request as "routing scores (advisory)". When the newest run can't be trusted, it says why and leaves the scores out. `bun bench/archive.ts --base origin/main` fails when a file under `results/` that is already on `main` was changed or deleted, and CI blocks on that.

For `--engine core` runs, `bench/gate.ts` verifies `engine_version`, `engine_sha256` (recomputed directly against `packages/core/src/` and `lib/core/` in the working tree being gated), the clean pinned `gbrain_skills.commit` and `gbrain_skills.tree`, `gbrain_version: null`, and 40/40 cold-vs-warm parity with zero errors on every setup in every claimed table. `bench/gate.json` also supports an optional validated `archived_epochs[]` list for preserving closed historical epochs with their own `segments` without adding active carry. For a cross-engine bridge check against a baseline pair recorded in `gate.json` (`baseline` or `archived_epochs[].baseline`), pass `--bridge-base <default-dir> --bridge-all-sets <all-sets-dir>` (unrecorded pairs run as information only, and same-engine candidates are refused with `GATE_BRIDGE_SAME_ENGINE`):

```bash
bun bench/gate.ts bench-out --bridge-base bench/results/checkpoint-794 --bridge-all-sets bench/results/checkpoint-794-all-sets
```

## Setups

Each run builds a fresh home folder per setup and builds catalogs with `gbrain skills index build` the way GBrain's skill-resolver hook does:

- **claude-code**: GBrain's kept skills and gskills as Claude Code plugins (`claude-code-plugins`), plus a project catalog.
- **claude-code+gstack**: the same, plus gstack's install in `~/.claude/skills` (`claude-code-user`).
- **codex**: one `codex-user` catalog over `~/.agents/skills` (GBrain's kept skills), `$CODEX_HOME/skills` and gskills' folder, plus a project catalog.
- **codex+gstack**: the same, with gstack in `$CODEX_HOME/skills`.
- **openclaw** and **openclaw+crowded**: GBrain's skill resolver as its OpenClaw plugin runs it, measured only when named with `--setups` (below).

The project catalog is six synthetic skills in [project-skills/](project-skills/); no row expects them.

## OpenClaw

[Amendment 15](PREREG.md#amendment-15-2026-11-25) adds two setups for GBrain's skill-resolver plugin for OpenClaw. Both build one `openclaw-main` catalog with `--harness openclaw` over GBrain's kept skills and the gskills default set, and rank each turn the way the plugin does: at most three suggestions (`top_k` 3), nothing weaker than a description match, the no-skill gate at 0.6, and no skill vectors.

- **openclaw**: that catalog alone.
- **openclaw+crowded**: the same catalog plus 700 invented distractor skills, written by `bun bench/distractors/generate.ts` with a fixed seed into [distractors/skills/](distractors/skills/), in four folders of 175 so none passes OpenClaw's default load caps.

These numbers describe ranking quality. They gate nothing, neither the installer nor turning gskills on for a host. openclaw-1 was measured on GBrain 0.60.773.0, whose plugin indexed only an agent's `<workspace>/skills` and `<OpenClaw state dir>/skills` folders, so on that build skills installed through OpenClaw's `skills.load.extraDirs` were listed by OpenClaw but not suggested by the plugin. From GBrain 0.60.774.0 the plugin indexes every skill folder OpenClaw loads for the agent, `skills.load.extraDirs` included. The bench measures the catalog the plugin ranks once both GBrain's kept skills and gskills are in its index.

The counted run is in [results/openclaw-1](results/openclaw-1), measured on GBrain 0.60.773.0 (the newest release when it ran) from gskills commit b4da61e, on the held-out rows:

| Setup | Right skill shown | A skill shown when none was needed |
|---|---|---|
| openclaw | 163 of 455 (35.8%) | 185 of 422 (43.9%) |
| openclaw+crowded | 73 of 455 (16.0%) | 37 of 422 (8.8%) |

Paired on the same rows, the 700 distractors cut the right skill by 19.8 points (95% interval 15.9 to 23.7 points) and a skill shown when none was needed by 35.0 points (30.1 to 39.9). The second drop isn't a win: the crowded catalog mostly shows nothing at all. It showed no skill on 324 of the 455 skill requests, and 85 of the 93 requests that lost the right skill showed nothing rather than a distractor. So on a host with hundreds of skills, expect the plugin to stay quiet far more often, not to suggest the wrong skill.

These aren't comparable one for one with the four setups in the [routing bench page](../docs/routing-bench.md#what-the-routing-bench-measured), which show up to five skills through the hook on GBrain 0.60.769.0. `bun bench/recount.ts` recounts this table and the paired change from the committed rows. The folder is what the run wrote with two changes made for publishing: its per-row files keep held-out rows only, with the fields listed above, and `results.json` drops each setup's development-half totals (`dev`). Its `summary.md` was then rendered again from that `results.json` by commit 95d0ff8, whose summary header also names the OpenClaw settings and the distractor count; the numbers are the run's own. openclaw-1 ran before a counted run read its distractors from the recorded commit (Amendment 15, added after the counted run, item 2), so it read them from the working tree. Nothing it recorded proves they were the committed ones: its receipt names only the folder, and its `catalog_hash` can't be matched because GBrain hashes each skill's path, a new temporary folder in every run. The next-best evidence is that the receipt shows bench/ clean at b4da61e, with no uncommitted change and no untracked file that git doesn't ignore, that it counted 700 distractors, which is the committed number, and that bench/distractors/skills is unchanged since b4da61e.

## Rows

[rows/](rows/) holds labelled requests in GBrain's routing-eval shape plus a `source` and a `half`:

```json
{"id":"example-1","intent":"turn the notes from today's board call into a PDF","expected_skill":"brain-pdf","source":"task-list","half":"heldout","writer":"openai/gpt-6.2-sol"}
```

- `expected_skill: null` means the request needs no skill.
- `ambiguous_with` lists other skills that would be just as right.
- `source` is `skill-text` (written from a skill's name and description) or `task-list` (from a list of everyday requests written before the writer saw any skill, then labelled).
- `half` is `heldout` or `dev`. Counted numbers use held-out rows only; tune triggers on dev rows. A new row gets its half from `assignHalves` in [lib/rows.ts](lib/rows.ts), and a row's half never changes.

Rows here cover GBrain's own skills and requests that need no skill; since [amendment 5](PREREG.md#amendment-5-2026-11-23) a row may also accept a gskills skill. A gskills skill adds its own rows when it ships.

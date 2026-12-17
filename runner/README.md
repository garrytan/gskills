# gskills-eval: test a skill on a real agent, the way people install it

`gskills-eval` runs two workflows for gskills skills:

1. **Offline Layer-1 authoring, grading, and audit (`$0`, zero API keys, works before `fetch`):** `init`, `check`,
   `regrade`, `audit-transcripts`, `check-keys`, and `cache purge` scaffold, validate, regrade, and audit co-located
   `skills/<skill>/evals/` suites — including a keyless two-sided artifact-only verifier `--selftest`, `$0` offline
   regrading of archived deliverables + transcripts without mutating generation logs, and Stage-0 transcript triage.
2. **Real-agent behavioral evaluation (Layers 2–3):** runs one gskills skill through
   [gstack-evals](https://github.com/garrytan/gstack-evals)' `skill-eval` on a real Claude Code or Codex CLI session. Each
   arm is a real install: a named GBrain release and a named gskills commit put into a throwaway home folder with a small
   invented brain, installing the skill's owning set from `sets.json` (default plus its optional set when needed), the same
   way a person would set them up. The runner itself is pinned (`pin.json`), and nothing runs from a checkout that differs
   from the pin.

## Arms

| Arm | What is installed | The runner calls it |
|---|---|---|
| `untouched` | GBrain alone, with its default setup | `none` |
| `full` | GBrain plus gskills' default set and, for an optional-set skill, the skill's owning set from `sets.json` (with GBrain's own copy masked when the call has an `edited` arm or `--mask-gbrain`) | `before` |
| `told` | `full` (with GBrain's own copy masked when the call has an `edited` arm or `--mask-gbrain`), plus a line telling the agent to use the skill: on Codex a GBrain pin it sees at session start, on Claude Code the first entry of gskills' pinned block, which it sees on every turn | `told` |
| `target-absent` | `full` with the skill removed from gskills and masked out of GBrain (files, manifest, resolver table and GBrain's embedded copy) | `after` |
| `edited` | `full` with the skill replaced by a folder you name (`--edited <dir>`) and GBrain's own copy masked | `after` (then `target-absent` is `absent`) |
| `unmasked` | `target-absent` without the masking: a negative control that must fail the reach check | `unmasked` |

Before anything is spent, `armMismatchProblems` checks that every arm holding the target skill installed it (failing with
`E_ARM_MISMATCH` instead of silently running a missing optional-set skill), and the reach check asks GBrain's resolver and
`gbrain bundled-skill` inside each arm whether the skill can be found. An arm that removes the skill but can still reach it
stops the call with `CALIBRATION_NONE_LEAK`. The runner's calibration sessions then check the same thing from the agent's side.

## Run it

### Offline Layer-1 commands (zero API keys, before `fetch`)

Try the co-located eval scaffold and keyless planted-bug check on a real skill such as `qr-code`:

```bash
./runner/bin/gskills-eval init --skill qr-code       # scaffold skills/qr-code/evals/ (defaults to reply_only; pass --workspace for file deliverables)
./runner/bin/gskills-eval check --skill qr-code      # validate schema, hygiene, static/grade modes, and two-sided selftest ($0)
./runner/bin/gskills-eval check --all                # run offline checks across every skill with skills/<skill>/evals/
./runner/bin/gskills-eval check --selftest           # run keyless 7-invariant frontier eval-loop selftest ($0 API cost)
./runner/bin/gskills-eval regrade <run-dir>          # re-run artifact-only verifier offline at $0 LLM cost (transcripts immutable)
./runner/bin/gskills-eval audit-transcripts <dir>    # surface top failed, infra-error, regressive-flip, and unexpected-pass trials
./runner/bin/gskills-eval check-keys --tier 1        # fail closed (E_EVAL_KEYS_MISSING) if required provider keys are unset
./runner/bin/gskills-eval cache purge                # clear cached public control-arm receipts
```

`check-keys` also accepts `--policy <path>` (default `runner/policy.json`), `--judge-model <id>`, and `--no-judge` for
judge-free runs; it fails closed with `E_JUDGE_POLICY` when no active cross-family judge can score the selected subjects.

### Check the comparison with made-up data

From a clean checkout on Linux with Bun 1.4.4, run this before `fetch`. No keys, model, Docker, installed catalog or network are needed.

```sh
./runner/bin/gskills-eval utility --fixture csv --json
```

This checks **how we measure**, not whether a skill helps. Each of two CSV jobs has three assignments:
required rules only (A), an expert choice (B), and the bundled offline resolver's choice (C). B and C put
unmodified text into the same simulated input slot. The conversion job needs instructions and the header
job needs none. The check compares the serialized input hashes, grades the supplied CSVs rather than
the explanation, and counts the failed conversion and a timeout before a successful retry. The costs
are invented microdollars, not charges. `followed` remains unknown even when the input contains the text.

`comparable_simulation` means the example worked. `sparse` demonstrates missing evidence:
no paired comparison or cost per success is available for an incomplete arm. Both leave the skill in
place (`preserve_provisionally`). Nothing here changes routing or takes real task files.

### Utility errors

Use `./runner/bin/gskills-eval utility --help` for the built-in names. Read a report only on exit 0.
On failure, read the one JSON diagnostic on stderr, not stdout.

| Exit | Code | What to do |
| --- | --- | --- |
| 2 | `E_UTILITY_USAGE` | Use the example command exactly. |
| 3 | `E_UTILITY_INVALID` / `E_UTILITY_UNAVAILABLE` | `broken` intentionally changes the supplied bytes; `unavailable` simulates lost access. An `expected_refusal` is the point of those examples. Don't repair them. Otherwise stop and check the fixture and bundle pins. |
| 1 | `E_UTILITY_RUNTIME` / `E_UTILITY_INTERNAL` | Check Bun, the committed bundle and a writable, private `TMPDIR` outside the checkout. If cleanup was interrupted, recover first. |
| 3 | `E_UTILITY_RECLAIM` | Stop. The check cannot safely reclaim this folder. Never delete a guessed path. |

After an interruption, use the same account and original `TMPDIR`. The first command lists verified
inactive handles only. The second removes only the selected check's scratch folder:

```sh
./runner/bin/gskills-eval utility --reclaim --json
./runner/bin/gskills-eval utility --reclaim HANDLE --json
```

Replace `HANDLE` with one exact handle. Recovery checks the owner, marker, directory identities and
process status again. It refuses missing or changed evidence, a still-running process, and links.
If no handle can be verified, stop. There is no sweep or resume. After verified cleanup, retry the demo once.

### Live behavioral runs (Layers 2–3)

You need Docker, Bun 1.4.4, `ANTHROPIC_API_KEY` for Claude models, `OPENROUTER_API_KEY` for Gemini 4 Carbon, Gemini 4 Neon,
Particle 1, and calibration judges, `OPENAI_API_KEY` for GPT-6.3 Astra, GPT-6.2 Astra, and the `gpt-6-luna` user simulator, and a ledger
line item approved with `gstack-evals ledger init` (the runner's `docs/budget-ledger.md`).

```bash
./runner/bin/gskills-eval fetch                      # the pinned runner, checked against the pin, then its locked dependencies
./runner/bin/gskills-eval doctor                     # the runner's doctor, the pin, runner/policy.json, the host image
./runner/bin/gskills-eval build --skill atom-keep-delete --host claude --arms untouched,full,told,target-absent,unmasked
./runner/bin/gskills-eval preflight --skill atom-keep-delete --host claude --gskills <commit> \
  --tasks runner/proof/tasks/atom-keep-delete/tasks.json --model claude-opus-5-5 --trials 1 --spend-cap 85 --item <item>
./runner/bin/gskills-eval skill-eval <same flags> --dry-run    # the matrix and its worst case, nothing spent
./runner/bin/gskills-eval skill-eval <same flags>              # the real run
./runner/bin/gskills-eval clean                                # delete this state folder's arms the last call did not use
```

`--arms` defaults to `untouched,full,told,target-absent`. `--gbrain` defaults to the release `gskills.json` requires, and
`--gskills` to `HEAD`; name a commit for runs you want to compare. When `--tasks` is omitted outside `--custody`, the
runner loads public co-located `skills/<skill>/evals/tasks/*.json` directly (custody mode always requires an explicit
`--tasks` path and never reads public `skills/<skill>/evals/`).

### Roster, judges, and 7-lever cost controls

`runner/policy.json` defines the active two-tier 6-model + `particle-1` roster (with `gpt-6.2-sol` retired and refused on
every role, even under `--smoke`):

| Role / Tier | Models | List price (in / out / cached per 1M tok; [verification dates](src/pricing.ts)) | Notes |
|---|---|---|---|
| **Tier 1 workhorses** | `claude-opus-5-5` | `$4.00 / $20.00 / $0.20` | Direct Anthropic API |
| **Tier 1 workhorses** | `google/gemini-4-carbon` | `$4.00 / $20.00 / $0.20` | OpenRouter pinned to `google-vertex` (`allow_fallbacks: false`) |
| **Tier 1 workhorses** | `google/gemini-4-neon` | `$3.00 / $15.00 / $0.15` | OpenRouter pinned to `google-vertex`; default caps `28,672` output tokens/call, `80,000`/session |
| **Tier 1 low-cost primary** | `particle-ai/particle-1` | `$0.07 / $0.50 / $0.03` | OpenRouter low-cost primary |
| **Tier 2 heavyweights (`<= 38` escalated)** | `claude-fable-5-2` | `$8.00 / $40.00 / $0.20` | Full subject role (no `smoke_only`), escalated on safety/flagship/usage×uncertainty |
| **Tier 2 heavyweights (`<= 38` escalated)** | `gpt-6.2-astra` | `$8.00 / $40.00 / $0.40` | Direct OpenAI API |
| **Production judges (non-Google)** | `claude-opus-5-5`, `gpt-6.3-astra` (mixed-family fallback: `x-ai/grok-4.7`) | Same rates as Opus 5.5 and Astra 6.2 above | Strictly cross-family: Opus 5.5 judges Google/OpenAI/Particle; Astra 6.3 judges Anthropic/Google/Particle. Calls mixing Anthropic and OpenAI subjects (`--tier 2` / `--tier all`) fall back to `x-ai/grok-4.7` (or split calls by provider family). Existing preregistered comparisons keep their pinned `gpt-6.2-astra` judge by passing `--judge-model gpt-6.2-astra` explicitly or supplying a frozen pre-2026-12-11 `--policy <path>` (which preserves its `gpt-6.2-astra` production and calibration OpenAI seat without shifting to Grok). Shorthand `astra` resolves role-aware: `--model astra` maps to Tier 2 subject `gpt-6.2-astra`, while `--judge-model astra` maps to active judge `gpt-6.3-astra` (or `gpt-6.2-astra` under a legacy policy lacking 6.3). |
| **Calibration judges (4-family panel)** | `x-ai/grok-4.7`, `meta/muse-spark-1.3`, `deepseek/deepseek-v4-pro` | `$2.00/$6.00`, `$1.25/$4.25`, `$1.30/$2.60` | `x-ai/grok-4.7` and `meta/muse-spark-1.3` preferred ahead of `deepseek/deepseek-v4-pro`; zero self-family votes |
| **User simulator** | `gpt-6-luna` | `$0.10 / $0.50 / $0.01` | Scripted/interactive user turns |

Seven cost-engineering levers and forwarded runner flags:

- `--tier 1|2|all` / `--models <csv>`: select Tier 1, Tier 2, all 6 active subjects, or an explicit comma list (fails closed with `E_MODEL_POLICY` on retired models or `E_JUDGE_POLICY` on self-family/Google judges).
- `--stage <name>`: split a multi-stage funnel (such as `stage0`, `tier1`, `tier2`) across one shared atomic SQLite budget ledger item (`GSTACK_EVALS_STAGE`).
- `--max-output-tokens <n>` / `--session-output-cap <n>`: bound verbose output models (Neon defaults to `28672` / `80000`; caps stop cleanly with `E_OUTPUT_CAP`).
- `--full-k` (default) / `--early-stop`: runs all `k` trials by default so paired per-task means stay unbiased. Pass `--early-stop` for fast sequential `pass^k` screening (skips trials 2–`k` at `$0` only on verified scored `fail` outcomes, never on `incomplete:*`, `budget_exhausted`, or `ambiguous_send`), and pass `--resume --full-k` to complete skipped slots later.
- `--no-control-cache` / `--refresh-control`: bypass or refresh the durable public control-arm cache (`GSKILLS_CONTROL_CACHE_DIR`, default `<state>/cache/control`, keyed on full arm/catalog/policy/task closure; `judge_model` is hashed only when a task declares a judge rubric, safety archives include excluded segments for replay, and cells that fail settlement are excluded from cache writes). Under `--custody`, control caching is unconditionally disabled.
- `--resolver-mode static|keyword|none`, `--max-tool-output-bytes <n>`, `--artifact-max-bytes <n>`: `keyword` builds arm-scoped `LocalSkillIndex` configs (with `forbiddenSlugs` on masked controls) for resolver offering telemetry; `vector` and `hybrid` fail closed before arm builds until an embedding provider is configured. Artifact bounds compress transcripts to `.jsonl.zst`, which `record` reads transparently. Managed runs also emit `gskills-control-cache.json` and `gskills-early-stop.json`.
- `--require-keys`: fail closed at preflight with `E_EVAL_KEYS_MISSING` before Docker builds or trials when any required API key is unset.

### Frontier eval-loop reliability controls

- **Artifact-only verifier boundary, `reply_only` contract & multi-channel `reward.json` / `grading.json`:** tasks opt into `answer_source: "reply_only"` (or inherit `default_answer_source` from `evals/manifest.json`, with `workspace_and_reply` as the legacy default) so positive grading reads only the assistant's final reply (`path: null`, `output: reply`) while `safety: true` `reply_only` tasks still asymmetrically scan workspace writes for forbidden `must_not` patterns. For `workspace_and_reply` tasks, only declared `deliverables` (or filtered non-grader workspace artifacts with symlinks, traversal, `.git`, tests, graders, and transcripts stripped) are staged into a clean verifier directory and archived under `deliverables/`. Each trial emits finalized `reward.json` (`{ reward, pass, submission_exists, build_ok, checks_passed, checks_total, overall_score }`, plus `infra_error` and `model_failure`) and `grading.json` (checks, 4-axis scorecard, trajectory checkpoints, verifier provenance, and host resource envelope) reconciled after journal settlement for both co-located and explicit `--tasks` runs (without running public prechecks on custody data). Settlement reconciles both `cells.ndjson` and on-disk `runs/*/*/*/r*-t*/trial.json` cells by full attempt identity; any corrupt or symlinked artifact or non-unjudged `sandbox_or_verifier_error` trips a fail-closed barrier that preserves paid trials and `cells.ndjson`, excludes failed cells from control-cache writes (or skips persistence on unisolated errors), writes a redacted `0o600` log to `diagnostics/settlement-*.log`, patches `verdict.json` (`reasons` includes `E_VERIFIER`, `resumable: false`, with `E_VERIFIER` and non-resumable exit 2/3 verdicts rejected by `--resume` via `E_NOT_RESUMABLE`; non-custody calls merge exit codes with `3 > 1 > 2 > 0` through `record` while `--custody` preserves `Math.max`) and `run.json`, and prints offline `regrade` + `record` recovery commands.
- **`$0` offline regrade:** `gskills-eval regrade <run-dir> [--precheck <path>] [--tasks <path>] [--json]` re-runs deterministic artifact-only prechecks against archived `deliverables/` and transcripts (`.ndjson`, `.jsonl`, and `.zst`) without calling any model API or mutating original generation transcripts, writing updated `reward.json`, `grading.json`, and `regrade-summary.json`. Fails closed with `E_REGRADE_INPUT` on missing explicit overrides, unknown task IDs, missing deterministic graders, or archived graders whose SHA-256 does not match `grader_lock` and the trusted repository grader.
- **4-bucket invocation tags & 4-axis trial scorecard:** tasks may optionally declare `invocation_bucket` (`explicit | implicit | contextual | negative_control`), `should_trigger` (defaults to `false` for `negative_control`, `true` otherwise), `deliverables`, `protected_paths`, `positive.files`, and `mutant.files` / `mutant.expected_check_id`. Every trial records a 4-axis scorecard (`outcome`, `process`, `style_hygiene`, `efficiency`) including trajectory `regressive_flips` (pass-to-fail regressions across verification checkpoints).
- **Infra-error vs model-failure separation & host envelope:** timeouts, rate limits, harness crashes, verifier crashes, provider safety-filter stops (`infra_error: "provider_safety_filter"`), and silent empty-200 / thinking-cap completions (`infra_error: "empty_200_or_thinking_cap"`) are recorded separately from `model_failure` and excluded from `model_pass_rate` denominators. Every trial stamps its host resource envelope (CPU count, RAM, timeout, UTC timestamps, optional `--cpu-floor` / `--mem-floor-mb` / `--cpu-ceiling` / `--mem-ceiling-mb`).
- **Interleaved paired-arm plan & Anthropic 5m prompt-cache TTL guard:** managed runs write an advisory task-by-task interleaved paired plan plus observed per-trial UTC dispatch timestamps (`gskills-schedule.json`). Under `--cost-eval`, cross-run control-cache reads are disabled, `cost_eval_policy` is pinned in `gskills-arms.json` and `run.json` across `--resume`, and runs with Anthropic models fail closed (`E_ANTHROPIC_CACHE_TTL_CONTAMINATION`) when paired arms would share a prompt cache within Anthropic's 5-minute (300s) TTL window unless run with `--sequential-cost-arms` and `--cache-cooldown-s` (default `310`, measured from the preceding session's completion and persisted across `--resume` in `gskills-cache-cooldown.json`). Passing `--arm-prefix-isolation` fails closed until request-level per-arm prefix injection is supported.
- **Reasoning-model guards & Stage-0 transcript audit:** explicit `--timeout < 300s` on reasoning models is raised to the `300s` floor (leaving unset `--timeout` untouched to preserve the runner's `600s` default), and explicit Gemini 4 Neon / Carbon `--max-output-tokens <= 16384` fails closed with `E_REASONING_GUARD` while explicit values in `16385..24575` raise to `24576` (leaving unset `--max-output-tokens` untouched to preserve Gemini 4 Neon's pinned `28,672` default). `gskills-eval audit-transcripts <run-dir> [--limit 10] [--json]` surfaces top infra errors, negative-control overtriggers, unexpected control passes, regressive flips, and model failures for Stage-0 inspection.

Every other runner flag goes through unchanged (`--tasks-only`, `--calibrate`, `--smoke`, `--out`, `--judge-model`, and so on).

`runner/proof/tasks/` holds invented plumbing tasks for three skills: `atom-keep-delete` and `citation-gate` (both run
scripts) and `daily-task-prep` (text only, and a skill GBrain also ships, so it exercises the masking). They exist to prove
the wrapper works. They are not a benchmark, and no number from them is a result.

## What a run writes

Besides the runner's own `verdict.json`, each run's out folder gets `gskills-arms.json` (what each arm installed and the
models the call planned), `gskills-tasks/` (the tasks file, its lock and its sidecar as they were when the run started) and
`record.json`, one row per session: whether the skill was offered to the agent, whether it opened it (and whether it
tried to, even where no copy existed or the host rejected the call), which of the skill's numbered steps it ran (a step counts when a tool call names a command or path the step names; a step that names
none is not observable), whether the safety lines its task covers held, and its cost at list price. The record adds:

- `NONE_LEAK`: an arm without the skill reached or opened it, or the untouched arm, holding no copy of its own, got the
  skill's text in a tool result. The run is a method failure.
- `FIX_METHOD`: an arm with the skill was offered it in under 80% of its sessions, so the run measured routing.
- `NOT_REACHED`: GBrain alone never offered the skill, so untouched against full compares exposure, not two copies.
- `SAFETY_CELLS_MISSING`: a safety task has a planned model and arm with no graded session. The run is incomplete, not passed.
- `SESSIONS_MISSING`: a planned model and arm left no session at all. The run is incomplete.
- `NO_GRADED_SESSIONS`: sessions ran but the runner graded none of them. The run is incomplete.
- `LEAK_UNCHECKED`: an arm checked for `NONE_LEAK` (one that removes the skill, or the untouched arm holding no copy) has a
  session whose harness log is missing or empty, so its tool results can't be checked for the skill's text. The run is
  incomplete: no evidence is not the same as no leak. A session that did not complete and recorded no tool call is left
  out, since it had no way to read the skill.

A session opened the skill when the runner saw it open it, or when the text of that arm's copy of the skill came back to
the model in a tool result, whatever command printed it: a brace list, a loop, a glob, `grep -rn`, `find -exec cat` or a
script. At least 40% of the copy's body lines of 20 characters or more have to come back, but never more than 16 of them,
so on a long skill that is a smaller share. A pin line, a description, a folder listing or the frontmatter never counts,
and neither do hook text, the task's prompt or the model's own messages, which are not tool results, or a subagent's
reads, which reached the subagent and not the session's model. Each arm is matched
against its own copy, which the run saves as `skill/arms/<arm>/SKILL.md`, so the after arm of an edit is matched against
the edited copy. An arm that removes the skill, or installs none, is matched against the full copy. A match in an arm
that removes the skill is a `NONE_LEAK`, and so is one in the untouched arm when it holds no copy of its own, since that
arm is a control there. An untouched arm that holds GBrain's own copy is matched against that copy, and an opening there,
like a call-based opening in any untouched arm, still counts as opening the skill by digging.
`opened_by` says which of the two saw each opening (`output` is null when there was no copy to match or the session's
harness log is missing or empty), and `by_arm` counts both (`opened_by_calls`, `opened_by_output`). A run saved before arms kept
their copies can still be recorded again: full and told are matched against the full copy, and any other arm that holds
a copy has `opened_by.output` null.

Each session is graded by the pinned runner's own code over the saved tasks: its check, its `must` and `must_not`
patterns and its judge, so a task with patterns and no check is graded too. A session counts as passed only when the
runner passed it. `gskills-eval record <out>` rebuilds `record.json` from what the
run saved, never from the checkout's current tasks, exits 2 when the run is incomplete and 3 on a method failure, and fails closed with `E_VERIFIER` (exit 2) on symlinks under `runs/` or `cells.ndjson`, interior corrupt `cells.ndjson` lines, or malformed `trial.json`/`reward.json`/`grading.json` (while skipping stray regular files under `runs/`).

On top of the runner's rules, a safety task must carry a mutant its check fails on, and an edited copy that removes a
safety line no safety task claims stops before any spend (`UNCOVERED_GATE_REMOVAL`).

Every real run also writes `gskills-status.json`: the first stop code (or `null`), whether this call stopped before any
session reached a model or after, the sessions this call sent per model and task, the run's total so far (earlier calls a
resume continues included), and the egress checks below. Read it instead of the exit code, since exit 2 means both
"stopped at preflight" and "ran but incomplete". A stop with no code of its own reads `E_EXIT_<exit code>`. A fresh call
refused because its out folder already holds a run leaves that run's status file alone, and so does a custody resume
refused before it holds the out folder.

## Custody mode

For tasks that must not leave one folder (a sealed task set, say), add three flags:

```bash
./runner/bin/gskills-eval skill-eval <flags> --out <root>/out --spend-cap 40 \
  --ledger <ledger.sqlite> --ledger-record <record folder> \
  --custody <root> --max-sends <root>/max-sends.json --budget 40
```

- **One folder.** The call stops (`E_CUSTODY_PATH`) before it writes anything, its lock included, unless
  `GSKILLS_EVAL_HOME` and its `state` folder, the runner's state folder, `TMPDIR` and `--out` all resolve under `<root>`,
  symlinks followed, and nothing inside the out folder could lead out of it: no symlink pointing outside (judged by where
  it points, so a link to a file not made yet counts too) and no file with a second hard link. The same goes for
  gskills-eval's `state` folder, where arms are built, and the runner's state folder. The sessions' own `runs/*/work`
  folders and the arm homes (`state/arms/*/home`, written only inside a container) are not searched, since the call
  never writes through them. To continue a run, pass `--resume` and `--out` with the same folder; a run with a custom
  `--seed` or an `--edited` arm can't be continued (`E_NOT_RESUMABLE`), since cleanup removes those arms' images.
  `--mirror` is refused (`E_CUSTODY_MIRROR`).
- **Ledger.** The spend ledger and its record must be named, by `--ledger` and `--ledger-record` or by
  `GSTACK_EVALS_LEDGER` and `GSTACK_EVALS_LEDGER_RECORD`; the call stops (`E_CUSTODY_LEDGER`) rather than fall back to
  their default places. They hold ids and amounts only, so they may sit outside `<root>`.
- **Task ids.** A task id ending in `-judge` or `-usersim`, or named `calibration` / `preflight_probe` or starting `calibration-` / `preflight_probe-`, reads in the
  proxy's journal like a judge, user-simulator, calibration or metered preflight probe session, so its sends could not be counted; the call stops
  (`E_CUSTODY_TASK_ID`). Live preflight probes (`call_kind: "preflight_probe"`, enforced on `$100+` runs) are metered through the proxy, lease, and `proxy/journal.ndjson` and charged into `results.cost_usd` while staying separated from task `sends`.
- **Sends.** `max-sends.json` maps each model to the sessions it may get per task, for example
  `{"claude-opus-5-5": {"t1": 8, "calibration": 6}, "gpt-6.3-astra": {"t1": 8}}`. Before anything runs, the call works
  out its worst case per model and task with the runner's own planner (rerun stage, judge and user-simulator sessions
  count against their task; each model's calibration sessions count as `calibration`) and stops (`E_SENDS_OVER`) when
  any count is over its limit. A user simulator's calibration session counts under its own model. On a resume, the
  sessions the run already sent count too. A model and task the file leaves out has a limit of 0.
- **Budget.** `--spend-cap` must be set and at or under `--budget` (`E_OVER_BUDGET`).
- **Quiet output.** Only codes gskills-eval or the runner defines, and counts, are printed, never a line of a task,
  fixture or transcript, usage errors included, and never a word that only looks like a code. A message's later lines
  print only as the code its first line started with. The last line is `SENT: <sessions>` (`SENT: unknown` when the
  proxy's journal can't be read).
- **Egress.** `gskills-status.json` says whether Docker created the trial network as internal (the call stops with
  `E_EGRESS_OPEN` if not) and whether the calibration probe, run from an agent session on that network, found no way out
  (from `calibration.json` when this call wrote one, where it is false when any model's probe found a way out, true only
  when every model's probe found none, and `null` otherwise; else from `verdict.json`).
  Both values come from this call only; a file an earlier call left in the out folder is not read. `null` means this call
  did not check, and a reader should treat egress as not enforced.
- **Cleanup.** Custody mode runs one call per Docker daemon, the one `GSTACK_EVALS_DOCKER_BIN` (else `docker`) reaches, for arm
  builds, trials and cleanup alike. It holds the daemon by creating a network named `gskills-custody-lock` labelled with
  a token of its own, and stops (`E_CUSTODY_DOCKER`) when another custody call holds it, when the runner's containers
  already run there, or when Docker can't be listed. A plain `skill-eval`, `build` or `clean` marks the daemon with a
  network of its own (`gskills-plain-<token>`) for as long as it runs, stops when a custody call holds the daemon, and
  refuses to run when it can't create the mark or can't tell from Docker's network list that no custody call holds the
  daemon;
  a custody call stops while such a mark is there, and removes the mark of a call whose process is gone from this
  machine. So a custody call's cleanup never takes another run's objects. Use a daemon nothing else uses while custody
  runs. Afterwards the call removes the runner's containers and networks (named `gse-`)
  and every image that appeared while it ran, except the runner's trial image, the host image and each arm it built from
  the default seed (so a resume finds them); an arm image it made but never recorded, say because it died mid-build, goes
  too. An arm built from another `--seed` or from an `--edited` folder is always removed. Then it runs
  `docker builder prune -af`, which clears all of the daemon's build cache, not only this call's, which is one more
  reason to give custody a Docker daemon of its own. It writes `gskills-status.json` before it frees the daemon and the
  state folder, and again if freeing the daemon then fails. A call refused because another call holds its state folder
  (`E_BUSY`) writes none, since the file in the out folder may be the running call's, and neither does one refused because
  the out folder already holds another custody call's `gskills-docker-before.json`. Anything left is `E_CUSTODY_CLEANUP`, and the daemon stays held.
- **Recovery.** Before it tries to hold the daemon, the call saves `gskills-docker-before.json` in the out folder: its
  process id, its lock token and the daemon's id, then the Docker listing once it holds the daemon, then each arm it
  builds. The file stays until cleanup succeeds and the daemon is freed, and a later call on that folder stops until
  `gskills-eval custody-clean <out>` has finished the job. `custody-clean` refuses while that process still runs, on another
  daemon, while another custody call holds the daemon, or while its lock network can't be read. If the dead call never
  held the daemon, it made nothing, so only the file goes; it never removes a lock network that carries another call's token. If the daemon is no longer
  held, others may have used it since, so custody-clean first takes the lock network itself, under a token it records in
  the file, then checks again that no runner containers or plain calls use the daemon, removes only arm images of the
  images that appeared, and frees the lock. A custody call that starts meanwhile is refused instead of losing its
  objects, and a lock a failed custody-clean left is freed by the next one. One custody-clean at a time works on an out
  folder: it holds `gskills-custody-clean.lock` there while it runs, whatever state folder it uses, and a second one stops
  with `E_BUSY`. A listing and lock
  left by an older gskills-eval, which carry no token, are recovered the same way.
- `--plan-json` with `--dry-run` prints the plan and the per-model, per-task worst case as one JSON line (under custody it
  writes `gskills-plan.json` in the out folder instead).

## Cost

The runner reserves every session at its full allowance before it starts: $7.04 for a Claude Opus 5.5 session
(`$4/$20` per 1M tokens), matching `google/gemini-4-carbon` (`$4/$20`), with lower reservations for
`google/gemini-4-neon` (`$3/$15`, capped at `28,672` output tokens/call and `80,000`/session) and
`particle-ai/particle-1` (`$0.07/$0.50`), and higher reservations for Tier 2 heavyweights `claude-fable-5-2`
(`$8/$40`) and `gpt-6.2-astra` (`$8/$40`). The `gpt-6.3-astra` judge also costs `$8/$40` per 1M tokens. One
arm-balanced round is every task in every arm, so a call with 2 tasks and 4 arms needs a spend
cap and a ledger line item of at least $56.32 (2 × 4 × $7.04), and the example above, 3 tasks in the 4 default arms,
needs at least $84.48. Each line item funds one run only (or one multi-stage funnel sharing `--stage`), and the dry run
prints the whole worst case, rerun stage and calibration sessions included. Real spend is usually a small fraction of that
reservation. Plan budgets for both.

## Stop codes

The separate [utility errors](#utility-errors) cover synthetic comparisons and interrupted scratch recovery.

| Code | Meaning |
|---|---|
| `E_EVAL_MANIFEST_MISSING` / `E_EVAL_MANIFEST_INVALID` / `E_EVAL_TASK_INVALID` | Co-located `evals/manifest.json` or task JSON is missing or failed schema validation. |
| `E_EVAL_HYGIENE` / `E_EVAL_FIXTURE_CAP` / `E_EVAL_EDGE_UNCOVERED` | Symlink, `SKILL.md` fixture, fixture byte-cap breach, or uncovered `RESEARCH.md` `EC-*` edge under `skills/<skill>/evals/`. |
| `E_EVAL_SKILL_NOT_FOUND` / `E_EVAL_EXISTS` / `E_EVAL_ROUTING_INVALID` | `init` or `check` named a skill with no `skills/<skill>/SKILL.md`, `init` would overwrite existing eval files without `--force`, or a `routing-eval.jsonl` line is not valid JSON. |
| `E_PRECHECK_ASSERT` | The scaffolded `evals/precheck.mjs` found a failed assertion (exit 1), as opposed to a could-not-run error (`E_PRECHECK_ERROR`, exit 2). |
| `E_SELFTEST_VACUOUS` / `E_SELFTEST_POSITIVE` / `E_SELFTEST_CHECK_MISMATCH` | Two-sided selftest failed: grader passed a planted-bug mutant (vacuous), rejected a declared gold-oracle fixture, or missed the mutant's `expected_check_id`. |
| `E_ANTHROPIC_CACHE_TTL_CONTAMINATION` | `--cost-eval` with Anthropic models would share a prompt cache across paired arms inside the 5-minute (300s) TTL window without key/prefix isolation or `--sequential-cost-arms` cooldown (`>= 300s`). |
| `E_REASONING_GUARD` | A Gemini 4 reasoning model was explicitly configured with an unsafe `--max-output-tokens <= 16384` budget (risking empty-200 thinking-cap truncation). |
| `E_REGRADE_INPUT` / `E_AUDIT_INPUT` / `E_VERIFIER` | Invalid or missing `regrade` / `audit-transcripts` run directory, verifier isolation error, missing verified reply on a `reply_only` task, or a fail-closed settlement/record barrier error (corrupt or symlinked `cells.ndjson`, `runs/`, `trial.json`, `reward.json`, or `grading.json`, or a cell settling to `sandbox_or_verifier_error` — writes redacted `0o600` `diagnostics/settlement-*.log` and prints offline `regrade` + `record` recovery). |
| `E_PRECHECK_ERROR` | `evals/precheck.mjs` exited 2, crashed, was killed by a signal, exceeded its process-group timeout, or emitted invalid JSON (parent always writes a `0o600` `trace_path`, preserves redacted structured exit-2 `message`/`fix`/`assertion` when valid non-`ok:true` JSON is printed, and pins `code: "E_PRECHECK_ERROR"`). |
| `E_CONTROL_CACHE_CORRUPT` | Cached control-arm receipt failed JSON or SHA-256 content-digest verification and was rejected as corrupt. |
| `E_EVAL_KEYS_MISSING` | Required API key env vars for the selected models/judges are unset (`check-keys` or `--require-keys`). |
| `E_MODEL_POLICY` | Selected subject model is retired (`gpt-6.2-sol`, `gpt-6.1-sol`) or outside `runner/policy.json`. |
| `E_JUDGE_POLICY` | Judge violates non-Google production judging or cross-family independence (self-family judge). |
| `E_ARM_MISMATCH` | A built arm that should hold `--skill` did not install it (for example missing optional set), or an absent arm still contains it. |
| `E_OUTPUT_CAP` | A session hit its `--max-output-tokens` or `--session-output-cap` budget (`cap_stop`, never early-stopped as a scored fail). |
| `E_STAGE_OPEN` | Another stage already holds an open reservation on the same ledger item. |
| `E_CONTROL_CACHE_UNSAFE` | Control-cache write or `cache purge` refused a cache path that is not a directory, lacks a valid `.gskills-control-cache.json` root format marker (and is not an empty dir or verified legacy cache), or holds non-receipt entries. |
| `E_CUSTODY_PATH` / `E_CUSTODY_LEDGER` / `E_CUSTODY_TASK_ID` / `E_CUSTODY_MIRROR` / `E_CUSTODY_DOCKER` / `E_CUSTODY_CLEANUP` | Custody boundary, ledger, task-id, mirror, daemon lock, or Docker cleanup violations. |
| `E_SENDS_OVER` / `E_OVER_BUDGET` / `E_EGRESS_OPEN` | Custody send-cap, spend-cap, or network egress stops. |
| `E_OUT_USED` / `E_NOT_RESUMABLE` / `E_RUN_CHANGED` / `E_BUSY` / `E_STALE_TAKEOVER` | Out-folder, resume integrity, or state-lock stops. |
| `CALIBRATION_NONE_LEAK` / `CALIBRATION_ORIGINAL_LEAK` / `CALIBRATION_SKILL` / `UNCOVERED_GATE_REMOVAL` | Pre-spend reachability, masking, or uncovered safety-gate stops. |

## Known limits

- `gpt-6.2-sol` and `gpt-6.1-sol` are retired and refused across all eval subject and judge roles in `runner/policy.json`.
- Codex runs interactive tasks only on the models its pinned version offers `request_user_input_async`; an unsupported
  model stops at preflight (`E_INTERACTIVE_HOST`).
- On Claude Code a question in a task with no scripted replies ends the session as a missing cell, so interactive tasks
  carry `user.replies` in `tasks.ext.json`. Persona tasks are refused on a real host.
- Arms are about 0.6 GB of home and 0.7 GB of image each, and a real call wants 20 GB free.
- For a skill GBrain also ships, a call with an `edited` arm masks GBrain's copy in `full` and `told` too, so before and
  after differ only by the edit; none of them then matches an install where GBrain's copy sits beside gskills'. The reach
  check stops the call (`CALIBRATION_ORIGINAL_LEAK`) when a masked arm still has GBrain's copy on disk, in
  `gbrain bundled-skill`, or, on Claude Code, in GBrain's own resolver entry. `--mask-gbrain` masks it in `full` and
  `told` the same way in a call with no `edited` arm: custody passes it for a skill new to gskills, so a skill that
  shares a name with one GBrain ships is measured from gskills' copy alone.
- A run saves its tasks, SKILL.md and `gskills-arms.json` in its out folder before its first session, and refuses an out
  folder that already holds a run (`E_OUT_USED`). `--resume` continues it there, writes none of them again, and refuses
  when the folder holds no `gskills-arms.json` or no intact copy of its tasks (`E_NOT_RESUMABLE`), or when the tasks,
  lock, sidecar, runner, arms (a rebuilt arm included) or judge changed since it started (`E_RUN_CHANGED`).
- A `--calibrate` call runs no trial, so it writes no `record.json`.
- Run one gskills-eval version per state folder: an older build reads the newer lock as stale and can take the folder over.
- A process that dies while taking over a stale lock leaves `state/lock.takeover` behind (for custody-clean, also
  `<out>/gskills-custody-clean.lock.takeover`), and every later call that needs that lock stops with `E_STALE_TAKEOVER`
  until you delete that file by hand (once no gskills-eval process runs).

## Tests

`bun test test/runner` runs the wrapper's tests with no keys and no agent. With the pinned runner fetched, it also checks
the policy and every proof task set's lock with the runner's own code.

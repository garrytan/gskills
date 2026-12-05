# gskills-eval: test a skill on a real agent, the way people install it

`gskills-eval` runs one gskills skill through [gstack-evals](https://github.com/garrytan/gstack-evals)' `skill-eval` on a
real Claude Code or Codex CLI session. Each arm is a real install: a named GBrain release and a named gskills commit put
into a throwaway home folder with a small invented brain, the same way a person would set them up. The runner itself is
pinned (`pin.json`), and nothing runs from a checkout that differs from the pin.

## Arms

| Arm | What is installed | The runner calls it |
|---|---|---|
| `untouched` | GBrain alone, with its default setup | `none` |
| `full` | GBrain plus gskills' default set (with GBrain's own copy masked when the call has an `edited` arm or `--mask-gbrain`) | `before` |
| `told` | `full` (with GBrain's own copy masked when the call has an `edited` arm or `--mask-gbrain`), plus a line telling the agent to use the skill: on Codex a GBrain pin it sees at session start, on Claude Code the first entry of gskills' pinned block, which it sees on every turn | `told` |
| `target-absent` | `full` with the skill removed from gskills and masked out of GBrain (files, manifest, resolver table and GBrain's embedded copy) | `after` |
| `edited` | `full` with the skill replaced by a folder you name (`--edited <dir>`) and GBrain's own copy masked | `after` (then `target-absent` is `absent`) |
| `unmasked` | `target-absent` without the masking: a negative control that must fail the reach check | `unmasked` |

Before anything is spent, the reach check asks GBrain's resolver and `gbrain bundled-skill` inside each arm whether the
skill can be found. An arm that removes the skill but can still reach it stops the call with `CALIBRATION_NONE_LEAK`. The
runner's calibration sessions then check the same thing from the agent's side.

## Run it

You need Docker, Bun 1.4.4, `ANTHROPIC_API_KEY` for Claude Code, `OPENAI_API_KEY` for Codex and the user simulator, and a
ledger line item approved with `gstack-evals ledger init` (the runner's docs/budget-ledger.md).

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
`--gskills` to `HEAD`; name a commit for runs you want to compare. Every other flag goes to the runner unchanged
(`--tasks-only`, `--calibrate`, `--smoke`, `--out` and so on).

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
run saved, never from the checkout's current tasks, and exits 2 when the run is incomplete and 3 on a method failure.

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
- **Task ids.** A task id ending in `-judge` or `-usersim`, or named `calibration` or starting `calibration-`, reads in the
  proxy's journal like a judge, user-simulator or calibration session, so its sends could not be counted; the call stops
  (`E_CUSTODY_TASK_ID`).
- **Sends.** `max-sends.json` maps each model to the sessions it may get per task, for example
  `{"claude-opus-5-5": {"t1": 8, "calibration": 6}, "gpt-6.2-astra": {"t1": 8}}`. Before anything runs, the call works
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

The runner reserves every session at its full allowance before it starts: $7.04 for a Claude Opus 5.5 session and about
$6.90 for GPT-6.2 Sol. One arm-balanced round is every task in every arm, so a call with 2 tasks and 4 arms needs a spend
cap and a ledger line item of at least $56.32 (2 × 4 × $7.04), and the example above, 3 tasks in the 4 default arms,
needs at least $84.48. Each line item funds one run only, and the dry run prints the whole worst case, rerun stage and
calibration sessions included. Real spend is usually a small fraction of that reservation. Plan budgets for both.

## Known limits

- Codex runs interactive tasks only on the models its pinned version offers `request_user_input_async`; GPT-6.2 Sol is
  not one of them at the pinned runner, so an interactive task on Codex with Sol stops at preflight (`E_INTERACTIVE_HOST`).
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

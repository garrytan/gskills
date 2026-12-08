---
name: precap
version: 1.0.0
description: |
  Write a short, grounded precap before a multi-file or risky engineering job
  starts — locking in the end state, numbered steps with file/line citations,
  predicted file footprint, verification checks, forks, and assumptions — then
  compare real git changes against the plan mid-job to catch drift early.
triggers:
  - "write a precap before we start"
  - "precap this engineering job"
  - "plan the file footprint and drift check"
  - "check precap drift against git"
  - "resume from the precap"
  - "validate my PRECAP.md"
tools:
  - exec
  - read
  - write
  - edit
mutating: true
env:
  - XDG_STATE_HOME
proactive: on-request
---

# Precap

A precap is a 1-page pre-flight contract written **before** editing files on a
multi-file, risky, or cross-session job: what "done" looks like, the exact
files to add/modify/delete, verified citations, explicit decision forks, and
drift checks against real `git` state.

Out of scope: single-file trivial edits, post-hoc summaries of already-finished
work, or large multi-thousand-item batch loops.

## Prerequisites

- **Node 20.11+ (or Bun)** and **`git`** (for `drift` and commit-ref citation
  checks). Works standalone without GBrain.
- **External state folder:** `precap.mjs path <slug>` resolves
  `$XDG_STATE_HOME/precap/<repo-hash>-<slug>/PRECAP.md` (defaulting to
  `~/.local/state/precap/...` on Linux/macOS; on Windows set `XDG_STATE_HOME`
  or pass an explicit file path outside the repo so untracked plans never get
  committed).
- **Important `Workdir:` rule:** set `Workdir:` to an **absolute path** of the
  target git folder (or pass `--workdir "<repo-dir>"` on `validate` and `drift`)
  so an external state-dir `PRECAP.md` always checks citations and `git status`
  against the repo instead of the state folder.

## Helper CLI and exit codes (`<this skill's folder>/scripts/precap.mjs`)

| Exit code | Meaning |
|---|---|
| `0` | Command succeeded (`path`, `template`, `validate` valid, `drift` computed, or `--help`). |
| `1` | Validation failed (`ok: false` with `errors[]`) or `template` target file already exists. |
| `2` | Usage error, unknown flag, missing file, non-git `Workdir`, or invalid `--base` (emits `{ "ok": false, "error": "..." }` on stdout when `--json` is passed). |

## Step 1 — Create and fill `PRECAP.md` outside the repo

```bash
P="<this skill's folder>/scripts/precap.mjs"
FILE=$(node "$P" path "my-job" --workdir "$PWD") || exit 1
node "$P" template "$FILE"
```

Fill every required section (keep `Task` to one concise paragraph; `End state`, `Path`, `Footprint`,
`Verification`, `Forks`, `Not done`, `Assumptions`, `Drift signals`,
`Revisions`) with:
- `Workdir:` set to the target repo's absolute path.
- Every `Path` step carrying `Grounded in:` (backticked repo-relative paths,
  `path:start-end` line ranges, or valid git refs staying inside `Workdir`) and
  `Checkpoint:`.
- Every `Footprint` line formatted as `- `path` (new|modified|deleted)`
  (staying inside `Workdir`; in plan mode `modified` and `deleted` paths must
  currently exist).
- Every `Forks` item naming `Decided by: <owner>` (or `- none`), and every
  `Assumptions` item tagged `[verified]` or `[unverified]` (or `- none`).
- No leftover `<...>`, `TODO`, `TBD`, or `FIXME` outside fenced code blocks
  or inline backticks.

## Step 2 — Validate before editing (and with `--check` mid-job)

```bash
P="<this skill's folder>/scripts/precap.mjs"
node "$P" validate "<path-to-PRECAP.md>" --workdir "$PWD" --json
# Mid-job or after resuming (treats already-deleted/shrunk citations as notes):
node "$P" validate "<path-to-PRECAP.md>" --workdir "$PWD" --check --json
```

Stop and resolve every validation error (and confirm any `[unverified]`
assumptions or `Decided by: you` forks with the user) before writing code.

## Step 3 — Check real git drift and report the verdict

```bash
P="<this skill's folder>/scripts/precap.mjs"
node "$P" drift "<path-to-PRECAP.md>" --workdir "$PWD" --base main --json
```

Map the drift output strictly to one of four verdicts:

| Verdict | Condition | Action |
|---|---|---|
| **on path** | `unpredicted` and `outOfScope` are empty; `pending` remains | Continue to the next checkpoint. |
| **ahead** | `unpredicted` and `outOfScope` are empty; `pending` is empty and `done` > 0 | Run `## Verification` commands and finish. |
| **drifted** | `unpredicted` or `outOfScope` is non-empty | Pause, explain why scope expanded, update `## Revisions` + `## Footprint` (get user sign-off on scope changes). |
| **blocked** | A verification check fails, a fork needs a decision, or an `[unverified]` assumption breaks | Stop and surface the exact blocker and decision needed. |

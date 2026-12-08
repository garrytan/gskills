---
name: precap
version: 1.0.0
description: |
  Before a long job (more than about half an hour, several sessions, or work
  that will outlive a context reset), write the recap of the finished job
  first: past tense, every step tied to a real file or command and a
  checkpoint anyone can verify. On every resume, check progress and the files
  touched against it, and say whether the run is on path, ahead, drifted or
  blocked. A checker validates the precap and compares it with git.
triggers:
  - "precap"
  - "write the precap"
  - "imagine this is done"
  - "are we still on track"
  - "write the recap before you start"
  - "check this long job against the plan"
tools:
  - exec
  - read
  - write
mutating: true
env:
  - XDG_STATE_HOME
proactive: event
---

# Precap: the recap written before the work

A precap is the recap of a job written as if the job were already finished:
past tense, concrete, every step tied to something real. Long jobs lose the
thread when the context resets, subtasks multiply or a detour starts to look
like the task. The precap is the fixed reference a resumed agent compares
against. It records the planned path concretely enough that leaving it is
noticeable and changing it is explicit.

The method comes from the precap skill in
[Parcha-ai/parcha-skills](https://github.com/Parcha-ai/parcha-skills) (MIT
licence, Parcha Labs). The checker here is written fresh.

## When to use it

- Write one without being asked for any job you expect to run more than about
  30 minutes, span several sessions or survive a context reset: a multi-file
  change, a migration, a long research build, a large batch run.
- On every resume, after a context reset, or whenever you can't say which
  step you're on: if the job has a PRECAP.md, run check mode before anything
  else.
- Not for short single-step requests. Not a substitute for asking the user
  about a choice only they can make.

## Where it lives

In a scratch folder for the job, never in the user's notes: for example
`${TMPDIR:-/tmp}/precap/<job>/PRECAP.md`. Set its `Workdir:` line to the
git folder the job edits; paths in the precap are relative to it.

```bash
P=skills/precap/scripts/precap.mjs
node $P template "$DIR/PRECAP.md"              # blank skeleton; refuses to overwrite an existing precap
node $P validate "$DIR/PRECAP.md"              # structure and grounding; exit 1 on a defect
node $P drift "$DIR/PRECAP.md" --base main     # Footprint compared with git
```

`validate` fails on a missing section, a step with no `Grounded in:` or
`Checkpoint:`, a cited file that doesn't exist, a line range past the end of
the file (a citation is a path in backticks; paths with spaces are not checked), a `(modified)` path that doesn't exist, a fork with no
`Decided by:`, an untagged assumption, and leftover placeholder text such as
`<path>` or TODO. `drift` lists three sets: predicted and touched, predicted
and not yet touched, touched and never predicted. Add `--json` for a machine
reading and `--scope <folder>` (repeatable) when the checkout has other
people's changes in it. By default the scope is the top-level folders the
Footprint names; files touched outside it are listed separately, so read that
line too.

## Write mode

1. **Anchor.** Quote the request word for word under `## Task`, then one
   paragraph of what you take it to mean. Leave out passwords, keys and
   private details the job doesn't need. Note the repository, branch and
   base; run `git status --short` and `git log --oneline -10`. A dirty tree
   means part of the path may already have happened.
2. **Investigate before imagining.** Open the files the change lands in, learn
   the project's test and check commands, find the callers, read
   `git log --oneline -15 -- <path>` for earlier attempts, and search the
   user's notes for earlier sessions on the same thing. Anything you couldn't
   confirm becomes an `[unverified]` assumption and never appears in the Path
   as fact.
3. **Write the finished run, past tense.** Each numbered step under
   `## Path` carries:
   - `Grounded in:` a real file (`path:line` or `path:start-end` in
     backticks), a command or a commit.
   - `Checkpoint:` a fact a later reader can check: a file exists, a test
     passes, a command exits 0, a search returns a count. Feeling of progress
     doesn't count.
4. **Fill in the rest:** End state (the acceptance check in prose), Footprint
   (every path tagged `(new)`, `(modified)` or `(deleted)`), Verification
   commands, Forks each with `Decided by:`, Not done, Assumptions tagged
   `[verified]` or `[unverified]`, Drift signals, and an empty Revisions.
   Budget about 100 words per touched file plus 300, at most 1,500.
5. **Validate.** `validate` must exit 0. Fix the precap; never loosen the
   checker.

A fork that is the user's call gets asked, not decided in the past tense.
When they can't be reached (a background run), take the branch that changes
least and needs nothing sent, spent, deleted or published, write `Decided by: the user (undecided)`, and add a drift signal
that fires if the run starts acting on the other branch.

Every precap's drift signals include:

- A failed check stays unfinished: no step is marked done while its
  checkpoint fails.
- When retries stop producing new information, change approach. Two
  identical failures in a row mean stop retrying.

## Check mode (every resume)

Run `validate`, then `drift`. Once work has started, `validate` notes each
`(new)` path that now exists; that is progress, not a defect. Then do the
part no script can:

- Walk the Path and mark each step done, in progress or not started, by its
  checkpoint.
- Compare the repository's state with the End state.
- Read the drift signals and say plainly if one fires.

Report: the current step, the checkpoints confirmed, the three drift counts,
and a verdict of `on path`, `ahead`, `drifted at step N` or `blocked`. If
drifted, say which kind: reality differed from the plan (go to revise mode)
or the run wandered (go back to the path).

## Revise mode

Edit a copy (`cp PRECAP.md PRECAP.next.md`), validate the copy, and only then
move it over the original, so a bad edit never replaces a good plan.

1. Add a dated entry under `## Revisions`: the step or section, what
   differed, and why.
2. Update the affected sections. Strike through or annotate what was
   replaced; keep the original readable next to the correction.
3. Move settled assumptions to `[verified]`, or record in Revisions that
   they were wrong.
4. Run `validate` on the copy, then replace the original with it.

A precap silently rewritten to match whatever happened is a recap with a fake
date.

## Hard rules

- No `Grounded in:`, no step. Cut it or go and look.
- Never overwrite an existing PRECAP.md in write mode; check or revise it.
- Never claim a step came true without its checkpoint passing.
- A precap is a plan, never proof. The job is done when its verification
  commands pass, not when the precap says so.

## What to tell the user

After writing: where the PRECAP.md is, the End state paragraph, any open
forks and how many assumptions are unverified. After a check: the verdict
and the current step.

## Hardening notes

- **External workdir fallback and path containment:** `scripts/precap.mjs` falls back cleanly to `XDG_STATE_HOME` (or user state dir) when no writable repo-local `PRECAP.md` location exists, validates every referenced footprint path against repository containment, and refuses path traversal outside the workspace.

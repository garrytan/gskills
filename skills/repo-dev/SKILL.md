---
name: repo-dev
version: 1.0.0
description: |
  Keep coding work out of the checkout you actually use. One bare clone per
  repository and a separate git worktree per task, each with its own branch,
  dependencies, settings and port, set up and torn down by the repository's
  own scripts. Uses your own git sign-in, never a token pasted into an
  address, and won't delete a workspace that still holds unsaved or unpushed
  work. Not for opening pull requests (code-pr), ephemeral scratch folders
  (scratch-space), or structural refactors (refactor).
triggers:
  - "worktree per task"
  - "start a new workspace for this fix"
  - "set up a worktree"
  - "don't touch my main checkout"
  - "clean up the old worktrees"
  - "work on two branches at once"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env: []
---

# A clean workspace for every task

**Prerequisites:** Standalone (no GBrain required; Node.js 20.11+, `git`, and `bash` when running `conductor.json` hooks). Exit codes: `0` succeeded, `1` git/hook/safety refusal, `2` CLI usage error.

The checkout someone runs every day (the copy their tools, services or
scheduled jobs use) is read-only for an agent. Read it, search it, learn from
it; never branch, install packages or try experiments in it. A change made
there can break something live, and a change made in a throwaway folder can
vanish with the machine. Every task gets its own workspace instead.

## The layout

```text
~/projects/
  tool.git/              one bare clone: the shared git history, no files
  tool-fix-login/        a worktree for one task, on branch fix-login
  tool-export-csv/       another task, on branch export-csv
```

Each worktree has its own branch, its own installed dependencies and its own
`.env`, so two tasks never step on each other, and the history is
downloaded only once.

## Start a task

Resolve the helper from this skill's installed directory:

```bash
W="<this-skill-dir>/scripts/workspace.mjs"
node "$W" new https://example.com/me/tool.git "fix login redirect" --root ~/projects
# On a first clone, inspect conductor.json in the new worktree, then run setup separately if approved:
node "$W" setup ~/projects/tool-fix-login-redirect
# To re-attach a previously kept branch after removing its worktree:
node "$W" new https://example.com/me/tool.git "fix login redirect" --root ~/projects --reuse-branch
```

The first time, this makes the bare clone. Every time, it fetches, makes a
branch named after the task from the latest default branch (or `--base`),
adds the worktree, picks a port that stays the same for that workspace
(4000 to 4999) and, if you pass `--setup`, runs the repository's setup step.
It prints the folder,
branch, base and port as JSON. Work only inside that folder, and point any
helper or sub-agent you start at it.

Clone with the address you'd use yourself: SSH, or HTTPS with your git
credential helper. The script refuses an address with a name or password in
it, so a token never lands in git's settings or your shell history.

## Setup and teardown belong to the repository

If the repository has a `conductor.json`, the script can run its steps:

```json
{ "scripts": { "setup": "bin/dev-setup", "archive": "bin/dev-teardown" } }
```

`setup` runs in a new worktree when you pass `--setup`, and `archive` runs before
one is removed when you pass `--archive`. Read both commands first: they are
the repository's own shell code. They get `WORKSPACE_NAME`, `PORT` and a few
plain settings (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `TERM`, `TMPDIR`)
instead of your whole environment. That is not a wall: they run as you, so they
can still read files in your home folder and, on Linux, the environment of the
process that started them. Run them only for a repository you trust. Without that file, set the workspace
up by hand and write down what you did:

- Install dependencies inside the worktree, never in the everyday checkout.
- Give the workspace its own database, named after `WORKSPACE_NAME`, or an
  in-process one that dies with the folder. Never point a workspace at a live
  database for writes; read-only queries and dry runs are fine.
- Copy settings files only from a template such as `.env.example`. If a
  real secret is needed, ask the user where it should come from.
- Put the port in the workspace's `.env`, so two dev servers never fight.

## See and clean up workspaces

```bash
node "$W" list --root ~/projects
node "$W" remove ~/projects/tool-fix-login-redirect
```

`remove` first checks uncommitted changes and unpushed commits (refreshing
`origin` when reachable and failing closed if remote commit verification
fails; after a squash merge whose remote branch was pruned, verify the PR is
merged before discarding local commits with `--force`). If the repository has
a `conductor.json` teardown step, `remove` asks for `--archive` (which runs
*before* the ignored-files check so teardown can clean up local DBs/`.env`) or
`--skip-archive`. It keeps the branch and refuses while non-build ignored files
remain (dependencies `node_modules/`, `.venv/`, `venv/`, `__pycache__/`
anywhere and top-level `dist/`, `build/`, `target/`, `.next/`, `.nuxt/`,
`.svelte-kit/`, `.turbo/`, `.parcel-cache/`, `coverage/` are exempt). Never
commit or push ignored files to get past this: move them out, or after user
confirmation pass `--delete-ignored` (deletes ignored files while *keeping*
uncommitted/unpushed-commit checks intact) — reserve `--force` for explicitly
discarding uncommitted or unpushed work.

Clean up once a task's pull request is merged or closed. Before starting new
work, list the workspaces and offer to remove the finished ones.

## Before you start work, check

- You're in a task's worktree, not the everyday checkout.
- Dependencies, `.env` and databases belong to this workspace.
- Anything that touches real data runs as a dry run first.
- Sub-agents and helpers have this workspace as their working folder.

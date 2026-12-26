---
name: task-keeper
version: 1.0.0
description: "Keep the work a task made: start it in a tracked folder with a METHOD.md, copy it somewhere checked before anything is deleted, and write down how to do it again."
triggers:
  - "nothing in my temp folder gets deleted before a copy is made"
  - "keep a record of how this task was done"
  - "write down how to do this again"
  - "why was this file deleted from tmp"
  - "search my old task methods"
  - "restore a task folder I deleted"
tools:
  - exec
  - read
mutating: true
proactive: always-on
pin-line: Give every task that makes files a METHOD.md, and delete nothing without a checked copy.
env:
  - GSKILLS_MEDIA_BASE_URL
  - GSKILLS_STORAGE_ACCESS_KEY_ID
  - GSKILLS_STORAGE_BUCKET
  - GSKILLS_STORAGE_CACHE
  - GSKILLS_STORAGE_ENDPOINT
  - GSKILLS_STORAGE_REGION
  - GSKILLS_STORAGE_SECRET_ACCESS_KEY
  - GSKILLS_STORAGE_SESSION_TOKEN
  - GSKILLS_STORAGE_VIRTUAL_HOST
  - TASK_KEEPER_BACKUP_DIR
  - TASK_KEEPER_HOME
  - TASK_KEEPER_IDLE_DAYS
  - TASK_KEEPER_LOCK_WAIT_SECONDS
  - TASK_KEEPER_PREFIX
  - TASK_KEEPER_QUIET_MINUTES
  - TASK_KEEPER_ROOT
  - TASK_KEEPER_STORAGE
credentials:
  - provider: s3_storage_access_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GSKILLS_STORAGE_ACCESS_KEY_ID
  - provider: s3_storage_secret_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GSKILLS_STORAGE_SECRET_ACCESS_KEY
  - provider: s3_storage_session_token
    kind: bearer
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GSKILLS_STORAGE_SESSION_TOKEN
---

# Task keeper: a copy first, then a method you can repeat

A temp folder is meant to be cleaned. What it is not meant to do is take the
only copy of a morning's work with it, or leave behind output nobody can
explain or rebuild. This skill sets one rule for every task that makes files:
the task has a folder, that folder has a `METHOD.md`, and nothing leaves the
folder until a copy of it has been read back and compared with the disk.

Apply this to your own work without being asked, in every session.

## Tracked folder and METHOD.md

Start every task that produces files with:

```sh
node skills/task-keeper/scripts/task-keeper.mjs start chart-cleanup "clean the 3 region CSVs and draw a summary chart"
```

That makes the work folder and a `METHOD.md` in it with six headings and
`FILL THIS IN` in each. Fill them in as you go, in your own words:

| Heading | What goes there |
|---|---|
| What came out | the finished files and where they went |
| Why we did it this way | the choices that mattered, and what you rejected |
| Where everything came from | inputs, links, accounts and versions. Never keys or passwords |
| How to do it again | the exact commands, in order |
| How it was checked | what you ran and what it said |
| What did not work, and what is still open | dead ends and loose ends |

`finish` refuses while any heading still says `FILL THIS IN`:

```sh
node skills/task-keeper/scripts/task-keeper.mjs finish chart-cleanup
```

A task is not done because the output exists. It is done when the method is
written and the copy has been checked.

## Nothing is deleted without a checked copy

`backup` copies what is not covered yet, then reads each copy back and
compares it, byte for byte, with the file on disk. Only a file that passes is
recorded. `prune` deletes only what that record covers, and only after a
person has turned deletion on for this machine:

```sh
node skills/task-keeper/scripts/task-keeper.mjs backup
node skills/task-keeper/scripts/task-keeper.mjs allow-delete on   # ask the user first
find ~/scratch -type f -mtime +7 -print0 | node skills/task-keeper/scripts/task-keeper.mjs prune
```

Deletion stays off until the user turns it on, and the skill never turns it on
by itself. When storage is offline, or a copy does not match, the run says so
and that file stays. Failing closed is the whole point: one refused deletion is
cheap, one lost file is not. Build caches and package folders
(`node_modules`, `__pycache__`, `.venv`, `.cache`) are the exception and may
go without a copy, because they can be built again.

Keys and logins are never copied anywhere. A file whose name or content looks
like a key, a token or a password is left on disk, and `status` lists it so the
user can move it, rotate it or delete it themselves.

## Look before you redo

Before starting a task that feels familiar, search what was done before. The
methods are kept beside the ledger, so they are still there after a work folder
is gone:

```sh
node skills/task-keeper/scripts/task-keeper.mjs find chart csv summary
```

Read the method you find. If it still holds, repeat those steps instead of
working them out again, and say which old task you followed. If it does not
hold, note in the new method what changed.

## Getting it back

```sh
node skills/task-keeper/scripts/task-keeper.mjs restore chart-cleanup
node skills/task-keeper/scripts/task-keeper.mjs restore chart-cleanup --to ~/recovered
```

`restore` reads every copy back and checks it before writing it, and refuses
rather than write a damaged file. `status` shows what is kept, how much space
it takes, which files look like keys and which tasks still have an unwritten
method. `status --check` says `ok` or names the problem, for a scheduled job.

## Where copies go, and what that buys you

By default copies go to a folder on this machine:

```sh
export TASK_KEEPER_BACKUP_DIR=~/.task-keeper/copies
```

Tell the user plainly that this protects against a wrong delete, not against
losing the machine: a folder on the same disk goes with the disk. To keep copies
off the machine, set `TASK_KEEPER_STORAGE=s3`. It then uses the uploader from
the `brain-storage` skill and the same settings it already uses, so one set of
credentials covers both:

```sh
export TASK_KEEPER_STORAGE=s3
export TASK_KEEPER_PREFIX=tasks
node skills/task-keeper/scripts/task-keeper.mjs backup
```

## What it will not do

- It does not delete anything by itself, on any schedule, until the user turns
  deletion on. `backup` only copies.
- It never copies a path that is outside `TASK_KEEPER_ROOT`, never follows a
  symbolic link, and refuses a name that would escape the folder it was given.
- It deletes nothing when storage is offline or a copy does not match.
- It does not schedule itself. To run `backup` hourly, the user adds their own
  cron entry or harness job for the `backup` line above; the skill only makes
  the command safe to repeat, because each run copies only what is not covered.
- It runs one command at a time. `start`, `backup`, `finish` and `prune` take
  an exclusive lock on `$TASK_KEEPER_HOME/ledger.lock`, and each reads the
  ledger again once it holds that lock, so a `start` that lands while a slow
  copy is still working waits instead of writing over the copy's records. A
  lock whose process is gone is cleared automatically.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `TASK_KEEPER_ROOT` | `$TMPDIR/task-keeper` | the folder tasks work in. Nothing outside it is ever deleted |
| `TASK_KEEPER_HOME` | `~/.task-keeper` | the ledger, the method copies and the staging folder |
| `TASK_KEEPER_BACKUP_DIR` | `$HOME/.task-keeper/copies` | where a folder copy goes |
| `TASK_KEEPER_STORAGE` | `folder` | `folder` or `s3` |
| `TASK_KEEPER_PREFIX` | `tasks` | top-level key prefix for bucket copies |
| `TASK_KEEPER_LOCK_WAIT_SECONDS` | `120` | how long a command waits for another `task-keeper` command to finish before it gives up |
| `TASK_KEEPER_IDLE_DAYS` | `0` | days a file must be quiet before a run copies it |
| `TASK_KEEPER_QUIET_MINUTES` | `0` | minutes a task must be quiet before a run copies it |

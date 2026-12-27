---
name: task-keeper
version: 1.0.0
description: "Keep how a task was done and the files it made. Starts a work folder with a METHOD.md (what came out, why, from what, how to do it again), copies the folder and checks every copy, clears old task files only after that, and finds the method of an earlier task so a familiar job is repeated instead of redone."
triggers:
  - "keep a record of how this task was done"
  - "write down how to do this task again"
  - "keep a written method for this task"
  - "keep notes on how you did this so we can redo it"
  - "how did we make this last time"
  - "search my old task methods"
  - "clean up old task files once there is a checked copy"
  - "check the copies before any task file is deleted"
  - "undelete a task folder"
anti_triggers:
  - "clean up my task list"
  - "what is still open on my to-do list"
  - "mark this task as done"
  - "back up my agent"
  - "restore a project from a restic archive"
  - "clean up old worktrees and branches"
tools:
  - exec
  - read
mutating: true
proactive: on-request
env:
  - TASK_KEEPER_COPIES
  - TASK_KEEPER_HOME
  - TASK_KEEPER_ROOT
---

# Task keeper

A task that makes files leaves two things behind: a written method, and a
checked copy. One script does the copying, checking and deleting. Never delete
task files with `rm` instead.

```bash
K=<this skill's folder>/scripts/task-keeper.mjs
```

`<this skill's folder>` is the full path of the folder you read this file from.
If a tool handed you only this text, it is on its "Skill folder:" line, else
`${GSKILLS_HOME:-$HOME/.gskills}/skills/task-keeper`. It needs Node.js 20.11
or newer.

## Look first

```bash
node $K find seed packet labels
```

Read the method it names. If it still fits, follow it and tell the person which
earlier task you repeated. If it doesn't, write in the new method what changed.

## Do the task

```bash
node $K start seed-labels "make labels for the seed packets"
```

This prints the work folder. Work in it, and fill in its `METHOD.md` as you go,
in plain words. Never put a key or password in it.

| Heading | What goes there |
|---|---|
| What came out | the finished files and where they went |
| Why this way | the choices that mattered and what you rejected |
| Where everything came from | inputs, links and versions |
| How to do it again | the exact steps and commands, in order |
| How it was checked | what you tested and what the result was |
| What did not work | dead ends and what is still open |

```bash
node $K finish seed-labels
```

`finish` refuses while a heading is empty. Then it copies every file and reads
each copy back, byte for byte. Tell the person which files it left out and why.
After later changes, run it again. `backup` copies all tasks without finishing
them, and is safe to repeat.

## Clean up

Deletion is off until the person turns it on. Ask them, say where the copies
are, and wait for a clear yes. A request to tidy up is not that yes.

```bash
node $K status                # which tasks are finished, how large and how old
node $K allow-delete on       # only after the person's yes; "off" turns it off
node $K prune seed-labels    # name each task
```

`prune` takes finished tasks only. It compares each file with its copy once
more, right before deleting it. Whatever differs, has no copy or is still open
in a program stays, and `prune` says why. The method stays findable.

## Get it back

```bash
node $K restore seed-labels                  # into the work folder
node $K restore seed-labels --to ~/recovered
```

A file that is already there is never written over.

## What to tell the person

- **Copies are on this computer by default.** They help against a wrong delete,
  not against losing the disk. For that, set `TASK_KEEPER_COPIES` to a folder on
  another disk before the first copy.
- **Keys and logins are never copied.** A file whose name or text looks like one
  is left out and stays where it is. So does a packed file the script can't look
  into, such as `.tar.gz`. It can't see a key in a picture or another file without plain text, so keep
  those out of the work folder.
- **Also left out:** links, Git folders, and packages and caches such as
  `node_modules`. They are never deleted either.
- **Nothing runs by itself.**

| Setting | Default |
|---|---|
| `TASK_KEEPER_ROOT`, the work folder | `~/.task-keeper/work` |
| `TASK_KEEPER_COPIES`, the copies | `~/.task-keeper/copies` |
| `TASK_KEEPER_HOME`, records and methods | `~/.task-keeper` |

For a whole agent, use `brain-backup`; for one big folder you want off this
computer, `archive-data`; for a to-do list, `task-hygiene`.

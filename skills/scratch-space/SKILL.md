---
name: scratch-space
version: 1.0.0
description: |
  Give the agent one dedicated scratch folder for downloads, build output,
  caches and other temporary files, with a size limit and age-based cleanup,
  instead of filling the system temp folder or the home folder. The folder,
  the size limit and the maximum age are the user's settings; cleanup only
  ever touches the marked scratch folder. Not for whole-machine CPU, memory,
  or disk monitoring (system-load) or git worktrees (repo-dev).
triggers:
  - "where should I put temporary files"
  - "scratch space"
  - "agent temp directory"
  - "the disk is filling up with downloads"
  - "clean up scratch files"
  - "/tmp is full"
  - "where to put scratch files"
tools:
  - exec
mutating: true
proactive: on-request
env:
  - GSKILLS_SCRATCH_DIR
  - GSKILLS_SCRATCH_MAX_GB
  - GSKILLS_SCRATCH_MAX_AGE_DAYS
---

# Scratch space: one sized folder that cleans itself

**Prerequisites:** Standalone (no GBrain required; macOS/Linux with Node.js
20.11+; Windows is unsupported). Exit codes: every subcommand exits `2` on bad
flags, invalid `GSKILLS_SCRATCH_*` values, or safety refusals; `usage` exits
`0` under cap / `1` over cap.

An agent makes a lot of temporary files: downloaded PDFs and audio,
transcoded video, screenshots, unzipped archives, API response dumps, browser
profiles. Dropped into the system temp folder, they can fill a small
partition; on some hosts `/tmp` is a size-capped memory disk, and a full one
can stop the machine from booting cleanly. Dropped anywhere else, nobody
cleans them up.

So: one scratch folder, a size limit and an age limit, and a cleanup that
only touches that folder. Cleanup never crosses into another disk mounted
inside it; don't bind-mount real data into the scratch folder, because a
mount on the same disk can't be told apart from an ordinary folder.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `GSKILLS_SCRATCH_DIR` | `~/.cache/gskills-scratch` | the scratch folder; pick one on a disk with room |
| `GSKILLS_SCRATCH_MAX_GB` | 20 | warn above this size, and the target for `clean --fit` |
| `GSKILLS_SCRATCH_MAX_AGE_DAYS` | 3 | files not changed for this long are removed by `clean` |

Ask the user once where scratch should live if the default disk is small.

## Use it

Resolve the helper from this skill's installed directory, and always fail closed
if `path` exits non-zero (never let an empty `$D` turn into `/episode.mp3`):

```bash
S="<this-skill-dir>/scripts/scratch-space.mjs"
D=$(node "$S" path podcast-transcode) && [ -n "$D" ] || exit 1
curl -fsSL -o "$D/episode.mp3" "$URL"
node "$S" usage                         # exit 0 under cap, exit 1 when over GSKILLS_SCRATCH_MAX_GB
node "$S" clean --dry-run               # preview age-based deletions (add --days 7 to override max age)
node "$S" clean --fit --dry-run         # preview the larger deletion set when trimming to the size cap
node "$S" clean                         # delete files older than the age limit, then empty old folders
node "$S" clean --fit                   # also delete oldest files first until under the size limit (a target, not a hard quota)
```

Make one folder per task, so a task's files are easy to find and to delete
by hand when it is done.

## What goes where

| Files | Where |
|---|---|
| Downloads, media, archives, build output, anything over about 1 MB | scratch |
| Browser profiles, files holding passwords, tokens or cookies | not scratch: keep them where the tool that owns them puts them |
| PID files, sockets, tiny lock files | the system temp folder, where tools expect them |
| Anything needed for more than a few days | not scratch: the project folder, the user's notes (GBrain), or their storage |

In code, take the path from the script once instead of hard-coding `/tmp`:

```bash
DIR=$(node "<this-skill-dir>/scripts/scratch-space.mjs" path invoices) && [ -n "$DIR" ] || exit 1
OUT="$DIR/march.pdf"
```

## Cleanup safety

- `clean` works only on a folder that contains the `.gskills-scratch`
  marker, which `path` writes the first time. Pointed at an unmarked folder,
  it refuses: a typo in the setting can't delete someone's documents.
- `path` marks only a new or empty folder. For a folder that already holds
  files, show the user the path and file summary and get their explicit
  confirmation before passing `--adopt`, because adopting makes every old file
  there eligible for deletion.
- It refuses `/`, the home folder, any folder that contains the home folder,
  a top-level folder and a scratch folder that is a symlink, checking the
  real path behind any symlinked parent too.
- The scratch folder and its task folders are created readable by you only.
- It never follows symlinks inside scratch: a link is removed as a link,
  and what it points to is left alone.
- It removes files by modification time (`mtime`), then folders that became
  empty or are themselves old. A folder made a minute ago stays, even if empty.
  When unpacking archives that preserve old timestamps (`tar`, `unzip`,
  `cp -p`, `rsync -a`), pass `tar -m` / `unzip -DD` or `touch` extracted
  files so an active task is not immediately treated as expired by `clean`.

## Keeping it clean

Run `clean` at the start of any big download or build (note `--fit` can remove
recent files from active tasks if scratch is over cap, so prefer age-only
`clean` while jobs are running). Schedule it daily as a plain script job in
your OS scheduler (`crontab`/`systemd`) or via `cronify` if installed. Run `usage` when the disk looks full; it also says when
the system temp folder is more than three quarters full. For whole-machine
numbers before a heavy job, see `system-load`.

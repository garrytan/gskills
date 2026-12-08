---
name: archive-data
version: 1.0.0
description: |
  Free disk space without losing anything: move a folder or file off this
  machine into the user's own restic repository (S3-compatible bucket, B2,
  SFTP, or external disk), prove it with a full test restore entry by entry,
  record where it went, and delete the local copy only in a separate step
  after proof passes and the user says yes. Dry run by default. Not for
  finding or restoring archived files (use restore-data), sharing notes as a
  zip (use brain-export), ingesting local archives into notes (use
  file-archive-ingestion), or archiving web pages (use web-archive).
triggers:
  - "archive this folder off the machine"
  - "free disk space by archiving"
  - "move this to cold storage"
  - "back up and then delete this folder"
  - "archive old projects to my bucket"
tools:
  - exec
  - read
mutating: true
proactive: on-request
env:
  - GSKILLS_HOME
  - GSKILLS_ARCHIVE_MANIFEST
  - GSKILLS_ARCHIVE_PROTECT
  - GSKILLS_ARCHIVE_STAGE_DIR
  - RESTIC_REPOSITORY
  - RESTIC_REPOSITORY_FILE
  - RESTIC_PASSWORD_FILE
  - RESTIC_PASSWORD
  - RESTIC_PASSWORD_COMMAND
  - RESTIC_CACHE_DIR
  - AWS_SHARED_CREDENTIALS_FILE
  - GOOGLE_APPLICATION_CREDENTIALS
credentials:
  - provider: restic
    kind: api_key
    scopes:
      - backup:rw
    mutating: true
    offline_capable: false
    via: direct
    env_fallback:
      - RESTIC_PASSWORD_FILE
      - RESTIC_PASSWORD
      - RESTIC_PASSWORD_COMMAND
  - provider: aws_s3_access_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback:
      - AWS_SHARED_CREDENTIALS_FILE
      - AWS_ACCESS_KEY_ID
  - provider: aws_s3_secret_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback:
      - AWS_SHARED_CREDENTIALS_FILE
      - AWS_SECRET_ACCESS_KEY
  - provider: gcs
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GOOGLE_APPLICATION_CREDENTIALS
  - provider: backblaze_b2_id
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: B2_ACCOUNT_ID
  - provider: backblaze_b2_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: B2_ACCOUNT_KEY
---

# Archive data

Every archived item ends up in one restic repository you can verify and recover from, and is only deleted locally after a full test restore matched it entry for entry. To search or restore archived items later, use `restore-data`.

## What it needs

- Node.js 20.11+, [restic](https://restic.net) (`restic version`), and `git` (for dirty/unpushed repo checks), plus a repository the user owns.
- **GBrain note:** `scripts/archive.mjs` itself uses only Node, `restic`, and `git` (no GBrain dependency). Note that repository metadata currently classifies this skill as `brain_mode: required` due to the optional GBrain recording note at the end.
- restic configuration in the environment (never printed by the script): `RESTIC_REPOSITORY` (or `RESTIC_REPOSITORY_FILE`) and `RESTIC_PASSWORD_FILE` (or `RESTIC_PASSWORD` / `RESTIC_PASSWORD_COMMAND`), plus cloud credentials if using a bucket (`~/.aws`, `AWS_SHARED_CREDENTIALS_FILE`, or `GOOGLE_APPLICATION_CREDENTIALS`). **If no repository exists yet, stop**: show the destination class, remind the user to keep the repository password off this machine, and get separate explicit approval before running `restic init`.
- **Staging disk space:** Both `--run` and `--remove` run a full test restore into `--stage-dir` / `GSKILLS_ARCHIVE_STAGE_DIR` (default `$GSKILLS_HOME/archive`), then delete the staging copy. The dry run reports `stage_dir` and `stage_free_bytes`, and `verify()` refuses before restoring if free space is smaller than the archive size. Point `--stage-dir` or `GSKILLS_ARCHIVE_STAGE_DIR` to a larger volume without moving `GSKILLS_HOME` so `manifest.jsonl` and `listings/` stay put.
- **Optional overrides:** `GSKILLS_ARCHIVE_MANIFEST` (default `$GSKILLS_HOME/archive/manifest.jsonl`) and `GSKILLS_ARCHIVE_PROTECT` (colon-separated extra protected folders; `--protect <folder>` also persists protection on the record).

## Steps

```bash
A="<this skill's folder>/scripts/archive.mjs"
# 1. Dry run (read-only plan; reports bytes, stage_free_bytes, git status, repo kind)
node "$A" --path <folder or file> --id <short-id> --title "<plain title>" \
  --alias "<words the user will use to ask for it>" --reason "<why>" [--stage-dir <vol>]
# 2. Archive and verify (repeat exact step 1 flags plus --run after user approves plan)
node "$A" --path <folder or file> --id <short-id> --title "<plain title>" \
  --alias "<words the user will use to ask for it>" --reason "<why>" [--stage-dir <vol>] --run
# 3. Delete local copy (only after verified --run AND a separate explicit yes)
node "$A" --remove <short-id> [--stage-dir <vol>]
# Inspect local archive manifest (use restore-data to search/restore archived items)
node "$A" --list
```

1. **Dry run and upload approval (always first).** The script resolves symlinks and refuses protected, system, home, harness, and credential folders (`~/.ssh`, `~/.gnupg`, `~/.config`, `~/.claude`, `~/.codex`, `~/.agents`, `~/.gbrain`, `~/.gskills`, `~/.aws`, `$GSKILLS_HOME`, manifest dir, `--protect` / `GSKILLS_ARCHIVE_PROTECT`) and anything overlapping restic lifelines (`RESTIC_PASSWORD_FILE`, `RESTIC_REPOSITORY_FILE`, local repo, `RESTIC_CACHE_DIR`, `RESTIC_PASSWORD_COMMAND` binary, cloud credentials). Pass the user's brain repo via `--protect` if outside `~/.gbrain`. Show the plan (`path`, `files`, logical `bytes`, `stage_dir`/`stage_free_bytes`, non-secret `repository` kind + `repo_fingerprint`, any dirty/unpushed git repos, and note that full test-restore verification downloads the archive once during `--run` and again during `--remove`, which may incur cloud egress fees) and **wait for explicit yes** before `--run`.
2. **Archive and verify (`--run`).** Writes an entry-by-entry JSONL listing (type, symlink target, size, sha256, mode), backs up item + listing as one snapshot (`gskills-archive`, `id=<id>`), re-hashes source, checks free staging space, runs `restic check`, restores the full snapshot into the staging folder, compares every entry, and removes the staging folder. `--run` never deletes local data: backup failures write no manifest row; verification failures write `verified: false` (`unverified: true` in `--list`) so rerunning the same `--id` replaces it (a verified `--id` cannot be reused).
3. **Delete local copy (`--remove <id>`, separate explicit yes).** Ask again naming the resolved path and logical size (step 1 approval covers upload only). `--remove` re-checks verified status, protection/lifeline guards, `restic snapshots`, clean enclosing/nested git repos (no dirty, unpushed, detached, or bare repos), staging free space, a fresh `restic check` + full test restore, and source immutability, then atomically renames aside, re-verifies, and removes only the renamed copy. **Git blocker note:** creating a `git bundle` is only an extra backup and does **not** clear `archive.mjs`'s unpushed/dirty repo refusal — either commit and push the work (or remove an unneeded nested `.git` only if the user explicitly wants that), or leave the source folder in place. `bytes_freed` reports logical archived bytes (sparse/hard-linked files may release less physical space).

For large folders, run step 2 in the background and pass `--limit-upload <KiB/s>` if requested.

## Rules

- Never print, log, or record a key, password, or repository address. Never run two archives concurrently against the same repository.
- Manifest and listings are owner-only (`0600` files, `0700` folders).
- **Optional brain record (when GBrain is linked):** Offer to save a short brain page recording the archived item (title, aliases, repository kind, size, date). Saving to the brain can cost money: GBrain's fact extraction is on by default when a chat-model key is configured (`gbrain config set facts.extraction_enabled false` disables it for the whole brain). Before the first save in a session, tell the user that and ask once; after a yes, save without asking again (if nobody is there to answer, don't save and report what you would have saved).

## Report

```
Archived: <id> "<title>" from <path> (<files> files, <logical size>)
Snapshot: <snapshot id> in <repository kind> (<repo_fingerprint>); verified by a full test restore of every entry
Local copy: kept | removed (logical size <size>)
Bring it back: restore-data, "<alias>"
```

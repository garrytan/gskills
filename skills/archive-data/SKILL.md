---
name: archive-data
version: 1.0.0
description: |
  Free disk space without losing anything: move a folder or file off this
  machine into the user's own restic repository (an S3-compatible bucket,
  a B2 bucket, an SFTP server or an external disk), prove it with a full
  test restore that checks every file, folder and link against a listing
  taken at backup time, record where it went, and delete the local copy
  only in a separate step after the proof passed and the user says yes.
  Dry run by default.
triggers:
  - "archive this folder off the machine"
  - "free disk space by archiving"
  - "move this to cold storage"
  - "back up and then delete this folder"
  - "archive old projects to my bucket"
  - "what have I archived"
anti_triggers:
  - "restore * agent from backup"
  - "restore * agent from * backup"
  - "agent from * * backup"
  - "from * recovery kit"
  - "restore * assistant from backup"
  - "restore * bot from backup"
  - "my agent back from"
tools:
  - exec
  - read
mutating: true
proactive: on-request
env:
  - GSKILLS_HOME
  - GSKILLS_ARCHIVE_MANIFEST
  - GSKILLS_ARCHIVE_PROTECT
  - RESTIC_REPOSITORY
  - RESTIC_REPOSITORY_FILE
  - RESTIC_PASSWORD_FILE
  - RESTIC_PASSWORD
  - RESTIC_PASSWORD_COMMAND
  - RESTIC_CACHE_DIR
  - AWS_SHARED_CREDENTIALS_FILE
  - GOOGLE_APPLICATION_CREDENTIALS
  - GSKILLS_ARCHIVE_STAGE_DIR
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

Every archived item ends up in one place you can find again, with a
checksum for every file, and is only deleted locally after a full test
restore matched it entry for entry. Bring it back with the `restore-data`
skill.

## What it needs

- [restic](https://restic.net) on the machine (`restic version`), and a
  repository the user owns. The script reads restic's settings from the
  environment and never prints them: `RESTIC_REPOSITORY` (or
  `RESTIC_REPOSITORY_FILE`) and `RESTIC_PASSWORD_FILE` (or
  `RESTIC_PASSWORD` / `RESTIC_PASSWORD_COMMAND`). restic itself also
  reads the storage service's keys (for S3 or B2, `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY`, or `B2_ACCOUNT_ID` and `B2_ACCOUNT_KEY`).
- If the user has no repository yet, help them make one with
  `restic init`, and tell them plainly to keep the password somewhere safe
  off this machine: without it nothing can be restored.
- Free space for one more copy of the item while it is verified (steps 2
  and 3).
- Optional: `GSKILLS_ARCHIVE_PROTECT`, a colon-separated list of extra
  folders that must never be archived (a live database, a brain repo). Or
  pass `--protect <folder>`; the list given at archive time is saved in the
  record and checked again at removal, together with any `--protect` given
  then.

## Steps

```bash
A=<this skill's folder>/scripts/archive.mjs
node $A --path <folder or file> --id <short-id> --title "<plain title>" \
  --alias "<words the user will use to ask for it>" --reason "<why>"     # 1. dry run
node $A ... --run                                                         # 2. archive and verify
node $A --remove <short-id>                                               # 3. only after the user says yes
node $A --list                                                            # what is archived
```

1. **Dry run first, always.** It refuses the root, the home folder itself,
   system folders, `~/.ssh`, `~/.config`, the harness and brain folders, the
   gskills folder and the manifest's folder, anything on the protect list,
   and anything that contains one of them, comparing real paths with
   symlinks resolved. It also refuses a folder that holds
   `RESTIC_PASSWORD_FILE`, `RESTIC_REPOSITORY_FILE`, a local repository,
   `RESTIC_CACHE_DIR`, the program `RESTIC_PASSWORD_COMMAND` runs, `~/.aws`
   (or `AWS_SHARED_CREDENTIALS_FILE`) or `GOOGLE_APPLICATION_CREDENTIALS`:
   deleting it would lose the way into the archive. If the password command
   reads a file of its own, check that it isn't inside the folder either. It
   reports the file count, the size, the repository kind (s3, b2, sftp,
   local, rest or other; never its address) and any git repository inside
   that would block removal. Show the user the plan.
2. **Archive and verify.** `--run` writes a listing of every entry (type,
   link target for symlinks, size and sha256 for files, permission bits for
   files and folders including the top one, one JSON record per line), backs the item and the listing up as one restic snapshot tagged
   `gskills-archive` and `id=<id>`, and hashes the source again. If
   anything changed during the backup it stops. Then it runs `restic
   check`, restores the whole snapshot into a fresh staging folder under
   `$GSKILLS_HOME/archive/` (`~/.gskills` unless `GSKILLS_HOME` is set), and
   compares every restored entry with the listing.
   This full test restore downloads the whole archive once and needs that
   much free space for a moment; the staging folder is deleted afterwards.
   The record goes into `$GSKILLS_HOME/archive/manifest.jsonl`. `--run` never
   deletes anything, and any failure leaves the local copy untouched and an
   unverified record, which `--list` marks `"unverified": true`; run it
   again with the same `--id` to replace it. An id with a verified record
   can't be reused.
3. **Delete only on a yes, as its own step.** Ask the user, naming the
   folder and its size. `--remove <id>` deletes it only if the record is
   verified, the path is still not protected (by the saved and current
   lists) and still holds none of restic's files above, `restic snapshots`
   still lists the recorded snapshot for that path, every git repository
   inside is checked clean (no uncommitted or unpushed work, no detached
   HEAD, no bare repository, and no git error), a fresh `restic check` and
   full test restore of the snapshot still match the listing, and nothing in
   the folder changed since (every file is hashed again, then the folder is
   listed again and every path, type, size, modification time and
   permission must be the same). It then renames the folder aside, checks the
   listing once more and deletes only that renamed copy, so a file written to
   the original path at the last moment lands in a new folder that is kept.
   So `--remove` downloads the archive once more to prove it before deleting,
   and needs that much free space for a moment. Push git work or make a `git bundle` first.

For a big folder, run step 2 in the background and check back. Pass
`--limit-upload <KiB/s>` with `--run` to cap the upload speed (the script
hands it to `restic backup`) if the user asks.

## Rules

- Never print, log or record a key, password or repository address. The
  script reports only the repository kind and a short error class (such as
  `network`, `wrong password`, `repository locked`), never restic's own
  messages.
- The manifest and listings are readable only by the user (files 0600,
  folders 0700).
- Don't run two archives at once against the same repository.
- Offer to save a short brain page for each archived item (title, aliases,
  where it is, size, date), so the user can find it by asking. Saving to the
  brain can cost money. GBrain's fact extraction is on by default: when GBrain
  has a key for a chat model (Anthropic, OpenAI or a provider you set up),
  each page you write or change can start a paid model call that reads the new
  text. `gbrain config set facts.extraction_enabled false` turns it off for
  the whole brain. Say so when you ask.

## Report

```
Archived: <id> "<title>" from <path> (<files> files, <size>)
Snapshot: <snapshot id> in <repository kind>; verified by a full test restore of every entry
Local copy: kept | removed (freed <size>)
Bring it back: restore-data, "<alias>"
```

## Hardening notes

- **Added flags and env:** `--stage-dir <path>` (or `GSKILLS_ARCHIVE_STAGE_DIR`) selects the verification restore staging folder; staging must never overlap the source path, the target repository, or any protected path.
- **Refusal and safety guards:** `scripts/archive.mjs` rejects symlinks or realpath escapes into protected system or credential folders, checks free disk space before full test restore, verifies every entry (mode bits, symlinks, checksums, and manifest JSONL append) before reporting proof, and never deletes the source without a separate explicit user confirmation after proof succeeds.
- **Recovery:** If a test restore fails partway, leave the local source untouched, remove only the temporary staging folder, and report the failing entry and restic exit code.

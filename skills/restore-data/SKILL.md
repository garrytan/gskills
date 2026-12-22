---
name: restore-data
version: 1.0.0
description: |
  Restore a folder or file from the user's restic backup repository back
  onto this machine: recover an old project that was archived to free
  space, found by its id or by plain words ("the old shed project"). Checks
  free space, downloads it into a staging folder, verifies every file,
  folder and link against the checksums recorded when it was archived, and
  only then puts it in place, where it was or in a folder the user names.
  Never writes over anything. Dry run by default.
triggers:
  - "bring back the archived folder"
  - "restore something I archived"
  - "unarchive that project"
  - "where did my archived files go"
  - "get the old project back from the archive"
  - "restore my files from the backup"
  - "restore a folder from my restic backup"
  - "get my photos back from backup"
tools:
  - exec
  - read
mutating: true
proactive: on-request
env:
  - GSKILLS_HOME
  - GSKILLS_ARCHIVE_MANIFEST
  - RESTIC_REPOSITORY
  - RESTIC_REPOSITORY_FILE
  - RESTIC_PASSWORD_FILE
  - RESTIC_PASSWORD
  - RESTIC_PASSWORD_COMMAND
credentials:
  - provider: restic
    kind: api_key
    scopes:
      - backup:read
    mutating: false
    offline_capable: false
    via: direct
    env_fallback:
      - RESTIC_PASSWORD_FILE
      - RESTIC_PASSWORD
      - RESTIC_PASSWORD_COMMAND
  - provider: aws_s3_access_key
    kind: api_key
    scopes:
      - storage:read
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback:
      - AWS_SHARED_CREDENTIALS_FILE
      - AWS_ACCESS_KEY_ID
  - provider: aws_s3_secret_key
    kind: api_key
    scopes:
      - storage:read
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback:
      - AWS_SHARED_CREDENTIALS_FILE
      - AWS_SECRET_ACCESS_KEY
  - provider: gcs
    kind: api_key
    scopes:
      - storage:read
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GOOGLE_APPLICATION_CREDENTIALS
  - provider: backblaze_b2_id
    kind: api_key
    scopes:
      - storage:read
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: B2_ACCOUNT_ID
  - provider: backblaze_b2_key
    kind: api_key
    scopes:
      - storage:read
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: B2_ACCOUNT_KEY
---

# Restore data

Works on items archive-data recorded. It needs the same restic settings in
the environment (`RESTIC_REPOSITORY` or `RESTIC_REPOSITORY_FILE`,
`RESTIC_PASSWORD_FILE`, and the storage keys); restic reads them, the
script only passes them on.

```bash
R=<this skill's folder>/scripts/restore.mjs
node $R the old shed project                   # dry run: what matched, size, target, space
node $R --id <id> --run                        # back to where it was
node $R --id <id> --to <empty folder> --run    # somewhere else
node $R --list                                 # everything archived
```

## How it decides

- Words are matched against each item's id, title, aliases and original
  path. Only an item that matches every word counts as found.
- **Not found** (exit 2): nothing matches well enough. It lists the closest
  ids, if any. Say so plainly and offer those; never guess.
- **Several match** (exit 3): ask which one, then rerun with `--id`.
- **Only some words match** (exit 3): it lists the candidate ids and stops.
  Confirm the item with the user, then rerun with `--id`.
- **Already there**: if anything exists at the target, even a broken
  symlink, it stops. Restore into another folder with `--to`, or let the
  user move the existing copy first.
- **Not enough space**: it needs the item's size plus 5% and 1 GiB spare. A
  record with no numeric size is refused, since the space can't be checked.

## What it does

1. Restores the item and its listing from the snapshot into a hidden
   staging folder next to the target.
2. Checks the listing against the tree digest recorded at archive time,
   then every restored entry against the listing: type, symlink target,
   permission bits of files and folders, and size and sha256 of every file. A record without a tree digest is
   never called verified.
3. On any mismatch it stops, moves nothing and leaves the staged copy for
   inspection, saying where it is.
4. Claims the target without ever replacing anything: it fills a hidden
   folder beside the target (readable only by the user while it fills),
   gives it the permission bits it was archived with, claims the target by
   creating an empty folder there, and renames the hidden folder onto that
   claim in one step, or hard-links the single file. Both fail if something
   got there first. So a restore stopped part way never leaves a partial
   folder at the target, and a retry works. A restore that stops with an
   error after the claim removes it; one killed in that instant can leave an
   empty folder at the target, which a retry reports: delete it and retry. Then it adds the restore to the
   record. If something appeared at the target
   during the restore, it stops and leaves the checked copy in the staging
   folder. If a move fails part way, it moves everything back into staging,
   removes the hidden folder and says the staged copy is complete.

Report the item, where it went and how many files were checked, and nothing
from inside the files.

## Hardening notes

- **Added flags:** `scripts/restore.mjs` supports `--allow-unverified` (explicit opt-in only when checksum metadata is absent) and `--help`.
- **Safe staging and verification:** Dry-runs by default, verifies free disk space, stages downloads into a dedicated folder, checks every restored entry against archive checksums, rejects path and symlink escapes, and refuses overwriting any existing destination file.

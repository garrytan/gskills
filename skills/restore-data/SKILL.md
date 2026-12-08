---
name: restore-data
version: 1.0.0
description: |
  Restore a folder or file from the user's restic backup repository back
  onto this machine: recover an old project that archive-data archived to free
  space, found by its id or by plain words ("garden shed prototype"). Checks
  free space, downloads into a staging folder, verifies every file, folder and
  link against the archive checksums, and publishes without overwriting
  anything. Dry run by default. Only handles items archive-data recorded in its
  restic manifest; not for archiving new folders (use archive-data), brain
  storage recovery (use brain-storage), offline web copies (use web-archive),
  or ingesting archives into notes (use file-archive-ingestion).
triggers:
  - "bring back the archived folder"
  - "restore a folder I archived to free space"
  - "unarchive that backed-up project"
  - "get the old project back from restic archive"
  - "find where my archived folder went"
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

Restores folders and files that `archive-data` recorded in the user's restic manifest (`~/.gskills/archive/manifest.jsonl` or `GSKILLS_ARCHIVE_MANIFEST`).

## What it needs

- Node.js 20.11+ (`statfsSync`), `restic` on `PATH` (`restic version`), and a POSIX filesystem (macOS or standard Unix-like hosts; mode-bit verification and hard-link claims require POSIX semantics and will not match on exFAT/FAT32 or native Windows paths).
- An existing archive manifest created by `archive-data` (`~/.gskills/archive/manifest.jsonl` or `GSKILLS_ARCHIVE_MANIFEST`) and restic credentials (`RESTIC_REPOSITORY` or `RESTIC_REPOSITORY_FILE`, plus `RESTIC_PASSWORD_FILE`, `RESTIC_PASSWORD`, or `RESTIC_PASSWORD_COMMAND`). Never print or log passwords or repository secrets.
- Works without GBrain; do not run `gbrain` commands during restore.

## Workflow (dry run first, never overwrite)

1. **Inspect or plan (dry run, reads manifest only):**

```bash
# List every archived item in the manifest (shows verified and verifiable flags)
node <this skill's folder>/scripts/restore.mjs --list

# Plan by plain words or exact --id (dry run — restores nothing)
node <this skill's folder>/scripts/restore.mjs "garden shed prototype"
node <this skill's folder>/scripts/restore.mjs --id shed-prototype [--to <parent-dir>]
```

   - `--to <parent-dir>` is the **parent directory** into which `<basename>` is restored (for example `--to ~/scratch` restores `shed` to `~/scratch/shed`). Passing a file or dangling symlink to `--to` fails closed.
   - Check `verifiable`, `restic_configured`, and `warnings` in the dry-run JSON before asking the user to run live. Records without `verified: true` (whether `false` or omitted) refuse restore unless the user explicitly approves `--allow-unverified`. Records missing `tree_sha256` or `listing` cannot be verified and are stopped by the CLI before downloading.
   - If the original path already exists (`status: "exists"`), ask the user for a new parent folder via `--to` — never delete or overwrite an existing target.

2. **Ask the user once, then run live:** show the item `id`, `title`, `snapshot`, `target`, size (`bytes`), `required_bytes` vs `available_bytes`, and note that downloading from a remote/object-store restic repository can incur egress fees. Wait for explicit approval, then run with `--run`:

```bash
node <this skill's folder>/scripts/restore.mjs --id shed-prototype [--to <parent-dir>] --run
```

### Exit codes

- **Exit `0`:** dry-run `status: "ready"`, `--list` succeeded, `--help`, or `--run` verified and published (`ok: true`; if `status: "restored-unrecorded"`, files were published safely but writing the manifest receipt failed — do not re-run restore).
- **Exit `1`:** failure (`exists`, `no-space`, invalid snapshot ID, unverified record without `--allow-unverified`, missing `tree_sha256`/`listing`, malformed manifest JSONL, restic error, checksum mismatch, or publication error). Any staged copy left for inspection is reported in `staged`.
- **Exit `2`:** invalid CLI flags/arguments (including empty `--to ""` or `--id ""`) or `not-found` (lists closest `candidates` if any; if `manifest_missing: true`, report the exact `manifest` path).
- **Exit `3`:** `ambiguous` or `partial` — show `candidates` and ask which `--id` to restore.
- **Exit `4`:** `elsewhere` (manifest record has no restic snapshot, so this script cannot restore it).

## Verification & safe publication

1. Validates manifest JSONL, `SAFE_ID` on `item.id`, strict alphanumeric snapshot ID format (no leading `-`, blocking restic flag injection), and strict containment inside the hidden staging directory beside the target.
2. Verifies the listing SHA-256 against `tree_sha256`, then checks every file, directory, symlink target, permission mode, size, and file SHA-256 against the listing (handling read-only directories safely without losing mode bits).
3. On any mismatch or I/O error, moves nothing and keeps the staged copy for inspection.
4. Publishes without overwriting: single files claim the target with a hard link; directories populate a hidden sibling directory, restore archived mode and root mtime, claim the target path via `mkdir`, and swap into place with `rename` (rolling moved entries back to staging if publication fails).
5. Appends a `0600` receipt line to the manifest.

Report the item ID, destination path, file count verified, and any error or staged path — never print contents from inside restored files.

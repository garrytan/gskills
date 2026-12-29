---
name: brain-backup
version: 1.0.0
description: "Back up an entire self-hosted AI agent brain into encrypted off-host storage, build its recovery kit, and rehearse a cold restore."
triggers:
  - "back up my agent and everything it knows"
  - "back up my agent, the entire agent brain"
  - "schedule an encrypted backup of my agent brain"
  - "set up a backup of my agent"
  - "check that my agent brain backup is ready"
  - "prove the agent brain backup actually restores on a fresh host"
  - "build an off-host recovery kit for the agent brain"
  - "cold-restore disaster recovery drill for my agent"
anti_triggers:
  - "back to my agent"
  - "export markdown notes from the brain to a zip folder"
  - "archive one old project folder to free disk space"
  - "unarchive a single previously archived project directory"
  - "search past Claude Code or Codex session transcripts"
  - "migrate or sync brain note storage backend settings"
composes:
  - skill: archive-data
    mode: required
    role: "encrypted restic upload, test-restore verification, and manifest"
  - skill: restore-data
    mode: optional
    role: "verified cold restore by exact id"
tools:
  - exec
  - read
mutating: true
proactive: on-request
credentials:
  - provider: restic
    kind: api_key
    scopes: [backup:rw]
    mutating: true
    offline_capable: false
    via: direct
    env_fallback: [RESTIC_PASSWORD_FILE, RESTIC_PASSWORD, RESTIC_PASSWORD_COMMAND]
  - provider: aws_s3_access_key
    kind: api_key
    scopes: [storage:rw]
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: [AWS_SHARED_CREDENTIALS_FILE, AWS_ACCESS_KEY_ID]
  - provider: aws_s3_secret_key
    kind: api_key
    scopes: [storage:rw]
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: [AWS_SHARED_CREDENTIALS_FILE, AWS_SECRET_ACCESS_KEY]
  - provider: gcs
    kind: api_key
    scopes: [storage:rw]
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GOOGLE_APPLICATION_CREDENTIALS
  - provider: backblaze_b2_id
    kind: api_key
    scopes: [storage:rw]
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: B2_ACCOUNT_ID
  - provider: backblaze_b2_key
    kind: api_key
    scopes: [storage:rw]
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: B2_ACCOUNT_KEY
---

# Agent brain backup and cold-restore verification

Back up a self-hosted agent brain (Git repos plus diffs and untracked drafts, SQLite/PostgreSQL memory DBs, attachments, version pins, schedules, queues, and delivery dedup ledgers) into encrypted `restic` via `archive-data`. When the owner asks, prove it survives on a fresh host via `restore-data` with the original offline.

Keep host paths, bucket URLs, schedules, and runbooks private in your operator config.

Already lost the machine? Use `brain-restore`; it runs sections 4 and 5 without making a backup.

## Hard invariants

- **Never test on an existing backup:** restore one only when the owner asks for that. A request to set one up doesn't count.
- **Never mutate live state to hold queues:** apply the hold transform strictly inside private `0700` staging.
- **Never pass `--remove` to `archive-data`:** brain snapshots are additive.
- **Never substitute `latest`:** record and restore by exact normalized `id` and hex `snapshot` from `archive.mjs` JSON stdout.
- **Never overwrite occupied targets:** restore into an empty parent dir (`restore.mjs` returns `status: "exists"`).
- **Hard stop before live cutover:** never start agents, re-enable schedules, send queued messages, or rebind production tokens during backup or verification.

## 1. Freeze into private `0700` staging

Stage outside protected paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.gskills`, `/`, `$HOME`): `STAGE="$(mktemp -d /var/tmp/brain-stage-XXXXXX)" && chmod 0700 "$STAGE"`.

1. **Git:** `git bundle create "$STAGE/workspace.bundle" --all`, `git diff --binary --cached > "$STAGE/workspace.staged.patch"` (HEAD -> index), `git diff --binary > "$STAGE/workspace.unstaged.patch"` (index -> worktree, including partially-staged files), untracked non-secret files via `git ls-files --others --exclude-standard -z` (also covering `git rm --cached` files), HEAD SHA via `git rev-parse HEAD > "$STAGE/workspace.head"`, and token-free remotes.
2. **SQLite (WAL-safe `DELETE` mode):** prefer `sqlite3 "$LIVE_DB" "VACUUM INTO '$STAGE/memory.db';"` (header `(1, 1)`, zero sidecars). If using online backup (`.backup` / `src.backup(dst)`), it preserves WAL header `(2, 2)` (fails `?mode=ro` in read-only dirs and creates sidecars), so immediately run `PRAGMA journal_mode=DELETE;` on the staged destination connection before closing and verify `PRAGMA integrity_check;` returns `ok`.
3. **PostgreSQL:** `pg_dump --format=custom --file="$STAGE/brain.dump"` and verify via `pg_restore --list`.
4. **Attachments & manifest:** copy blobs to `"$STAGE/attachments/"`, write `bundle-manifest.json` (paths, SHA-256s, version pins); exclude live secrets.
5. **Staging-only hold transform:** set staged queue config to `status: "held"` and `schedules_enabled: false`, preserving `sent_ids`.

## 2. Archive via `archive-data`

Use lowercase `--id` `[a-z0-9-]` (<= 60 chars). Reserve ~3x staged size peak disk and pass `--stage-dir` / `GSKILLS_ARCHIVE_STAGE_DIR` and `--limit-upload` for large brains:

```bash
node <archive-data>/scripts/archive.mjs --id brain-snap-YYYYMMDD --path "$STAGE" \
  --title "Agent brain snapshot" --reason "cold-restore backup" --stage-dir /var/tmp/archive-stage --run
```

Require JSON `ok === true` and `verified === true`; copy top-level `id`, hex `snapshot`, and `tree_sha256`.

## 3. Off-host recovery kit and staging cleanup

`archive.mjs` omits `RESTIC_REPOSITORY` from `~/.gskills/archive/manifest.jsonl`. Store off-host: non-secret `RESTIC_REPOSITORY` locator, `id` / hex `snapshot` / `tree_sha256`, `manifest.jsonl`, and private operator runbook; keep the `restic` password in a separate secret vault. Delete `"$STAGE"` ONLY after `verified: true` and off-host kit persistence succeed.

## 4. Cold-restore verification (original offline)

Do this on real data only when the owner asks. On a fresh home with the original offline, place `manifest.jsonl` under `$GSKILLS_HOME/archive/manifest.jsonl` (exact hex `snapshot`, never `latest`), set `RESTIC_REPOSITORY` and `RESTIC_PASSWORD_FILE`, and restore into an empty parent dir:

```bash
node <restore-data>/scripts/restore.mjs --id <exact-id> --to <empty-parent-dir> --run
```

Require JSON `ok === true` and `status !== "restored-unrecorded"`. Before reading `restored_to`:
1. **Symlink scan:** walk `restored_to` via `lstat` and reject any symlink resolving outside canonical root.
2. **Safe Git:** init bare scratch repo, verify/clone with `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=file git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.sshCommand=/bin/false -c core.symlinks=false` (never `--recurse-submodules`) at the recorded HEAD SHA in `workspace.head`, apply non-empty `workspace.staged.patch` with `git apply --index`, apply non-empty `workspace.unstaged.patch` with `git apply`, and restore untracked files.
3. **Safe SQLite:** open `file:<db>?mode=ro` in a `0o500` dir (zero sidecars), run `PRAGMA trusted_schema = OFF;` then `PRAGMA integrity_check;`, verify owner recall, guest privacy denial, `sent_ids`, attachment SHA-256s, and `held` queues.

## 5. Hard stop before cutover

Cutover requires explicit operator approval: (1) fence/power off old host, (2) reconcile intervening events, (3) rebind live credentials, (4) re-enable schedules and queues.

## Check the setup safely

Test your setup by default, using only made-up data or a check that restores nothing:

- **Drill:** run the one below. It uses its own temporary data and repository.
- **Scripts and commands you write:** use made-up files, with `HOME`, `GSKILLS_HOME`, `RESTIC_REPOSITORY`, and `RESTIC_PASSWORD_FILE` set to temporary paths. Restore only the id that test made. Never pass an id or snapshot already in the owner's repository or manifest, not even to see why a check failed.
- **Owner's repository:** use `restic snapshots`, `restic check`, or `archive.mjs --list`.

`archive.mjs --run` already test-restores the snapshot it just made.

## Executable cold-restore drill

Run `python3 skills/brain-backup/scripts/drill.py`. It checks the synthetic chain offline, not host-specific capture scripts.

## Where it stops

- `brain-export`: Markdown notes. `archive-data` / `restore-data`: ordinary folders.

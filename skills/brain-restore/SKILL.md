---
name: brain-restore
version: 1.0.0
description: "Restore an entire AI agent, assistant, or bot after the machine it ran on died, was wiped, or was lost. Rebuilds the agent on a new machine with no original files, verifies it, and stops before going live."
triggers:
  - "restore my agent"
  - "restore my agent from backup"
  - "restore my agent's brain on a new machine"
  - "get my agent back"
  - "bring the assistant or bot back on a new machine"
  - "recover my agent on a clean machine from its recovery kit"
  - "my computer was stolen with my agent on it"
  - "my VPS was deleted and my agent with it"
  - "my laptop died with my agent on it"
  - "the server running my agent was wiped"
  - "the drive with my agent on it failed"
  - "my agent's host is dead, rebuild the agent from its encrypted backup"
anti_triggers:
  - "rehearse losing my agent's"
  - "archived * folder"
  - "restore my * folder"
  - "* folder from my archive"
  - "charger should I buy"
  - "make a backup I can restore"
  - "so I can restore it"
  - "so I can restore * agent later"
  - "so I can restore * agent from it"
  - "so I can restore * agent's brain later"
composes:
  - skill: restore-data
    mode: optional
    role: "verified restore by exact id into an empty folder"
tools:
  - exec
  - read
mutating: true
proactive: on-request
credentials:
  - provider: restic
    kind: api_key
    scopes: [backup:read]
    mutating: false
    offline_capable: false
    via: direct
    env_fallback: [RESTIC_PASSWORD_FILE, RESTIC_PASSWORD, RESTIC_PASSWORD_COMMAND]
---

# Restore an agent after losing its machine

Start here when the machine an agent ran on is gone and its owner wants the agent back. An empty home folder is the normal starting point: a missing workspace, memory database, or `~/.gskills` is expected, so don't stop or switch skills because of it.

To set up a backup, check that one is ready, or rehearse a recovery, use `brain-backup`. It has no steps for scheduling one.

This skill has no restore engine of its own. `brain-backup` owns the cold-restore procedure, and `restore-data` owns the script that runs it. Before running anything, open `<this-skill-dir>/../brain-backup/SKILL.md` and read sections 4 and 5. Skip its sections 1 to 3: they make a backup, and there is nothing here to back up. If either skill's folder is missing, install the `self-host` set.

## 1. Collect the recovery kit

Ask only for what is missing, and say where it was probably kept:

| Piece | Where it was kept |
|---|---|
| `RESTIC_REPOSITORY` locator | off-host recovery kit |
| `manifest.jsonl`, with the exact `id`, hex `snapshot`, and `tree_sha256` | off-host recovery kit |
| `restic` password | separate secret vault |
| Storage credentials, if the repository is in a bucket | the owner's cloud account |

Have the owner save the password to a file with mode `0600` and set `RESTIC_PASSWORD_FILE`. Never ask for it in chat. If the kit lists several snapshots, show their ids and let the owner choose.

If a piece can't be found, say what that means and stop:

- **No password:** the backup can't be decrypted, and there is no way around that.
- **No locator:** ask which provider or disk holds the repository. Don't guess.
- **No manifest:** the data may be intact, but `restore-data` can't prove it. Don't write a manifest by hand or pass `--allow-unverified`.

## 2. Check the new machine

Install `restic`, Node.js, Git, and Python 3, then run the drill. In the commands below, `skills/` means the folder that holds this skill's own folder; write out its full path unless you are already beside it.

```bash
python3 skills/brain-backup/scripts/drill.py
```

Require `"ok": true`. The drill makes and deletes its own synthetic data in a temporary folder and ignores your `RESTIC_*` settings, so it never opens the real repository.

## 3. Restore and verify

Follow `brain-backup` section 4 in order. Put the kit's `manifest.jsonl` where section 4 says; if this machine already has one there, leave it alone and point `GSKILLS_ARCHIVE_MANIFEST` at the kit's copy. Preview, then run:

```bash
R=skills/restore-data/scripts/restore.mjs
node "$R" --id <exact-id> --to <empty-parent-dir>          # preview, changes nothing
node "$R" --id <exact-id> --to <empty-parent-dir> --run
```

Always pass `--to`, because the recorded path belongs to the lost machine. Then finish every check in section 4: symlinks, Git at the commit in `workspace.head`, SQLite integrity, attachment hashes, and held queues.

If anything fails (a missing blob, a digest mismatch, a corrupt database, a queue that isn't `held`), stop. Leave the files where they are and report the exact error. Trying another snapshot is the owner's decision.

## 4. Hand over, still offline

Report which snapshot was restored, where it is, the result of each check, and what the backup left out, such as live secrets. Say plainly that the agent is recovered but not running. Going live is `brain-backup` section 5, and only the owner can approve it.

## What a restore never does

- Start a backup, or run `archive.mjs` or `restic backup`, `init`, `forget`, or `prune` on the owner's repository.
- Load live tokens, turn schedules back on, release queued messages, or start the agent.

## Where it stops

- `restore-data`: bring back an ordinary archived folder, project, or file.

# Automatic Sync & OS Scheduling (`gskills sync`)

`gskills sync` keeps an installed gskills home up to date with minimal risk. It makes no LLM calls and never starts an agent.

## How the two-stage sync works

1. **Stage 1 (deterministic, zero LLM calls):**
   - Resolves the active origin using strict 5-level precedence: `--origin` -> `GSKILLS_ORIGIN` -> `sync/state.json` `config.origin` -> `install-receipt.json` (for release/branch installs) -> `https://github.com/garrytan/gskills.git`.
   - Probes the tracking channel (`stable` by default, or `main` when opted in) with a single `git ls-remote`.
   - Enforces forward-only git ancestry (never downgrades clean checkouts ahead of `stable` unless `--allow-downgrade` is passed), respects pinned installs (`check-only` on scheduled runs), and enforces a client-side 24h dwell soak on scheduled `stable` updates.
   - Fetches and verifies releases byte-for-byte via `manifest/<tag>`, re-executes the verified child installer when the runtime changes, and publishes `~/.gskills/app` via an atomic symlink generation swap (`~/.gskills/app -> app-generations/<digest>`) while preserving Hermes hook allowlist mtimes.
   - Auto-merges non-overlapping edits to user-customized skills via `merge-core.mjs` + deterministic Layer-1 safety checks, and stages pre-materialized conflict workdirs (`base/`, `yours/`, `theirs/`, `merged/`) under `~/.gskills/sync/work/<sync_id>/` when overlapping edits clash (exit `4`).
   - Auto-heals drifted OpenClaw host roots when safe (never rebinding an unrelated live OpenClaw setup) and discovers local unindexed, flat `.md`, symlinked, or non-single-line-YAML skills.

2. **Stage 2 (you or your agent resolve clashes):**
   - `gskills sync --context [--page N] [--max-skills N] [--json]`: strictly read-only, secret-redacted, nonce-delimited (`<= 16 KB`) context packet for any agent or human to inspect queued clashes and repair items.
   - A clash waits until you ask for it. The live skill keeps your edit, and the session-start notice names the command to run.
   - `gskills sync submit <sync_id> --skill <name> --dir <merged_dir>` checks a merged folder and stages it under `~/.gskills/sync/staged/<sync_id>/` with SHA-256 metadata (`.meta.json`). `gskills sync apply <sync_id>` then installs it.

Earlier versions could start Claude or another agent in the background to propose these merges. That was removed, along with `gskills sync --dispatch`, `gskills sync retry`, the `staged-dispatch` and `auto-dispatch` modes, and their settings. An installation set to one of those modes switches to `deterministic` on its next sync.

## Common commands

```bash
# Check for updates without changing anything on disk (exit 10 when an update is available)
gskills sync --check

# Run deterministic Stage-1 sync now (manual runs bypass scheduled soak)
gskills sync

# Inspect current sync status, active generation, effective harness loads, and queued items.
# Says "unfinished", and exits 1, when the last install stopped partway
gskills sync status

# Inspect or change the active origin (without mutating install-receipt.json)
gskills origin show
gskills origin set https://github.com/garrytan/gskills.git
gskills origin reset

# Inspect queued clashes (read-only, secret-redacted, <= 16 KB)
gskills sync --context

# Stage a merged folder, then install it
gskills sync submit <sync_id> --skill <name> --dir <merged_dir>
gskills sync apply <sync_id> --skill <name>

# Acknowledge host-shadowed skills
gskills sync ack-shadow <skill>

# Re-verify installed skills, compose closure, plugins, and OpenClaw resolver index
gskills sync --verify
```

## Automatic OS scheduling

`install.mjs` automatically registers a per-home recurring OS schedule (default every `6h`) via a mode-`0700` launcher at `~/.gskills/bin/gskills-sync`, unless disabled via `--no-schedule`, `--no-auto-update`, `GSKILLS_AUTO_UPDATE=off`, `GSKILLS_UPDATE_CHECK=off`, or `CI=true`.

- **macOS:** `launchd` LaunchAgent (`~/Library/LaunchAgents/ai.gskills.sync.<tag>.plist`), falling back to account-locked `crontab` if `launchctl` fails (for example, over headless SSH).
- **Linux:** `systemd --user` timer when user systemd is active and linger is enabled; otherwise account-locked marker-scoped `crontab` (`# gskills-sync:<tag>`) so timers survive SSH logout.
- **Containers / scheduler-less hosts:** honestly records `session-fallback` (non-blocking session-start notices only) and never claims an OS trigger was installed.

```bash
# Check schedule state and the matching cron-doctor jobs.json entry
gskills sync schedule status

# Install or change cadence (1h, 2h, 4h, 6h, 12h, or 24h)
gskills sync schedule install --every 6h

# Print manual launchd/systemd/cron snippets without making any changes
gskills sync schedule --backend print

# Remove the recurring schedule
gskills sync schedule off
```

Scheduled runs log paired `start` / `finish` JSONL events to `${GSKILLS_RUN_LOG_DIR:-~/.local/state/gskills/run-logs}/gskills-sync-<tag>/runs.jsonl` for `cron-doctor`.

## When updates are paused

Automatic updates leave an install as it is in these cases:

| Why | What ends it |
| --- | --- |
| You installed or synced with `--expect-commit` or `--expect-manifest`, or went back to an older release. That pins the install. | `gskills sync config --channel stable`. A plain `gskills sync` that installs a newer release ends it too. |
| You set `gskills sync config --mode check-only`. | `gskills sync config --mode deterministic` |
| `~/.gskills/sync/disabled` exists. | Delete that file. |
| `GSKILLS_AUTO_UPDATE=off` or `GSKILLS_UPDATE_CHECK=off` is set. | Unset it. |

The installer, `gskills doctor`, `gskills sync`, `gskills sync --check` and `gskills sync status` say so, with the command that ends it (`updates_paused` in `--json`). When a scheduled check then finds a newer release, the next session start says it once too, in the tools where gskills has a session-start hook.

On OpenClaw, the agent also tells you in chat, at most once a day, why updates are paused and which command ends it. Only you hear it: in the gateway's web chat, or in a direct message from an account that is listed in OpenClaw's `commands.ownerAllowFrom` or that GBrain knows as the owner. Group chats and other people's messages never get it. When the last scheduled check found nothing newer, a pin or check-only stays quiet. Without GBrain the `gskills-skill-resolver` plugin says it; beside GBrain's plugin, a second small one, `gskills-update-notice`, does. An OpenClaw install made with `--openclaw-workspace` or `--no-resolver-only` has no plugin, so its chat says nothing.

OpenClaw keeps all direct messages in one session unless you set `session.dmScope`. If you let other people message your agent that way, they share your chat history, and this line is part of it.

What a stopped update leaves behind, and the hold that `gskills rollback` set in `v1.1.0` and older, end with the next install.

## Local skill discovery & OpenClaw `--local-only`

```bash
# Read-only scan for flat .md files, symlinks, multiline YAML descriptions, or unindexed local skills
gskills sync discover

# Adopt a discovered candidate locally (Layer-1 safety gated, real depth-1 <slug>/SKILL.md, never pushed)
gskills sync adopt-discovered <skill>
gskills sync adopt-discovered --all

# Configure extra local roots to watch
gskills sync config --discovery-roots /path/to/local-skills

# On OpenClaw, adopt a local folder or flat .md directly as local-only (never restarts the gateway)
gskills mine add /path/to/my-skill.md --local-only
```

## Session-start notices

When `pending_queue` has unresolved clashes, or there are failed syncs, stale schedules, or a newer release that a pin or check-only mode holds back, `hooks/gskills-hook.mjs` emits a single deduplicated `<gskills_sync>` notice on Claude Code, Codex, and Hermes (tracked in `private/session-notified.json` and cleared automatically once resolved).

## Release train & safety controls

- `.github/workflows/release-train.yml` runs only when a maintainer starts it by hand, and publishes only with `dry_run` off. It waits up to an hour for `main`'s own checks and stops if one fails, or if another merge cancels them. Every release, also one that only changes skills, then waits for approval in the `release-train-runtime` GitHub Environment before it creates the manifest-verified `vX.Y.Z` tag and `manifest/vX.Y.Z` blob (the next patch, or its `release_version` input) or moves `refs/tags/stable`.
- Kill switches: create `~/.gskills/sync/disabled` to pause all scheduled background runs immediately (interactive shells also honor `GSKILLS_AUTO_UPDATE=off` and `GSKILLS_UPDATE_CHECK=off`, or run `gskills sync schedule off` to remove the OS trigger).
- OpenClaw index freeze: `gskills sync config --openclaw-index skip`, `--no-openclaw-index`, or creating `~/.gskills/sync/freeze-openclaw-index`.

## If an update is interrupted

Run `gskills sync` again, or the same install command. It starts over, installs the newest release (or the one you name) and keeps your edits and opt-outs. Running it twice is safe.

If you changed skills or settings while the update ran or after it stopped, gskills leaves them alone, or first copies them to a new folder in `~/.gskills/kept-edits/` and prints where. It never deletes those copies.

A program can have a file open while gskills replaces it, and save into it later. So what an update replaces stays in `~/.gskills/replaced/` for a week, and the last few versions of gskills' own program folder in `~/.gskills/app-generations/`. Every install and every `gskills sync` looks there, also when nothing new is out. If a copy changed, it goes to `~/.gskills/kept-edits/`, and gskills prints where.

The same goes for `gskills skills off` and `gskills skills on`. If one of them stops part way, run it again. `gskills doctor` says when one didn't finish.

## Error codes & exit codes

- Exit `0`: clean / up to date / skipped due to lock or soak
- Exit `2`: usage or conflicting flags
- Exit `4`: agent-resolvable merge or repair items queued. Only skills gskills installed count: your own skills never enter the queue (`gskills mine lint <skill>` and `gskills mine status` check those), and neither does an optional skill you didn't install
- Exit `6`: human-only item (`safety_blocked`, `dirty_checkout`, `runtime_held`)
- Exit `7`: stale apply (live skill or staged metadata changed concurrently)
- Exit `8`: offline / unreachable origin
- Exit `10`: update available (`--check` / `--dry-run`)

See [ERRORS.md](../lib/install/ERRORS.md) for every `GSKILLS_SYNC_*` and `GSKILLS_ORIGIN_*` code.

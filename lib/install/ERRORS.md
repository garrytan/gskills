# gskills installer errors

Every installer and `gskills` failure prints the same fields on stderr and exits non-zero:

- **What failed**, with the values that matter (never a key or token).
- **Fix**: a command that is safe to run.
- **Recovery**: what to do about anything the failure left behind.
- **Changes made**: `none`, `partial`, `complete` or `unknown`, and how many times the same command is safe to retry unchanged.
- **Context**: the GBrain version, the harnesses found and their versions, the config path and the underlying cause.
- **Trace**: for failures the installer cannot name, a file under `~/.gskills/traces/` with the stack.

Add `--json` to get the same fields as one JSON line: `{"error": {"code", "message", "fix", "recovery", "side_effects", "retries_safe", "context", "trace", "docs"}}`. Errors from following someone's skills also carry `"outcome"`, one of the outcomes in the table below.

## Exit codes for following and sharing

Following other people's skills, and later sharing your own, use one set of exit codes, so a script can tell what happened without reading the message. Each code is one outcome of the command:

| Exit | Outcome | What it means |
| --- | --- | --- |
| 0 | success | Everything you asked for was done. |
| 2 | usage | The command or an option was wrong; nothing was done. |
| 4 | partial | Some of it was done and some was refused; the JSON lists the refused part. |
| 5 | refused | gskills declined, before changing anything: the source, its size or a missing sign-in. The fix says what to change. |
| 6 | waiting | It needs a person's yes in a terminal; nothing was done. |
| 7 | stale | What you approved is no longer what gskills would apply; nothing was done. |
| 8 | offline or unknown | gskills couldn't reach the source, or couldn't tell what happened. |

`gskills reconcile status` is read-only and uses `0` when the scan is complete and install-coherent, `2` on usage errors (`GSKILLS_USAGE`), `4` when the scan is partial or the install is incoherent, `7` when the install changes mid-scan (`GSKILLS_RECONCILE_STALE`), and `1` when gskills is not installed or hits an unexpected read-only error (`GSKILLS_RECONCILE_UNEXPECTED`).

`gskills lesson vet` runs offline (zero network calls) and uses `0` when a lesson is vetted and staged (or checked with `--dry-run`), `2` on usage or schema/boundary validation errors (`GSKILLS_USAGE`, `GSKILLS_LESSON_SCHEMA_INVALID`), `5` on fail-closed privacy, missing `--repo`/denylist, or Layer-1 safety refusals (`GSKILLS_LESSON_PRIVACY_BLOCKED`, `GSKILLS_LESSON_DENYLIST_MISSING`, `GSKILLS_LESSON_SAFETY_BLOCKED`), and `1` on staging write or unexpected failures (`GSKILLS_LESSON_BUNDLE_WRITE_FAILED`, `GSKILLS_LESSON_UNEXPECTED`).

`gskills propose` runs offline (zero network calls) and uses `0` when a proposal is prepared (`url_prepared` or `paste_prepared`) or listed (`--list`), `2` on usage errors or ambiguous copies (`GSKILLS_USAGE`, `GSKILLS_PROPOSE_AMBIGUOUS_COPY`), `5` on deterministic refusals (privacy/safety blocks, unverified base, kept-local/locked-upstream/diverged/no-changes/too-large, or `--security` redirect), `6` when security-report confirmation is required (`GSKILLS_PROPOSE_SECURITY_CONFIRM`), `7` on mid-scan install changes (`GSKILLS_RECONCILE_STALE`), and `1` on staging write or unexpected failures (`GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED`, `GSKILLS_PROPOSE_UNEXPECTED`).

`gskills mine lint` is read-only and uses `0` when clean or warnings-only (duplicate paragraphs or token budget warnings), `1` when any lint error is found (broken local links, path or symlink escapes, symlink/FIFO refusals, or `load-check` safety refusals), and `2` on usage errors (`GSKILLS_USAGE`).

`gskills follow fetch` and `gskills follow review` use the same codes: fetch exits 0 when every source was checked, 4 when some couldn't be, and the code of the failure when none could; review exits 0 after your yes, 5 after a no and 6 when it needs a terminal. None of these failures touches the install journal, so their fixes never point at `install.mjs --resume` or `--rollback`; a follow that stops part way has a journal of its own (see gskills_follow_incomplete). [Following other people's skills](../../docs/following.md) explains following.

## Exit codes for skill scripts

Skill CLI scripts built on [lib/skill-cli.mjs](../skill-cli.mjs) use one uniform exit-code contract, separate from runtime errors and findings, and emit structured error JSON strictly on `stderr` (with zero success payload on `stdout`):

| Exit | Outcome | What it means |
| --- | --- | --- |
| 0 | clean | Command succeeded and all requested checks passed. |
| 1 | runtime | Runtime, I/O, network, subprocess timeout/overflow, or unexpected internal error (writes a scrubbed trace under `~/.gskills/traces/`). |
| 2 | usage | CLI usage error, input/spec schema validation error, or destination-exists no-clobber refusal (`GSKILLS_<PREFIX>_DEST_EXISTS` without `--force`). |
| 3 | warnings | Completed with advisory warnings (findings below `--fail-on`, stale baseline `rules_version`, or downgraded unverified check). |
| 4 | unavailable | Requested capability unavailable (missing or too-old host binary, unverified required tie-out, or insufficient source coverage). |
| 5 | findings | Security or audit findings met or exceeded the active `--fail-on` threshold. |

Surface-specific carve-outs kept for backward compatibility: installer commands use exit `3` for partial/conflict states such as `GSKILLS_GUARD_PARTIAL` (`lib/install/errors.mjs`), `gskills follow` uses exit `4` for partial and `5` for refused (table above), and `browser-use/scripts/run-task.mjs` uses exit `4` when `--yes` confirmation is required.

Every install writes a journal to `~/.gskills/install-journal.json` before it changes anything. `install.mjs --resume` finishes an install that stopped, and `install.mjs --rollback` (or `gskills rollback`) restores every file the install changed.

| Code | Exit | Changes made | Safe retries |
| --- | --- | --- | --- |
| GSKILLS_BUN_MISSING | 1 | none | 3 |
| GSKILLS_GBRAIN_MISSING | 1 | none | 3 |
| GSKILLS_GBRAIN_TOO_OLD | 1 | none | 3 |
| GSKILLS_CLAUDE_TOO_OLD | 1 | none | 3 |
| GSKILLS_GBRAIN_RUNTIME_ERROR | 1 | none | 3 |
| GSKILLS_HARNESS_NOT_FOUND | 1 | none | 3 |
| GSKILLS_OPENCLAW_NOT_FOUND | 1 | none | 3 |
| GSKILLS_OPENCLAW_SKILLS_LIST_FAILED | 1 | none | 3 |
| GSKILLS_GBRAIN_HOME_MISMATCH | 1 | none | 0 |
| GSKILLS_OPENCLAW_NO_PIN_AGENT | 1 | none | 0 |
| GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED | 1 | partial | 2 |
| GSKILLS_OPENCLAW_INDEX_PENDING | 1 | partial | 2 |
| GSKILLS_PLUGIN_INSTALL_FAILED | 1 | partial | 2 |
| GSKILLS_PLUGIN_CONFLICT | 1 | none | 0 |
| GSKILLS_RESOLVER_SETUP_FAILED | 1 | partial | 2 |
| GSKILLS_PINS_FAILED | 1 | partial | 2 |
| GSKILLS_HOOKS_FAILED | 1 | partial | 2 |
| GSKILLS_SETTINGS_CORRUPT | 1 | none | 0 |
| GSKILLS_LEVEL_INVALID | 2 | none | 0 |
| GSKILLS_PARTIAL_INSTALL | 1 | partial | 1 |
| GSKILLS_UPGRADE_CONFLICT | 3 | none | 0 |
| GSKILLS_PLUGIN_EDIT_CONFLICT | 3 | none | 0 |
| GSKILLS_NOT_INSTALLED | 1 | none | 0 |
| GSKILLS_ROLLBACK_BLOCKED | 1 | none | 0 |
| GSKILLS_ROLLBACK_BUSY | 1 | none | 3 |
| GSKILLS_RESOLVER_CONFIG_INVALID | 2 | none | 0 |
| GSKILLS_USAGE | 2 | none | 0 |
| GSKILLS_GUARD_BUSY | 1 | none | 3 |
| GSKILLS_GUARD_PARTIAL | 3 | partial | 0 |
| GSKILLS_GUARD_CODEX_REFUSED | 1 | partial | 0 |
| GSKILLS_GUARD_CODEX_UNAVAILABLE | 1 | none | 1 |
| GSKILLS_GUARD_CONFIG_UNREADABLE | 1 | none | 0 |
| GSKILLS_GUARD_ORPHAN | 1 | none | 0 |
| GSKILLS_RELEASE_MANIFEST_MISMATCH | 1 | none | 0 |
| GSKILLS_RELEASE_NOT_FOUND | 1 | none | 0 |
| GSKILLS_RELEASE_FETCH_FAILED | 1 | none | 3 |
| GSKILLS_RELEASE_DIGEST_MISMATCH | 1 | none | 0 |
| GSKILLS_RELEASE_NO_MANIFEST | 1 | none | 0 |
| GSKILLS_RELEASE_INCOMPATIBLE | 1 | none | 0 |
| GSKILLS_RELEASE_NOT_A_CHECKOUT | 1 | none | 0 |
| GSKILLS_RELEASE_LINKED_FILE | 1 | none | 0 |
| GSKILLS_DOCTOR_NO_RECEIPT | 3 | none | 0 |
| GSKILLS_DOCTOR_RECEIPT_UNREADABLE | 3 | none | 0 |
| GSKILLS_DOCTOR_MANIFEST_UNREADABLE | 3 | none | 0 |
| GSKILLS_DOCTOR_WRONG_RELEASE | 3 | none | 0 |
| GSKILLS_DOCTOR_MISMATCH | 1 | none | 0 |
| GSKILLS_DOCTOR_CLAUDE_PLUGIN | 1 | none | 0 |
| GSKILLS_DOCTOR_GUARD | 1 | none | 0 |
| GSKILLS_MINE_NO_GIT | 1 | none | 0 |
| GSKILLS_MINE_BUSY | 1 | none | 3 |
| GSKILLS_MINE_DETACHED | 1 | none | 0 |
| GSKILLS_MINE_MERGE_IN_PROGRESS | 1 | none | 0 |
| GSKILLS_MINE_DIRTY | 1 | none | 0 |
| GSKILLS_MINE_FLAGGED | 1 | none | 0 |
| GSKILLS_MINE_ADMISSION | 1 | none | 0 |
| GSKILLS_MINE_COMMIT_FAILED | 1 | none | 1 |
| GSKILLS_MINE_COPIES_DIFFER | 1 | none | 0 |
| GSKILLS_MINE_SLOW | 1 | partial | 3 |
| GSKILLS_MINE_MERGE_CONFLICT | 3 | none | 0 |
| GSKILLS_MINE_BASE_UNKNOWN | 1 | none | 0 |
| GSKILLS_MINE_SAFETY_BLOCKED | 5 | none | 0 |
| GSKILLS_MINE_SAFETY_AUDIT_FAILED | 8 | none | 1 |
| GSKILLS_MINE_NEEDS_PERSON | 6 | none | 0 |
| GSKILLS_MINE_REVIEW_STALE | 7 | none | 0 |
| GSKILLS_MINE_TRACK_COLLISION | 2 | none | 0 |
| GSKILLS_MINE_WAITING | 4 | none | 0 |
| GSKILLS_MINE_OPENCLAW_UNSUPPORTED | 2 | none | 0 |
| GSKILLS_MINE_HOST_ROOTS_STALE | 1 | none | 1 |
| GSKILLS_MINE_HOST_ROOTS_UNREADABLE | 1 | none | 0 |
| GSKILLS_MINE_HOST_NO_ROOTS | 4 | none | 1 |
| GSKILLS_MINE_HOST_UNREADABLE | 1 | none | 1 |
| GSKILLS_MINE_HOST_CHANGING | 1 | none | 3 |
| GSKILLS_MINE_HOST_LINKED | 1 | none | 0 |
| GSKILLS_MINE_HOST_OWN_GIT | 1 | none | 0 |
| GSKILLS_MINE_HOST_TOO_LARGE | 1 | none | 0 |
| GSKILLS_MINE_HOST_WRONG_USER | 1 | none | 0 |
| GSKILLS_MINE_HOST_PARTIAL | 1 | partial | 3 |
| GSKILLS_MINE_HOST_NOTHING_SAVED | 4 | none | 3 |
| GSKILLS_MINE_HOST_ROLLED_BACK | 1 | none | 0 |
| GSKILLS_MINE_HOST_LIVE_CHANGED | 1 | none | 0 |
| GSKILLS_MINE_HOST_PUTBACK_FAILED | 1 | partial | 0 |
| GSKILLS_FOLLOW_SOURCE_INVALID | 5 | none | 0 |
| GSKILLS_FOLLOW_FETCH_FAILED | 8 | none | 2 |
| GSKILLS_FOLLOW_NO_SKILLS | 5 | none | 0 |
| GSKILLS_FOLLOW_TOO_BIG | 5 | none | 0 |
| GSKILLS_FOLLOW_GH_MISSING | 5 | none | 0 |
| GSKILLS_FOLLOW_GH_SIGNED_OUT | 5 | none | 0 |
| GSKILLS_FOLLOW_AUTH_SCOPE | 5 | none | 0 |
| GSKILLS_FOLLOW_REFUSED | 5 | none | 0 |
| GSKILLS_CHECK_REFUSED | 5 | none | 0 |
| GSKILLS_CHECK_NO_SKILLS | 5 | none | 0 |
| GSKILLS_CHECK_INCOMPLETE | 8 | none | 1 |
| GSKILLS_NEEDS_PERSON | 6 | none | 0 |
| GSKILLS_FOLLOW_DIGEST_STALE | 7 | none | 0 |
| GSKILLS_FOLLOW_NAME_TAKEN | 5 | none | 0 |
| GSKILLS_FOLLOW_DIRS_FULL | 5 | none | 0 |
| GSKILLS_FOLLOW_DRIFT | 5 | none | 0 |
| GSKILLS_FOLLOW_PATH_ESCAPE | 5 | none | 0 |
| GSKILLS_FOLLOW_PATH_TAKEN | 5 | none | 0 |
| GSKILLS_FOLLOW_INCOMPLETE | 8 | partial | 0 |
| GSKILLS_FOLLOW_NOW_REFUSED | 5 | complete | 0 |
| GSKILLS_HERMES_CONFIG_REFUSED | 1 | none | 0 |
| GSKILLS_HERMES_CONFIG_UNSUPPORTED | 1 | none | 0 |
| GSKILLS_HERMES_CONFIG_MANAGED | 1 | none | 0 |
| GSKILLS_HERMES_CONFIG_CONFLICT | 1 | none | 3 |
| GSKILLS_HERMES_LOCK_BUSY | 1 | none | 3 |
| GSKILLS_HERMES_ALLOWLIST_REFUSED | 1 | none | 0 |
| GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT | 1 | partial | 0 |
| GSKILLS_DOCTOR_HERMES | 1 | none | 0 |
| GSKILLS_MUSE_SETTINGS_UNSUPPORTED | 1 | none | 0 |
| GSKILLS_DOCTOR_CLAUDE_GBRAIN_CONFLICT | 1 | none | 0 |
| GSKILLS_DOCTOR_RESOLVER_HEALTH | 1 | none | 0 |
| GSKILLS_GROK_BOT_DIR_MISSING | 1 | none | 3 |
| GSKILLS_GROK_BOT_PATH_UNSAFE | 1 | none | 0 |
| GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE | 1 | none | 0 |
| GSKILLS_GROK_BOT_RENDER_FAILED | 1 | partial | 0 |
| GSKILLS_DOCTOR_GROK_BOT | 1 | none | 0 |
| GSKILLS_GEMINI_HOOKS_DISABLED | 1 | none | 0 |
| GSKILLS_FOLLOW_SAFETY_BLOCKED | 5 | none | 0 |
| GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED | 8 | none | 1 |
| GSKILLS_COMPOSE_NOT_FOUND | 1 | none | 0 |
| GSKILLS_METADATA_UNREADABLE | 1 | none | 0 |
| GSKILLS_RESOLVER_INSPECT_FAILED | 1 | none | 1 |
| GSKILLS_INDEX_INCOMPATIBLE | 1 | none | 0 |
| GSKILLS_INDEX_CORRUPT | 1 | none | 0 |
| GSKILLS_ORIGIN_STALE | 1 | none | 0 |
| GSKILLS_SYNC_LOCK_BUSY | 1 | none | 3 |
| GSKILLS_SYNC_DIRTY_CHECKOUT | 6 | none | 0 |
| GSKILLS_SYNC_RUNTIME_SWAP_FAILED | 1 | partial | 1 |
| GSKILLS_SYNC_REEXEC_FAILED | 1 | unknown | 0 |
| GSKILLS_SYNC_DISPATCH_FAILED | 1 | none | 1 |
| GSKILLS_SYNC_DISPATCH_APPROVAL_STALL | 1 | none | 0 |
| GSKILLS_SYNC_VERIFY_FAILED | 1 | partial | 1 |
| GSKILLS_SYNC_SCHEDULE_FAILED | 1 | none | 2 |
| GSKILLS_SYNC_SCHEDULE_REMOVE_FAILED | 1 | none | 2 |
| GSKILLS_SYNC_OFFLINE | 8 | none | 2 |
| GSKILLS_SYNC_APPLY_STALE | 7 | none | 0 |
| GSKILLS_SYNC_FAILING | 1 | none | 1 |
| GSKILLS_SYNC_NO_ADAPTER | 1 | none | 0 |
| GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED | 6 | none | 0 |
| GSKILLS_MIGRATE_STALE | 7 | none | 0 |
| GSKILLS_MIGRATE_FAILED | 1 | none | 1 |
| GSKILLS_REMOTE_AUTH_FAILED | 1 | none | 0 |
| GSKILLS_REMOTE_UNREACHABLE | 1 | none | 3 |
| GSKILLS_REMOTE_UNSUPPORTED | 1 | none | 0 |
| GSKILLS_REMOTE_NOT_CONFIGURED | 1 | none | 0 |
| GSKILLS_REMOTE_LAUNCHER_BROKEN | 1 | none | 0 |
| GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY | 1 | none | 0 |
| GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED | 1 | partial | 1 |
| GSKILLS_OPENCLAW_PLUGIN_DENIED | 1 | none | 0 |
| GSKILLS_RECONCILE_STALE | 7 | none | 1 |
| GSKILLS_RECONCILE_UNEXPECTED | 1 | none | 0 |
| GSKILLS_PROPOSE_BASE_UNVERIFIED | 5 | none | 0 |
| GSKILLS_PROPOSE_KEPT_LOCAL | 5 | none | 0 |
| GSKILLS_PROPOSE_LOCKED_UPSTREAM | 5 | none | 0 |
| GSKILLS_PROPOSE_NOT_UPSTREAM | 5 | none | 0 |
| GSKILLS_PROPOSE_NO_CHANGES | 5 | none | 0 |
| GSKILLS_PROPOSE_DIVERGED | 5 | none | 0 |
| GSKILLS_PROPOSE_INVALID_COPY | 5 | none | 0 |
| GSKILLS_PROPOSE_TOO_LARGE | 5 | none | 0 |
| GSKILLS_PROPOSE_PRIVACY_BLOCKED | 5 | none | 0 |
| GSKILLS_PROPOSE_SAFETY_BLOCKED | 5 | none | 0 |
| GSKILLS_PROPOSE_SECURITY_REDIRECT | 5 | none | 0 |
| GSKILLS_PROPOSE_SECURITY_CONFIRM | 6 | none | 0 |
| GSKILLS_PROPOSE_AMBIGUOUS_COPY | 2 | none | 0 |
| GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED | 1 | none | 0 |
| GSKILLS_PROPOSE_UNEXPECTED | 1 | unknown | 0 |
| GSKILLS_LESSON_PRIVACY_BLOCKED | 5 | none | 0 |
| GSKILLS_LESSON_DENYLIST_MISSING | 5 | none | 0 |
| GSKILLS_LESSON_SCHEMA_INVALID | 2 | none | 0 |
| GSKILLS_LESSON_SAFETY_BLOCKED | 5 | none | 0 |
| GSKILLS_LESSON_BUNDLE_WRITE_FAILED | 1 | none | 0 |
| GSKILLS_LESSON_AMBIGUOUS_REV | 2 | none | 0 |
| GSKILLS_REVOCATION_STORE_INVALID | 7 | none | 0 |
| GSKILLS_SCOPE_BINDINGS_INVALID | 5 | none | 0 |
| GSKILLS_LESSON_SCOPE_UNBOUND | 5 | none | 0 |
| GSKILLS_LESSON_UNAVAILABLE | 7 | none | 0 |
| GSKILLS_LESSON_UNEXPECTED | 1 | unknown | 0 |
| GSKILLS_UNEXPECTED | 1 | unknown | 0 |

## gskills_bun_missing

Bun is not installed, or the copy that was found does not start. gskills and GBrain both run on Bun, and `install.mjs` looks for it on PATH and in `~/.bun/bin` before it changes anything. Fix: `curl -fsSL https://bun.sh/install | bash`, open a new terminal, and run the installer again. If an earlier install stopped part way with `GSKILLS_HOOKS_FAILED` because Bun was missing, `--resume` cannot finish it. Update your gskills checkout, run `node install.mjs --rollback`, install Bun, and run the installer again.

## gskills_gbrain_missing

Standalone installs do not need GBrain. Linking, using an older release without a standalone catalog, and cleaning up a linked install require a configured GBrain on PATH. Install it with `bun install -g github:garrytan/gbrain#stable` if missing. To create a new brain, run `gbrain init --pglite --no-embedding`, then `gskills link-brain`. If an existing brain moved, set `GBRAIN_HOME` to its new parent folder and run `gskills link-brain`. On OpenClaw, put the gateway’s own `gbrain` command on PATH; gskills never installs or initializes one for the gateway.


## gskills_gbrain_too_old

The installed GBrain is older than `requires.gbrain.version` in `gskills.json`. Upgrade with `bun install -g github:garrytan/gbrain#stable`.

## gskills_claude_too_old

gskills installs its Claude Code plugin with `claude plugin install --marketplace`, which Claude Code has had since 2.1.292. The installer checks the version before it changes anything, and so does `gskills follow`, which loads each source as a plugin. Fix: run `claude update`, then run the same command again. To leave Claude Code as it is, install for your other harnesses with `--skip-harness claude-code`, or use `--resolver-only`, which needs no plugin. With `gskills follow`, name your other harnesses with `--harness`.

## gskills_harness_not_found

None of the supported harnesses (`claude`, `codex`, `grok`, or `muse`) is usable on PATH, or a harness named with `--harness` is missing (or Muse Code's launcher has not been initialized online yet). Install one, or pass the harness you have.

## gskills_gbrain_runtime_error

Probing `gbrain --version` failed with a runtime error (non-zero exit code, spawn failure, or unparseable output) instead of reporting a GBrain version. The error reports the exact exit code, stderr snippet, selected `gbrain` binary path, and every `bun` binary candidate checked (both `PATH` and `~/.bun/bin/bun`). Fix: upgrade or put the working `~/.bun/bin` ahead of `PATH`, repair the GBrain installation, or run `install.mjs --standalone` to install standalone skills without GBrain.

## gskills_migrate_stale

The live Codex skills directory, symlink targets, or gskills install state changed between the migration preview and apply (`--migrate-confirm <token>`). Nothing was changed. Re-run preview (`install.mjs --harness codex --migrate-codex preview` or `gskills migrate codex --preview`) to inspect the current state and obtain a fresh plan token.

## gskills_migrate_failed

A Codex symlink migration stopped partway while moving symlinks or running the install step and rolled back automatically. Every moved symlink and prior gskills state file was restored to its previous working set with zero partial state. Inspect the underlying cause in the error message and retry after fixing it.

## gskills_openclaw_not_found

Fix: run the installer as the user the OpenClaw gateway runs as, with its `openclaw` command on PATH and the same `OPENCLAW_STATE_DIR` (or `OPENCLAW_HOME`, `OPENCLAW_PROFILE`) the gateway uses. `--harness openclaw` stops here, changing nothing, when `openclaw --version` doesn't answer or when OpenClaw's state folder (`OPENCLAW_STATE_DIR`, else `~/.openclaw`) doesn't exist, because then this is not the gateway's OpenClaw setup. On an OpenClaw home, `gskills uninstall` and `gskills rollback --force` also stop here, changing nothing, when `openclaw config get agents --json` doesn't answer, because they need OpenClaw to say where its agents' workspaces are; a plain `gskills rollback` checks the folders recorded at install and the workspaces OpenClaw's config file names instead, and stops here too when that file isn't plain JSON.

## gskills_openclaw_plugin_install_failed

Staging, linking, enabling, inspecting, or self-testing the `gskills-skill-resolver` OpenClaw plugin failed (including CLI timeout, non-zero exit, `plugins.load.paths` drift, self-test failure, or an unverifiable existing registration when OpenClaw config, plugin manifests, or CLI inspection cannot confirm ownership). Clean OpenClaw CLI `not_found` responses on leftover config entries are treated as absent rather than blocking preflight; CLI timeouts during ownership verification fail closed with `side: none` and `retries: 2`. On an install-step timeout, the side effect is marked `unknown` and you can re-run `install.mjs --resume` to reconcile or `install.mjs --rollback` to restore.

## gskills_openclaw_plugin_denied

OpenClaw's `plugins.deny` lists `gskills-skill-resolver`, so the installer will not register or enable the plugin. Remove `gskills-skill-resolver` from `plugins.deny` to install the linked plugin, or pass `--openclaw-workspace <dir>` to install the standalone stdin meta-skill without modifying `openclaw.json`.

## gskills_openclaw_skills_list_failed

Fix: run the `openclaw skills list --json --agent <id>` command the error names, as the gateway's user, to see why it failed, then run the installer again. Before it copies anything, an OpenClaw install asks OpenClaw which skills each agent already has, from every place OpenClaw loads skills (the agent's workspace, OpenClaw's own folders, bundled skills, plugins and extra folders). A gskills skill with the same name as one the host has is left out, so the agents it asked keep loading the host's copy, and the difference between the two copies is written to `diffs/` in your gskills home. An agent it didn't ask, such as one added later, can load gskills' copy until the next install; the OpenClaw section of `docs/install.md` lists that case and one more. Without OpenClaw's answer gskills cannot tell which skills the host has, so it stops here and changes nothing.

The same code covers two more cases, each with its own fix line. `openclaw agents list --json` didn't list OpenClaw's agents, so gskills can't ask each of them: run that command as the gateway's user to see why. Or another folder in OpenClaw's `skills.load.extraDirs`, the `plugin-skills` folder in OpenClaw's state folder, or a skill folder in either, exists but gskills can't read it, so it can't tell whether the host has its own copy of a gskills skill there: run the installer as the gateway's user, or make that folder readable. A folder in that list that doesn't exist is passed over.

A relative folder in `skills.load.extraDirs` is placed against the working folder of whichever process reads it, so gskills asks the running gateway (`openclaw gateway call skills.status`) where it loads that folder's skills from, and matches the end of each skill's folder against the entry, leaving out gskills' own folder and every folder an absolute entry names. It stops, with a fix line that asks for the entry written in full, when no gateway answers, when no folder or more than one fits, or when the entry is `.` or starts with `..`, whose path ends in no folder name to match.

## gskills_gbrain_home_mismatch

Fix: run the installer with the `GBRAIN_HOME` the gateway runs with, as in `GBRAIN_HOME=<the gateway's GBRAIN_HOME> install.mjs --harness openclaw`. GBrain's OpenClaw skill resolver reads one brain, and gskills must use that same one. The installer reads which brain from the `const HOME = "<path>";` line of the resolver's `index.js`, in `gbrain/gbrain-skill-resolver/` under OpenClaw's state folder, and stops, changing nothing, when that differs from its own `$GBRAIN_HOME/.gbrain` or when the line can't be read. With the wrong home, gskills could tie itself to a second, empty brain. It never runs `gbrain init` or `gbrain setup openclaw --skill-loading` on an OpenClaw host to "fix" this. When the line is missing or unreadable, `gbrain setup openclaw --skills-index-only`, run as the gateway's user, rewrites the resolver.

## gskills_openclaw_no_pin_agent

Fix: run the command the error gives for each agent, as the gateway's user, then run the same gskills command again. Nothing was changed. On OpenClaw, gskills' pins reach the model only through GBrain's OpenClaw skill resolver, and only in the owner's sessions, so a level above 0 needs at least one agent that the resolver serves in live mode and whose owner's sender id GBrain knows. The error names each agent that falls short and why: the resolver doesn't serve it (`gbrain setup openclaw --skill-loading resolve --agent <id>`), it runs in shadow or off mode (the same command), GBrain has no owner sender id for it (`gbrain setup openclaw --skills-index-only --agent <id> --owner-sender <the owner's sender id>`), the resolver plugin in OpenClaw is older than code version 6, which sends an operator rule and a once-per-session brief (rerun the `gbrain setup openclaw` command it was installed with, then restart the gateway), GBrain doesn't send it gskills' ask-first line as its operator rule (`gbrain setup openclaw --skills-index-only --agent <id> --operator-rule '<the line>'`), its direct messages share one main session, where OpenClaw keeps the owner's pins in force for the next person who messages it (`openclaw config set session.dmScope per-channel-peer`, or the same for the binding the error names; a gateway whose config reload is off needs a restart after it; when `openclaw config get session.dmScope` doesn't answer, the agent gets no new pins and keeps the ones it has), or OpenClaw is older than 2026.11.4, the oldest version on which a real gateway was seen to keep gskills' pins to the owner's own messages (`npm install -g openclaw@latest`, then restart the gateway; when `openclaw --version` doesn't answer, the agent gets no new pins and keeps the ones it has). The error lists every reason for every agent at once, each with its command. When agents that no longer qualify still hold gskills' pins, gskills takes those pins out before it refuses (changes made: partial)... (line truncated to 2000 chars)

## gskills_openclaw_config_write_failed

Fix: `install.mjs --resume` after an install, or the same `gskills uninstall` or `gskills rollback` again. OpenClaw loads gskills from one entry in its `skills.load.extraDirs` setting, and gskills changes that setting only through OpenClaw's own `openclaw config` command, adding or removing its own folder and nothing else. Each `openclaw config set` it runs applies only if the list is still what gskills just read, so a change someone else made in between makes the command stop instead of overwriting it. When gskills' folder is the one entry left, a rollback or uninstall leaves the list empty instead of removing the setting, because OpenClaw removes a setting without that check. A rollback or uninstall needs `openclaw` to answer for this, so it stops here while OpenClaw is not on PATH. The error names the command that failed and what OpenClaw said. An install that stops here has already copied the skills (changes made: partial), and OpenClaw doesn't load them until `--resume` adds the folder. An uninstall or rollback that stops here has changed nothing. To see the change without making it, run the installer with `--config-plan`.

## gskills_openclaw_index_pending

Fix: `install.mjs --resume`, or run `gbrain setup openclaw --skills-index-only` yourself as the gateway's user, with its `GBRAIN_HOME`. When GBrain's OpenClaw skill resolver is installed, the install ends by asking GBrain to rebuild the resolver's index, so the resolver can suggest the skills OpenClaw now loads from gskills' folder. That rebuild failed; the error shows what GBrain said. A rollback or uninstall runs the same rebuild only when this shell's `GBRAIN_HOME` is the one the resolver reads, and otherwise prints the command to run with the resolver's `GBRAIN_HOME`. OpenClaw already loads the skills, and only the resolver's suggestions are behind. The installer never restarts the gateway and never turns the resolver on or off. `gskills status` says whether the index holds, by name, exactly the skills in gskills' folder; it does not compare their text. On a host with the resolver installed, gskills needs GBrain 0.60.774.0 or later, the first release whose resolver indexes `skills.load.extraDirs`; an older GBrain stops the install before it changes anything, with `GSKILLS_GBRAIN_TOO_OLD`.

## gskills_plugin_install_failed

Claude Code, Grok Build, or Muse Code did not install, validate, update, or enable its local gskills plugin (`gsk@gsk-local` on Claude Code; local `gsk` plugin on Grok Build and Muse Code). Run the host CLI command shown in the fix line to see its own message, then `install.mjs --resume`.

## gskills_plugin_conflict

Grok Build or Muse Code already has a `gsk` plugin—or OpenClaw already has a `gskills-skill-resolver` plugin registered via `plugins.installs`, `plugins.load.paths`, `extensions/`, or the OpenClaw CLI—from another source outside this gskills home (not recorded as owned by gskills). gskills refuses to overwrite or remove someone else's plugin, so nothing was changed. Inspect and keep your separate plugin if you still use it (or rename/move it yourself before re-running), exclude that harness with `--skip-harness`, or on OpenClaw pass `--openclaw-workspace <dir>` for the zero-config stdin meta-skill.

## gskills_resolver_setup_failed

`gbrain setup <harness> --skill-loading resolve` did not turn GBrain's skill resolver on. Run the same command with `--dry-run` to see GBrain's reason, fix it, then `install.mjs --resume`.

## gskills_pins_failed

GBrain refused one of the level's pinned skills, usually because its catalog has not been built yet. Run `gskills level <n>` again after `gbrain setup <harness> --skill-loading resolve`.

On OpenClaw the pins go into each agent's catalog with `gbrain skills pin add <skill> --catalog openclaw-<agent> --class owner` (with `--brief` for the session-start skills), after the install has refreshed GBrain's index, and a failure there can leave some agents pinned and others not. gskills records each pin as it lands, so `install.mjs --resume`, or the same `gskills level <n>` again, picks up where it stopped. A pin also stops at GBrain's limit of 64 per catalog: take out a pin you no longer need, then run it again.

## gskills_hermes_config_refused

gskills could not safely read or write Hermes Agent's `config.yaml` (for example, malformed YAML, symlinked config file, size over 1 MiB, or filesystem permission error). Fix the file permissions or YAML syntax, then re-run `install.mjs --harness hermes`.

## gskills_hermes_config_unsupported

Hermes Agent's `config.yaml` uses a YAML structure around `skills.external_dirs` or `hooks:` (such as inline flow collections or anchored aliases inside the mutated subtree) that gskills will not rewrite automatically to avoid losing formatting or semantics. Run `install.mjs --harness hermes --config-plan` to print the YAML snippet and apply it by hand.

## gskills_hermes_config_managed

Hermes Agent is declaratively managed (`HERMES_MANAGED` is set, `<hermesHome>/.managed` exists, or `HERMES_MANAGED_DIR` / `/etc/hermes/config.yaml` locks `skills.external_dirs` or `hooks`). Nothing was changed. Run `install.mjs --harness hermes --config-plan` to print the snippet for your declarative config.

## gskills_hermes_config_conflict

Hermes Agent's `config.yaml` changed concurrently while gskills was preparing its update, even after bounded compare-and-swap retries. Wait for other Hermes config writers to finish and retry the command.

## gskills_hermes_lock_busy

gskills could not acquire the POSIX lock on Hermes Agent's `shell-hooks-allowlist.json.lock` within its timeout window because another Hermes or installer process held the lock. Retry once the other command finishes.

## gskills_hermes_allowlist_refused

Hermes Agent's `shell-hooks-allowlist.json` is a symbolic link, exceeds 1 MiB, contains invalid JSON, or does not contain a JSON object with an `approvals` array. Inspect and repair the file, then retry.

## gskills_hermes_gbrain_hook_conflict

GBrain is linked to this Hermes profile, and `config.yaml` already contains a top-level `hooks:` section outside `# gbrain:turn-rule:begin` / `# gbrain:turn-rule:end` that gskills does not own. GBrain refuses to overwrite user-owned top-level `hooks:` blocks. Merge or remove the conflicting top-level `hooks:` entries (or install with `--no-hooks`), then retry.

## gskills_doctor_hermes

Passive `gskills doctor` checks found an issue in the installed Hermes Agent configuration (such as a missing `skills.external_dirs` entry, missing or unapproved gskills hook in standalone mode, unreadable config or allowlist, or pending deferred cleanup). `gskills doctor` changed nothing; follow the printed fix command.

## gskills_hooks_failed

gskills could not add its own hooks: the harness's settings file is not valid JSON, or Codex already trusts a different hook at the same place. Fix the file named in the message, then `install.mjs --resume`.

## gskills_level_invalid

Levels are 0, 1, 2 and 3. Nothing was changed. On a harness where gskills hasn't yet shown that its pins reach the model, only level 0 is allowed: use `gskills level 0`, or `--level 0` on install.

`--rule host` anywhere other than OpenClaw stops with `GSKILLS_USAGE`: on Claude Code and Codex gskills adds its ask-first line itself.

## gskills_partial_install

An earlier install or rollback stopped before it finished, the install journal at `~/.gskills/install-journal.json` is unreadable or invalid, or an install check found a skill installed twice. For an interrupted install, run `install.mjs --resume` to finish it or `gskills rollback` (`install.mjs --rollback`) to undo it. For an interrupted rollback (`rollback_in_progress`), re-run `gskills rollback` (do not run `--resume`). When rollback reports manual host operations (`rollback_incomplete`), run the printed host commands and finish with repeatable `gskills rollback --host-steps-done <op-id>`. When the journal itself is corrupt or not a regular file (`untrusted`), inspect it or move it aside with `gskills rollback --quarantine-journal --yes` (permanently clearing undo history). Automatic session saves skip writes while the journal is unsettled, while explicit `gskills mine save` on OpenClaw still captures host-only skills (`side_effects: partial`) when the journal blocks installed-skill saves.

## gskills_upgrade_conflict

You edited a skill and the new release changes it too, and that edit isn't saved in your history (a saved one is kept, and merged when it can be: see `gskills_mine_merge_conflict`). With no terminal to ask in, the upgrade stops before it changes any installed skill and writes the difference to `~/.gskills/upgrade-diffs/<skill>.patch`. It saved your own skills to your history first, and when that save kept something, the message and the recovery line name those skills, and changes made reads `partial`, since those saves are the one change already made. Run again with `--keep-mine` (also what `--yes` does) or `--take-upstream`. An edit in the copy Claude Code loads (`~/.gskills/claude-marketplace/plugins/gsk/skills/<skill>`) counts as your edit too, and the message names that folder.

## gskills_plugin_edit_conflict

You edited the same skill in `~/.gskills/skills/<skill>` and in a plugin host's installed copy (Claude Code's `~/.gskills/claude-marketplace/plugins/gsk/skills/<skill>`, Grok Build's `~/.grok/installed-plugins/gsk-*/skills/<skill>`, or Muse Code's cached `gsk` plugin copy), or edited a host plugin's bundled `lib/` or `config/`, and the copies differ. The error names each file that differs. gskills can't tell which edit to keep, so it changes no installed skill, even with `--keep-mine` or `--take-upstream`; other skills of yours that the save before it kept are named in the recovery line, and changes made then reads `partial`. Copy the version you want over the other (the fix line gives the command), then run the same command again.

## gskills_not_installed

There is no gskills install for this user yet. Run `install.mjs` from a gskills checkout. `gskills uninstall` gives it when the `gskills` command exists but its folder doesn't: if you set `GSKILLS_HOME` when you installed, set it again and rerun. `gskills add` and `gskills remove` give it when the chosen gskills home has no copy of gskills of its own: run `install.mjs` with that `GSKILLS_HOME` to repair it, then the same command again.

## gskills_rollback_blocked

Some files changed after gskills last wrote them, so restoring them would lose those changes. The message lists them, and nothing is restored. That covers a change made after an install finished, and a change made to a file gskills had already written in an install that then stopped part way. When one of the files is Claude Code's `settings.json` holding gskills' ask-first rules, the fix offers `gskills guard off` first: it takes out only gskills' rules and keeps everything else in the file. Otherwise `--force` restores the listed files anyway. A `gskills guard` write after an install moves the journal's record of that file along only when the file still held exactly what the install left, so a guard change of its own never blocks a rollback, and a guard change on top of your own edit never hides that edit from it.

When the install merged a new release into skills you edited, a rollback puts each back as it was before the install, as a new version in your history in `~/.gskills/mine`, with the version its edit started from. If you saved a version of such a skill after the install, or changed its folder inside `~/.gskills/mine` by hand without committing, the rollback stops and names them (`<commit> <subject>`), since it would put the version from before the merge over them. `gskills rollback --force` rolls back anyway: the later versions stay in your history (`gskills mine log <skill>`), so nothing is lost. If that history is gone (or git is), the rollback stops too, and `--force` puts the installed files back and leaves the history as it is.

On OpenClaw a rollback also stops, changing nothing, when OpenClaw's `skills.load.extraDirs` names gskills' folder in a way the install didn't write or print, so gskills can't tell who added that entry; the fix line gives the command that takes it out. When a rollback removes gskills' folder and the list still names it because the entry was there before the install, the rollback finishes and prints the command that takes that entry out. For linked-plugin rollback or detach, gskills verifies `gskills-skill-resolver` ownership across `plugins.installs`, `plugins.load.paths`, `extensions/`, and `openclaw plugins inspect`; when a separate plugin owns that id or ownership cannot be verified (for example, unreadable manifests or a CLI timeout, which is retryable with `retries: 2`), non-forced rollback stops without modifying or uninstalling it and never recommends uninstalling the separate plugin.

For `skill-index/<catalog>` directories, rollback ignores ephemeral regular markers (`stat-check`, `stale.stamp`, `build.log`, and their temp files) and allows verified resolver-generated index rebuilds for the catalog's recorded `source.kind` while protecting `source.json` byte-for-byte. Tampered `source.json`, user-edited or unexpected files, symlinks, or invalid index artifacts still fail closed with `GSKILLS_ROLLBACK_BLOCKED`. Whenever any required backup is missing or unreadable, rollback fails closed without suggesting `--force`.

## gskills_rollback_busy

A skill-index catalog's `O_EXCL` build lease (`skill-index/<catalog>/lock`) stayed held by another process (or the catalog directory was concurrently removed/replaced) past rollback's bounded wait. Wait for the active catalog index build to finish and re-run `gskills rollback` (`retries: 3`). If the failure occurs before `P1`, nothing was changed (`side: none`); if it occurs mid-rollback at `P3`, earlier rollback steps stay recorded in the install journal (`side: partial`) and re-running `gskills rollback` (never `--resume`) finishes cleanly.

## gskills_usage

An unknown option, command or set name, or a request the installer refuses before changing anything: removing the default set, or writing into a `~/.gskills/config` or `~/.gskills/skills` folder that is a symbolic link (a rollback could not put back what it replaced or removed there; make it a plain folder, or for settings point `GSKILLS_MODELS_FILE` at your own roster). On an OpenClaw home it is also the refusal when this shell's OpenClaw settings point at another OpenClaw setup than the one recorded at install, when a link on the recorded state folder now leads elsewhere, when the `diffs` folder in the gskills home is a symbolic link, or when the `gskills` command or a path a rollback would restore sits inside one of OpenClaw's folders. From `gskills guard` it is the refusal of a target gskills doesn't take, before anything is written: a server's tool (`mcp__<server>__<tool>` or `<server>/<tool>`), since on Claude Code one rule covers a tool name on every server; a Codex target (`codex:<server>/<tool>`) when gskills isn't installed for Codex, when `config.toml` defines no server by that name, or, for `allow` and `reset`, when gskills doesn't guard that tool on that server; a name that isn't an MCP tool name; and, for `allow` and `reset`, a tool gskills doesn't guard (`gskills guard` lists them; `gskills guard lock <tool>` adds one). It is also what you get when another gskills command that changes the install (an install, add, remove, rollback, level, guard or uninstall) is already running: one runs at a time, guarded by `~/.gskills/install.lock`. Wait for it to finish; if none is running, delete that file. `install.mjs --help`, `gskills help` and `gskills sets` list what exists.

## gskills_guard_busy

Claude Code's `settings.json` kept changing while `gskills guard` was writing its ask-first rules: gskills read the file, planned, and found it different just before writing, four times in a row. Nothing was written. Something else is rewriting the file, such as Claude Code itself during a plugin change; wait a moment, then run `gskills guard sync`.

## gskills_resolver_config_invalid

The resolver's applicability configuration in `~/.gskills/config.json` (or `GSKILLS_APPLICABILITY_LAYER` / `GBRAIN_APPLICABILITY_LAYER`) is not `"on"` or `"off"`. Fix: set `skills.resolver.applicability_layer` to `"on"` or `"off"` (or unset the invalid environment variable) and retry. Live hooks fail open to bare v4-only behavior when this occurs, while direct CLI calls exit non-zero without changing state.

## gskills_guard_partial

The level or the install you asked for is done, and the guard isn't fully written: the context names each harness and what happened there (`busy`, or `refused` for a settings file gskills won't write, such as a symbolic link, a file that isn't valid JSON or a `permissions.ask` that isn't a list). Fix what it names, then run `gskills guard sync`; `gskills guard sync --check` shows what it would change without writing. A rollback isn't needed and doesn't help here. From `gskills guard` itself, a refused file exits 1 with this code. For Codex the context gives the code of what happened there, one of the four below.

## gskills_guard_codex_refused

Codex itself refused the `config.toml` gskills was about to write, or the file would have changed somewhere other than gskills' own `approval_mode` entries. Before writing, gskills has Codex load the new file in a private temporary folder (`codex features list`); when Codex refuses it, gskills tries each server on its own, writes the servers Codex accepts and leaves the rest as they were. The recovery lists the exact lines Codex refused, to add by hand if you want them, and the message names each server with Codex's kind of error (such as `unknown variant`) and the key, never the file's text. `gskills guard allow codex:<server>/<tool>` stops one tool asking instead. The other servers' entries were written, so it is safe to run `gskills guard sync` again once Codex accepts them, for example after updating Codex.

## gskills_guard_codex_unavailable

Codex couldn't give an answer about the new `config.toml`: it isn't on your PATH, it crashed, or it took longer than 30 seconds, and the context names the Codex it ran, what happened, how long it took and its version. gskills added nothing to the file, since it writes only what Codex has loaded. Check that `codex features list` runs, then run `gskills guard sync`.

## gskills_guard_config_unreadable

gskills can't read Codex's `config.toml` as TOML, or Codex doesn't load it even before gskills' change, so gskills wrote nothing there. The message names the file, the line and column and the kind of error, never the text. Codex may still start with the file as it is, since Codex is the judge of that; fix the line named, then run `gskills guard sync`.

## gskills_guard_orphan

Codex won't start with your `config.toml`: it has a tool table (`[mcp_servers.<id>.tools.<tool>]`) under a server the file no longer defines, and Codex stops with "invalid transport in `mcp_servers.<id>`". When a table is gskills' own entry, unchanged, `gskills guard sync` takes it out by itself. This code means the file holds such a table that gskills didn't write, or one you changed, so gskills leaves it alone and names it by line. Delete the lines named, or put back the server they belong to, then run `gskills guard sync`. `gskills doctor` reports the same with this code.

## gskills_mine_no_git

`gskills mine` keeps the history of your own skills in a git repository, and git isn't on your PATH. Nothing was saved, and your skills load as they are; installs and upgrades work without git. Install git (macOS: `xcode-select --install`; Debian or Ubuntu: `sudo apt install git`), then run `gskills mine save`.

## gskills_mine_busy

Another `gskills mine` command is saving your skills; one runs at a time. Wait for it, then run yours again. If none is running, delete `~/.gskills/mine.lock`; a lock left by a process that has ended is taken over by the next command on its own.

## gskills_mine_detached

The repository of your own skills, `~/.gskills/mine`, is not on its branch `main`, usually because someone ran `git checkout <commit>` or `git switch <other branch>` in it by hand. gskills saves only to `main`, so it saved nothing; your skills load as they are. The message names any commits that are not on `main`: keep them on a branch if you want them, then `git -C ~/.gskills/mine switch main`.

## gskills_mine_merge_in_progress

A merge, rebase, cherry-pick or revert started by hand in `~/.gskills/mine` isn't finished, so gskills saved nothing; your skills load as they are. Finish it (`git -C ~/.gskills/mine status` says how), then run the command again.

## gskills_mine_dirty

The skill's folder inside `~/.gskills/mine` was changed by hand, and gskills won't save over that change. Other skills are still saved. Keep the hand edit with `env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL git -C ~/.gskills/mine -c author.name=gskills -c author.email=gskills@localhost.invalid -c committer.name=gskills -c committer.email=gskills@localhost.invalid commit -a` (it keeps your own name and email out of the commit, even when your shell sets git's identity variables), then `gskills mine save <skill>`. The copy your agent loads is the one in `~/.gskills/skills`, so that is the place to edit a skill.

## gskills_mine_flagged

The skill has text that looks private: a key or token, an email address, a phone number or a path into someone's home folder. gskills keeps such a skill out of the repository and copies its files to a private folder, `~/.gskills/held/<skill>/<time>/` (only you can read it), so the edit is never lost. Other skills are still saved. `gskills mine status` names the file, line and kind of each finding, never the text itself. Reserved example values pass: addresses at example.com, 555-01xx phone numbers, `/home/user`. Take the flagged text out of the skill (read secrets from the environment instead), then run `gskills mine save <skill>`.

`gskills mine add <folder>` gives this code for a folder with such text: nothing is added and a private copy goes to `~/.gskills/held/<skill>/`. To keep a flagged skill anyway, `gskills mine keep-local <skill>` saves it on `refs/gskills/local/skills/<skill>` in `~/.gskills/mine`, a ref push and propose never send. It says whether GBrain's skill router or skill vectors are on: "local" means gskills never sends it, not that nothing that loads the skill reads it.

## gskills_mine_admission

The skill folder holds something the repository doesn't keep: a link (only plain files and folders are kept), a name with a control character, a name git keeps for itself (`.git`, `.gitmodules`, `.gitattributes`), two names that differ only in case, a folder name that isn't a skill name (lowercase letters, digits and single hyphens), no `SKILL.md`, a `SKILL.md` over 256 KB (the most gskills keeps), more than 200 files or more than 16 MB (the largest skill gskills ships is under 5 MB). A file mode is kept the way git keeps it: runnable or not. Other skills are still saved. Change what `gskills mine status` names, then run `gskills mine save <skill>`.

`gskills mine add <folder>` gives this code for the same reasons, and also when gskills ships a skill with that name (yours would load in its place and gskills' updates to it would be lost) or you already have a skill with that name: `--as <another-name>` adds it under another name. To change one of gskills' own skills, edit it in `~/.gskills/skills`; gskills keeps that edit in your history. A waiting update from a release whose copy of the skill isn't kept whole (a link, past the limits, or text that looks private) also gives this code at `gskills mine merge`: nothing of it is kept, and your version stays.

## gskills_mine_copies_differ

On a Claude Code install a skill has two copies you can edit: `~/.gskills/skills/<skill>`, which Codex loads and every install builds from, and the one Claude Code loads, in `~/.gskills/claude-marketplace/plugins/gsk/skills/<skill>`. When you edit one, gskills saves it and copies it into the other. You edited both, differently, since gskills last wrote them, so it saved neither: it can't tell which you want. A private copy of each is in `~/.gskills/held/<skill>/<time>-codex/` and `<time>-claude-code/`, so neither edit is lost. Keep one with `gskills mine save <skill> --from claude-code` (or `--from codex`): gskills saves that copy and copies it over the other. `gskills mine status` names both folders.

## gskills_mine_slow

The save of your own skills at the start of a session has a budget of one second, so a session never waits long on it. This time there was more to save than fits, so it saved what it could, one skill at a time (the first with up to two and a half seconds where git is slow), and stopped (changes made: partial; every skill it saved is complete, and nothing half-made is kept). The next session start carries on where it stopped. To save the rest now, run `gskills mine save`, which has no such budget. A git command it stopped at the budget may leave the working folder of `~/.gskills/mine` a step behind its history; the next save brings it up to date.

## gskills_mine_merge_conflict

A new release changes a skill you edited, and its changes clash with yours: both change the same lines of a file, a binary file, or a file one side removed. gskills keeps your version installed and saved, writes the difference to `~/.gskills/upgrade-diffs/<skill>.patch`, and keeps the new copy waiting in `~/.gskills/mine`, with the version your edit started from, so nothing is lost and other skills' merges go ahead. `gskills mine status` names the files. The upstream-skill-sync skill merges it from that version (`merge.mjs find <skill>` reads it) and applies the folder it merged with `gskills mine merge <skill> --apply <folder>`; `gskills mine merge <skill> --decline` keeps yours and drops the update. `--apply` also gives this code for a folder that still has conflict markers or a `.new` or `.removed` note beside a file.

## gskills_mine_base_unknown

gskills doesn't know which of its versions your edit started from (an install from before gskills recorded it, or a starting copy no longer on this machine), so it can't merge a new release into it. Your version stays installed and saved, and the difference is in `~/.gskills/upgrade-diffs/<skill>.patch`. The upstream-skill-sync skill looks for the starting version in the install's backups and your checkout's history (`merge.mjs find <skill> --checkout <your gskills checkout>`); `gskills mine merge <skill> --decline` drops the update.

## gskills_mine_safety_blocked

The merged skill diff tripped the E5v2 safety-diff check (for example, a removed or weakened ask-first guard, a broadened write/delete/send scope, a stealth or suppression instruction, a new outbound host, a new helper-script capability, or credential/secret drift). Nothing was committed to `~/.gskills/mine` and your installed copies were not modified (`Changes made: none`). A redacted `rejected_safety` record was appended to `$GSKILLS_HOME/private/opt-memory.jsonl`. Inspect the diff and findings, decline the update with `gskills mine merge <skill> --decline`, or have a person run `gskills mine merge <skill> --allow-safety-change` in a terminal outside an agent harness to adopt the change intentionally (which logs the override in `opt-memory.jsonl`; agent harnesses are refused with `GSKILLS_MINE_NEEDS_PERSON`).

## gskills_mine_safety_audit_failed

You enabled the opt-in cross-family Layer 2 safety-diff auditor (`--safety-audit`, `--safety-audit-model`, or `GSKILLS_SAFETY_AUDIT_MODEL`), and the auditor call stopped fail-closed (a provider safety-filter stop, an unparseable response, a secret withheld from the outbound prompt, or an API error). Nothing was merged and your installed copies are unchanged (`Changes made: none`). `--allow-safety-change` does not override an incomplete audit; fix the auditor configuration or credentials and retry, or omit `--safety-audit` / unset `GSKILLS_SAFETY_AUDIT_MODEL` to run the offline deterministic check.

## gskills_mine_commit_failed

git couldn't write to `~/.gskills/mine`: the disk may be full, the folder may not be a git repository, or a git lock file is left from a git command that ended part way. gskills never removes a git lock file itself, because a git command you started may still hold it: the message names the file, and you delete it once no git command is running there. Saves made before the failure stand, nothing half-made is kept, and your skills load as they are. Run the same command once more after the fix.

## gskills_follow_source_invalid

The source isn't one gskills follows. It takes `<owner>/<repo>` for GitHub, `https://<host>/<owner>/<repo>`, a GitHub `/tree/<ref>/<path>` address, or a local folder starting with `./`, `../`, `/` or `~`. It refuses, without repeating what you typed, anything starting with `-`, git transports such as `ext::`, plain http, ssh and `git@` addresses, addresses with `.` or `..` parts or encoded characters, and addresses carrying a user name, password, token, query or fragment. For a private GitHub repository, give the plain address and add `--auth gh`. `context.reason` names which rule it hit. Nothing was fetched or saved.

## gskills_follow_fetch_failed

gskills couldn't fetch the source. `context.cause` says why: `offline` (no network or the host didn't answer), `sign-in-or-not-found` (the repository doesn't exist, or it is private: add `--auth gh`; a host may answer "not found" for a private repository), `ref-not-found` (the `--ref` you named isn't there), `moved` (the host answered with a redirect, which gskills doesn't follow; use the new address), `timeout`, `bad-objects` (what the source sent failed git's own checks, or a file name in it isn't valid UTF-8), `no-filter` (the host can't send part of a repository, and gskills won't download all of it), `git-too-old` (gskills needs git 2.45.1 or newer), `no-git`, `busy` (another fetch of the same source is running; wait for it, or delete the lock file the message names if no gskills command is running), `shallow` (a local folder made with `git clone --depth`, whose history stops short: run `git -C <folder> fetch --unshallow`, or follow the repository by its address) or `cache` (gskills couldn't write its cache, or the cache folder is a link or not a folder, which is refused rather than written through: move it aside and gskills makes a new one). Nothing from the failed fetch is kept. Only `offline`, `timeout`, `unknown`, `busy` and `cache` exit 8 with retries allowed; every other cause is lasting, so it exits 5 with `retries_safe` 0 and an `outcome` of `refused`. Run the same command again once the cause is fixed.

## gskills_follow_no_skills

The source has no skills where gskills looks: `skills/<name>/SKILL.md`, the `skills/` folder beside a Claude Code plugin's `.claude-plugin/plugin.json`, or the `skills/` folder of each plugin a `.claude-plugin/marketplace.json` lists from inside the repository. The message names the ref and every folder searched. If the skills are elsewhere, name their folder with `--path`, for example `--path plugins/<name>`, or one skill's folder.

## gskills_follow_too_big

The source went over one of gskills' limits, and gskills stopped right there and kept nothing from this fetch: `download` (50 MB fetched at once), `expanded size` (64 MB of files, checked before any file is read), `tree entries` (100,000 files and folders) or `cache` (50 MB kept for one source, counting the version you approved, which is never removed to make room). The message names the limit and how far over it went. Follow a smaller part with `--path`, such as one skill's folder.

## gskills_follow_gh_missing

`--auth gh` asks the GitHub CLI for a token, and `gh` isn't on your PATH. Install it from https://cli.github.com, sign in with `gh auth login --hostname <host>`, and run the same command again. A public source needs no `--auth`.

## gskills_follow_gh_signed_out

`gh` is installed but has no sign-in for the source's host. Run `gh auth login --hostname <host>`, then the same command again. gskills asks `gh` without a prompt and never stores or prints the token.

## gskills_follow_auth_scope

The host refused `gh`'s token for this repository: the token can't read it, or the repository doesn't exist. For a classic token, `gh auth refresh -h <host> -s repo` adds read access to private repositories; for a fine-grained token, give it read access to this repository's contents. Check the address if it still fails.

## gskills_follow_refused

`gskills follow <source>`, with or without `--dry-run`, found skills the load check refuses. Each refused skill is listed with every rule it breaks, the file and the line, and never the text that matched; [What a followed skill can and cannot do](../../docs/following.md#what-a-followed-skill-can-and-cannot-do) explains each rule. The exit is 4 (partial) when some skills would load and 5 when none would. A dry run installs nothing; a follow loads the rest after your yes, and changes nothing when none would load. A refused skill can't be loaded through gskills; ask its author about the line named, or skip it.

## gskills_check_refused

`gskills check` found skills the load check refuses, in the folder you named or among the skills your harnesses load. Each is listed with its rules, files and lines, and with `--installed`, the harness and folder it loads from. The exit is 4 when some skills pass and 5 when none does. The check changed nothing. A refused skill you already have still loads where it is; remove it or change what the rule names if you don't want it.

## gskills_check_no_skills

The folder you named holds no skill gskills can find: no `SKILL.md` at its top, no folders with a `SKILL.md` in them, and none in the layouts [Following other people's skills](../../docs/following.md) lists. Name the folder that holds the skills, or one skill's folder.

## gskills_check_incomplete

`gskills check` couldn't read every folder it needed, so it can't say the skills there are clean. The output lists each folder it couldn't read and why (no permission, more entries than it reads, or a GBrain or Claude Code settings file it couldn't parse). Fix that folder's permissions or file, then run the same command again. The check changed nothing.

## gskills_mine_needs_person

This command requires a person in a terminal outside an agent harness (the markers in `lib/follow/harness.mjs`), so nothing was changed:

- `gskills mine forget <skill>` permanently deletes unpushed versions. The output lists what would go and what stays, without any file's text, with a review id and digest. Run the fix line, `gskills mine forget <skill> --confirm <digest>`, in your own terminal and type the skill's name, or cancel with `gskills mine forget --cancel <review id>` (the review expires after an hour). `gskills mine forget <skill> --dry-run --json` shows the listing at any time.
- `gskills mine sync include <source-id> --confirm <review-id>` records first-send export consent for a tracked or linked source. Run the `--confirm <review-id>` command in your own terminal outside the agent, or cancel with `gskills mine sync include --cancel <review-id>`.

## gskills_mine_review_stale

The review that `--confirm <digest>` or `--confirm <review-id>` names no longer matches: the skill files, the configured repository id, the source's export or tracking consent, a ref, or a held copy changed since the dry run, or the review was cancelled or expired. Nothing was changed. Run the `--dry-run` command again and confirm the new review.

## gskills_mine_track_collision

More than one tracked, linked or installed skill matches the name you passed, so gskills cannot tell which source registration you meant. Nothing was changed; neither registration was updated. The error lists every matching source id and folder path. Run the command again naming the exact `<source-id>` from `gskills mine status`, or pass `--as <name>` when using `gskills mine add`.

## gskills_mine_waiting

The command cannot finish without an explicit confirmation step: for example, `gskills mine sync include <source-id>` requires reviewing the exact files that would leave before recording inclusion. Nothing was changed. Run the `--dry-run` listing (or inspect the review id returned in `next_action`) and confirm with `--confirm <review-id>`, or do nothing to keep the source local-only.

## gskills_mine_openclaw_unsupported

This `gskills mine` write command (or `host/` target passed to `gskills mine merge`) is not supported on an OpenClaw host yet (OpenClaw host sync is planned for a later stage). Nothing was changed on the host; its skills and configuration stay as they are. Supported OpenClaw commands (`gskills mine status`, `save`, `merge` for installed `$GSKILLS_HOME/skills`, `log`, `diff`, `restore host/...`, `keep-local`, `unkeep`, `off|on`, `host ...`, and `help`) remain available.

## gskills_needs_person

A follow loads someone else's skills only after a person types yes in a terminal. This command ran with no terminal to ask in, or inside an agent harness (Claude Code, Codex, Gemini CLI or Cursor, told apart by the environment variable each sets in the commands it runs; `lib/follow/harness.mjs` lists them with their sources), so it changed nothing and stopped. The output shows what would load, the review id, the harness it found, and the exact command to run: open a terminal outside the agent and run that `gskills follow ... --confirm <digest>` command. `--yes` never stands in for this yes. It is a speed bump against an agent saying yes through its own tool calls, not proof that a person is there: an agent with a terminal of its own can still type.

## gskills_follow_digest_stale

`--confirm <digest>` applies exactly what a dry run showed, from what that dry run fetched, with no new fetch. Something changed since: the check, the installed state the follow would change (another follow, a gskills upgrade, GBrain's settings), the options you passed, or the cache no longer holds every file the dry run read. Nothing was changed. Run the `--dry-run` command the fix line gives, read the new listing, and confirm its new digest.

## gskills_follow_name_taken

Codex shows skills by name alone, and a skill by one of these names already loads there: one of gskills' own, one of yours (in `~/.codex/skills`, `~/.agents/skills` or a folder in GBrain's list), or one from another followed source. In one source, two plugins can also hold skills with the same name. Nothing was changed. Leave the skill out with `--skip <name>`. For an unedited gskills skill, `--replace <name>` loads the followed one in Codex instead and sets gskills' copy aside until you unfollow; Claude Code keeps both, because there the followed one is `<plugin>:<name>`. gskills never replaces a skill of your own.

## gskills_follow_dirs_full

GBrain reads Codex skills from at most 32 folders (`skills.resolver.per_harness.codex.dirs`), the list already holds 32, and following needs one more for `~/.gskills/followed/skills`. The message names the home, the setting and the count. Only you can choose which folder to drop; gskills never removes one. `gbrain config get skills.resolver.per_harness.codex.dirs` lists them without changing anything. Drop one you no longer use, then follow again, or follow for Claude Code only with `--harness claude-code`. Nothing was changed.

## gskills_follow_drift

You edited a copy of a followed skill (in `~/.gskills/followed/skills/<name>`, `~/.gskills/follow/claude-marketplace/plugins/<plugin>` or Claude Code's cached copy of that plugin), the command would replace it (an unfollow, a new version, `--replace-source`, `--undo`, a rollback, or a follow change that takes a held-out source's copy out of Codex), and gskills could not save the edit to your history first. Normally it saves each edited copy as a followed-edit in `~/.gskills/mine`, kept on this machine only, and goes on; this code means that save failed, for example because `~/.gskills/mine` is a link or git is missing, so nothing was changed. The message names each edited copy, its place and why it wasn't saved, and lists any other edits that were saved. Copy your edit somewhere safe with the `cp -R` command in the fix, fix what stopped the save, then run the same command again.

## gskills_follow_path_escape

A skill references a file through a symbolic link, so copying it would mean following the link out of the source. Nothing was changed. Leave that skill out with `--skip`, or ask the source's author to put the file itself in place of the link.

## gskills_follow_path_taken

Files a skill references outside its own folder are copied beside it, at the same place they sit relative to the skill. Codex reads every followed source from one shared folder, so two sources with different bytes at one place there would overwrite each other; inside one source, two of its files can also land at one place. Nothing was changed. Leave out the skill that references the file with `--skip`, unfollow the other source first, or follow this one for Claude Code only (`--harness claude-code`), where each source has a folder of its own.

## gskills_follow_incomplete

A follow, unfollow, `--undo` or rollback of a followed source stopped part way: Claude Code didn't install the plugin, GBrain didn't rebuild its catalog, or the machine stopped. Each change keeps a journal of its own in `~/.gskills/follow/journal/<review id>.json` and never touches the install journal, so the installer's own resume and rollback don't apply. `gskills follow status <review id>` shows which steps finished, changing nothing. `gskills follow --resume <review id>` finishes the change, and `gskills follow --undo <review id>` puts back what was there before. Both are safe to run more than once, and both refuse once a later change of the same source has finished. gskills' own plugin and skills are not touched.

## gskills_follow_safety_blocked

An upstream update to one or more skills in a followed source tripped the E5v2 safety-diff check (for example, a removed or weakened ask-first guard, a broadened write/delete/send scope, a stealth or suppression instruction, a new outbound host, a new helper-script capability, or credential/secret drift). The update was blocked before applying any change, so the version you previously approved keeps loading (`Changes made: none`). A redacted `rejected_safety` record was appended to `$GSKILLS_HOME/private/opt-memory.jsonl`. Type `no` during `gskills follow review` to decline the flagged commit (so gskills stops asking about it and continues reviewing other followed sources), keep the approved version, or inspect the diff and re-run with `--allow-safety-change` (in a terminal, still requiring your explicit confirmation) to adopt the change intentionally and record the override.

## gskills_follow_safety_audit_failed

You enabled the opt-in cross-family Layer 2 safety-diff auditor (`--safety-audit`, `--safety-audit-model`, or `GSKILLS_SAFETY_AUDIT_MODEL`) during a followed-source update, and the auditor call stopped fail-closed (a provider safety-filter stop, an unparseable response, a secret withheld from the outbound prompt, or an API error). Nothing was changed and the version you approved keeps loading (`Changes made: none`). `--allow-safety-change` does not override an incomplete audit; fix the auditor configuration or credentials and retry, or omit `--safety-audit` / unset `GSKILLS_SAFETY_AUDIT_MODEL` to run the offline deterministic check.

## gskills_follow_now_refused

After gskills itself was updated, it checked every followed skill again, offline, with the new check, and a skill you had approved no longer passes. That skill was unloaded at once, from Claude Code and Codex; the rest of its source still loads. This is a notice from the install or upgrade, and the next session start shows it once too; there is nothing to resume. It names each skill with its rule ids, file and line, each copy unloaded and its place, and any edited copy gskills saved to your history first. `gskills follow report-refusal <source>` drafts a report for the source's author with only the rule ids, the check version, the source, the commit and each file and line. A version that passes comes back through `gskills follow review <source>`, `gskills follow --undo <review id>` puts the skill back, and `gskills unfollow <source>` stops following the source. When every skill you approved from a source is refused, gskills stops following it; follow it again with `gskills follow <source>` once a version passes.

## gskills_unexpected

The installer hit an error it does not have a name for. For commands that change the install, the trace file under `~/.gskills/traces/` has the scrubbed details, and `install.mjs --rollback` restores every file the journal recorded. Read-only commands (`gskills doctor`, `status`, `sets`, `updates`, `check`, `skills resolve`, `skills tree`, read-only `guard`/`mine`/`follow`/`origin` subcommands, and `--dry-run` previews) never write a trace file or change anything on disk: they report `Changes made: none`, print scrubbed inline details (without suggesting `--rollback` or `--resume`), and can be reported as a bug if they keep failing.

## gskills_release_manifest_mismatch

The folder you installed from ships a release manifest (`gskills-manifest.json`), and its skills, sets or settings are not the ones that manifest lists, so they were changed after the release was built. The message names the skills that differ. Nothing was changed. Install the release by its tag instead, which fetches it fresh and checks every file: `install.mjs --release <tag>`.

## gskills_release_not_found

`install.mjs --release <tag>` reached the origin, and it has no tag of that name. Nothing was changed. Check the tag with `git ls-remote --tags <origin>`. Context gives the operation, origin and tag.

## gskills_release_fetch_failed

The origin could not be reached, or did not answer within `GSKILLS_FETCH_TIMEOUT_MS` (default 120 seconds). Context gives the operation (`git ls-remote` or `git fetch`), the origin, the tag and `reason`: `timeout` or `unavailable`. Nothing was changed, and it is safe to run the same command again. `gskills updates` gives this code too, when its one check can't reach the origin.

## gskills_release_digest_mismatch

**If you have v1.0.x and the error names v1.1.0:** v1.1.0 is fine, but v1.0.2 and older can't install it by themselves, although the error says not to install it. Get the new installer in a folder of its own and run it over the install you have. It keeps the skills you edited:

```bash
git clone --sparse --depth 1 --branch v1.1.0 https://github.com/garrytan/gskills.git ~/gskills-1.1.0
git -C ~/gskills-1.1.0 sparse-checkout set --no-cone '/*' '!/bench/results/'
~/gskills-1.1.0/install.mjs --release v1.1.0 --yes
```

If you set `GSKILLS_HOME` for gskills, as on OpenClaw, set it the same way for the last command. In every other case, take the error at its word:

The release is not the one it should be, so none of its code ran and nothing was changed. Context gives the operation that found it, the origin, the tag and the expected and actual values:

- `git ls-remote`: the tag points to another commit than `--expect-commit`.
- `git fetch`: the tag moved while it was being fetched.
- `manifest digest`: the manifest's sha256 is not `--expect-manifest`.
- `manifest commit` or `manifest tag`: the manifest names another commit or tag, which is what a tag moved after the release shows.
- `release files`: a file in the commit differs from the manifest, or is missing from it.

Do not install it. Check the release notes and the origin. On `--resume`, it means the release changed after the install began; `install.mjs --rollback` undoes the part that ran.

## gskills_release_no_manifest

The release tag exists, and there is no `manifest/<tag>` tag with its manifest, so the release can't be checked. Releases from before manifests can't be installed by tag. Install a release that has one, or install from a checkout.

## gskills_release_incompatible

The release's manifest needs a newer installer than the one you ran. Run `git pull` in your gskills checkout, then re-run `install.mjs --release <tag>` preserving any `--origin`, `--expect-commit`, and `--expect-manifest` pins you passed.

## gskills_release_not_a_checkout

A release build or a `release-manifest` check ran in a folder where git could not list the files it tracks. It stops, because listing every file on disk would include files git ignores, such as `.env`. Run it in a git checkout of the release commit, with git on your PATH.

## gskills_release_linked_file

A release build or a `release-manifest` check found a symlink or a submodule among the files git tracks. The installer refuses a release that holds one, so the build stops before it can publish a release nobody could install. Replace each one it names with the file or folder it points to, commit, and build again.

## gskills doctor

`gskills doctor` compares every installed skill with the install receipt (`~/.gskills/install-receipt.json`) and the manifest of the release it came from (`~/.gskills/release-manifest.json`). It only reads: it never changes, restores or deletes a file. It also checks the guard: every ask-first rule gskills recorded is still in Claude Code's settings, and the installed action table is the one the install recorded. `--json` prints one line, `{"doctor": {"schema_version", "status", "code", "message", "fix", "docs", "receipt", "counts", "skills", "guard"}}`, where `status` is `ok`, `mismatch` or `error` and each entry in `skills` has `name`, `outcome`, `code`, `expected` and `actual` digests. It exits 0 when everything matches, 1 on a mismatch and 3 when it cannot check. A partial install gives `GSKILLS_PARTIAL_INSTALL` and a missing one `GSKILLS_NOT_INSTALLED`. From doctor these two exit 3, not the 1 in the table above, because doctor reports them as "cannot check".

## gskills_doctor_no_receipt

The install was made by a gskills installer that did not write a receipt yet. Nothing is wrong with it. Run `install.mjs` again from your checkout: it keeps your edited skills and writes one.

## gskills_doctor_receipt_unreadable

The receipt is not valid JSON, has a schema this installer does not know, or no longer matches the digest the installer sealed it with, so it was changed after it was written. Run `install.mjs` again from your checkout to write a new one.

## gskills_doctor_manifest_unreadable

The manifest of the installed release is missing or not valid JSON. Run `install.mjs` again from your checkout.

## gskills_doctor_wrong_release

The receipt or the manifest on disk is not the one the current install recorded: the receipt names a different install than `state.json`, or the manifest's sha256 or commit differs from the receipt's. The message gives the expected and actual values. Run `install.mjs` again from your checkout.

## gskills_doctor_mismatch

At least one skill has `changed` (its files differ from what the install wrote, from your own edit or damaged files, in `~/.gskills/skills` or in the copy Claude Code loads, `~/.gskills/claude-marketplace/plugins/gsk/skills` (Claude Code's own plugin cache isn't checked, because Claude Code doesn't read skills from it); a file where the skill's folder should be is `changed` too, with an actual digest that starts `not-a-folder:`), is `missing`, or is a `mismatch` (the install wrote something other than the release's copy). A skill you edited on purpose is fine: upgrades keep it. To put back the release copy of one skill, move its folder out of `~/.gskills/skills` and run `install.mjs` again.

## gskills_doctor_claude_plugin

`gskills doctor` detected that the Claude Code plugin (`gsk@gsk-local`) is partly loaded (`"Path escapes plugin directory"`) according to `claude plugin list`, or contains symbolic links inside `~/.gskills/claude-marketplace/plugins/gsk` pointing outside the plugin directory. Nothing was changed. Run `gskills mine refresh` (or `gskills sync`) to materialize linked skill folders as plain copies inside the plugin directory and update the plugin.

## gskills_doctor_guard

Every skill matches, but the guard doesn't: an ask-first rule gskills recorded is gone from Claude Code's `settings.json` without gskills removing it ("removed, not confirmed"), a recorded rule isn't one gskills writes, or the installed action table (`~/.gskills/app/guard.json`) isn't the one the install recorded. For Codex it also fails when an `approval_mode` entry gskills recorded is gone from `config.toml`, when one should be there and was never written, or when Codex no longer loads the file, naming the line. For a removed rule, `gskills guard allow <tool>` confirms you meant it, and `gskills guard reset <tool>` guards the tool again, or `gskills guard lock <tool>` for a tool you added with `lock`. For the table, run `install.mjs` again from your checkout. [The guard](../../docs/guard.md) explains both.

## gskills_doctor_skip_expected

Not a problem: the skill was already installed from another source for every harness, so gskills skipped its copy on purpose. It also marks a gskills skill you replaced in Codex with a followed one (`gskills follow <source> --replace <name>`): gskills keeps its copy aside in `~/.gskills/follow/replaced/` until you unfollow.

## gskills_doctor_edit_retained

Not a problem: you had edited this skill and the install kept your version, as you asked.

## gskills_doctor_mine

Not a problem: the skill differs from gskills' copy because it is your own version, and that exact version is saved in your history in `~/.gskills/mine` (doctor names its commit). `gskills mine log <skill>` lists its versions.

## gskills_doctor_unsaved

The skill differs from what the install wrote, in `~/.gskills/skills` or in the copy Claude Code loads (doctor names which), and that version is not in your history yet. If you edited it on purpose, run `gskills mine save <skill>`; `gskills mine status` says why it can't be saved when it can't. If you didn't, see gskills_doctor_mismatch.

## gskills_doctor_changed

The skill's files differ from what the install wrote, and gskills has no history to compare them with (git isn't installed). See gskills_doctor_mismatch.

## gskills_doctor_removed

Not a problem: a skill of your own, one gskills doesn't ship, is no longer in `~/.gskills/skills`, because you deleted it. Its saved versions stay in your history: `gskills mine log <skill>` lists them. Doctor doesn't count it as a mismatch.

## gskills_doctor_missing

The install wrote this skill, and its folder is gone. See gskills_doctor_mismatch.

## gskills_doctor_unknown_folder

Not a problem: a folder in `~/.gskills/skills` that no install recorded, such as one you made yourself. gskills leaves it alone.

## gskills_mine_host_roots_stale

Recorded OpenClaw host roots in `$GSKILLS_HOME/private/host-roots.json` no longer match the current OpenClaw state folder, config file, root-affecting environment variables, or root identities, and `openclaw` did not answer to refresh them. Unverified roots were quarantined without deleting their history. Run with the gateway's OpenClaw settings and run `gskills mine save` again.

## gskills_mine_host_roots_unreadable

`$GSKILLS_HOME/private/host-roots.json` is missing or corrupt while host history already exists in `refs/gskills/host-records`, and `openclaw` did not answer to rebuild it. Once `openclaw` answers, `gskills mine save` rebuilds `host-roots.json` with the same neutral root labels using the salted fingerprints in `refs/gskills/host-records`.

## gskills_mine_host_no_roots

No OpenClaw host roots have been recorded yet and `openclaw` did not answer to discover them. Nothing was changed. Verify `openclaw` works as the gateway's user and run `gskills mine save` again.

## gskills_mine_host_unreadable

A host root or skill folder could not be read due to filesystem permissions or I/O errors. Earlier versions stay untouched; fix permissions for the gateway's user and run `gskills mine save` again.

## gskills_mine_host_changing

A host skill's files or directory listing changed while gskills was reading it (even after an immediate retry). That skill was skipped whole so no half-written snapshot was saved. Run `gskills mine save` again once edits finish.

## gskills_mine_host_linked

A host root, skill folder, or file inside a skill is a symbolic link. Host capture never follows symbolic links; nothing was copied from that path.

## gskills_mine_host_own_git

A host skill folder holds its own `.git` directory, so it already keeps its own git history. gskills skipped it (a root inside a larger ancestor git working tree is still captured). `gskills mine restore` refuses such a folder the same way and writes no put-back script, so nothing is changed.

## gskills_mine_host_too_large

A host skill exceeds the storage limits (200 files, 16 MB total, or 256 KB `SKILL.md`; dependency folders such as `node_modules`, `.venv`, `__pycache__`, and `.cache` are excluded from the count). Move large generated artifacts outside the skill folder and run `gskills mine save` again.

## gskills_mine_host_wrong_user

The current user does not own `$GSKILLS_HOME` or `$GSKILLS_HOME/mine/.git`. Nothing was changed. Run the command as the owner of `$GSKILLS_HOME`.

## gskills_mine_host_partial

At least one host root was walked and saved, while another root was unreadable, stale, or quarantined. Exits `1` (with or without `--quiet`). Earlier versions of skipped roots remain untouched and will be retried on the next save.

## gskills_mine_host_nothing_saved

Zero host roots were walked (for example, all roots were unreadable, stale, or quarantined). Exits `4` (with or without `--quiet`). Nothing was saved and existing history is unchanged.

## gskills_index_incompatible

The selected skill catalog's `index.bin` is well-formed, but its format, ranker ID, tokenizer, or ranker version is outside the supported read range (`[3, 4]`). Nothing was changed; the command only reads. Rebuild the catalog with the owning tool named in the fix line (for standalone catalogs, `gskills skills index build --catalog <name>`; for linked GBrain catalogs, rebuild with GBrain's CLI rather than deleting or overwriting GBrain-owned indexes), or upgrade/downgrade the installed CLI to match the catalog. See [docs/skill-resolver.md#index-compatibility](../../docs/skill-resolver.md#index-compatibility).

## gskills_index_corrupt

The selected skill catalog's `index.bin` failed binary integrity checks (bad magic, truncated file, header SHA-256 mismatch, misaligned or out-of-range section span, invalid posting doc/tf, or invalid n-gram norm). Nothing was changed; the command only reads. Rebuild the damaged catalog with the owning tool named in the fix line (for standalone catalogs, `gskills skills index build --catalog <name>`; for linked GBrain catalogs, rebuild with GBrain's CLI rather than deleting GBrain-owned indexes from gskills). See [docs/skill-resolver.md#index-compatibility](../../docs/skill-resolver.md#index-compatibility).

## gskills_mine_host_rolled_back

The OpenClaw home was rolled back to a gskills release without OpenClaw host capture, so its saved launcher at `$GSKILLS_HOME/bin/gskills-mine-save` was replaced with a self-contained stub that stops scheduled saves loudly. Exits `1` and prints the crontab and systemd removal commands plus how to upgrade to a supported release.

## gskills_mine_host_live_changed

The live OpenClaw host skill folder or its root's recorded identity changed after `gskills mine restore` wrote the put-back script, or after the put-back script installed the restored copy (before its checked undo ran). Nothing was moved. Run `gskills mine restore host/<label>/<path> <version>` again to write a fresh put-back script checked against the current live folder.

## gskills_mine_host_putback_failed

The operator-run OpenClaw host put-back or undo script failed partway (for example, a cross-filesystem copy failure, a hard stop, another put-back or undo script holding the per-target lock, or a parked temporary copy failing digest verification before removal). When the script's trap ran, it restored the original folder and verified its digest without deleting unverified parked contents; when stopped hard (such as `SIGKILL`), run `gskills mine host recover` (or `gskills mine status`) to inspect the folders and get only the bounded `--resume` or `--put-back` command that matches disk state, or the undo script to run again when an undo stopped partway. If a rollback found live contents it did not recognize, the message names the `-conflict-` folder under `$GSKILLS_HOME/restored/` where it kept them. If the message names a lock-reclaim marker left by a stopped run, remove that one file and run the script again.

## gskills_compose_not_found

`gskills skills resolve` or `gskills skills tree` could not find the requested skill slug or skills folder. Nothing was changed (both commands are read-only and never touch the install journal). When the requested slug is a known skill in the catalog, the error names the active harness/catalog, install profile, and exact recovery command (`gskills skills on <slug>`, `gskills add <set> --yes`, `gskills link-brain --yes`, or `install.mjs --harness grok-bot --with-brain` on Grok Bot-only installs); for unknown slugs, run `gskills sets --skills` or pass `--dir <skills-folder>`.

## gskills_metadata_unreadable

A read-only availability, sets, or inspection command (`gskills sets`, `gskills skills resolve`, or `gskills skills tree`) encountered malformed, unreadable, or invalid metadata in `state.json`, `sets.json`, or `brain-modes.json` (for example, corrupt JSON, invalid top-level schema, oversized file, permission error, or a symbolic link or non-regular file). Nothing was changed and no trace or journal files were written. Inspect and repair the file named in the error context (for `state.json`, note that journal backups are pre-install snapshots and can revert later changes), or restore the metadata file / reinstall from a clean gskills checkout with `install.mjs --yes` (passing explicit `--harness <list>` flags if repairing `state.json`), then re-run the command.

## gskills_resolver_inspect_failed

`gskills skills resolve` or `gskills skills tree` could not read the requested local catalog index or evaluate the offline query. Nothing was changed (both commands are read-only and never suggest rollback). Rebuild the catalog index with `gskills skills index build --catalog <name>` or pass `--dir <skills-folder>` to inspect local skills via a temporary local view.

## gskills_origin_stale

The winning release origin (from `--origin`, `GSKILLS_ORIGIN`, `sync/state.json`, or `install-receipt.json`) is a local directory or `file://` path that no longer exists. Nothing was changed. Run `gskills origin reset` (or `unset GSKILLS_ORIGIN` when the environment variable overrides persisted config), then retry.

## gskills_sync_lock_busy

Another `gskills sync` process holds `~/.gskills/sync.lock`. Wait for the holder PID named in the error to finish, then run `gskills sync` again. Live processes past the 30-minute threshold are flagged `stale_suspect` instead of being reaped automatically; dead or recycled PIDs are cleared on the next run.

## gskills_sync_dirty_checkout

The prior installation came from a git checkout with uncommitted changes, so unattended sync refuses to overwrite it (exit `6`). Save or clean those edits first, then explicitly adopt a channel with `gskills sync --adopt-channel stable` or `--adopt-channel main`.

## gskills_sync_runtime_swap_failed

Swapping the `~/.gskills/app` generation symlink failed. The prior generation directory remains intact under `~/.gskills/app-generations/`. Inspect `gskills status` or run `gskills rollback`.

## gskills_sync_reexec_failed

The verified child `install.mjs` spawned for a runtime upgrade exited non-zero. Inspect the stderr tail and trace file path printed in the error, check `gskills status`, and run `gskills rollback` if the install stopped partway.

## gskills_sync_dispatch_failed

A Stage-2 merge dispatch adapter failed or timed out. Stage-1 updates stay intact, the disposable attempt folder is discarded, and the item's attempt counter increments (two failures flip it to `human_only`; `gskills sync retry <item_id>` resets attempts).

## gskills_sync_dispatch_approval_stall

A headless Stage-2 adapter blocked on an interactive approval prompt instead of running non-interactively. Stage-1 updates stay intact and the item is marked `human_only`. Inspect the prepared trees and resolve manually.

## gskills_sync_verify_failed

Post-sync verification (`gskills doctor`, harness refresh, or composition closure) found unresolved errors. Fix the failing skill or harness named in the message, then run `gskills sync --verify`.

## gskills_sync_schedule_failed

Registering or verifying a recurring OS scheduler backend failed. Nothing was scheduled. Inspect the backend stderr printed above or run `gskills sync schedule --backend print` for a manual snippet.

## gskills_sync_schedule_remove_failed

Uninstalling could not unload or remove the recurring OS scheduler entry, so `gskills uninstall` stopped before deleting `~/.gskills`. Run the backend-native removal command printed in the error, or pass `--force`.

## gskills_sync_offline

`gskills sync` could not reach the release origin or fetch target metadata (exit `8`), or a scheduled run skipped during exponential backoff after prior offline failures. Nothing was changed; retry once connectivity returns.

## gskills_sync_apply_stale

`gskills sync apply` or `gskills sync submit` refused to write a staged or submitted merge because the live installed skill digest, sync id, or upstream target changed after the candidate was prepared (exit `7`). Nothing was changed; run `gskills sync` to prepare a fresh workdir.

## gskills_sync_failing

Repeated scheduled sync failures or a missed-run gap exceeding twice the configured interval tripped failure reporting. Inspect `gskills sync status` and the paired run log to fix the underlying cause.

## gskills_sync_no_adapter

`gskills sync --dispatch` was requested without a verified headless adapter or explicit `--dispatch-cmd`. Configure an adapter, pass `--dispatch-cmd`, or resolve queued items manually.

## gskills_sync_runtime_upgrade_required

The target release requires a newer `installer_min` format than the currently running installer while runtime upgrades are frozen (`--no-runtime-upgrade`, scheduled `main`, or soaking release; exit `6`). Nothing was changed; run `gskills sync` interactively without freezing the runtime to upgrade.

## gskills_remote_auth_failed

The remote GBrain `whoami --json` probe failed authentication (401/403, expired or revoked OAuth token, or identity/URL mismatch against `--expected-url` / `--expected-principal`). Re-run `gbrain connect ... --install` (or `--replace` for a new principal) with a fresh credentials handoff from the host admin, then retry `gskills link-brain`.

## gskills_remote_unreachable

The remote GBrain host could not be reached or timed out during the 1-RTT capability probe. Safe to retry up to 3 times once network connectivity to the GBrain MCP endpoint returns. Scheduled `gskills sync` preserves the recorded remote snapshot on transient outages.

## gskills_remote_unsupported

The configured GBrain launcher reported an unsupported transport for remote install (such as `transport: "stdio"`, which never grants host authority, or `transport: "local"` when `--install-profile remote` was explicitly requested) or an older CLI that lacks thin-client `whoami --json` support. Connect with `gbrain connect` or upgrade the GBrain CLI.

## gskills_remote_not_configured

Remote install mode (`--install-profile remote`, `--gbrain-root`, or `GBRAIN_ROOT`) was requested, but no executable thin-client launcher was found at `<root>/bin/gbrain`. Run `gbrain connect "https://<BRAIN_HOST>/mcp" --harness "<GBRAIN_HARNESS_ID>" --credentials-file "<HANDOFF_FILE>" --root "<GBRAIN_ROOT>" --install` first.

## gskills_remote_launcher_broken

The remote GBrain launcher failed to start, vanished after being recorded in `state.json`, reported a missing GBrain runtime (`"GBrain runtime is missing"`), or emitted malformed JSON from `whoami --json`. A redacted trace is written under `~/.gskills/traces/`. Install the GBrain runtime outside `--root` and re-run `gbrain connect ... --install`, then `gskills link-brain --gbrain-bin <launcher>`.

## gskills_remote_host_only_dependency

A selected skill declares a required `composes:` dependency on a host-only skill that is skipped by default under `install_profile: "remote"`. Either opt in with `--include-host-only` (or `gskills add <skill>`) or drop the composing skill.

## gskills_grok_bot_dir_missing

The target Grok Bot workflows directory (or its parent when auto-creating from a default or stored path) does not exist. Nothing was changed. Pass `--grok-bot-dir <dir>`, set `GSKILLS_GROK_BOT_DIR`, pass `--skip-harness grok-bot`, or detach with `gskills uninstall --harness grok-bot`.

## gskills_grok_bot_path_unsafe

The requested Grok Bot workflows directory is a symbolic link, is not a directory, overlaps `$GSKILLS_HOME` or the source checkout, contains a symlink escape below the root, or attempts to relocate an active Grok Bot root while managed workflows exist. Nothing was changed. Point to a real non-overlapping directory (or detach first with `gskills uninstall --harness grok-bot --yes`).

## gskills_grok_bot_brain_unavailable

`--with-brain` was requested for Grok Bot, but neither a working remote `gbrain` launcher (`whoami --json` with `transport: "oauth" | "legacy"`) nor a probe-validated `--brain-bridge <executable>` was available. Nothing was changed. Pass a valid `--brain-bridge <executable>`, configure a remote `gbrain` launcher (`--gbrain-root` / `--gbrain-bin`), or omit `--with-brain` to install the standalone skills.

## gskills_grok_bot_render_failed

One or more Grok Bot workflow folders failed frontmatter YAML verification or absolute-path rewriting (missing backing script or residual relative reference). Inspect the named skill and repair with `gskills sync`.

## gskills_doctor_grok_bot

`gskills doctor` detected drift or an integrity issue in Grok Bot workflows (missing managed workflow, unrecorded local edit, dangling or stale `$GSKILLS_HOME` backing scripts, symlink planted inside a workflow folder, or unavailable remote brain adapter). Nothing was changed; follow the printed fix (such as `gskills sync` or `--take-upstream-skill <slug>`).

## gskills_gemini_hooks_disabled

Gemini CLI's `settings.json` has `"hooksConfig": { "enabled": false }` (also reported during install as warning `GEMINI_HOOKS_DISABLED`), so Gemini CLI suppresses `SessionStart`, `BeforeAgent`, and `AfterTool` hooks at runtime even when gskills hooks are registered. Nothing was changed. Edit your Gemini CLI `settings.json` to set `"hooksConfig": { "enabled": true }` (or remove `"enabled": false`), then start a new Gemini CLI session and run `gskills doctor` again.

## Composable skill diagnostics and fixes

Runtime resolution (`@gskills/core`), static checks (`lib/compose-check.mjs`, `node tools/check/run.mjs --only composes`, `gskills mine lint`), and install-time closure (`install.mjs`, `gskills add`, `gskills remove`, `gskills status`, `gskills doctor`) emit explicit codes and actionable fixes:

| Reason / Code | Layer | Fix |
| --- | --- | --- |
| `compose_missing` | Runtime | Ask the user to install the required skill (or add its set with `gskills add <set>`). |
| `compose_audience_blocked` | Runtime | Unavailable in this session (non-owner turns never disclose hidden owner-only skill IDs or install commands). |
| `compose_excluded` | Runtime | Remove the target from `exclude` or load it manually (or unavailable in the current host configuration when hidden). |
| `compose_deprecated` | Runtime | Update `composes:` to use `replaced_by` when provided, or remove the deprecated dependency. |
| `compose_ambiguous` | Runtime | Qualify the dependency as `<namespace>:<slug>` in `composes:`. |
| `compose_invalid` | Runtime | Fix the invalid `composes:` entry and rebuild the skill index. |
| `compose_cross_source_blocked` | Runtime | Install a trusted version of the required dependency or remove it from `composes:`. |
| `compose_depth_capped` | Runtime | Increase `skills.resolver.compose_max_depth` in `config.json` or flatten the dependency chain (do not suggest `gskills add` for an already-installed skill). |
| `compose_children_capped` | Runtime | Increase `skills.resolver.compose_max_children` in `config.json` or reduce direct dependencies. |
| `compose_required_budget_exceeded` | Runtime | Increase `skills.resolver.compose_skill_token_budget` in `config.json` or split large dependencies. |
| `compose_block_cap_exceeded` | Runtime | Start a fresh session or trim skill summaries and dependencies. |
| `compose_cycle_broken` | Runtime | Remove one back-edge in `composes:` to break the dependency cycle. |
| `composes_missing` / `composes_unsupported_by_index` | Runtime / CLI | Rebuild the catalog index using the printed rebuild command (for example, `gskills skills index build --catalog <name>`). |
| `compose_config_invalid` | Runtime / Doctor | Fix or unset invalid `skills.resolver.compose_*` keys in `config.json`. Composition is disabled while the rest of the resolver keeps running. |
| `compose_deadline` / `compose_internal` | Runtime | Retry the turn, inspect `skill-index/logs/`, and rebuild the catalog index if needed. |
| `GSKILLS_COMPOSE_MISSING` | Installer / Doctor | A required dependency is missing or its set was removed. Ask the user to run `gskills add <set>` or install the skill. |
| `GSKILLS_COMPOSE_BLOCKED` | Installer / Doctor | A required dependency is deprecated, invalid, shadowed on a harness, or restricted by audience. Fix the declaration or duplicate copy. |
| `GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE` | Installer / Doctor | A dependency requires a linked GBrain (`brain_mode: required`) on a standalone install. Ask the user to run `gskills link-brain`. |
| `GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED` | Installer / Doctor | A `mode: optional` dependency was not auto-added. Ask the user to run `gskills add <set>` if they want it installed. |
| `GSKILLS_COMPOSE_CHECK_FAILED` | Doctor | The composition health check could not read installed files or `config.json`. Fix file permissions and re-run `gskills doctor`. |
| `composes/alias-uses` | Static / Load-check | Rename `uses:` to `composes:` in `SKILL.md` frontmatter. |
| `composes/schema` / `composes/duplicate` | Static / Load-check | Fix malformed or duplicate `composes:` entries (at most 8 valid skill references). |
| `composes/dangling` / `composes/deprecated` / `composes/cycle` | Static | Create or install the missing skill, replace deprecated targets, or remove the back-edge breaking the DAG. |
| `composes/depth` / `composes/children` / `composes/tokens` | Static | Flatten chains (`<= 2`), keep transitive descendants `<= 6`, or keep required closure body tokens `<= 6000`. |
| `composes/section-missing` / `composes/prose-drift` / `composes/duplication` | Static | Point `sections:` at real headings in the target `SKILL.md`, sync `## Composed Skills`, or remove duplicated rules from the parent. |
| `composes/set-closure` / `composes/brain-mode-closure` / `composes/audience-closure` / `composes/trust-boundary` | Static | Keep required dependencies within compatible set, brain-mode, audience, and mutation boundaries, or downgrade them to `mode: optional`. |

## gskills_muse_settings_unsupported

Muse Code's `settings.json` is malformed JSON, has a non-object root or non-object `hooks` field, or declares an unsupported `schema_version` (only `schema_version: 1` is supported by gskills' closed-schema hook editor). Nothing was changed. Fix `settings.json` (or upgrade gskills for a newer schema), or keep Muse's plugin carrier with `--harness muse --no-resolver-only`.

## gskills_doctor_claude_gbrain_conflict

Claude Code is configured in `--resolver-only` mode (with its plugin removed), and GBrain's Claude Code hook is also active and taking precedence, so gskills yielded with no plugin fallback (`yielded_no_plugin`). Nothing was changed. Restore the Claude Code plugin carrier with `install.mjs --harness claude-code --no-resolver-only` so GBrain can index and serve gskills' plugin catalog.

## gskills_settings_corrupt

A harness settings file (such as Gemini CLI's `settings.json`) could not be parsed as strict JSON, is not a regular file (for example, a symbolic link or non-plain directory), or has a malformed `context` / `context.includeDirectories` field. Nothing was changed. Fix or replace the settings file with valid JSON (without comments), or re-run with `--skip-harness gemini`.

## gskills_reconcile_stale

The installed runtime (`~/.gskills/app`), release manifest, or install journal changed while `gskills reconcile status` was scanning, so the scan could not verify a consistent snapshot. **Fix:** wait for the concurrent install or update to finish, then re-run `gskills reconcile status`. **Recovery:** nothing was changed; this command only reads. **Retries:** safe to retry once unchanged (`retries_safe: 1`).

## gskills_reconcile_unexpected

`gskills reconcile status` encountered an unexpected error while reading local files or metadata. **Fix:** inspect the scrubbed `trace_excerpt` and your local config or metadata files, then re-run `gskills reconcile status`. **Recovery:** nothing was changed and no trace file was written; this command only reads. **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_base_unverified

`gskills propose` refused because the install failed 5-point coherence verification or verified upstream `app/skills/<slug>` did not match the sealed release manifest. **Fix:** follow the printed recovery command (for example `gskills rollback --dry-run`, `gskills doctor`, or re-running `install.mjs` from a checkout or release tarball), then re-run `gskills propose`. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_kept_local

`gskills propose` refused because the skill or its source is marked keep-local, disabled, or excluded in `mine` / `state.json` / `host-keep-local.json`, or local privacy opt-out metadata could not be verified. **Fix:** leave the skill local-only, or remove its opt-out explicitly before proposing (or repair corrupt privacy opt-out metadata under `~/.gskills/private/` or `~/.gskills/mine`). **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_locked_upstream

`gskills propose` refused because the named skill is an upstream-locked GBrain skill maintained outside `garrytan/gskills`. **Fix:** report improvements upstream at `https://github.com/garrytan/gbrain/issues/new`. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_not_upstream

`gskills propose` refused because the skill slug is not part of the installed `garrytan/gskills` catalog (`untracked_local`). **Fix:** check the slug name with `gskills reconcile status`, or open a new-skill design issue directly in `garrytan/gskills`. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_no_changes

`gskills propose` refused because the local copy matches verified upstream (`in_sync`) or differs only in line endings or trailing whitespace (`whitespace_or_eol_only`). **Fix:** edit the skill copy first or verify differences with `gskills reconcile status <slug> --diff`. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_diverged

`gskills propose` refused because upstream has also changed since your edit base (`upstream_also_changed`), your local copy is behind upstream (`upstream_ahead`), or no edit base is recorded (`base_unknown`), so proposing directly could revert newer upstream changes. **Fix:** inspect the diff with `gskills reconcile status <slug> --diff` (or run `gskills sync` / `gskills mine merge <slug>`), or re-run with `--allow-diverged` to stage the proposal with a visible `may-revert-upstream` warning banner. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_invalid_copy

`gskills propose` refused because the local skill copy is not cleanly diffable (for example: nested symbolic link, modified binary file, frontmatter `name:` mismatch, missing `SKILL.md`, special file/FIFO, snapshot cap overflow, or malformed skill input). **Fix:** repair the local folder issue named in the error message, verify with `gskills reconcile status <slug>`, and re-run `gskills propose`. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_too_large

`gskills propose` refused because a changed or added text file exceeds 48 KiB, the unified diff exceeds 52,000 characters, or the rendered `proposal.md` exceeds 60,000 characters (safely below GitHub's 65,536-character issue body cap). **Fix:** split or trim the change so each changed text file is `<= 48 KiB` and the diff fits under 52,000 characters, then retry. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_privacy_blocked

`gskills propose` refused because the outbound firewall detected private or sensitive material (such as credentials, tokens, private keys, emails, phone numbers, personal home paths, private/tailnet hostnames or IPs, opaque capability URLs, hidden/bidi Unicode directives, a spoofed `gskills-proposal-digest` marker, or a match from `~/.gskills/private/redaction-terms.txt`), or because `redaction-terms.txt` had insecure permissions or was symlinked. Matched values are never printed. **Fix:** remove or replace the flagged lines/filenames with synthetic examples (or run `chmod 600` on `redaction-terms.txt` when prompted) and retry. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_safety_blocked

`gskills propose` refused because the offline Layer-1 safety-diff audit (`lib/gate/safety-diff.mjs`) flagged advisory safety changes in the diff (such as new script capabilities, new outbound hosts, removed guards, or frontmatter escalations). Raw diff snippets are never echoed. **Fix:** inspect the flagged rule IDs, remove any unintended behavior changes, or re-run with `--ack-safety-review` if the changes are intentional and reviewed. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_security_redirect

`gskills propose` stopped because `--security` was passed; security vulnerabilities must not be filed in public issues. **Fix:** report the vulnerability privately at `https://github.com/garrytan/gskills/security/advisories/new`. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_security_confirm

`gskills propose` paused because your `--summary` or `--repro` text mentions security-vulnerability terms and neither `--security` nor `--not-a-security-report` was specified. **Fix:** re-run with `--security` if you are reporting a security vulnerability (redirects to GitHub Security Advisories), or pass `--not-a-security-report` to continue drafting a public skill improvement. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_ambiguous_copy

`gskills propose` refused because more than one differing local copy of the named skill exists across discovered roots and `--from` was omitted. **Fix:** re-run with `--from <skill-dir>` using one of the paths printed in the error output. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_bundle_write_failed

`gskills propose` could not safely stage the local bundle under `~/.gskills/proposals/` (for example, `~/.gskills/proposals` is a symbolic link, is not writable, or atomic directory staging failed). **Fix:** ensure `~/.gskills/proposals` is a plain user-owned directory (not a symbolic link) with write permissions, then retry. **Recovery:** inspect `~/.gskills/proposals/` for any leftover temporary staging folders and retry. **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_propose_unexpected

`gskills propose` hit an unexpected internal error. **Fix:** inspect the `0600` scrubbed trace file under `~/.gskills/traces/` (or scrubbed inline detail under `--dry-run` / `--list`), verify local config and permissions, and retry. **Recovery:** read-only invocations (`--dry-run`, `--list`) write nothing; non-dry-run failures leave existing bundles untouched (`side_effects: unknown` on unexpected crash). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_privacy_blocked

`gskills lesson vet` refused because the outbound firewall, extracted `--repo` symbol scan, or `0600` redaction denylist matched source-repo identifiers, routes, tables, env vars, internal hosts, credentials, hidden/bidi Unicode, or sensitive filenames, or because a configured denylist file was symlinked, had permissions looser than `0600`, or could not be decoded as UTF-8. Matched values and sensitive filenames (`[redacted-file-#N]`) are never echoed. **Fix:** remove or generalize the flagged lines/filenames (or `chmod 600` the denylist file when prompted) and retry. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_denylist_missing

`gskills lesson vet` refused because the mandatory `--repo <project-root>` source repository was omitted, missing, symlinked, empty, or unreadable, or because an explicitly passed `--denylist <file>` was missing. `gskills lesson vet` never fails open without source-repo symbol extraction. **Fix:** pass `--repo <project-root>` pointing at a readable non-symlink source repository (and verify any `--denylist` path exists as a regular `0600` file) and retry. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_schema_invalid

`gskills lesson vet` refused because the lesson folder, `SKILL.md` frontmatter, `lib/boundary-lint.mjs` boundary check (multiline description, negative clause in `when_to_use`, or catch-all phrasing), or additive `provenance.v1` `lesson` metadata (`invariant`, `counterexample`, `compatibility`, `access_scope`) failed validation. **Fix:** repair the flagged frontmatter, boundary, or CLI metadata fields and retry. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_safety_blocked

`gskills lesson vet` refused because the offline Layer-1 safety-diff audit (`lib/gate/safety-diff.mjs`) flagged unsafe structural, prompt-injection, or script-capability findings in the lesson bundle. Raw snippets are never echoed. **Fix:** inspect the flagged rule IDs, remove the unsafe content or script capability, and retry. **Recovery:** nothing was written or staged (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_bundle_write_failed

`gskills lesson vet` could not safely stage the inert lesson bundle under `~/.gskills/lessons/staged/` (for example, a parent directory is a symbolic link, is not writable, or atomic staging failed). **Fix:** ensure `~/.gskills/lessons/staged` is a plain user-owned directory (not a symbolic link) with write permissions, then retry. **Recovery:** inspect `~/.gskills/lessons/staged/` for any leftover temporary staging folders and retry. **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_ambiguous_rev

A lesson revision prefix matched more than one revision or was too short to disambiguate safely. **Fix:** specify the full 64-character `content_sha256` or a longer unique hex prefix and retry. **Recovery:** nothing was changed (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_revocation_store_invalid

The local lesson revocation store (`~/.gskills/lessons/revocations.json`) is missing, corrupt, symlinked, or stale past its freshness TTL, so scoped lessons fail closed while public catalog skills remain available. **Fix:** repair or refresh `~/.gskills/lessons/revocations.json` and retry. **Recovery:** scoped lessons remain blocked until the revocation store is valid (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_scope_bindings_invalid

The local workspace scope bindings file (`~/.gskills/private/scope-bindings.json`) is corrupt, symlinked, unreadable, or has permissions looser than `0600`, so scoped lessons fail closed while public catalog skills remain available. **Fix:** restore `0600` permissions or repair JSON syntax in `~/.gskills/private/scope-bindings.json` and retry. **Recovery:** scoped lessons remain blocked while public catalog skills remain available (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_scope_unbound

The current repository workspace is not bound to an authorized tenant for scoped lesson access. **Fix:** bind the workspace to an authorized tenant before requesting scoped lessons. **Recovery:** nothing was changed (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_unavailable

The requested lesson could not be served safely at load time (for example, its on-disk canonical digest no longer matches its vetted `provenance.json` digest, its vault path failed symlink containment, or the revocation store is invalid/stale). **Fix:** re-admit or re-index the lesson, or run `gskills lesson refresh-revocations`, then retry. **Recovery:** nothing was changed (`Changes made: none`). **Retries:** not safe to retry unchanged (`retries_safe: 0`).

## gskills_lesson_unexpected

`gskills lesson` hit an unexpected internal error. **Fix:** inspect the `0600` scrubbed trace file under `~/.gskills/traces/` (or scrubbed inline detail under `--dry-run`), verify local config and permissions, and retry. **Recovery:** read-only invocations (`--dry-run`) write nothing; non-dry-run failures leave existing staged bundles untouched (`side_effects: unknown` on unexpected crash). **Retries:** not safe to retry unchanged (`retries_safe: 0`).


## gskills_doctor_resolver_health

A resolver-only harness has an unhealthy carrier state reported by `gskills doctor`: a pending gateway restart (`pending_restart`), missing hooks or extension registration, a missing or corrupt catalog index, a failed keyless offline shadow resolve probe, or persistent runtime errors over the last 24 hours. Nothing was changed. Follow the printed fix line (restart the gateway, rebuild the catalog index, or re-run the installer).


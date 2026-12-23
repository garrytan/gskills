# Troubleshooting

Every gskills error prints what failed, a command to fix it, what the failure left behind and whether it is safe to retry. [ERRORS.md](../lib/install/ERRORS.md) explains each error code. Add `--json` to any `gskills` or `install.mjs` command to get the same fields as one JSON line. The one exception is the missing-Bun message, which comes before gskills itself can run.

**`gskills: command not found`.** The command is in `~/.bun/bin`. Add it to your PATH (`export PATH="$HOME/.bun/bin:$PATH"` in your shell's startup file) and open a new terminal.

**The agent doesn't seem to know about the skills.** Start a new session: Claude Code and Codex read skills and hooks when a session starts. Then run `gskills status`. If it says a harness's hooks are missing, run `./install.mjs` again from your gskills checkout.

**Using gskills hooks alongside other Claude Code or Codex hooks.** gskills adds its own hook entries to `~/.claude/settings.json` and `~/.codex/hooks.json` without removing hooks you or other tools already registered. When an event fires, Claude Code and Codex run each registered hook in its own process: every hook reads the event from stdin and prints its own JSON output to stdout, and gskills hooks always exit `0` so they do not block other hooks or turns. If another tool edits those files and a hook stops working or a config file breaks, run `gskills doctor` to check that your settings and Codex config still load cleanly, and `gskills status` to see whether gskills' hooks are still wired. If another tool overwrote gskills' entries, run `./install.mjs` again from your gskills checkout to put them back alongside the other tool's hooks.

**A skill I expected didn't show.** See [Which skills the agent sees, and why](skill-resolver.md). The quickest fix is to name the skill in your message.

**`GSKILLS_BUN_MISSING`.** Install Bun with `curl -fsSL https://bun.sh/install | bash`, open a new terminal and run the installer again.

**`GSKILLS_GBRAIN_MISSING`.** Install GBrain with `bun install -g github:garrytan/gbrain#stable`, then configure it and run `gskills link-brain`. A standalone install does not need GBrain. For hosted thin-client installs (`GSKILLS_REMOTE_*`), see [Remote GBrain MCP](remote-gbrain.md).

**`GSKILLS_GBRAIN_TOO_OLD`.** `--yes` doesn't upgrade GBrain. Upgrade it with `bun install -g github:garrytan/gbrain#stable`, or pass `--standalone` (`--no-brain`) to install without GBrain.

**`GSKILLS_CLAUDE_TOO_OLD`.** gskills' plugin needs Claude Code 2.1.292 or newer. Run `claude update` and run the installer again, or pass `--skip-harness claude-code` to install for your other harnesses only. Nothing was changed.

**`GSKILLS_GBRAIN_RUNTIME_ERROR`.** The `gbrain` binary was found, but `gbrain --version` failed to start or crashed (for example because an older `bun` on `PATH` shadowed `~/.bun/bin/bun` or a native runtime dependency failed). The error names the exact `gbrain` path, every Bun candidate tested, and the underlying exit code and stderr. Fix the GBrain/Bun runtime, put `~/.bun/bin` ahead of older `bun` copies on `PATH`, or run `install.mjs --standalone` (`--no-brain`).

**`GSKILLS_MIGRATE_STALE` or `GSKILLS_MIGRATE_FAILED`.** `GSKILLS_MIGRATE_STALE` (exit 7) means Codex skills or gskills state changed between `--migrate-codex preview` and `--migrate-codex apply`; run preview again for a fresh confirmation token. `GSKILLS_MIGRATE_FAILED` means an apply failed and rolled back to the exact prior Codex symlinks and state.

**`GSKILLS_HARNESS_NOT_FOUND`.** Neither `claude` nor `codex` is on your PATH, or the one you named with `--harness` isn't. Install it, or name the one you have.

**`GSKILLS_PARTIAL_INSTALL`.** An install or rollback stopped part way, or `~/.gskills/install-journal.json` is unreadable. For an interrupted install (`install_interrupted`), run `./install.mjs --resume` to finish or `gskills rollback` (`./install.mjs --rollback`) to undo. For an interrupted rollback (`rollback_in_progress`), re-run `gskills rollback` (never `--resume`). When rollback reports manual host steps (`rollback_incomplete`), run the printed commands and finish with repeatable `gskills rollback --host-steps-done <op-id>`. When the journal is corrupt or not a regular file (`untrusted`), inspect it or move it aside with `gskills rollback --quarantine-journal --yes` (which permanently clears undo history). See [Roll back](uninstall.md) before running rollback after a stopped install.

**`GSKILLS_UPGRADE_CONFLICT`.** You edited a skill that the upgrade also changes, the edit isn't saved in your history, and there was no terminal to ask in. The difference is in `~/.gskills/upgrade-diffs/`. Run the upgrade again with `--keep-mine` or `--take-upstream`.

**`GSKILLS_MINE_MERGE_CONFLICT` or `GSKILLS_MINE_BASE_UNKNOWN`.** A new release changes a skill you edited, and gskills couldn't merge it into yours: the changes clash, or gskills doesn't know which version your edit started from. Your version stays and nothing is lost; the difference is in `~/.gskills/upgrade-diffs/<skill>.patch`. Ask your agent to use the upstream-skill-sync skill, which merges it with you and applies it with `gskills mine merge <skill> --apply <folder>`, or keep yours with `gskills mine merge <skill> --decline`.

**`GSKILLS_ROLLBACK_BUSY` or `GSKILLS_ROLLBACK_BLOCKED` on `skill-index/<catalog>`.** Current gskills releases ignore ephemeral catalog markers (`stat-check`, `stale.stamp`, `build.log`, and their temp files) and allow verified resolver index rebuilds without `--force`, while acquiring catalog `O_EXCL` leases (`skill-index/<catalog>/lock`), re-validating after lease acquisition, writing `receipt.json` last, and protecting `source.json` byte-for-byte. If a build is actively running, rollback pauses and exits with `GSKILLS_ROLLBACK_BUSY` (retryable; wait for the build to finish and re-run `gskills rollback`, never `--resume`). If `source.json` was modified or an unexpected/edited file or symlink exists in the catalog, rollback stops with `GSKILLS_ROLLBACK_BLOCKED`; if a required backup is missing, rollback stops without suggesting `--force`.

**Legacy v1.0.2-only workaround (`GSKILLS_ROLLBACK_BLOCKED` on `skill-index/<catalog>`).** Only needed when running the older `v1.0.2` CLI: in `v1.0.2`, using a skill once can write a regular `stat-check` file inside `skill-index/<catalog>` and cause `gskills rollback` to mistake it for an edit. Close your agent, wait for any index build to finish (confirm no `lock` file is active in that catalog folder), back up the named folder outside the install, move only a regular `stat-check` file out, and preview rollback without `--force`:

```bash
# Replace <catalog> with the catalog name reported by gskills rollback (for example, codex-user or claude-code-plugins)
CATALOG="<catalog>"
GSKILLS_DIR="${GSKILLS_HOME:-$HOME/.gskills}"
BACKUP_DIR="$HOME/gskills-index-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
cp -R "$GSKILLS_DIR/skill-index/$CATALOG" "$BACKUP_DIR/"

# Inspect the catalog folder; never remove lock or symbolic links
ls -la "$GSKILLS_DIR/skill-index/$CATALOG"
if [ -f "$GSKILLS_DIR/skill-index/$CATALOG/stat-check" ] && [ ! -L "$GSKILLS_DIR/skill-index/$CATALOG/stat-check" ]; then
  mv "$GSKILLS_DIR/skill-index/$CATALOG/stat-check" "$BACKUP_DIR/stat-check.moved"
fi

# Preview before rolling back (do not pass --force)
gskills rollback --dry-run
```

If you are unsure, the catalog was rebuilt (`index.bin` or `receipt.json` changed), or `gskills rollback --dry-run` still refuses, keep your copy in `$BACKUP_DIR` and wait for the fix rather than forcing the rollback.

**`GSKILLS_ROLLBACK_BLOCKED` after an upgrade that merged.** You saved a new version of a skill the upgrade merged into, so a rollback would put the older one over it. The message names those versions. `gskills rollback --force` rolls back anyway; the later versions stay in `gskills mine log <skill>`.

**`GSKILLS_DOCTOR_CLAUDE_PLUGIN` (`gsk@gsk-local ⚠ partly loaded` / `Path escapes plugin directory`).** Claude Code rejects symbolic links inside `~/.gskills/claude-marketplace/plugins/gsk` that point outside the plugin directory. Run `gskills mine refresh` (or `gskills sync`) to materialize linked skill folders as plain copies inside the plugin directory and update `gsk@gsk-local`. Remove any hand-created symlinks inside `~/.gskills/claude-marketplace/plugins/gsk`.

**`GSKILLS_PLUGIN_EDIT_CONFLICT`.** You edited a skill in two places, `~/.gskills/skills/<skill>` and the copy Claude Code loads in `~/.gskills/claude-marketplace/plugins/gsk/skills/<skill>`, and the two differ. Nothing was changed. Copy the version you want over the other, then run the same command again.

**Another gskills command is running.** Install, add, remove, rollback, level, `gskills guard sync`, and background local index refreshes share `~/.gskills/install.lock` so only one changes the install at a time. Wait a few seconds for the running process to finish, then retry the command. Never delete `~/.gskills/install.lock` while its process is still running—gskills automatically clears stale locks once a dead process has exited.

**`gskills mine` saved nothing, or held a skill back.** Run `gskills mine status`: it names each skill of your own and why it isn't saved. `GSKILLS_MINE_FLAGGED` means the skill has something that looks like a key, an email address, a phone number or a home-folder path, at the file and line it names; its files wait in `~/.gskills/held/`, outside the repository, until you take that text out and run `gskills mine save <skill>` (or keep it on this machine only with `gskills mine keep-local <skill>`). `GSKILLS_MINE_COPIES_DIFFER` means you edited the skill differently in `~/.gskills/skills` and in the copy Claude Code loads; both wait in `~/.gskills/held/`, and `gskills mine save <skill> --from claude-code` (or `--from codex`) keeps one. `GSKILLS_MINE_NO_GIT` means git isn't installed. `GSKILLS_MINE_DETACHED`, `GSKILLS_MINE_MERGE_IN_PROGRESS` and `GSKILLS_MINE_DIRTY` mean someone ran git by hand in `~/.gskills/mine`; the message gives the git command that puts it back. `GSKILLS_MINE_NEEDS_PERSON` (exit 6) means `gskills mine forget` (with `--confirm <digest>`) or `gskills mine sync include` (with `--confirm <review-id>`) needs a person to confirm in a terminal outside the agent; `GSKILLS_MINE_REVIEW_STALE` means something changed or the review expired, so run `--dry-run` again; `GSKILLS_MINE_TRACK_COLLISION` means a skill name matched more than one tracked source (or both an installed skill and a tracked folder), so pass the `trk-...` source id or `skills/<name>` instead; `GSKILLS_MINE_WAITING` (exit 4) means `gskills mine sync include` is waiting on your `--dry-run` review and `--confirm <review-id>`; `GSKILLS_MINE_OPENCLAW_UNSUPPORTED` (exit 2) means that command is not yet supported on OpenClaw hosts (`gskills mine status`, `gskills mine save`, `gskills mine merge` for installed skills in `$GSKILLS_HOME/skills`, `gskills mine log`, `gskills mine diff`, `gskills mine restore host/...`, `gskills mine keep-local`, `gskills mine unkeep`, `gskills mine off|on`, `gskills mine host ...`, and `gskills mine help` work), and `GSKILLS_MINE_HOST_*` codes (`_ROOTS_STALE`, `_ROOTS_UNREADABLE`, `_NO_ROOTS`, `_UNREADABLE`, `_CHANGING`, `_LINKED`, `_OWN_GIT`, `_TOO_LARGE`, `_WRONG_USER`, `_PARTIAL` exit 1, `_NOTHING_SAVED` exit 4, `_ROLLED_BACK` exit 1 from the rollback launcher stub, plus `_LIVE_CHANGED` and `_PUTBACK_FAILED` from operator-run put-back and undo scripts) describe OpenClaw host capture and restore conditions without modifying any OpenClaw folder from gskills itself. When a scheduled save collides with a running install, it exits non-zero with `GSKILLS_MINE_BUSY` (silent on stderr under `--quiet` while the last successful save is within twice the schedule interval, or 2 hours without one, printing its fix past that bound). See [Your own skills and harness tracking](my-skills.md) and [ERRORS.md](../lib/install/ERRORS.md).

**Following a source fails.** `GSKILLS_FOLLOW_SOURCE_INVALID` means the address isn't one gskills takes; give `<owner>/<repo>` or the plain `https://` address, never one with a token in it, and add `--auth gh` for a private repository. `GSKILLS_FOLLOW_FETCH_FAILED` names its cause (offline, not found or private, a missing ref, a redirect); `GSKILLS_FOLLOW_NO_SKILLS` lists the folders it searched, so point `--path` at the one holding the skills; `GSKILLS_FOLLOW_TOO_BIG` names the limit, and `--path` with one skill's folder fetches less. `GSKILLS_FOLLOW_GH_MISSING`, `GSKILLS_FOLLOW_GH_SIGNED_OUT` and `GSKILLS_FOLLOW_AUTH_SCOPE` give the `gh` command to run. None of them changes your installed skills, so never run `install.mjs --resume` for them. See [Following other people's skills](following.md).

**A skill is refused.** `GSKILLS_FOLLOW_REFUSED` from `gskills follow`, or `GSKILLS_CHECK_REFUSED` from `gskills check`, lists each refused skill with its rule ids, file and line. [What a followed skill can and cannot do](following.md#what-a-followed-skill-can-and-cannot-do) says what each rule means. There is no way to load a refused skill through gskills; ask its author, or skip it. `GSKILLS_CHECK_INCOMPLETE` means a folder couldn't be read, so the check isn't clean yet; the output names the folder. These commands only read, so there is nothing to undo.

**A follow asks for a terminal, or stopped part way.** `GSKILLS_NEEDS_PERSON` means the yes has to be typed in a terminal outside your agent; run the command it prints there. `GSKILLS_FOLLOW_DIGEST_STALE` means something changed since you looked; run the `--dry-run` command it gives and look again. `GSKILLS_FOLLOW_NAME_TAKEN`, `GSKILLS_FOLLOW_PATH_TAKEN`, `GSKILLS_FOLLOW_PATH_ESCAPE` and `GSKILLS_FOLLOW_DIRS_FULL` stop before anything changes and say which `--skip`, `--replace` or `--harness` gets past them. `GSKILLS_FOLLOW_DRIFT` means you edited a followed copy and gskills couldn't save it to your history first; copy it out with the `cp -R` command it gives, fix what it names, and run the command again. `GSKILLS_FOLLOW_NOW_REFUSED`, after an update of gskills, means a followed skill no longer passes the check and was unloaded; `gskills follow report-refusal <source>` drafts a report for its author. `GSKILLS_FOLLOW_INCOMPLETE` names a review id: `gskills follow status <review id>` shows what finished, and `gskills follow --resume <review id>` or `--undo <review id>` finishes or undoes it. None of these touches the install journal, so never run `install.mjs --resume` for them.

**The session-start brief has no mail or calendar in it.** Connect them with `gbrain google setup`; see [Connect your mail and calendar](mail-and-calendar.md). If it worked for a week and then stopped, check whether your Google app has user type External and publishing status Testing: Google expires its access after 7 days.

**Grok Build `plugin update` leaves installed skills stale.** Grok Build 1.0.104 prints `local symlink, already live` on `grok plugin update gsk` without refreshing copied files. gskills checks the installed package digest after `grok plugin update`, automatically falls back to an owned `grok plugin uninstall gsk` + `grok plugin install <dir> --trust`, and preserves your `disabled` setting if you had disabled `gsk`. If `gskills doctor` still reports a stale copy, rerun `install.mjs --harness grok --yes`.

**Muse Code launcher is cold (`Muse Code launcher found but not initialized`).** Muse Code's v4 launcher downloads its native binary on first use. gskills checks the launcher before invoking `muse` so installs and `gskills doctor` never trigger a surprise download; run `muse --version` once while online, then run `install.mjs --harness muse`.

**Muse Code 32 KB `skills_catalog` warning.** Muse Code compacts loaded skill descriptions once total startup metadata exceeds 32 KB (the default 113-skill standalone pack — 138 across all sets — plus Muse's built-in skills exceeds 32 KB). Run `gskills sets` and narrow installed sets with `gskills remove <set>` (or reinstall selectively with `install.mjs --harness muse --set <name>`) to keep the skills you use most under 32 KB.

**Foreign `gsk` plugin conflict (`GSKILLS_PLUGIN_CONFLICT`).** Grok Build or Muse Code already has a `gsk` plugin whose source path is outside this gskills home. gskills refuses to overwrite or uninstall it. Remove or rename the conflicting `gsk` plugin first, or skip that harness with `--skip-harness grok` (or `muse`).

**Codex hooks are not firing in headless runs.** Start an interactive Codex session and approve gskills' new or changed hook commands in `/hooks`. In `gskills status --json`, `hooks_approved: false` means no trust entry was found. `null` means gskills could not verify approval for these commands; another hook's trust entry does not count.

**Missing skill credentials (`MissingEnvError`, `gskills status`).** `gskills status` (and `gskills status --json`) lists which installed skills need API keys, CLI sign-ins, or linked GBrain connectors, reporting required environment variable names and the active backend without printing secret values. When a skill helper throws `MissingEnvError`, set the named environment variable in your shell or host configuration (or link GBrain for `via: gbrain_connector` skills) and rerun. See [Credentials and skill frontmatter](credentials.md).

**`@gskills/core` credential and YAML parser errors.** Library consumers integrating `@gskills/core/credentials` or `@gskills/core/yaml` can handle these typed error codes:

- `credential_invalid_requirement`: a `credentials:` requirement failed validation (invalid `provider` slug, `kind`, or requirement array shape).
- `credential_backend_unavailable`: a configured external credential backend could not be reached or timed out (built-in `GBrainCliCredentialProvider` degrades cleanly to `backend_unavailable` readiness with a scrubbed `cause` rather than crashing or reporting a false `ready`).
- `credential_provider_error`: a credential provider encountered an unexpected failure while inspecting readiness.
- `YamlLimitError` / `YamlAliasBoundError`: a `SKILL.md` frontmatter block exceeded the 64 KiB byte limit, nested deeper than 8 levels, or used YAML anchors/aliases.

**Something else.** For a failure the installer can't name during a command that changes the install, it writes a scrubbed trace under `~/.gskills/traces/`, and `./install.mjs --rollback` restores every file the last install's journal recorded. Read-only commands (`gskills doctor`, `status`, `sets`, `skills resolve`, `skills tree`, and `--dry-run` previews) never write trace files or modify the install; they report `Changes made: none` with scrubbed inline details.

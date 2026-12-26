# Go back or uninstall

## Go back to an earlier release

Run these from your home folder, with the release you had in place of `<tag>`, for example `v1.1.0`:

```bash
git clone --sparse --depth 1 --branch <tag> https://github.com/garrytan/gskills.git ~/gskills-back
git -C ~/gskills-back sparse-checkout set --no-cone '/*' '!/bench/results/'
~/gskills-back/install.mjs --release <tag> --expect-commit "$(git -C ~/gskills-back rev-parse HEAD)" --yes
```

This runs that release's own installer, so gskills' program goes back along with its skills and hooks. The skills you edited, your own skills and the ones you turned off stay as they are ([Install a named release](install.md#install-a-named-release)). If you set `--harness` or `GSKILLS_HOME` when you installed, give them to `install.mjs` again. Afterwards you can delete `~/gskills-back`.

**Still on v1.1.0 or older?** Use these steps too, not `gskills rollback`. That command undoes only the last change, which can be a `gskills add` you ran after the update.

**Going back to v1.0.2 or older?** If an update stopped part way, run `gskills sync` first. Then take gskills out of your tools, naming each one you use it with:

```bash
gskills uninstall --harness claude-code,codex,gemini --yes
```

Then give `install.mjs` above the same `--harness` list. Skip this for OpenClaw, which doesn't need it. Those releases don't recognise the newer hook lines in your tools' settings: without this step they add their own next to them, and leave the newer ones behind when you uninstall. It keeps your skills and what you turned off. An edit that is only in the copy Claude Code loads goes to a `gskills-kept-` folder in your home, and it prints where; with autosave on, it's in your own copy of the skill too. v1.0.0 has no `gskills skills off`, so it puts the skills you turned off back.

`--expect-commit` also keeps you there: the scheduled `gskills sync` then only says that a newer release is out. When you want updates again, run `gskills sync` yourself, or install a newer release.

You can also run a newer installer with `--release <tag>`. That puts the earlier skills back but keeps the newer gskills program, and scheduled syncs leave it there too.

gskills keeps no copy of the release it replaced, and there is no `gskills rollback` any more. To undo something smaller:

- `gskills add` or `gskills remove`: run the other one.
- `gskills mine undo`, `restore`, `drop`, `add` and `keep-local`: every version of your own skills stays in your history, so `gskills mine log <skill>` lists them and `gskills mine restore <skill> <version>` puts one back.
- `gskills follow` or `gskills unfollow`: `gskills follow --undo <review id>`.
- A first install: uninstall it, as below.

Copies that an older gskills saved in `~/.gskills/journal/`, or in a `gskills-kept-` folder in your home, stay where they are, also when you uninstall.

## Uninstall

```bash
gskills uninstall
```

This removes the installed skills and gskills hooks. It keeps GBrain, your brain and GBrain's own hooks. It first lists what it will remove and asks once; `--yes` skips the question, and with no terminal to ask in it stops unless you pass `--yes`. `--dry-run` prints whether it would run a full uninstall or a scoped `--harness` detach, and for Grok Bot which workflows it would remove, keep or move, without changing anything (add `--json` for one JSON line).

Skills and settings you changed or added go to `~/gskills-kept-<timestamp>`. Edits in gskills' own files, and anything you save while the uninstall runs, go to `~/.gskills/kept-edits/`. It prints both folders and never deletes them. Close programs that still have a gskills file open first: what they save after the uninstall is lost.

It removes:

- `~/.gskills` (skills, settings, the install receipt and the release manifest; not your choice about usage counts, as below) and the `gskills` command in `~/.bun/bin` (`$BUN_INSTALL/bin` if you set `BUN_INSTALL`), unless that command runs another gskills home's copy of gskills (the `cli.mjs` path it runs, after following links, belongs to another home), which it leaves alone. On a gateway-linked OpenClaw home, uninstall first asks OpenClaw where its agents' workspaces are now, and changes nothing if OpenClaw can't answer or a workspace is inside the gskills folder (on a standalone workspace install, it checks the recorded standalone workspace and OpenClaw folders for overlap without querying OpenClaw's agents).
- **OpenClaw:** on a gateway-linked install, gskills' folder in OpenClaw's `skills.load.extraDirs`, taken out with `openclaw config` before anything else is removed; every other entry stays, and the list is left empty when it was the only one. The `gskills-update-notice` plugin goes too, with `openclaw plugins uninstall`; if OpenClaw won't let go of it, uninstall prints the command. A relative entry stays too; when it names gskills' folder from the shell's working folder, uninstall prints the command that takes it out, and if OpenClaw won't make the change, nothing is removed. On a standalone workspace install (`--openclaw-workspace` or no GBrain), uninstall leaves OpenClaw's gateway config untouched and removes only the managed skills, `lib/`, and `config/` files gskills recorded in that workspace (keeping unrelated files and any locally edited workspace `lib/` or `config/` files). The gateway is not restarted. The differences it wrote to `diffs/` go too; other files there stay, and when `diffs/` is a symbolic link it is left as it is. Uninstall also removes gskills' generated scheduled-save launcher at `$GSKILLS_HOME/bin/gskills-mine-save` (leaving a user-written file at that path alone), leaves any operator-installed cron entry or systemd user timer untouched, and prints the commands that remove them.
- **Claude Code:** the `gsk@gsk-local` plugin (when installed in plugin mode), its local copies, the `claude-code-user` index (when installed with `--resolver-only`), and gskills' three hooks and the ask-first rules gskills wrote in `~/.claude/settings.json` (your own rules and foreign hooks stay).
- **Codex:** gskills' two hooks in `~/.codex/hooks.json`, their approval records, if any, in `~/.codex/config.toml` (gskills never approves the new hooks), the `approval_mode` entries gskills guard wrote there (only those still as gskills wrote them; an `approval_mode` of yours that `gskills guard lock` replaced goes back to your value), and, on a linked install, gskills' folder in GBrain's `skills.resolver.per_harness.codex.dirs`.
- **Grok Build:** the `gsk` plugin registered from `~/.gskills/plugins/grok/gsk` (verified by ownership in `~/.grok/installed-plugins/registry.json`, removed with `grok plugin uninstall gsk`, leaving any foreign `gsk` plugin alone) and `~/.gskills/plugins/grok`. If `grok` is not on PATH during uninstall, gskills keeps the ownership record in `~/.gskills/state.json`, prints the exact leftover paths and retry command, and exits 1 so you can finish cleanly once `grok` is back on PATH.
- **Grok Bot:** on scoped `gskills uninstall --harness grok-bot --yes`, removes only unedited managed workflow folders in `workflows_dir` and leaves locally edited workflows, unmanaged folders, and `~/.gskills` intact (add `--dry-run` to preview first). On full `gskills uninstall --yes`, removes unedited managed workflows and moves locally edited workflows into `~/gskills-kept-<timestamp>/grok-bot/<slug>` so no workflows remain indexed with dangling script paths after `~/.gskills` is removed.
- **Muse Code:** in plugin mode, the `gsk` plugin registered from `~/.gskills/plugins/muse/gsk` (verified by ownership in `$XDG_DATA_HOME/muse/plugins/installed.json`, removed with `muse plugins remove gsk --json` without `--delete-data` so user plugin data is never deleted) and `~/.gskills/plugins/muse` (deferred if `muse` is missing or cold). In `--resolver-only` mode, gskills removes only its own hooks from `$XDG_CONFIG_HOME/muse/settings.json` (preserving your other settings and hooks) and deletes the `muse-user` index without touching any Muse plugin.
- **Gemini CLI:** gskills' `BeforeAgent`, `SessionStart`, and `AfterTool` hooks in `$GEMINI_CLI_HOME/.gemini/settings.json` (default `~/.gemini/settings.json`) and the `context.includeDirectories` entry gskills added for `$GSKILLS_HOME/skills`. Your own Gemini CLI settings, hooks, and other `includeDirectories` entries stay untouched.
- **Pi:** gskills' managed files inside `<agentDir>/extensions/gskills-resolver/` (verified against their recorded SHA-256 digests in `state.json`). Files edited after install or entries with missing recorded digests are never deleted blindly—uninstall preserves them and prints the exact leftover paths so you stay in control. GBrain's `gbrain-skill-resolver` extension and `~/.gbrain/skill-index/pi-user` are never modified.
- **Followed skills:** every source you follow with `gskills follow`: its plugin in the `gskills-follows` marketplace in Claude Code, `~/.gskills/followed` and its entry in GBrain's Codex folder list (only if gskills added it), and the follow records and caches in `~/.gskills/follow`.
- On linked installs, gskills' pinned skills in GBrain, and the session budget of 8000 if the installer set it and you haven't changed it since. On OpenClaw that is only the pins gskills added and recorded, each only while it is still as gskills added it; the host's own pins stay.

On a standalone install, uninstall needs no GBrain binary. It removes the default local resolver settings, installed catalogs and routing history. Edited resolver settings are saved with your other edited files. A separate resolver folder selected with `GSKILLS_STATE_ROOT` stays where it is.

On a linked install it rebuilds GBrain's skill catalogs without gskills, including the OpenClaw skill resolver's index when the resolver is installed.

It keeps what you changed or added in `~/.gskills`: a skill you edited, in `skills/` or in the copy Claude Code loads (`claude-marketplace/plugins/gsk/skills/`), anything you added to `skills/`, a settings file you edited, the earlier copies the installer set aside in `set-aside/`, and a followed skill you edited. Before removing anything it copies those to a new folder in your home that only you can open, `gskills-kept-<date and time>`, and prints its path. `skills/conventions/` is GBrain's copy, which every install replaces, so it isn't kept. If `~/.gskills` holds files gskills didn't write, it leaves the folder and names them. The history of your own skills that `gskills mine save` keeps in `~/.gskills/mine`, the copies held back in `~/.gskills/held/`, any restored archives in `~/.gskills/restored/`, and local source-path mappings in `~/.gskills/private/sources.json` stay where they are when `~/.gskills/mine` exists: uninstall saves your skills to that history first, and says that it kept them. A later install starts from them: the copies it writes read as gskills' own until you edit them again.

Your choice about [usage counts](telemetry.md) stays in `~/.gskills/telemetry/choice.json`, so that a later install doesn't turn on what you turned off. When you never chose, it writes down that they are off. When gskills was in another folder than `~/.gskills`, a small file `~/.local/state/gskills/installed-before` also stays, for the same reason. Everything else about the counts is deleted.

It is safe to run twice: the second time it says there is nothing to remove. It changes nothing while an install is unfinished (run the same install command again first, or pass `--force`), or, for a linked install, when it can't find the `gbrain` command it needs to take gskills out of GBrain's settings. If you set `GSKILLS_HOME` when you installed, set it again before you run `gskills uninstall`. If a GBrain command fails part way, it prints the commands to run yourself and exits with 1. If it can't take gskills' guard rules, hooks or followed plugins out of `~/.claude/settings.json` or `~/.codex/config.toml` (for example, the file is a symbolic link or can't be read), it says gskills is partly uninstalled, keeps `~/.gskills/state.json` and the cleanup records it still needs, lists what to fix, and exits with 1; fix those, then run `gskills uninstall --yes` again.

### Automatic sync schedule

- `gskills uninstall --yes` acquires `sync.lock` before `install.lock`, removes any registered `launchd`/`systemd`/`cron` sync trigger BEFORE deleting `~/.gskills`, cleans `~/.gskills/bin/gskills-sync`, `~/.gskills/app-generations`, `~/.gskills/sync`, and per-home run logs, and copies any in-progress staged merge work into `~/gskills-kept-*`. If OS trigger removal fails, uninstall aborts without deleting `~/.gskills` (`GSKILLS_SYNC_SCHEDULE_REMOVE_FAILED`) and prints the exact raw removal command (pass `--force` to override).
- Partial `gskills uninstall --harness <name> --yes` always performs a scoped detach—even when detaching the last remaining harness—leaving `~/.gskills` intact (`all_harnesses_detached: true`, which causes `gskills sync` to short-circuit cleanly) until you run a full `gskills uninstall --yes`, keeping the sync schedule active for remaining harnesses, and refreshing the sync launcher. On resolver-only OpenClaw installs, detach verifies `gskills-skill-resolver` ownership across `plugins.installs`, `plugins.load.paths`, `extensions/`, and `openclaw plugins inspect` before mutating OpenClaw config or staged files—failing closed when a separate plugin owns that id or ownership cannot be verified (never touching unrelated plugins, never creating `plugins.allow`, and preserving adjacent unmanaged files in the plugin directory)—keeps `~/.gskills/lib-bundles` and `~/.gskills/plugins` while a deferred detach retry is pending, and removes them on clean full uninstall.

Two things stay as they are. GBrain's skill resolver stays on, because GBrain may load your own skills through it; `gbrain setup claude-code --skill-loading off` (or `codex`) turns it off. Installs from before this command don't record whether they set the session budget, so the 8000 budget stays: `gbrain config unset skills.resolver.session_token_budget` puts GBrain's default back.

Start a new session afterwards. If Codex asks you to review its remaining hooks, check that they are GBrain's and approve them.

# Install and upgrade

## What you need

- One or more supported harnesses on your PATH: Claude Code (`claude`, 2.1.292 or newer), Codex (`codex`), Hermes Agent (`hermes`, tested `>=2026.8.3`), Grok Build (`grok`, tested `>=1.0.104 <2.0.0`), Muse Code (`muse`, tested `>=1.4.25 <2.0.0`), Gemini CLI (`gemini`, tested `>=0.68.0 <2.0.0`), or Pi (`pi`, tested `>=1.5.0 <2.0.0`, explicit `--harness pi`).
- [Bun](https://bun.sh), 1.4 or newer on Windows. GBrain and gskills both run on it. The installer checks for it first and tells you the command if it is missing. It uses `~/.bun/bin/bun` when Bun is installed there but isn't on your PATH.
- [Node.js](https://nodejs.org) 20.11 or newer. The skills' own commands run as `node skills/...`.
- Git, to download gskills.
- Optional: [GBrain](https://github.com/garrytan/gbrain) 0.60.849.0 or newer for brain-backed skills. See [Upgrade GBrain](#upgrade-gbrain) if yours is older.

## Install

```bash
git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills
git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/'
~/gskills/install.mjs --yes --release stable
```

The second line leaves out the published benchmark results, about 660 MB that no install uses. To get them, run `git -C ~/gskills sparse-checkout disable`. To take them out of a copy you already have, run the second line there; later updates keep skipping them.

`stable` is the newest released version, and `--release stable` checks it before installing and records its version, so `gskills status` can name it. The checkout is on that release, not on a branch, so a plain `git pull` doesn't work in it: use the command under [Upgrade](#upgrade).

On a fresh install, the installer uses every auto-detected harness it finds on PATH (`claude`, `codex`, `hermes`, `grok`, initialized `muse`, and `gemini`); pass `--skip-harness <name>` to leave one out, or `--harness claude-code,codex,hermes,grok,muse,gemini,pi` to pick specific harnesses (`pi` requires explicit `--harness pi`). Use `--resolver-only` / `--no-resolver-only` (or comma-scoped `--resolver-only=<ids>` / `--no-resolver-only=<ids>`) to control resolver-only mode per harness. For Hermes profile targeting, low-idle `--resolver-only` / `--no-resolver-only`, `--no-hooks`, `--config-plan`, and GBrain split coexistence, see [Hermes Agent](hermes.md). For OpenClaw see [OpenClaw](#openclaw) below; for [QM](#qm) Skill Pack import or [any other Agent Skills-compatible harness](#any-other-agent) (including [`@gskills/core`](../packages/core/README.md)), see the sections below. On reruns and upgrades without `--harness`, it keeps the harnesses you already installed and prints the union command if another harness is now on PATH. Without a configured GBrain, it installs the 27 default skills (23 that never use GBrain and 4 that can; 150 of all skills work without it). With a configured brain it installs the 49-skill default set. Pass `--set <name>` to add a set or `--all` for every skill, and see [Sets](sets.md) for adding them later. An install that already exists keeps every skill it has. `--yes` keeps your edits when upgrading; it does not install a database.

**Explicit standalone mode (`--standalone` / `--no-brain`).** To install or sync strictly without GBrain—even if `~/.gbrain` exists or GBrain is broken or outdated—pass `--standalone` (alias `--no-brain`) to `install.mjs` or `gskills sync`. Standalone mode records `standalone_explicit: true` in `~/.gskills/state.json`, so subsequent upgrades, `gskills sync`, `gskills doctor`, and `gskills status` keep running standalone without needing `GBRAIN_HOME` workarounds.

**Remote GBrain MCP (`install_profile: "remote"`).** For stateless or hosted containers connecting over HTTPS via `gbrain connect`, see [Remote GBrain MCP](remote-gbrain.md).

**Bun and GBrain runtime resolution.** When checking GBrain, gskills compares the `bun` found on `PATH` against `~/.bun/bin/bun`. If an older `PATH` `bun` fails to execute `gbrain --version` and a newer `~/.bun/bin/bun` succeeds, gskills uses `~/.bun/bin/bun` automatically and reports the shadowed `PATH` binary. If `gbrain` fails to start or crashes under every Bun candidate, gskills stops with `GSKILLS_GBRAIN_RUNTIME_ERROR` (naming the exact `gbrain` binary, Bun candidates, exit code, and stderr) instead of misreporting it as `GSKILLS_GBRAIN_TOO_OLD`.

**Link an existing brain.** Once GBrain is installed and configured, run `gskills link-brain --dry-run` to see which skills would be added, then `gskills link-brain`. A standalone install keeps using the local index until you link it. Linking keeps your chosen sets and switches the resolver to `$GBRAIN_HOME/.gbrain` (default `~/.gbrain`). The full standalone profile can now use the 45 brain-required skills too. The old local history stays where it was. If you move your linked brain, set `GBRAIN_HOME` to its new parent folder and run `gskills link-brain` again. Other commands use the recorded link. For a new brain, install GBrain first, then run `gbrain init --pglite --no-embedding`.

To see every file the installer would change before it changes anything:

```bash
~/gskills/install.mjs --dry-run
```

A dry run changes nothing, with one exception on an upgrade: if you edited a skill that the new release also changes, it writes the difference to `~/.gskills/upgrade-diffs/` and stops there. Add `--keep-mine` to the dry run to see the rest. A dry run also doesn't save your own skills first, which a real run does (see [Your own skills](#your-own-skills)), so it names any edit of yours that isn't saved yet: a real run saves that edit first and may then keep it without the question the dry run says it would ask.

In Codex, approve the new or changed gskills commands in `/hooks`. Then start a new Claude Code or Codex session. Skills load at session start.

## What the installer changes

- Copies gskills into `~/.gskills` and writes the `gskills` command to `~/.bun/bin/gskills`. If `~/.bun/bin` is not on your PATH, the installer says so; add it.
- In standalone mode, writes the skill index, pins and routing history under `GSKILLS_STATE_ROOT`, then `GSKILLS_HOME` if set, otherwise `~/.gskills`. It neither installs nor initializes GBrain.
- **Claude Code:** builds a local plugin called `gsk` and installs it with `claude plugin install`. Its skills appear as `gsk:<name>`. Claude Code reads them from the plugin's folder, `~/.gskills/claude-marketplace/plugins/gsk/skills/`, not from the copy it keeps in its own plugin cache (linked skills from `gskills mine link --load` are materialized as plain copies inside the plugin folder so no symlinks escape the plugin root, and `gskills doctor` checks `claude plugin list` for `partly loaded` / `Path escapes plugin directory`). (Claude Desktop's Code tab read the cache copy until Claude Desktop 2.37337.1.)
- **Codex:** indexes `~/.gskills/skills` locally, or adds it to GBrain's list of Codex skill folders when linked.
- **Grok Build:** builds a self-contained local `gsk` plugin bundle in `~/.gskills/plugins/grok/gsk` (with `lib/`, `config/`, and dereferenced skills, skipping any skill that collides with a personal skill in `~/.grok/skills/`, `[skills] paths`, or `~/.agents/skills/`) and installs it with `grok plugin install <dir> --trust`. Stays at Level 0 (no native hooks) and never writes to `~/.agents/skills/`. Before overwriting or removing `gsk`, gskills checks `~/.grok/installed-plugins/registry.json` and refuses with `GSKILLS_PLUGIN_CONFLICT` if a foreign `gsk` plugin is already installed.
- **Grok Bot (`--harness grok-bot`):** explicit opt-in only (never auto-detected). Projects all 150 standalone (`none` + `optional`) skills (or `--set` narrowed sets) into `/home/box/agent-data/workflows/<slug>/` (override with `--grok-bot-dir` / `GSKILLS_GROK_BOT_DIR`), keeps helper scripts, `lib/`, and `config/` in `~/.gskills`, normalizes YAML `description:` to a single line at render time, rewrites script/lib/config/convention paths to exact absolute paths, and protects built-in reserved names, pre-existing unmanaged folders, symlinks, and local edits. Pass `--with-brain` with a remote `gbrain` launcher (`--gbrain-root` / `--gbrain-bin`) or `--brain-bridge <executable>` to include remote-compatible brain skills; pass `--no-with-brain` to withdraw them. When Grok Bot is the only installed harness, skips OS scheduler registration unless `--force-schedule` is passed.
- **Muse Code:** checks whether the Muse launcher is already initialized (never triggering a cold download), validates a self-contained local `gsk` plugin bundle in `~/.gskills/plugins/muse/gsk` with `muse plugins validate`, and installs it with `muse plugins install <dir> --scope user --json`. Stays at Level 0 and never writes to `~/.agents/skills/`. If the loaded skill catalog approaches or exceeds Muse's 32 KB `skills_catalog` limit, both install and `gskills doctor` warn and point to `gskills sets` / `gskills remove <set>`.
- **Day-2 refresh:** `gskills mine save`, `gskills mine link`, `gskills mine refresh`, `gskills mine unlink`, `gskills add`/`remove`, `gskills follow`, and `gskills link-brain` automatically refresh your active Claude Code, Grok Build, and Muse Code plugin bundles.
- When linked, turns on GBrain's skill resolver for each harness (`gbrain setup <harness> --skill-loading resolve`). Where GBrain is already connected, it adds `--skills-index-only`, so what you chose there, such as `--no-hooks`, stays as it is.
- Adds per-turn routing and a session-start brief for your [level](levels.md). Claude Code also records completed Skill calls. Codex approves commands individually; gskills does not grant that approval.
- Sets the resolver's per-session budget for skill suggestions to 8,000 tokens, unless you already set your own. GBrain's default of 2,000 runs out part way through a long session.
- Sets the level: 2 on a first install, otherwise the one you had.
- On a first install outside Europe, turns on anonymous [usage counts](telemetry.md) and shows a notice that says what they hold. In Europe it asks first. Turn them off with `gskills telemetry off`. An install that already had gskills is left as it was.

### Migrating existing Codex skill symlinks

By default, normal installs and upgrades never touch existing skill symlinks in `~/.codex/skills` (so duplicate skill names are skipped cleanly). When you want gskills to take over existing Codex skill symlinks explicitly, run a two-step preview and apply:

```bash
# 1. Read-only preview: classifies every skill and prints a plan token
~/gskills/install.mjs --harness codex --migrate-codex preview --standalone
# or after install:
gskills migrate codex --preview

# 2. Apply the exact previewed plan (moves only selected symlinks to ~/.gskills/migrations/<id>/symlinks/)
~/gskills/install.mjs --harness codex --migrate-codex apply --migrate-confirm <token> --standalone --yes
# or after install:
gskills migrate codex --apply --confirm <token> --yes
```

Each Codex skill is classified into one of six categories: `already_managed`, `new`, `identical`, `different`, `locally_modified` (for a gskills-managed skill edited relative to its recorded `state.json` digest, or an external symlink target edited relative to an explicit `--migrate-baseline <json>`; unmanaged external symlinks with no known base classify as `different`), or `ambiguous` (real directories, chained or broken symlinks, or targets shared with another harness such as Claude Code, OpenClaw, Hermes, Grok, Muse, or `~/.agents/skills`). Only single-hop Codex symlinks classified as `identical` or `different` are selected by default (`--migrate-select identical` restricts adoption to byte-identical copies only, and `--migrate-select <a,b>` narrows to specific skill names). Real directories and external symlink target trees are never edited or deleted, a structured backup is written under `~/.gskills/migrations/<id>/`, any failure puts the symlinks back, re-running is an idempotent no-op, and subsequent `gskills sync` runs update adopted skills automatically.

If a skill with the same name is already installed from somewhere else, including a skill folder linked in from another place, the installer counts it for the harness that loads it: Claude Code reads `~/.claude/skills` and enabled GBrain plugins, Codex reads `~/.agents/skills` and `~/.codex/skills`. When every harness you install for already has the skill, gskills skips its copy and says so. When only some do, gskills installs its copy for the others: it leaves the skill out of its Claude Code plugin if Claude Code has one, and if only Codex has one, Codex sees both copies, and the installer names that skill so you can remove one.

To undo an install, install the release you had, or uninstall. See [Go back or uninstall](uninstall.md).

When it finishes, the installer writes two files: `~/.gskills/install-receipt.json`, which records where the install came from (the checkout folder, its commit and whether anything it installs from had uncommitted or untracked changes, or for a [named release](#install-a-named-release) its origin, tag, commit and manifest digest), the GBrain version, the harnesses, the level, the sets and, for every skill, what was installed or why it was skipped; and `~/.gskills/release-manifest.json`, the release's manifest when the folder ships one, otherwise a manifest of what was installed. See [What a release holds](release-manifest.md).

## Check it

```bash
gskills status
```

It prints the release it was installed from (or the checkout's commit when it wasn't installed from a release, or that neither is recorded), the gskills folder, the level, how many skills are installed, for each harness whether gskills' hooks are wired, a credential readiness summary for installed skills that declare `credentials:` (see [Credentials and skill frontmatter](credentials.md)), and a line about your own skills: how many are saved by `gskills mine`, not saved yet or held back. A wired Codex hook is present; use Codex’s `/hooks` to check or grant approval.

```bash
gskills doctor
```

It checks every installed skill against the install receipt and the release it came from, and only reads: it never changes, restores or deletes a file. Each skill gets one outcome:

| Outcome | What it means |
| --- | --- |
| ok | The files are exactly what the release holds. |
| edit retained | You had edited the skill, and the install kept your version, as you asked. |
| expected skip | You already had the skill from another source for every harness, or you disabled it with `gskills skills off <name>`, so gskills skipped its copy. |
| mine | The skill is your own version, and that exact version is saved in your history (`gskills mine`). |
| unsaved | The files differ from what the install wrote, in `~/.gskills/skills` or in the copy Claude Code loads (`~/.gskills/claude-marketplace/plugins/gsk/skills`), and that version isn't saved: your own edit since, or damaged files. `gskills mine save <skill>` keeps an edit. Claude Code's own plugin cache isn't checked, because Claude Code doesn't read skills from it. |
| changed | The same as unsaved, when git isn't installed and gskills has no history to check. |
| removed | A skill of your own that you deleted from `~/.gskills/skills`. Not a problem: its saved versions stay in your history (`gskills mine log <skill>`). |
| missing | The install wrote the skill and its folder is gone. |
| mismatch | The install wrote something other than the release's copy. |
| unknown | An unrecognized folder in `~/.gskills/skills` that neither the install receipt nor your saved `gskills mine` history knows about. gskills leaves it alone. |

It also reports advisory local document-ingestion tool availability (`ingestion_tools` in `--json`: poppler/OCR readiness), per-harness resolver-only observability/health (including 24h resolver timeout and error rates), and says when the history of your skills can't be saved to, for example after a git command run by hand there. To disable or re-enable an installed skill across upgrades and indexing, run `gskills skills off <name>` and `gskills skills on <name>`. To query the offline resolver safely without shell interpolation, pipe prompt text to `gskills skills resolve --stdin` (or `--text -`, capped at 8,192 bytes). Set `GSKILLS_RESOLVER=off` in the environment to pause resolver hook injection immediately with zero file edits. It exits 0 when nothing is unsaved, changed, missing or a mismatch, 1 when something is, and 3 when it cannot check, for example after an install that stopped part way (`GSKILLS_PARTIAL_INSTALL`) or one made before receipts existed (`GSKILLS_DOCTOR_NO_RECEIPT`). Each code, with its fix, is in [the error reference](../lib/install/ERRORS.md#gskills-doctor). `gskills doctor --json` prints the same as one JSON line. To put back the release copy of a skill, move its folder out of `~/.gskills/skills` and run the installer again.

It also warns, with the command that fixes it, when autosave is off, when the history of your skills has no copy anywhere but this machine, and when a skill folder of yours is not in git and `gskills mine` isn't keeping its history. These warnings (`git_warnings` in `--json`) never change its exit code. See [Keep your skills in git](my-skills.md#keep-your-skills-in-git-with-a-private-remote).

## Your own skills

gskills keeps a history of the skills that are yours: one of its skills you edited, in `~/.gskills/skills` or in the copy Claude Code loads, a skill you added to `~/.gskills/skills` yourself, and plain skill folders your agents write in `~/.claude/skills`, `~/.agents/skills` or `$CODEX_HOME/skills`. They are saved as dated versions in a git repository at `~/.gskills/mine`, made the first time there is one to save. Your name, email and home-folder paths never go into it, and a skill with something that looks private (a key, an email address, a phone number, a home-folder path) is held back in `~/.gskills/held/` instead. See [Your own skills and harness tracking](my-skills.md) for the full guide. Keep a copy off this machine too, in a [private git remote](my-skills.md#keep-your-skills-in-git-with-a-private-remote).

```bash
gskills mine status                        # each of your skills, and whether it is saved
gskills mine save                          # save them now
gskills mine log <skill>                   # every saved version
gskills mine diff <skill>                  # what changed since the last save
gskills mine undo <skill>                  # put back the version before the newest one
gskills mine restore <skill> <version>     # put back any saved version from mine log
gskills mine drop <skill> [--yes]          # go back to gskills' own copy (restore brings yours back)
gskills mine add <folder> [--as <name>]    # copy a skill folder in as your own
gskills mine keep-local <skill>            # keep a held-back skill in local history, never pushed
gskills mine forget <skill> --dry-run      # preview permanent deletion of unpushed versions
```

`undo`, `restore`, `drop`, `add` and `keep-local` each save a new version, write into both copies Claude Code and Codex load, and lose no history: `gskills mine restore <skill> <version>` puts any earlier version back. `gskills mine drop <skill>` asks first (or needs `--yes` with no terminal). `gskills mine add <folder>` refuses a name gskills ships unless you pass `--as <name>`, and holds back a folder with text that looks private; `gskills mine keep-local <skill>` keeps a held-back skill on this machine only, never pushed, and says whether GBrain still sends its text anywhere. `gskills mine forget <skill>` permanently deletes unpushed versions of one skill after a person confirms in a terminal outside the agent (`--confirm <digest>` after `--dry-run`, or `--cancel <review id>` to cancel); nothing undoes it, and it never rewrites history that was already pushed.

Each new Claude Code or Codex session saves them too, from gskills' session-start hook, and an install, an upgrade, `gskills add` and `gskills remove` save first, so an edit is in your history before anything replaces it; `gskills mine autosave off` stops all of these, and `gskills mine autosave on` turns them back on.

The save at session start takes about a second. When nothing changed since the last session it only looks at file times, without running git. It saves one skill at a time, so when there is more than a second's work (the first save of many skills, say) it saves what fits and the next session carries on. Where git is slow it gives the first skill up to two and a half seconds, so each session still gets further and the brief still prints; `gskills mine save` saves the rest at once. It skips quietly while an install or another save is running, or while an install has stopped part way. When it saved something, held a skill back or couldn't save, it adds one line to what the agent reads at the start of the session, with the code from [the error reference](../lib/install/ERRORS.md) for anything that needs you, and the agent passes it on. The first save says that the history now exists. It also walks `~/.claude/skills`, `~/.agents/skills` and `$CODEX_HOME/skills` within the same budget (resuming at the next session start if cut off) to keep plain skill folders as history-only tracked sources while skipping `.git` checkouts, symlinks and other installers' folders and naming skipped folders once (see [Your own skills and harness tracking](my-skills.md)). A save that fails never stops the session or its brief; the line says so once, and each session start tries again.

`gskills mine status` and `gskills doctor` only read. An edit in one copy is saved and copied into the other, so Codex and Claude Code load the same version. If you edited a skill differently in both, neither is saved and both wait in `~/.gskills/held/`: `gskills mine save <skill> --from claude-code` (or `--from codex`) keeps one. An edit to the other copy made while a save runs is held there the same way, never replaced. A skill you added yourself loads in Claude Code too, once it is saved. Uninstalling saves your skills one last time and leaves `~/.gskills/mine` and `~/.gskills/held/` where they are; after a reinstall, the installed copies read as gskills' own until you edit them again, and your history keeps every earlier version.

## Upgrade

```bash
git -C ~/gskills fetch origin refs/tags/stable && git -C ~/gskills merge --ff-only --no-overwrite-ignore FETCH_HEAD && ~/gskills/install.mjs --release stable
```

This works whether your `~/gskills` is on `main` or on a release. It only moves the checkout forward, and it stops before installing anything if that would overwrite a change or leave out a commit you made there. Skills come from the release, so a skill you changed in `~/gskills` itself stays there but isn't installed.

The sets you added stay added, and new skills in them arrive with the upgrade. The installer sets up every harness it finds, so if you installed for only one, pass the same `--harness` again. Before it changes anything, an install, an upgrade, `gskills add` and `gskills remove` save your own skills with `gskills mine` (see [Your own skills](#your-own-skills)). If you edited a skill and the new release changes it too, a version of yours that is saved is kept, and gskills merges the new release's changes into it, from the version your edit started from (gskills records it in your history):

- When the changes merge cleanly, the installer asks once for every such skill, `Merge them now? [Y/n]`. A merge is saved to your history as a new version, and written into each copy your harnesses load; `gskills mine restore` puts your version from before it back. With `--yes`, `--keep-mine` or no terminal the merge waits instead: `gskills mine merge <skill>` (or `--all`) applies it later, and `gskills mine merge <skill> --decline` keeps yours as it is. `--mine-merge auto` merges without asking, and later upgrades remember it; `--mine-merge ask` goes back to asking. `--mine-merge auto` wins over `--yes`, and can't be set with `--keep-mine`.
- When the changes clash with yours (both change the same lines, or a binary file), yours stays and the difference goes to `~/.gskills/upgrade-diffs/<skill>.patch` (`GSKILLS_MINE_MERGE_CONFLICT`). The upstream-skill-sync skill merges it with you, from the same starting version, and applies the result with `gskills mine merge <skill> --apply <folder>`. Other skills' merges go ahead.
- `gskills mine status` names each skill with an update waiting, and the session-start line says so once.

`--take-upstream` takes the new release for every edited skill, and `--take-upstream-skill <skill>` (repeat it, or give a comma-separated list) for just the ones you name; your versions stay in your history. For an edit that isn't saved (autosave is off, git is missing, or the skill was held back), the installer asks which to keep. `--keep-mine` keeps yours (also what `--yes` does) and `--take-upstream` takes the new one. With no terminal to ask in, it stops before it changes any installed skill and writes the difference to `~/.gskills/upgrade-diffs/<skill>.patch`; when it saved some of your own skills first, the message says so, since those saves already happened.

An edit to the copy Claude Code loads, in `~/.gskills/claude-marketplace/plugins/gsk/skills/<skill>`, counts as your edit of that skill, the same as one in `~/.gskills/skills/<skill>`, for an upgrade and for `gskills add` and `gskills remove`. A kept edit is copied into `~/.gskills/skills`, so both places hold it. If you edited the same skill in both places and the two differ, the installer stops with `GSKILLS_PLUGIN_EDIT_CONFLICT`, names both files and changes no installed skill (other skills of yours may have been saved to your history first, and the message names them). An install made by an earlier gskills version kept no record of what it built in that folder, so the first upgrade from it can't tell an edit there from an old copy: it rebuilds the folder as before and prints where the earlier copy is kept.

### When a release moves a skill out of your sets

A release can move a skill from the default set to an optional set you haven't added. Your install keeps that skill: it stays installed and keeps getting updates, and the installer says so:

```
Kept "<skill>": it moved from the default set to the "<set>" set in this release. It stays installed and keeps getting updates. To remove it: gskills remove <set>. To adopt the set: gskills add <set>.
```

When three or more skills go to the same set, they share one line. Linking GBrain can do the same: a few skills are in the default set only without it, and an install that has them keeps them.

If you edited the skill, the usual rules apply: you choose between your copy and the new one, and it is never removed without asking. A copy from another source is still skipped and left alone. `gskills remove <set>` takes the kept skill off (it asks first if you edited it), and `gskills add <set>` adds the rest of the set. Removing the set a kept skill was installed with still removes it, but a set that a release renames or retires is not a removal: its skills stay, kept the same way. `gskills updates` and `gskills doctor` list the skills kept this way, and uninstall removes them like any other skill.

Kept doesn't mean kept forever. A skill that a release takes out of gskills altogether is removed on upgrade, as before. If you edited it, your copy stays.

If an install or upgrade stops part way, run the same command again, or `gskills sync`. It starts over and finishes, and running it twice is safe. gskills checks each file again just before it replaces it, and that covers everything in its own folders, not only skills. When something there may be an edit of yours that it hasn't saved, it leaves the file alone, or copies it to a new folder in `~/.gskills/kept-edits/` and prints where. gskills never deletes those copies. What an update replaced stays in `~/.gskills/replaced/` for a week, in case a program still had a file of it open and saves into it later. A skill folder on another disk leaves that copy next to it, under a name that starts with a dot and contains `.old-`.

## Install a named release

```bash
~/gskills/install.mjs --release v1.0.0 --yes
```

This installs release `v1.0.0` instead of whatever your checkout holds. It is also how you go back to an older release: run it with the older tag and its commit, `--release v1.0.0 --expect-commit <commit>`. Without `--expect-commit`, the next automatic update can put the newer release back. `git -C ~/gskills rev-parse 'v1.0.0^{commit}'` prints the commit. The installer you run supplies the installer code (`install.mjs`, `bin/`, `hooks/`, `lib/install/`, the bundled `lib/core/` and `lib/follow/` plus the helpers the installer uses), and the release supplies everything else it installs: the skills, the sets, the settings and the shared helpers in `lib/` and `config/` that skills use.

A release is a git tag plus its [manifest](release-manifest.md). Before anything is written, and before any of the release's code runs, the installer checks the release in a temporary folder:

- it reads the tag and its manifest from the gskills repository;
- the manifest names the tag's commit;
- this installer can read the manifest's format;
- every file in the commit is exactly what the manifest lists, and the commit holds no other file;
- every path in the commit stays inside the release folder, and none is a link.

If any check fails, it stops and changes nothing.

To be sure you get the release you mean, give the commit and the manifest digest from the release notes as well. The install then stops unless both match, so a tag that was moved or a manifest that was swapped is caught. Either one also pins the install to that release, so automatic updates [are paused](sync.md#when-updates-are-off-or-paused) until you end it:

```bash
~/gskills/install.mjs --release v1.0.0 --expect-commit <commit> --expect-manifest <sha256> --yes
```

Edited skills are kept when you move between releases, as they are on any upgrade. The receipt records the release's tag, commit and manifest digest, and `gskills doctor` checks against that release.

Each failure has its own code, and each names the step, the origin, the tag and the expected and actual commit or digest:

| Code | What happened |
| --- | --- |
| `GSKILLS_RELEASE_NOT_FOUND` | The repository answered, and it has no tag of that name. |
| `GSKILLS_RELEASE_FETCH_FAILED` | The repository could not be reached, or did not answer in time (`GSKILLS_FETCH_TIMEOUT_MS`, default 120 seconds). Safe to run again. |
| `GSKILLS_RELEASE_DIGEST_MISMATCH` | Something is not what it should be: the tag points to another commit, the manifest digest differs, the manifest names another commit or tag, or a file differs from the manifest. |
| `GSKILLS_RELEASE_NO_MANIFEST` | The release has no published manifest, so it cannot be checked. Releases from before manifests can't be installed this way. |
| `GSKILLS_RELEASE_WITHDRAWN` | The release was [called back](sync.md#when-a-version-is-called-back). The fix line names the current one. |
| `GSKILLS_RELEASE_INCOMPATIBLE` | The release needs a newer installer. [Update your checkout](#upgrade) first. |

Releases come from the gskills repository on GitHub. `--origin <url>` (or `GSKILLS_ORIGIN`) points at another copy of it, such as a mirror. The checks are the same for any origin. An origin URL that has a user name, a password, a query or a fragment in it is refused, since any of them can carry a credential. So is an origin that starts with `-`, which git would read as an option. A local path is read from where you run the command.

When the user that installs can't fetch from the repository, for example because the gateway runs as a user with no git credential for a private copy, the fetch stops with `GSKILLS_RELEASE_FETCH_FAILED`. Mirror the repository where that user can read it, then install from the mirror:

```bash
git clone --mirror <repository-url> /srv/gskills.git    # as a user that can fetch it
GSKILLS_HOME=~/.gskills-openclaw ~/gskills/install.mjs --harness openclaw --release <tag> --origin /srv/gskills.git
```

A mirror carries every tag, the `manifest/<tag>` tags included, so the release is checked as it would be from GitHub. Before each upgrade, bring it up to date with `git -C /srv/gskills.git fetch --prune` as the same user that made it.

## OpenClaw

`--harness openclaw` installs gskills for an OpenClaw host. It runs on its own, not together with Claude Code or Codex, and needs a gskills home of its own, so set `GSKILLS_HOME` to a new folder outside OpenClaw's state folder and every agent's workspace. Run it as the user the gateway runs as, with the gateway's OpenClaw settings (`OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`), and after it finishes set the same `GSKILLS_HOME` in the gateway's environment. (Beside GBrain, gskills' small plugin does that for the commands your agents run with OpenClaw's `exec`.)

Standalone OpenClaw installs (no GBrain on PATH, or `--standalone`) support three modes:

- **Linked resolver plugin (default on fresh standalone OpenClaw, or explicit `--resolver-only`)**: stages `$GSKILLS_HOME/plugins/openclaw/gskills-skill-resolver` (linked via `openclaw plugins install --link`, enabled with `allowConversationAccess: true`, never creating `plugins.allow` when absent), builds the local `openclaw-user` catalog with `compose_max_children = 4`, and runs `before_prompt_build` + `gskills_read` so sandboxed or `tools.fs.workspaceOnly: true` agents load authorized skills and composed helpers without copying every skill into a workspace. When a skill uses the `gskills` command and plain `gskills` would run another home, `gskills_read` names `$GSKILLS_HOME/bin/gskills` as the one to run. If GBrain's own OpenClaw resolver is active for an agent, `gskills-skill-resolver` yields at runtime. Migrating an existing legacy bulk workspace install with `--resolver-only` removes unedited managed copies while preserving user-edited skills and retaining `<workspace>/lib/` and `<workspace>/config/` whenever any user-edited skill survives.
- **Stdin meta-skill (`--openclaw-workspace <dir>`)**: writes only a compact ~87-token meta-skill at `<dir>/skills/gskills/SKILL.md` that pipes prompts via stdin to `$GSKILLS_HOME/bin/gskills skills resolve --stdin --catalog openclaw-user --harness openclaw`, always in the home you installed it from, with zero `openclaw.json` edits and zero bulk workspace copies.
- **Legacy bulk workspace (`--no-resolver-only`)**: copies managed skills, `lib/`, and `config/` into the standalone workspace. Existing legacy bulk installs stay in legacy bulk mode across upgrades and `gskills sync` unless you explicitly pass `--resolver-only`.

```bash
git -C ~/gskills fetch origin tag <tag>
git -C ~/gskills checkout --detach <commit>
git -C ~/gskills status --short   # must print nothing
GSKILLS_HOME=~/.gskills-openclaw ~/gskills/install.mjs --harness openclaw --release <tag>
```

The first three lines put your checkout at the release's own commit, with no local changes, because the installer code comes from the checkout you run (see below). Add `--expect-commit <commit>` only if you want to stay on this release: it also [pauses automatic updates](sync.md#when-updates-are-off-or-paused).

What it changes:

- Copies the chosen sets into `$GSKILLS_HOME/skills`. On a gateway-linked install (GBrain on PATH and no `--openclaw-workspace`), before copying it asks OpenClaw for its agents (`openclaw agents list`, which always includes the default agent) and runs `openclaw skills list` for each of them. A skill is left out when every agent that could use gskills' copy already has one with that name, and the difference between the two is written to `$GSKILLS_HOME/diffs/<name>.patch`. When only some agents have it, or the copy is in `~/.agents/skills`, gskills' copy stays: OpenClaw loads gskills' folder last, so an agent with its own copy keeps loading that one, and every other agent gets gskills'. (OpenClaw reads `~/.agents/skills` only when its state folder is the default one, so the gateway may not load a copy your shell can see.) (On a standalone workspace install, it skips those per-agent gateway queries and instead skips any skill whose name is already present in `<workspace>/skills`.) In gateway-linked mode, three cases are different:
  - A different skill that happens to have the same name stays as it is, and gskills installs its own under another name: `catch-up` becomes `gskills-catch-up`. Only the name inside `SKILL.md` changes. The folder is still `$GSKILLS_HOME/skills/catch-up`, and `gskills skills off` and `on` take either name. gskills compares the two `SKILL.md` files to tell a different skill from a copy of its own. If the other skill goes away, the next update gives gskills' skill its own name back. If you had already edited gskills' skill when the clash appeared, your copy moves to `$GSKILLS_HOME/set-aside/` instead.
  - An agent the installer didn't ask can load gskills' copy of a name it has, and which copy it loads is then OpenClaw's choice. That is an agent added after the install, until the next install asks it. If every agent then has its own copy, that install moves gskills' to `$GSKILLS_HOME/set-aside/`.
  - Once gskills' folder is registered, OpenClaw reports its skills and those of any other extra folder, such as a plugin's skill folder, with the same source, `openclaw-extra`. A later install walks the other folders of `skills.load.extraDirs` (depth 0 through 6, stopping at `SKILL.md`, loop-safe, in reverse precedence order) and `<state-dir>/plugin-skills`, so a skill of that name added to one of them — whether flat, grouped under subfolders, or placed directly at depth 0 (by the name its `SKILL.md` declares, or its folder's name when it declares none) — is a clash, and the install moves gskills' copy to `$GSKILLS_HOME/set-aside/` rather than shadowing it. A `~` folder in that list expands to `OPENCLAW_HOME`, or `HOME` when that isn't set, as OpenClaw expands it. OpenClaw places a relative folder against the working folder of whichever process reads it, so gskills reads a relative folder where the running gateway's `skills.status` loads its skills from. With no gateway running, or when the gateway loads no skill from that folder, the install stops with `GSKILLS_OPENCLAW_SKILLS_LIST_FAILED` and asks for that folder in full. A folder in that list that doesn't exist is passed over, but one gskills can't read, or a skill folder in it it can't read, stops the install with `GSKILLS_OPENCLAW_SKILLS_LIST_FAILED` and changes nothing, because gskills can't tell whether the host has its own copy there.
- On a gateway-linked OpenClaw host (GBrain on PATH and no `--openclaw-workspace`), adds `$GSKILLS_HOME/skills` to the end of OpenClaw's `skills.load.extraDirs` with `openclaw config set`, which applies only if the list is still what gskills just read. In linked mode it writes no file inside OpenClaw's folders itself. On an OpenClaw host with no GBrain (auto-discovered when there is one unambiguous workspace, or selected explicitly with `--openclaw-workspace <dir>`), gskills installs standalone by syncing only its own managed skills, `lib/`, and `config/` into that workspace without modifying OpenClaw's gateway config, skipping any pre-existing workspace skills and refusing unmanaged or locally edited file collisions. `--config-plan` prints the change, and the command that makes it, instead of making it. That command carries `--expect-current-json` (or `--expect-current-absent` when the list isn't set) so it changes nothing if the list moved since gskills read it. OpenClaw refuses `--dry-run` together with either flag ("conditional expectations cannot be combined with --dry-run", on OpenClaw 2026.11.4), so to try the command first, run it with `--dry-run` in place of the expectation flag, then run it as printed. gskills only counts an entry written in full as its own folder: with a relative entry already in the list, the install still adds its folder in full, and uninstall leaves the relative entry. When that entry names gskills' folder from the shell's working folder, it prints the command that takes it out, since only the gateway knows which folder it means.
- On a gateway-linked host it also links the small plugin `gskills-update-notice` from `$GSKILLS_HOME/plugins/openclaw/`, with `openclaw plugins install --link`. The plugin tells you in chat when a new gskills version is out or when [updates are off or paused](sync.md#when-updates-are-off-or-paused). From level 1 it names a gskills skill where [GBrain suggests none](levels.md#on-openclaw). It also gives the commands your agents run on the gateway (OpenClaw's `exec` tool) this install's `GSKILLS_HOME`, so `gskills` in a skill works on OpenClaw's install and not on the one Claude Code or Codex has on the same computer. For your own use, the command is `$GSKILLS_HOME/bin/gskills`. OpenClaw's config gets its folder in `plugins.load.paths`, an entry in `plugins.entries` with `hooks.allowConversationAccess: true`, and its name in `plugins.allow` when you use that list. To turn it off, run `openclaw plugins disable gskills-update-notice` or take its name out of that list; later installs and updates leave it off. An update that changes the plugin reloads it in a running gateway with `openclaw plugins reload`. If OpenClaw refuses the plugin, the install says so and goes on. `--config-plan` prints these commands instead of running them.
- `skills.load.extraDirs` applies to every agent, so the installer says which agents gain skills they did not have. An agent with a skill allowlist gains only the skills the allowlist names.
- If GBrain's OpenClaw skill resolver plugin is installed, the install ends with `gbrain setup openclaw --skills-index-only` so the resolver can suggest the new skills. It refuses when the resolver reads a different GBrain home than this shell's.
- It never runs `gbrain init` or turns the resolver on, and never restarts the gateway itself. Adding the plugin makes the gateway reload its plugins, which can reconnect its chat channels for a moment. Whether OpenClaw picks the change up at once, after a restart or from the next new session depends on OpenClaw's own reload settings.
- A level above 0 also pins skills for the owner through GBrain's OpenClaw skill resolver; without the resolver the installer refuses before it would install GBrain. [Levels](levels.md#on-openclaw) says what a level above 0 needs: OpenClaw 2026.11.4 or newer, a GBrain that sends an operator rule and a session brief, gskills' ask-first line as the agent's operator rule (or `--rule host`), an agent GBrain's resolver serves with the owner's sender id, and a session of their own for each person who messages that agent (OpenClaw's `session.dmScope` set per sender). The only GBrain change it makes is `gbrain skills pin add` and `remove` for gskills' own pins.

On a host that already has hundreds of skills, the resolver suggests a gskills skill far less often than it does on its own. The [bench's OpenClaw section](../bench/README.md#openclaw) has the numbers.

**Host skill history.** Installing or upgrading on an OpenClaw host turns on read-only capture for the host's own file-backed skills into `$GSKILLS_HOME/mine` on `refs/gskills/host`, prints a one-line summary with counts plus the marked periodic-save crontab block (with removal line and systemd timer alternative; suppress the schedule block with `--quiet` or turn host capture off with `--no-host-history`, and `--json` includes it under `mine_save.schedule`), and writes a capture-only launcher at `$GSKILLS_HOME/bin/gskills-mine-save` (updated on install and upgrade; a file you wrote at that path yourself is left alone). Pass `--no-host-history` to `install.mjs` to keep host capture off from the start; like `gskills mine host off`, it persists until `gskills mine host on`. `GSKILLS_MINE_HOST=off` turns capture off only for the commands run with it set: scheduled saves and later shells without it still capture. Upgrades also prepare 3-way merges for locally edited skills in `$GSKILLS_HOME/skills` (leaving clean merges waiting for `gskills mine merge`, or applying them directly under `--mine-merge auto`, without touching OpenClaw host folders). Host skill capture never writes inside OpenClaw's folders (standalone `--openclaw-workspace` installs write only gskills' own tracked files in the chosen workspace) and host-history capture itself never installs its own cron job or service; run `gskills mine host schedule` to print the host-history crontab line or systemd user timer on demand (see [Auto-sync and scheduled updates](sync.md) for gskills' opt-out background sync schedule, disabled with `--no-schedule`, `--no-auto-update`, or `gskills sync schedule off`), `gskills mine restore host/<label>/<path> <version>` to restore any saved host version into `$GSKILLS_HOME/restored/` with a checked put-back script and checked undo, and `gskills mine keep-local` / `gskills mine unkeep` to opt one flagged host skill into local-only history. See [On an OpenClaw host](my-skills.md#on-an-openclaw-host).

**Why a named release.** OpenClaw loads `skills.load.extraDirs` as it is. A host that reviews, scans or approves skills before they go into its own skill folders never sees gskills' folder pass through those checks. gskills' own checks stand in for them. Every change runs them before it can reach a release, and `--release` makes the installer stop unless the skills, sets and shared helpers it installs are exactly that release's (see [Install a named release](#install-a-named-release)). Two things are not covered by that check. The installer code itself (`install.mjs`, `bin/`, `hooks/`, `lib/install/`, the bundled `lib/core/` and `lib/follow/` plus the helpers the installer uses) comes from the checkout you run, which is why the commands above put that checkout at the same commit first. And a skill you edited after an earlier install is kept as you left it, as on any upgrade, so it is yours rather than the release's. An upgrade is the same commands with the newer tag and its commit; it keeps the registration as it is, and the same commands with the older tag and its commit go back, with `--expect-commit <commit>` so the next automatic update doesn't undo it. `gskills status` says whether the resolver's index holds gskills' skills. [Go back or uninstall](uninstall.md) says what uninstalling changes in OpenClaw.

## Check for updates

```bash
gskills updates
```

This asks the gskills repository, once, which release is marked `stable`, and compares it with your install, sending nothing about your install anywhere. On an install that follows `latest`, it compares with the `main` branch instead. (`gskills updates off`, `notify` and `auto` choose what gskills does by itself: see [Choose how gskills updates](sync.md#choose-how-gskills-updates).) The answer is one of these:

| Answer | What it means |
| --- | --- |
| up to date | You have the stable release. |
| newer | The stable release is a different release from yours. The output gives the command that installs it. |
| stale | It can't tell. The reason is given: `no-stable-release`, `no-receipt`, `unknown-commit`, `uncommitted-changes`, or `not-a-release` (you installed from a checkout at another commit; the output gives the command that installs the stable release from the same origin). |
| disabled | `GSKILLS_UPDATE_CHECK=off` is set, so nothing was fetched. |

It also lists, from your install's receipt, any skills kept after a release moved them to a set you haven't added (see [Upgrade](#when-a-release-moves-a-skill-out-of-your-sets)).

`gskills updates --json` prints one line: `{"updates": {"schema_version", "status", "reason", "checked_at", "origin", "installed", "stable", "upgrade", "kept_after_move"}}`, where `kept_after_move` lists each kept skill as `{"name", "from", "to", "release"}` (plus `"gbrain_linked": true` when the skill changed set because GBrain was linked, not because of a release). Next to it, `update_status` says the same in a form meant for other programs:

```json
{"update_status": {"schema_version": 1, "product": "gskills", "current": "1.2.0", "latest": "1.2.1", "update_available": true, "withdrawn": false, "channel": "stable", "mode": "notify", "mode_source": "user", "checked_at": "2027-01-15T09:00:00Z", "held_reason": null, "command": "gskills sync"}}
```

`latest` is the version on offer, which can be older when yours was called back, and `command` installs it. `withdrawn` says whether the version you have was called back. `mode_source` is `default`, `user` or `env`. `held_reason` says what holds an available version back: `pinned`, `waiting_period` or `check_failed`. A field is null when it isn't known.

If the repository can't be reached, the command exits non-zero with `GSKILLS_RELEASE_FETCH_FAILED`, and `--json` still prints `update_status`, with what it doesn't know as null. An install made before this command existed answers `Unknown command`. Treat that as "unknown", never as up to date.

## Automatic sync & upgrading existing homes

A new install tells you once when a new version is out, and installs nothing by itself. `gskills updates auto` adds a 6-hour OS schedule (`launchd`, `systemd --user` with linger, or account-locked `crontab`) that installs new versions, and `gskills updates off` never looks for them. With `--no-schedule` or `--no-auto-update`, a new install starts at off. An existing install keeps what it does.

To sync on demand, inspect origins, or choose how gskills updates:

```bash
gskills sync --check        # read-only update check (exit 10 when an update is available)
gskills sync                # deterministic zero-LLM update (Stage 1)
gskills updates notify      # or auto, or off
gskills origin show         # inspect effective update origin and precedence
```

If an older install predates `gskills sync`, bootstrap it in place without losing your sets, pins, or skill edits:

```bash
if [ -d ~/gskills/.git ]; then git -C ~/gskills fetch origin refs/tags/stable && git -C ~/gskills merge --ff-only --no-overwrite-ignore FETCH_HEAD; else git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills; fi && git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/' && ~/gskills/install.mjs --yes --release stable
```

See [Automatic sync and OS scheduling](sync.md) for full details on channels (`stable` vs `latest`), resolving clashes with `--context`, OpenClaw index controls, and local skill discovery.

## Upgrade GBrain

```bash
bun install -g github:garrytan/gbrain#stable
```

Then run the command under [Upgrade](#upgrade), so GBrain's catalogs are rebuilt.

## Resolver-only mode (`--resolver-only` / `--no-resolver-only`)

For **Claude Code**, **Hermes Agent**, and **Muse Code**, you can opt into path-routed resolver-only mode to eliminate startup skill catalog tokens while keeping per-turn local resolution and activation tracking:

```bash
# Bare form applies to every selected harness; comma-scoped form targets specific harnesses:
~/gskills/install.mjs --yes --release stable --harness claude-code --resolver-only
~/gskills/install.mjs --yes --release stable --harness muse --resolver-only
~/gskills/install.mjs --yes --release stable --harness claude-code,muse --resolver-only=muse

# Switch back at any time (bare or comma-scoped):
~/gskills/install.mjs --yes --release stable --harness claude-code --no-resolver-only
~/gskills/install.mjs --yes --release stable --harness muse --no-resolver-only
```

- **Upgrade precedence:** Existing plugin/default installs stay on their current carrier across upgrades and `gskills sync`; `gskills status` and `gskills doctor` print an optional one-line migration offer instead of switching silently.
- **Claude Code (`--resolver-only`):** Detaches `gsk@gsk-local` (backing up any user-edited plugin files to `~/gskills-kept-*`), indexes `claude-code-user` from `~/.gskills/skills`, wires path-routed `UserPromptSubmit`, `SessionStart`, and `PostToolUse` (`Read|Skill`, preserving foreign hooks in their original matcher group), and refuses installation if GBrain owns Claude hooks. Default installs remain on `gsk@gsk-local` plugin mode.
- **Muse Code (`--resolver-only`):** Detaches the `gsk` plugin (removing ~44.8 KB of startup plugin metadata), writes strict closed-schema v1 hooks (`schema_version: 1`, `SessionStart`, `UserPromptSubmit`, `PostToolUse` `Read|read_file`, integer-second timeouts, zero unknown handler fields) to `$XDG_CONFIG_HOME/muse/settings.json`, and indexes `muse-user`. Fails closed with `GSKILLS_MUSE_SETTINGS_UNSUPPORTED` if `settings.json` is malformed or declares a `schema_version` other than `1`. Shipped opt-in with `delivery_verified: false` until live provider-backed `muse exec` verification passes.
- **Offline verification:** After install, test routing immediately with `gskills skills resolve --text "make a QR code" --harness <harness> --catalog <catalog>`.

## Muse Code

Verify Muse Code is on `PATH` and install a focused set so startup skill metadata stays under Muse Code's 32 KB compaction cap, or opt into `--resolver-only` hooks above:

```bash
muse --version && ~/gskills/install.mjs --yes --release stable --harness muse --set <name>
# or opt into zero-startup-metadata hooks:
muse --version && ~/gskills/install.mjs --yes --release stable --harness muse --resolver-only
```

Run `gskills sets` to inspect available sets and narrow with `gskills remove <set>` if Muse prints a 32 KB catalog warning (see [Troubleshooting](troubleshooting.md)).

## Gemini CLI

Gemini CLI uses resolver-only mode natively (auto-detected when `gemini` is on `PATH`, or explicit with `--harness gemini`):

```bash
~/gskills/install.mjs --yes --release stable --harness gemini --standalone
```

- Config target: `$GEMINI_CLI_HOME/.gemini/settings.json` (default `~/.gemini/settings.json`; override with `--gemini-home <dir>`).
- Registers `BeforeAgent` (`10000 ms`), `SessionStart` (`10000 ms`), and `AfterTool` (`read_file`, `5000 ms`) hooks plus a reversible `context.includeDirectories` entry for `$GSKILLS_HOME/skills` so `read_file` loads suggested skills without approval prompts.
- Indexes `$GSKILLS_HOME/skill-index/gemini-user` locally (even in mixed profiles with GBrain). If `"hooksConfig": { "enabled": false }` is set in `settings.json`, install warns with `GEMINI_HOOKS_DISABLED` and `gskills doctor` exits non-zero with `GSKILLS_GEMINI_HOOKS_DISABLED`.
- Verify immediately after install: `gskills skills resolve --text 'make a QR code' --harness gemini --catalog gemini-user`.

## Pi

Pi uses resolver-only mode natively via an in-process extension (explicit `--harness pi` required; Pi is not auto-detected):

```bash
~/gskills/install.mjs --yes --release stable --harness pi --standalone
```

- Agent directory: `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`; override with `--pi-agent-dir <dir>`).
- Stages a gskills-owned extension at `<agentDir>/extensions/gskills-resolver/index.js` that loads the content-addressed bundle under `$GSKILLS_HOME/lib-bundles/<sha256>/resolver.js`, resolves directly in-process (`offline: true, router: false`) against `$GSKILLS_HOME/skill-index/gskills-pi-user` (strictly isolated from `~/.gbrain/skill-index/pi-user`), skips `event.messageType === 'custom'`, resets session dedupe on `session_compact`, logs daily JSONL diagnostics to `$GSKILLS_HOME/skill-index/logs/pi-*.jsonl`, and verifies registration via `pi --help` (`--gskills-resolver`, `10 s` timeout).
- If GBrain's Pi extension (`gbrain-skill-resolver`) is present and `mode === "live"` in its baked `STATE_PATH`, `gskills-resolver` yields cleanly (`gbrain_coexistence: "gbrain-pi-present"`) instead of injecting duplicate suggestions.
- Starting Pi with `pi --no-extensions` (or `GSKILLS_RESOLVER=off`) disables suggestions for that session. Verify with: `gskills skills resolve --text 'make a QR code' --harness pi --catalog gskills-pi-user`.

## QM

In [QM](https://github.com/yc-software/qm), open **Admin UI -> Skills -> Skill packs** and register `https://github.com/garrytan/gskills` (no deploy token needed for the public repository). QM imports individual skill directories directly; pure-instruction and self-contained skills work standalone, while helper scripts importing `../../../lib/` require a full `~/gskills` checkout.

## Any other agent

Every directory under `skills/<name>/` is a standard Agent Skills folder (`SKILL.md` plus optional `scripts/` and `references/`). Symlink individual folders from a `~/gskills` checkout into Cursor, Windsurf, Cline, Goose, or a local LLM harness, or embed [`@gskills/core`](../packages/core/README.md) (Node.js 22+ or Bun) for offline per-turn routing. Check [`brain-modes.json`](../brain-modes.json) for the 150 standalone skills (`"none"` or `"optional"`).

# Your own skills and harness tracking

gskills keeps a local version history of the skills you edit, the skills you add yourself, and the plain skill folders your agents write into Claude Code's or Codex's own skill folders. Everything lives in a local git repository at `~/.gskills/mine`, created the first time there is something to save. Your git author name, email, and personal home-folder paths never go into that repository, and nothing leaves this machine on its own.

## Keep your skills in git, with a private remote

We recommend keeping every skill you write or edit in git, with a copy in a private repository. `~/.gskills/mine` is already a git repository, but it lives only on this machine until you push it. gskills never creates a remote and never pushes, because skills can hold private text.

Make an empty private repository, then add it and push:

```bash
git -C ~/.gskills/mine remote add origin <private repository URL>
git -C ~/.gskills/mine push origin main
```

Adding a remote this way is safe: gskills leaves it alone and keeps saving to the local `main`. Run the push again whenever you want the copy brought up to date.

- **A push sends everything on `main`,** including tracked folders and skills marked local-only or excluded, which only limit what gskills itself would share. Skills held back in `~/.gskills/held/` and versions kept with `gskills mine keep-local` aren't on `main`.
- **Only push. Don't pull or merge into `~/.gskills/mine`.** To use the history on another machine, clone the private repository somewhere else.
- **`gskills mine forget` can't remove what you pushed.** It deletes only versions that are still on this machine alone.

If you already keep your skills in a repository of your own, leave them there and link it with `gskills mine link <folder>`.

`gskills doctor` warns when autosave is off, when saved versions exist only on this machine, when a skill folder of yours is in neither git nor `gskills mine`, and when a file in one is a link to a file that isn't in git. It says how to fix each and changes nothing.

## What gskills tracks, and what it leaves alone

gskills keeps history for two kinds of skills on this machine:

- **Installed skills you edited or added** (`~/.gskills/skills/` and Claude Code's plugin copy under `~/.gskills/claude-marketplace/plugins/gsk/skills/`). Edits in one copy are saved and kept in sync with the other so Claude Code and Codex load the same version.
- **Plain skill folders in your harnesses' own folders** (`~/.claude/skills/`, `~/.agents/skills/`, and `$CODEX_HOME/skills/`, defaulting to `~/.codex/skills/`). Each plain folder with a `SKILL.md` gets a stable local source id (`trk-<12 hex>`) and is saved under `tracked/<source-id>/` as **history only**: gskills never moves the folder, never activates a second copy inside `~/.gskills/skills/`, and never writes back to it unless you pass `--write-back`.

gskills skips any harness folder that belongs to another tool or checkout, and names skipped folders once at session start so you know why they were left alone:

- Folders with a `.git` directory or file (a git checkout of its own).
- Symbolic links (unless the link points into a repository you linked with `gskills mine link`, in which case it maps to that linked source).
- Folders carrying another installer's marker or manifest (such as gstack's `.gstack-owned` and `.source-path`, `.claude-plugin`, `.codex-plugin`, `.clawhub`, `.clawhub.json`, `.skills-lock.json`, or `skills-lock.json`).
- Folders that contain a symbolic link pointing outside the folder.

Project-level skill folders inside your working directory (`.claude/skills/` or `skills/`) are never tracked automatically. When a session starts in a folder containing one, gskills names it once and prints `gskills mine link <folder>` in case you want to link it.

## How the session-start walk and GBrain save-log work

At each Claude Code or Codex session start, gskills runs a bounded walk across `~/.claude/skills`, `~/.agents/skills`, and `$CODEX_HOME/skills` inside the session budget (about one second; up to two and a half seconds for the first skill when git is slow):

- If the walk hits its budget part way through, it records its position in `~/.gskills/private/track-state.json` and resumes from where it stopped at the next session start. You can finish immediately at any time with `gskills mine save`.
- When nothing changed since the last completed walk, the session-start hook checks file timestamps only and runs no git commands.
- If a GBrain version that supports `gbrain skills saves` is installed, gskills probes it once per binary version and reads new save-log entries first to prioritize those harness folders in the walk. The save log is a priority hint only, never proof that other writers changed nothing: even when the log reports `gap: false`, the bounded walk still checks every harness folder and captures manual edits and folders written outside GBrain. When GBrain is missing or an older version does not support `gbrain skills saves`, gskills caches that probe result and falls back silently to the bounded walk. gskills never calls `gbrain skills saved` and never changes `skills.save_dir`.
- `gskills mine status --json` shows `tracking.last_completed_walk` separately from `tracking.save_log.cursor`.

## Privacy checks and local-only defaults

Every saved skill, including tracked harness folders, goes through gskills' fast privacy check before anything enters `~/.gskills/mine`. If a skill contains something that looks like an API key, token, email address, phone number, or home-folder path, nothing of it enters the git repository: a private copy is held in `~/.gskills/held/` (`0700`), and `gskills mine status` names the file, line, and kind without printing the matched value.

Personal folder paths and the per-install random salt used to generate `trk-...` and `lnk-...` source ids stay outside git in `~/.gskills/private/sources.json` (`0600` inside a `0700` directory), so source ids inside `~/.gskills/mine` do not reveal local paths while existing ids remain stable. Every tracked and linked source defaults to `export: local-only`.

## Worked examples

### 1. Inspect tracked skills, history, and diffs

```bash
gskills mine status                        # installed, tracked and linked skills, plus walk state
gskills mine status --json                 # machine-readable status with last_completed_walk and save_log.cursor
gskills mine save                          # reconcile all edited and tracked skills now (unrelated invalid harness folders are reported with an untrack hint without blocking valid saves; naming a refused source exits non-zero)
gskills mine log trk-a1b2c3d4e5f6          # list every saved version of a tracked harness folder
gskills mine diff trk-a1b2c3d4e5f6         # diff the live harness folder against its newest saved version
```

### 2. Restore a tracked skill (archive-only by default, or `--write-back`)

Restoring a tracked harness folder writes the chosen version to a timestamped archive under `~/.gskills/restored/<source-id>/` and leaves your live harness folder untouched:

```bash
gskills mine restore trk-a1b2c3d4e5f6 <commit>
```

To overwrite the live harness folder instead, pass `--write-back`. gskills saves any unsaved edit first, verifies both the target folder and its physical harness root (including `$CODEX_HOME` and its parent folders) are still plain directories with no intervening symlinks, `.git` checkouts, or foreign-installer markers, backs up the live folder in the install journal while holding the history lock, and writes the restored files. `gskills rollback` undoes both the live folder and the history commit:

```bash
gskills mine restore trk-a1b2c3d4e5f6 <commit> --write-back
gskills rollback
```

### 3. Opt a tracked source in or keep a skill local-only

Tracked and linked sources stay `local-only` until a person reviews the exact file listing bound to a repository id and confirms it in a terminal outside an agent harness. No network sync runs in this release; the opt-in records your local export decision:

```bash
# Preview every file that would leave and mint a review id (inc-...)
gskills mine sync include trk-a1b2c3d4e5f6 --dry-run

# Confirm that exact listing in a terminal (exit 6 GSKILLS_MINE_NEEDS_PERSON outside a real terminal;
# exit 7 GSKILLS_MINE_REVIEW_STALE if any file, repository binding, or consent state changed)
gskills mine sync include trk-a1b2c3d4e5f6 --confirm <review-id>

# Or cancel the pending review
gskills mine sync include --cancel <review-id>

# Keep a tracked source or installed skill local-only for good (survives drop and reinstall)
gskills mine sync exclude trk-a1b2c3d4e5f6
gskills mine sync exclude my-installed-skill
```

Running `gskills mine sync include <source-id>` without `--dry-run` or `--confirm` changes nothing and exits `4` (`GSKILLS_MINE_WAITING`) with the exact review command to run next. If a source's files change before its first send (including after a rollback), the unsent opt-in resets to `local-only` so updated contents are reviewed before anything leaves.

When two sources share the same skill name (for example, both `~/.claude/skills/notes` and `~/.agents/skills/notes`, or an installed skill and a tracked folder with the same name), naming just `notes` is refused with exit `2` (`GSKILLS_MINE_TRACK_COLLISION`), listing the matching source ids and changing neither registration. Pass the `trk-...` source id (or `skills/<name>` for the installed skill) to pick one.

### 4. Stop tracking, promote to an installed skill, or link an existing repo

```bash
# Stop tracking a harness folder — works on saved sources and unsaved live folders from mine status
# (keeps the original folder and any earlier history; never reads unsaved files into git or auto-retracks)
gskills mine untrack trk-a1b2c3d4e5f6

# Promote a tracked harness folder into an installed skill loaded by both Claude Code and Codex
gskills mine add ~/.claude/skills/my-helper
# (or by source id; gskills rollback undoes both the copy and the promotion)
gskills mine add trk-a1b2c3d4e5f6

# Link an existing skills repository read-only (its own git history stays the record; never written to)
gskills mine link ~/src/my-skills-repo
# Pass --load to wire skills into your harnesses (materialized as plain copies inside Claude Code's plugin folder; no symlinks escape the plugin root)
gskills mine link ~/src/my-skills-repo --load
# Refresh materialized Claude Code copies after editing or removing skills in a linked repository
# (locally edited plugin copies are kept intact unless you pass --force, which backs them up under ~/.gskills/set-aside/claude-linked-edits/)
gskills mine refresh
# Unlink a linked repository (removes loaded links and materialized copies; keeps the source repository untouched)
gskills mine unlink ~/src/my-skills-repo
# List linked repositories
gskills mine link
```

Any symlink from `~/.claude/skills`, `~/.agents/skills`, or `$CODEX_HOME/skills` pointing into a linked repository maps to that `lnk-...` source instead of showing up as an unknown skipped symlink.

## On an OpenClaw host

On an OpenClaw host, gskills saves edits to its own `$GSKILLS_HOME/skills` into the ordinary local history (`main`, reported as `from: "openclaw"` in `gskills mine save --json` and supporting 3-way release merges via `gskills mine merge`), and captures the host's own file-backed skills (each agent's workspace from `openclaw agents list --json`, `openclaw skills list --json`, or `agents.defaults.workspace` — walking its `skills/` and `.agents/skills/` — plus `~/.agents/skills` when using the default state folder, `<state-dir>/skills`, and non-gskills `skills.load.extraDirs`) read-only onto `refs/gskills/host` (with metadata on `refs/gskills/host-records` and no working folder).

Automatic capture runs at install and upgrade, and before `gskills add`, `gskills remove`, `gskills level`, `gskills rollback`, and `gskills uninstall` (saving final host edits into the kept `mine/` history unless host capture or automatic saves are off). Each automatic save is capture-only, prints one summary line (and appears as `mine_save` under `--json` for all of those commands when the save runs), and never changes the caller command's exit status. Pass `--no-host-history` to `install.mjs` to keep host capture off before the first scan; it persists, as `gskills mine host off` does, until `gskills mine host on`. `GSKILLS_MINE_HOST=off` applies only to the commands run with it set, so scheduled saves and later shells without it still capture.

### Operator commands on OpenClaw

```bash
gskills mine host preview [--json]          # read-only preview of what capture would keep, hold back, or leave out
gskills mine host roots                     # map neutral root labels (workspace-1, managed, ...) to real paths and agents
gskills mine host off | on                  # stop or resume host capture only (installed-skill saves still work)
gskills mine off | on                       # stop or resume every automatic and scheduled save before any scan
gskills mine host skip <label | host/path>  # exclude one root or skill folder (keeps earlier saved versions)
gskills mine host unskip <label | host/path> # resume capturing a skipped root or skill
gskills mine host refresh                   # re-read OpenClaw roots, rebuild host-roots.json, and rewrite gskills' launcher to match
gskills mine host recover [--json]          # inspect any hard-stopped put-back or undo script and print bounded recovery commands (read-only)
gskills mine host schedule [--every 30] [--systemd] [--remove]
                                            # print a marked crontab line or systemd user timer (installs none)
gskills mine log --source host              # list host capture commits across all roots
gskills mine log host/<label>/<path>        # versions of one host skill (or pass an unambiguous frontmatter name)
gskills mine diff host/<label>/<path> [<version>]
                                            # diff live or saved versions (refuses privacy hits before copying/printing)
gskills mine merge [<skill>... | --all | <skill> --decline | <skill> --apply <folder>]
                                            # apply, list, or decline waiting 3-way release merges for installed $GSKILLS_HOME/skills only (refuses host/ targets)
gskills mine restore host/<label>/<path> <version>
                                            # write a saved version into ~/.gskills/restored/ with a checked put-back and undo script
gskills mine keep-local host/<label>/<path> # keep one flagged host skill on local-only refs/gskills/host until unkeep
gskills mine unkeep host/<label>/<path>     # stop keeping a host skill local-only (earlier saved versions stay)
```

Every host write command (`keep-local`, `unkeep`, `host skip`, `host unskip`, and `restore`) accepts `host/<label>/<path>`, a redacted `host/<label>/<redacted-...>` key printed by gskills (shell-quoted), or an unambiguous frontmatter skill name, and echoes `Target: host/<label>/<path>` before changing anything (or returns `resolved_path` in `--json`). When a bare name matches more than one host skill, or matches both an installed skill and a host skill, gskills refuses and lists every matching path.

### Restoring a host skill, checked undo, recovery, and keep-local

gskills never writes inside OpenClaw's folders itself. To get an earlier version of a host skill back:

1. Run `gskills mine restore host/<label>/<path> <version>`. gskills verifies the root's identity (re-checking relative `skills.load.extraDirs` placement with OpenClaw and rejecting quarantined candidates), checks that the target stays inside OpenClaw's capture boundaries, does not own a `.git` repository (`GSKILLS_MINE_HOST_OWN_GIT`), and is not shadowed by an ancestor `SKILL.md`, preserves restrictive live file permissions (defaulting unknown or deleted files to owner-only `0600`/`0700`) and refuses with `GSKILLS_MINE_ADMISSION`, changing nothing, when any live regular file under the skill folder (including files added since the restored commit) has setuid, setgid, or sticky bits, writes that version into `$GSKILLS_HOME/restored/<label>/<path>-<short commit>/` using opaque filenames whenever a path segment trips the privacy check (leaving an existing archive untouched and using a fresh non-colliding folder beside it if its contents differ), records the live folder's versioned digest including exact file and directory permission bits (or that it is absent; pre-upgrade operation records continue to verify under their original digest format), lists live dependency folders (with private segments redacted in public output) (`node_modules`, `.venv`, `__pycache__`, `.cache`) carried over without overwriting snapshot files, and prints per-operation checked put-back and undo scripts beside the restored folder so earlier completed undo scripts are never overwritten. Until you run the put-back script, the restore is `archive-only` and the live folder is untouched.
2. Run the printed put-back script (`sh <putback.sh>`). A per-target lock prevents concurrent put-back, undo, restore, or `keep-local` runs on the same skill. The script verifies that its operation record matches the script's recorded paths and digests, checks the root's identity (including ancestor `SKILL.md` shadowing) and the live folder's digest before moving anything, and stops with `GSKILLS_MINE_HOST_LIVE_CHANGED` if any file or permission changed. It stages the restored files plus carried-over live dependency folders inside a `0700` per-operation folder outside the root (or hides `SKILL.md` under a temporary name when staging inside the root so the root never holds two `SKILL.md` files for the skill), verifies a full backup of the live folder at `$GSKILLS_HOME/restored/<label>/<path>-replaced-<time>/` (kept even when the live version was never saved or had privacy findings, and required before `--resume` can finalize), swaps the staged folder into place (updating contents in place for a depth-0 extra root so the root keeps its recorded identity), verifies the final digest, and verifies the temporary parked copy against the verified backup before removing it (retaining it and leaving the operation unresolved on any mismatch or removal failure). If a needed dependency folder is not present to carry over at the required site (including nested package manifests, where `.venv`, `.cache`, and `__pycache__` match only their own site rather than crossing between root and subdirectories), the result is reported as `archive-only` with the missing folders named rather than `ready`. On any error, the script's trap leaves the live folder untouched if it has not been modified yet or rolls back from a verified original copy and exits non-zero with `GSKILLS_MINE_HOST_PUTBACK_FAILED`. Before a rollback clears the live folder, anything in it that is not a byte-for-byte copy of a verified folder (for example, a file saved after the swap) is moved to a fresh `<path>-conflict-<id>` folder under `$GSKILLS_HOME/restored/<label>/` (parking on the live filesystem first and double-verifying across filesystems) and named in the message, never deleted. An interrupt, terminate, or hang-up signal ends the script (after the same rollback when a swap was under way) and releases the lock; the script never keeps working without the lock.
3. If the put-back or undo script is stopped hard (for example, `SIGKILL`), the next `gskills` command (`gskills mine host recover`, `gskills mine status`, `gskills status`, `gskills doctor`, or `gskills mine save`) reads the operation record in `$GSKILLS_HOME/private/host-restore-ops/`, inspects the real folders on disk, reports `partial` or `unknown`, skips that active root in host capture and preview so interrupted skills stay protected from 2-absent deletion, and offers only the safe bounded `sh <putback.sh> --resume` or `sh <putback.sh> --put-back` command, or `sh <undo.sh>` again when it was the undo script that stopped (offering nothing when state is `unknown` or when `backup_dir` holds unexpected contents). Recovery commands stay runnable using `$HOME` or `$GSKILLS_HOME` when the home path trips the privacy check, and detailed folder paths are printed by `gskills mine host recover` (with private segments redacted) and omitted from general status/doctor output. A record whose status this version does not recognize is treated as `unknown`, not as finished.
4. To restore a deleted host skill, run the same `gskills mine restore` command: the put-back script creates any missing parent directories with `0700`, installs only while the target path stays absent and the root keeps its recorded identity, and `--put-back` cleans up any empty parent directories the interrupted run created.
5. To undo a completed put-back, run the printed checked undo script (`sh <undo.sh>`). It takes the same per-target lock, verifies its operation record binding, compares the live folder against the exact digest the put-back script installed, refuses with `GSKILLS_MINE_HOST_LIVE_CHANGED` without moving anything if the folder or permissions changed since, journals `undo_in_progress` before creating any temporary folder inside a host root, keeps any displaced folder at a fresh non-colliding path (never nesting or overwriting), atomically parks before removing an unchanged deleted-skill install so an interrupted undo finishes idempotently on retry, and is a no-op on a second run. If the undo script is stopped partway, run it again: it finishes the undo from the verified copies on disk, or refuses without moving anything when the live folder or parked copy holds something it does not recognize. A retry deletes a leftover parked copy only when everything still in it was part of the verified installed copy and the removal itself succeeds; otherwise it keeps the parked copy and asks you to move it first. `gskills mine undo` refuses host paths and points to `gskills mine restore`.
6. To keep a host skill that tripped the privacy check on this machine's local-only `refs/gskills/host` ref without copying it to `held/` or `main`, run `gskills mine keep-local host/<label>/<path>`. The opt-in is bound to that exact skill folder's root-versus-child identity (legacy unbound `_root` entries match neither depth-0 nor literal `_root/` children until explicitly rebound, and rebinding writes the updated record and `Host-Root-Skills` trailer even when file bytes are unchanged), enforces the same discovery boundaries and relative extraDir verification as capture, and keeps updating it locally until you run `gskills mine unkeep host/<label>/<path>`, after which earlier saved versions stay in local history and new flagged edits are held back again.

### Scheduled saves, launcher, and rollback

Every OpenClaw install, upgrade, and rollback to a supported release writes or updates a capture-only launcher at `$GSKILLS_HOME/bin/gskills-mine-save` (`0700`, containing zero secrets). A file you wrote at that path yourself is left as it is, and rolling back a first install leaves no launcher or stub behind. The launcher unconditionally sets that home's absolute `GSKILLS_HOME`, `HOME`, explicit `PATH` (including `bun`, `git`, `openclaw`, `gbrain`, and `node`), and recorded OpenClaw/GBrain variables, and runs that home's `cli.mjs` with its pinned `bun` as `mine save --quiet --scheduled` so it works under a bare cron environment (`env -i`) and isolates multiple gskills homes on one gateway user. Reinstall, `add`, `remove`, and `rollback` preserve previously recorded `OPENCLAW_*` settings in the launcher when run from a shell that does not match the recorded setup (`gskills mine host refresh` updates `host-roots.json` and the launcher together).

- Every OpenClaw install and upgrade with host capture enabled prints the full periodic-save schedule block when gskills' capture launcher is live (unless `--no-host-history` or `--quiet` is passed; `--json` includes it under `mine_save.schedule`; if a custom file or symlink occupies the launcher path, the schedule is withheld with a note and `mine_save.schedule_skipped`), and `gskills mine host schedule` prints it on demand: an idempotent crontab line (carrying a per-home marker comment and no `%` characters), its removal line, and a systemd user timer alternative (`--systemd`). gskills never installs any cron job or service itself.
- `gskills status`, `gskills mine status`, and `gskills doctor` report the timestamp of the last successful scheduled save without claiming a scheduler is installed and show both `gskills mine off` and `gskills mine host off` (plus `GSKILLS_MINE_HOST=off`). `gskills mine status` and `gskills mine host preview` also name skipped OpenClaw-managed sources (Workshop, personal-library, bundled, custodian, plugin, node-hosted) once each with their own recovery lines.
- Rolling back to an installed gskills release that does not support host capture replaces gskills' launcher at `$GSKILLS_HOME/bin/gskills-mine-save` with a self-contained stub needing zero gskills code: it exits `1` with `GSKILLS_MINE_HOST_ROLLED_BACK` and prints the removal line and resume steps to stderr. Rolling back a first install removes the launcher and leaves no stub, and a file you wrote at the launcher path yourself is always left alone.

### Guarantees, privacy, and exit codes

- **Read-only host capture:** Host capture and every `gskills mine` command never write inside OpenClaw's state folder, agent workspaces, or config files, and run only read-only `openclaw` commands when discovering or refreshing roots (install, rollback, and uninstall still update `skills.load.extraDirs` through the `openclaw config` CLI as described in [install.md](install.md#openclaw)). `status`, `diff`, `help`, `preview`, `roots`, `recover`, `schedule`, and `--dry-run` only read and move no git ref.
- **Neutral labels and local privacy:** Real paths and agent IDs live only in `$GSKILLS_HOME/private/host-roots.json` (`0600`) and never enter git trees, commits, or `refs/gskills/host-records`. A host skill that fails the fast privacy check (secrets, emails, phone numbers, personal home paths) is never copied anywhere—only its file, line, and kind are recorded in `host-roots.json`—and `gskills mine diff` refuses any flagged live or saved side before copying or formatting output.
- **What is skipped:** Workshop, personal-library, bundled, custodian, plugin (including `<state-dir>/plugin-skills`, disambiguated selectively when reported as `openclaw-extra`), and node-hosted skills (even if manually listed in `skills.load.extraDirs`); symbolic links at any directory segment or leaf; skill folders with their own `.git` (a root inside a larger ancestor git repo is still captured); dependency folders (`node_modules`, `.venv`, `__pycache__`, `.cache`); depth-0 `SKILL.md` outside `extra` roots; skills deeper than 6 levels; and skills over the storage limits. A relative `skills.load.extraDirs` entry (including grouped layouts up to depth 6) is captured only at the folder the running gateway reports loading it from; with no gateway answer or an unplaceable `.` / `..` conflict it is reported as unresolved, no folder is guessed, and each later save asks the gateway again, so write such entries as absolute paths.
- **Fast unchanged saves and exit codes:** Unchanged saves use a racy-clean nanosecond stat cache (reading zero file bytes and starting zero git processes). A complete capture exits `0`, a partial capture with an unreadable, unresolved relative `extraDirs`, or quarantined root exits `1` (`GSKILLS_MINE_HOST_PARTIAL`), and a run where no existing root was walked exits `4` (`GSKILLS_MINE_HOST_NOTHING_SAVED` / `GSKILLS_MINE_HOST_NO_ROOTS`), with or without `--quiet`. Contention with the install lock exits non-zero with `GSKILLS_MINE_BUSY`; under `--quiet`, stderr stays silent while the last successful save is within twice the schedule interval (or 2 hours without one) and prints the fix once past that bound.
- **Not yet enabled on OpenClaw:** Mutating local skill-history commands (`drop`, `add`, `autosave`, `forget`, `sync`, `untrack`, `link`, plus non-host `undo`/`restore` targets) exit `2` (`GSKILLS_MINE_OPENCLAW_UNSUPPORTED`) until OpenClaw activation ships. `gskills mine merge` works for installed gskills skills in `$GSKILLS_HOME/skills` and refuses `host/` paths or host-only skill names with `GSKILLS_MINE_OPENCLAW_UNSUPPORTED`. Passing a host path (or unique host skill name) to `gskills mine undo` refuses and points to `gskills mine restore`.

## Safety-diff checks on merges and `opt-memory.jsonl`

Before `gskills mine merge` (including `--all`, `--apply <folder>`, and `--mine-merge auto` during upgrades) applies an upstream update into an edited skill, it runs the deterministic offline safety-diff auditor (`lib/gate/safety-diff.mjs`, zero network calls). It blocks diffs that remove safety guards, escalate permissions or frontmatter initiative levels, add outbound network/exec/write capabilities to helper scripts, introduce stealth suppression or hidden instructions, or leak secrets.

- When a merge is blocked, gskills stops with `GSKILLS_MINE_SAFETY_BLOCKED` (`Changes made: none`), prints the exact finding summary (rules, files, and line numbers), leaves your saved and installed copies untouched, and records a redacted schema-v1 entry in `~/.gskills/private/opt-memory.jsonl` (mode `0600`).
- Run `gskills mine merge <skill> --decline` to drop the waiting update, or have a person inspect the diff and run `gskills mine merge <skill> --allow-safety-change` in a terminal outside an agent harness to adopt it intentionally (agents inside a harness are refused with `GSKILLS_MINE_NEEDS_PERSON`, and accepted overrides are logged in `opt-memory.jsonl`).
- To add a cross-family LLM diff audit (Layer 2) on top of Layer 1, pass `--safety-audit-model <provider/model>` (and optional `--author-model <provider/model>`) or set `GSKILLS_SAFETY_AUDIT_MODEL`. Layer 2 fails closed with `GSKILLS_MINE_SAFETY_AUDIT_FAILED` if the auditor errors, stops on a provider safety filter, or returns ambiguous output.
- During an automatic upgrade, the external audit has 30 seconds for the batch. If it times out, your saved skills stay in place and their updates wait for `gskills mine merge`.

## Linting your skills (`gskills mine lint`)

Run `gskills mine lint` to check your own and locally edited skills before you save or share them. You can lint everything in your active `mine` store (`~/.gskills/skills/` and any edited Claude Code plugin copy) or point it at one named skill or skill folder:

```bash
gskills mine lint                       # lint all user-owned and locally edited skills
gskills mine lint my-skill              # lint one skill by name
gskills mine lint ./path/to/my-skill    # lint any local skill folder (works even before install)
gskills mine lint --json                # structured JSON output
```

`gskills mine lint` is read-only on your skills: it never creates or edits skill files, never initializes `~/.gskills/mine`, refuses symbolic links and FIFOs safely without following or blocking on them, and leaves expected validation findings trace-free (writing only a scrubbed trace file under `~/.gskills/traces/` if an unexpected internal exception occurs). It runs five static checks in one pass (and prints an inline `fix:` hint under findings that have a direct repair):

- **Duplicate paragraphs (warning):** catches non-trivial paragraphs repeated inside `SKILL.md` after trimming, collapsing whitespace, and lowercasing (ignoring fenced code blocks, headings, dividers, and HTML comments).
- **Always-loaded token budget (warning):** estimates the always-loaded metadata tokens (`name` + `description`) and, if the skill is pinned, the pinned-block size against the 600-token pin cap. Warns when approaching (480+ tokens) or exceeding 600 tokens.
- **Frontmatter boundary hygiene (warning):** runs [lib/boundary-lint.mjs](../lib/boundary-lint.mjs) to warn on multi-line YAML `description:` scalars (`description-multiline`), malformed or multi-line `when_to_use:` scalars (`when-to-use-shape`), negative exclusion clauses inside `when_to_use:` (`when-to-use-negative`), and vague catch-all trigger phrasing (`mece-catchall`). Each warning stays non-blocking (exit `0`) and includes a concrete `fix:` line.
- **Broken local links and path escapes (error):** checks relative Markdown links and explicit local relative asset/script paths inside `SKILL.md` (ignoring URLs, `#anchors`, fenced code blocks, and template placeholders like `<foo>`, `{bar}`, or `$VAR`). Flags missing local files inside the skill folder and refuses path traversal (`..`) or symbolic-link targets.
- **Safety load check (error):** runs the same read-only scanner as `gskills check` (`lib/load-check.mjs`), catching hidden command fences, inline commands, symbolic links, hidden characters, and refused or unknown frontmatter keys (including a direct `fix: rename use_when: to when_to_use:` hint for `use_when:`).

### Exit codes for `gskills mine lint`

| Exit | Meaning |
| --- | --- |
| `0` | Clean, or warnings only (duplicate paragraphs, token budget, or frontmatter boundary warnings). |
| `1` | One or more errors found (broken local link, path/symlink escape, symlink/FIFO refusal, missing `SKILL.md`, or load-check safety refusal), or `gskills` is not installed when linting the store with no folder path. |
| `2` | Usage error (unknown flag, extra arguments, or skill/folder not found). |

## Local-only skills on OpenClaw & host root healing

On OpenClaw installs, `gskills mine add <folder-or-file.md> --local-only` is supported for adopting local skills directly without pushing or syncing them:

- Accepts either a skill folder (`<slug>/SKILL.md`) or a flat `.md` file with `--local-only`.
- Writes real depth-1 `<slug>/SKILL.md` directories (never symlinks) and normalizes missing/multiline YAML `description:` fields into single-line YAML scalars (and maps `depends_on:` to `composes:`).
- Never writes loose files into `$GSKILLS_HOME/mine` (stores history strictly via git plumbing under `refs/gskills/local/<skill>`) and never restarts the OpenClaw gateway.
- Run `gskills mine host refresh --rebind` to explicitly rebind host capture if your OpenClaw state path moved; `gskills sync` automatically heals stale host roots when they point at the same real OpenClaw install.

## Checking drift across harnesses (`gskills reconcile status`)

Run `gskills reconcile status` to inspect every installed and harness skill copy against verified upstream `app/skills/` in one read-only pass:

```bash
gskills reconcile status                                      # scan installed, Claude plugin, ~/.agents/skills, OpenClaw, and harness copies
gskills reconcile status my-skill --diff                      # print unified diff of my-skill against verified upstream
gskills reconcile status my-skill --diff --from ./path/skill  # diff one explicit skill directory
gskills reconcile status --root ./extra-skills --json         # include an extra parent root and emit JSON
```

`gskills reconcile status` is strictly read-only: it writes zero files, never spawns external tools (`openclaw`, `git`, `gh`, or harness CLIs), verifies 5-point `doctor()`-grade install coherence, and honors existing `mine` keep-local and exclude opt-outs (`follow_overrides`, `disabled_skills`, `host-keep-local.json`, and local-only/excluded records). Each discovered copy is classified into one of six states: `in_sync`, `local_ahead`, `upstream_ahead`, `diverged`, `untracked_local`, or `broken_or_symlinked`.

| Exit | Meaning |
| --- | --- |
| `0` | Complete scan on a coherent install. |
| `2` | Usage error (unknown flag/subcommand, invalid slug, invalid `--from`/`--root`, or ambiguous `--diff` without `--from`). |
| `4` | Incomplete scan (unreadable root, corrupt metadata, `$include`/parse failure in `openclaw.json`, relative `extraDirs`, or node cap) or incoherent install. |
| `7` | Mid-scan change to `app`, manifest, or journal (`GSKILLS_RECONCILE_STALE`). |
| `1` | gskills is not installed (`GSKILLS_NOT_INSTALLED`) or hit an unexpected read-only error (`GSKILLS_RECONCILE_UNEXPECTED`). |

Once `gskills reconcile status` marks a copy `proposable: true`, run `gskills propose <slug> --summary "..."` to screen the diff offline and prepare a prefilled public GitHub Issue link (see [Proposing local skill improvements upstream](proposing.md)).

## Host-shadowed skills (`compose_host_shadowed`)

When a host runtime passes `hostShadowedSkills` (and optional `hostShadowedReasons`) to `@gskills/core` because you kept a personal skill folder with the same name as a stock gskills skill in a harness's own folder, the resolver suppresses that slug across suggestions, pins, activation, and `read_skill` on that host so the host loads your personal skill natively without a stock duplicate competing with it. A personal copy is never treated as a substitute for a stock skill's required `composes:` prerequisite: if another skill requires that stock helper, the resolver marks the parent `incomplete_required` with reason `compose_host_shadowed` and prints a runnable recovery command:

- **Stock copy installed (multi-host install):** move or rename your personal folder outside host discovery, then run `gskills skills index build --catalog <catalog>`.
- **Stock copy skipped at single-host install:** move or rename your personal folder outside host discovery, then run `gskills sync` to restore the stock helper and refresh the catalog.
- Keeping your personal folder requires no action; the parent skill simply does not run with the stock helper. On non-owner turns (`audience: 'others'`), shadowed skill IDs and paths are redacted (`unavailable_prerequisite`).

## Error codes

See [ERRORS.md](../lib/install/ERRORS.md) for every `GSKILLS_MINE_*`, `GSKILLS_RECONCILE_*`, and `GSKILLS_PROPOSE_*` error code, exit status, and recovery step.

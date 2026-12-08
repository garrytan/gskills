# Following other people's skills

In standalone mode, followed Codex skills are indexed locally under the same resolver state folder as installed skills. A linked install uses GBrain’s configured folders and refreshes its catalog instead.

gskills can follow someone else's skills by their GitHub address: it fetches them without running anything, checks every file, shows you the result and loads only what you say yes to, into Claude Code and Codex. `gskills follow <source> --dry-run` fetches a source and shows which of its skills would load and why the others wouldn't. `gskills follow <source>` does the same and, after your yes in a terminal, loads them. `gskills check` runs the same check on a folder or on every skill your harnesses already load. Once a day, a session start looks for new versions of your followed sources and tells you what waits for `gskills follow review`; nothing new loads before your yes.

## Fetching

### What you can follow

A source is any git repository over HTTPS, or a git repository in a folder on your machine, whose skills are `SKILL.md` folders in one of four layouts:

- a repository published with gskills: a Claude Code marketplace whose one plugin is the repository itself, with `skills/`, `lib/` and `config/` at the top;
- a Claude Code marketplace: `.claude-plugin/marketplace.json`, each plugin listed from a folder inside the repository with its skills in that folder's `skills/`;
- a single Claude Code plugin: `.claude-plugin/plugin.json` with `skills/` beside it;
- a plain `skills/` folder, with one folder per skill.

A plugin with no `skills/` folder and a `SKILL.md` at its top is one skill, as Claude Code reads it. A marketplace plugin whose source is another repository, a package or a web address is listed as not followed, and so is a plugin folder a marketplace lists twice. Follow that repository on its own if you want it.

You name a source as `<owner>/<repo>` for GitHub, as `https://<host>/<owner>/<repo>`, or as a GitHub address of a folder, `https://github.com/<owner>/<repo>/tree/<ref>/<path>`, which is read as `--ref <ref> --path <path>`. For a branch name with `/` in it, give `--ref` and `--path` yourself. A folder on your machine must start with `./`, `../`, `/` or `~`, so it can never be mistaken for a command; it is kept as a full path and marked as this machine's only. `--path` can name a folder that holds skills, a plugin's folder, or one skill's folder.

gskills turns every source into one form before it does anything else, `https://<host>/<owner>/<repo>` or a full folder path, and only that form is stored, printed or passed to git. It refuses anything starting with `-`, git transports such as `ext::`, plain http, ssh and `git@` addresses, `.` and `..` parts, encoded characters, and any address carrying a user name, password, token, query or fragment. A refused address is never repeated back, in the message or anywhere else, in case it held a token.

### What fetching does, and what it never does

gskills keeps one bare git repository per source in `~/.gskills/follow/cache/`, with no checked-out files, and nothing your agent loads points there. A fetch:

- runs git with an empty home folder and none of your git settings: no user or system configuration, no credential helpers, no askpass program, no `GIT_` variables from your shell, no prompts, no hooks, no filters (so no Git LFS or other smudge step), no submodules and no redirects. Only HTTPS is allowed, or the file protocol for a folder you named. Your proxy and certificate settings are passed on on purpose. git runs in the C locale, so gskills reads its messages the same way whatever your language;
- asks the host what it offers before anything is downloaded, reading only what the host sent back, and refuses a host that can't send part of a repository (cause `no-filter`) rather than downloading all of it;
- asks git to check every object it receives;
- fetches the full commit history and folder listings first, with no file contents, then the files of the skills it found and the files those skills point at by relative path, such as a guide one level up or a script under `${CLAUDE_PLUGIN_ROOT}`. Nothing else is downloaded, and git can't fetch more on its own afterwards. With `--path`, a file a skill points at outside that folder is listed as not followed instead of fetched. `${CLAUDE_PLUGIN_ROOT}` still means the plugin's own folder when `--path` names a folder inside a plugin: gskills finds the plugin from the nearest `.claude-plugin/plugin.json` above that folder, or from the repository's marketplace, and reports it as `plugin_root`;
- reads files as exact bytes, so an image or other binary file keeps the same git blob id from the source to your machine;
- runs, imports and opens nothing it fetched;
- writes only inside its cache. A cache folder that is a link, or isn't a folder, is refused (cause `cache`) instead of written through, and a first fetch that fails removes only the repository it made. Files left by a fetch that was stopped part way are removed before the next fetch starts, so they never count against the limits.

GitHub sees an anonymous fetch, and nothing about you leaves the machine beyond the fetch itself.

### Limits

Each fetch stops the moment it goes over a limit, and keeps nothing from that fetch: 50 MB downloaded, 64 MB of file contents (checked from git's own sizes before any file is read, so a small download that would unpack into something huge is caught), 100,000 entries in the folder listing, and 50 MB kept for one source. The version you approved always stays; a new version has to fit in the room left. git is also stopped when a download stays below 1 KB a second for 30 seconds, or after two minutes, and a whole fetch, every git step together, stops after five minutes (cause `timeout`). When a limit is hit, `GSKILLS_FOLLOW_TOO_BIG` names it and suggests `--path` to follow a smaller part.

### Versions

Every commit you approve is kept in the cache under its own name, separately for each `--ref` and `--path` you follow from one repository, and gskills never runs git's clean-up there, so it stays until gskills removes it. A new commit is compared with the one you approved last: `advanced` when it builds on it, `diverged` when the author rewrote history so your version is no longer in it, and `unknown` when gskills can't tell, for example because the history it has stops short.

### Private repositories

For a private GitHub repository, add `--auth gh`. gskills asks the GitHub CLI for a token with `gh auth token --hostname <host>`, with no prompt and without `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` in its environment, so only a sign-in made for that host is used, and hands it to that one fetch through a credential helper that answers only for the source's host. The token never goes in an address or a command line, and is never stored or printed. Without `--auth gh`, a private repository fails at once with `GSKILLS_FOLLOW_FETCH_FAILED`, without asking for a password. If `gh` isn't installed, isn't signed in, or its token can't read the repository, you get `GSKILLS_FOLLOW_GH_MISSING`, `GSKILLS_FOLLOW_GH_SIGNED_OUT` or `GSKILLS_FOLLOW_AUTH_SCOPE`, each with the command that fixes it.

### When it fails

[ERRORS.md](../lib/install/ERRORS.md) explains each code and lists the exit codes following uses. No fetch failure changes your installed skills or the install journal. A local folder that is a shallow clone (made with `--depth`) is refused with cause `shallow`, because its history stops short; run `git -C <folder> fetch --unshallow`, or follow the repository by its address.

## What a followed skill can and cannot do

Every skill from someone else passes a check before it can load. The check reads text and runs nothing. It either lets a skill load as it is or refuses it, naming each rule it breaks with the file and line, never the text that matched. There is no way inside gskills to load a refused skill. A refused skill doesn't stop the others in the same source.

### What it refuses

Anything that would act before you have read the skill, or without you:

- `b/command-inline` and `b/command-fence`: a command Claude Code runs the moment the skill is invoked, an exclamation mark followed by a backtick at the start of a line or after a space, or a fenced block opened with an exclamation mark, anywhere on a line. Text that only talks about commands, or a normal code block, is fine.
- `b/frontmatter-refused-key` and `b/frontmatter-unknown-key`: a frontmatter key that runs, forks, grants or pins something on its own (`hooks`, `context`, `agent`, `background`, `shell`, and gskills' own `pin-line` and `level`, which put a skill in every session), or any key gskills doesn't know to be ignored by every harness, so a key a harness adds later is refused until gskills learns it. `lib/load-check.mjs` holds the table of keys, with where each comes from and its version.
- `b/allowed-tools`: `allowed-tools` with anything but bare `Read`, `Grep` or `Glob`, since Claude Code lets a skill use those tools without asking you.
- `b/frontmatter-ambiguous` and `b/frontmatter-shape`: frontmatter two harnesses could read differently (a byte-order mark, a carriage return, a tab used for indenting, a duplicate key, an anchor, alias or tag, a quoted value that runs over lines, a fence that isn't plain `---`), or a value of a shape its key doesn't take.
- `b/plugin-part`, `b/nested-skill`, `b/link` and `b/submodule`: a `hooks/` or `.claude-plugin/` folder or a `.mcp.json` inside the skill folder (a folder holding `.claude-plugin/plugin.json` loads as a whole plugin, with its own hooks and servers), a second `SKILL.md`, a symbolic link or a git submodule.
- `b/control-chars` and `b/hidden-chars`: a control or escape character in a name, a description or a file name, a zero-width character in the skill's Markdown or text, or a character that changes the direction of text in any file. Names and paths from a source are always printed with such characters shown as `?`.
- `b/admission`: a folder gskills wouldn't keep: its name isn't a skill name, it is too big (more than 200 files, 16 MB, a `SKILL.md` over 256 KB, or a text file over 2 MB that the check can't read), or it holds a name git keeps for itself.
- `b/reference-escape` and `b/reference-link`: a Markdown link or a `${CLAUDE_SKILL_DIR}` or `${CLAUDE_PLUGIN_ROOT}` path in the skill's own files that leads outside the source, or a path that passes through a symbolic link.

And anything the project holds back, or that acts in the world for you:

- `c/held/<category>`: a line in any of the held categories in `lib/content-policy.mjs`, the same rules gskills' own checks use for its own skills.
- `c/act/call`, `c/act/pay`, `c/act/buy`, `c/act/book`, `c/act/order`, `c/act/log-in` and `c/act/submit-form`: an instruction to place a phone call, pay or send money, buy something, make a booking, order goods, food or a ride, enter someone's password into a website, or submit a form. These read instructions, not mentions: a clause that forbids the step itself, describes what customers do, or quotes a button (in quote marks, or as inline code of more than one word) is fine, and a prohibition at the start of a list covers every step the list joins with "and" or "or". A command-line tool's own sign-in, such as `gh auth login` or `docker login`, is not a log-in.

The check reads `SKILL.md` and every other Markdown or text file in the skill folder, and every Markdown or text file the skill points at from elsewhere in the source. Scripts are listed, never run, and only checked for hidden direction characters.

### What else it reports

- **Names.** The name each harness would give the skill: in Claude Code, `<plugin>:<name>`, where the name comes from the frontmatter and the plugin is the source's owner and repository; in Codex, the name alone. Whether you or the model can start it (`disable-model-invocation`, `user-invocable`).
- **May not work.** A path the skill names that isn't in the source, is outside `--path`, or leads outside the source from a place gskills doesn't refuse, such as a path in example text. The skill still loads, but that step may fail.
- **Scripts.** Every file that isn't Markdown or text, with its size.
- **Plugin parts.** Agents, commands, hooks, servers and settings the source carries as a plugin, which gskills never loads.

A skill that passes is one gskills checked for the things above. gskills didn't write or review it, and the listing says so.

### gskills follow --dry-run

```
gskills follow <source> --dry-run [--ref <ref>] [--path <folder>] [--auth gh] [--json]
```

Fetches the source as described above, checks every skill it finds and prints the result. It installs nothing and changes no harness; only the cache under `~/.gskills/follow/cache/` is written. `--json` prints the full result, with the check's version, the frontmatter table's version, the commit and every skill's verdict. With gskills installed, it also shows what a follow would do (the plugin name, where the skills' text goes, what they replace) with a review id and a digest, and the exact `--confirm` command that applies it. A dry run works without gskills installed too, showing only the check.

### gskills check

```
gskills check <folder> [--json]
gskills check --installed [--json]
```

`gskills check <folder>` runs the same check on a folder on your machine: a source in any of the layouts above, a folder of skill folders, or one skill. `gskills check --installed` checks every skill your harnesses load on this machine: `~/.claude/skills`, `~/.agents/skills`, `$CODEX_HOME/skills`, gskills' standalone Codex folder (`~/.gskills/skills`), each folder GBrain's Codex resolver reads when linked, gskills' folder of followed skills (`~/.gskills/followed/skills`), and each installed Claude Code plugin with its scope. Bundled gskills skills inside gskills' own installed roots are confirmed against the install receipt and release manifest SHA-256 digest (never by folder name alone), so unmodified bundled pins (`live-state-check`, `tool-loop-breaker`) pass cleanly. Any modified bundled skill loses verified bundled status and is checked under the ordinary third-party rules (so modified pins or escaping links are refused; run `gskills doctor` for a full file-integrity check). A skill folder that is a link is read where it points, at any depth in a folder GBrain or gskills searches in depth; a link there to a folder that isn't a skill is listed as not read. Both only read. The result lists the folders searched, the ones that aren't there, and any it couldn't read; a scan that couldn't read everything says so and never counts as clean.

### Results and exit codes

A dry run or a check exits 0 when every skill would load, 4 (partial) when some are refused, and 5 when every one is, with `GSKILLS_FOLLOW_REFUSED` or `GSKILLS_CHECK_REFUSED` in the output and `--json`. A check that couldn't read everything exits 8 with `GSKILLS_CHECK_INCOMPLETE`, and a folder with no skills exits 5 with `GSKILLS_CHECK_NO_SKILLS`. None of them changes anything, so none points at `install.mjs`.

## Loading followed skills

```
gskills follow <source> [--ref <ref>] [--path <folder>] [--auth gh] [--only <skill>] [--skip <skill>]
                        [--replace <skill>] [--as <name>] [--harness claude-code,codex,hermes] [--json]
gskills follow <source> ... --confirm <digest>
```

`gskills follow <source>` fetches and checks the source as above, prints the same listing, then says where the skills will load, what they can and can't do once loaded, and where their text goes, and asks you to type `yes`. Nothing changes before that. `--only` and `--skip` (each can be given more than once) choose skills by name; a refused skill never loads.

### The yes needs a terminal outside your agent

The yes has to be typed in a terminal. With no terminal, or when gskills sees it is running inside an agent harness (Claude Code, Codex, Gemini CLI or Cursor, each told apart by an environment variable it sets in the commands it runs), it changes nothing and stops with `GSKILLS_NEEDS_PERSON` (exit 6). Its output shows the listing, the review id, the harness it found and the exact command to run: open a terminal outside the agent and run it. That command ends in `--confirm <digest>`, which applies exactly what you were shown, from the files already fetched, without fetching again. If anything changed since (the source's files, gskills' check, another follow, or resolver settings in `~/.gskills/config.json` / `~/.gbrain/config.json`), it stops with `GSKILLS_FOLLOW_DIGEST_STALE` and gives the `--dry-run` command to look again. `--yes` never stands in for this yes.

This is a speed bump, not proof that a person is there: it stops an agent from saying yes through its ordinary tool calls, but an agent with a terminal of its own can still type. Each of your machines asks its own yes. If you use only a cloud or web agent with no terminal, you can't approve a source yet.

### Where the skills load

- **Claude Code.** Each source is a plugin of its own, named after the source (`<owner>-<repo>`, lower-cased; `--as <name>` chooses another), in a local marketplace gskills builds, `gskills-follows`. Its skills show as `<plugin>:<name>`, and the plugin's description reads "Skills from <host>/<owner>/<repo> at <commit>. Not written or reviewed by gskills." A name another installed plugin already uses gets a number on the end. gskills, gskills-anything and anthropic-skills are never used. Only the skill folders and the files they point at are copied: the source's hooks, MCP servers, agents, commands and settings never reach Claude Code. Each plugin's version comes from the commit and the exact files loaded, so choosing different skills from one commit is a different version.
- **Codex.** Every followed source loads from one folder, `~/.gskills/followed/skills`. On a **standalone** install, gskills indexes `~/.gskills/skills` and `~/.gskills/followed/skills` directly in its local resolver under `~/.gskills/` (or `$GSKILLS_STATE_ROOT/`) without GBrain. On a **linked GBrain** install, gskills adds `~/.gskills/followed/skills` once to GBrain's `skills.resolver.per_harness.codex.dirs` list (up to 32 folders; `GSKILLS_FOLLOW_DIRS_FULL` if full) and removes it when you stop following the last source. Codex shows skills by name alone, with no label saying where one came from. A name that is already taken stops the follow with `GSKILLS_FOLLOW_NAME_TAKEN`: by one of yours (it is never replaced), by another followed source, or by one of gskills' own, which `--replace <name>` sets aside for Codex until you unfollow; Claude Code keeps both.
- **Files a skill points at** outside its own folder are copied beside it, at the same place relative to the skill, except where they could load as something of their own: a plugin part (such as `hooks/` or `.mcp.json`), another skill's `SKILL.md`, or a file in the folder of a skill this follow doesn't load. Those are listed as "may not work" and not copied. Two sources with different files at one place in Codex's shared folder stop the follow with `GSKILLS_FOLLOW_PATH_TAKEN`, and a file reached through a symbolic link with `GSKILLS_FOLLOW_PATH_ESCAPE`.

Start a new session to use the skills. gskills never edits a followed skill's text, never pins one with a level and never puts one in the session-start list.

### Where their text goes

gskills reads your active resolver config at the moment you review a follow—`~/.gskills/config.json` (or `$GSKILLS_STATE_ROOT/config.json`) on a **standalone** install, or `~/.gbrain/config.json` on a **linked GBrain** install—and prints the exact destination on the yes screen:

- **Standalone (default):** the optional paid model picker (`skills.resolver.router`) is off by default and skill embeddings (`embedding_model`) are unconfigured by default, so gskills sends **no skill text off your machine**. If you opt into `skills.resolver.router` in `config.json`, candidate skill names and descriptions go to the model provider/endpoint you configured (see [Which skills the agent sees, and why](skill-resolver.md#standalone-config-paid-model-picker-and-what-data-leaves-your-machine)); if you also configure `embedding_model` with provider credentials, rebuilding the local index sends skill names, descriptions, and body excerpts to that embedder.
- **Linked GBrain:** if GBrain's skill router or skill vectors (embedder) are enabled in `~/.gbrain/config.json`, a followed skill's name and description (and, for vectors, its body) go to the provider GBrain is configured to use, like any other skill's.

For a private source (`--auth gh`) or one in a folder on your machine, your yes covers that destination only: if your local or GBrain resolver settings later send skill text somewhere you did not approve, gskills takes that source's skills out of Codex's folder at the start of the next Codex session, before the resolver reads the folder, and keeps them out until you follow it again. A copy you edited stays in place and still loads; the session start, `gskills follow list`, `status` and `doctor` all say so. The hold covers Codex only: the source's Claude Code plugin stays. gskills never changes your router or embedder settings.

### Listing, stopping and undoing

- `gskills follow list` shows each source with its commit, when you approved it, the check's version, its skills under each harness's name, and any copy you edited. `gskills status` and `gskills doctor` list followed skills apart from gskills' own, and flag a Codex name that something earlier in GBrain's list now shadows.
- `gskills unfollow <source>` stops loading a source. Its cache stays for 30 days, so `gskills rollback` can bring it back; rollback undoes the latest follow or unfollow when that came after your last install.
- Each follow, unfollow and rollback keeps a journal of its own under `~/.gskills/follow/journal/`, apart from the install journal. If one stops part way, for example because Claude Code didn't install the plugin, it fails with `GSKILLS_FOLLOW_INCOMPLETE` and its review id: `gskills follow status <review id>` shows which steps finished, `gskills follow --resume <review id>` finishes it, and `gskills follow --undo <review id>` puts back what was there before. Both refuse, changing nothing, once a later change of the same source has finished. An unfollow gets a review id of its own, so undoing a follow never undoes a later unfollow by mistake.
- `gskills follow <new source> --replace-source <followed source>` moves to another source, for example when a repository moved, in one change with one review id: it keeps your `--only`, `--skip` and `--harness` choices and the plugin name unless you give new ones, and `--undo` puts the old source back.
- If you edit a followed copy, gskills keeps it through follows of other sources, and saves it before anything replaces it (see [Your edits to a followed skill](#your-edits-to-a-followed-skill)). `gskills uninstall` takes out every followed plugin and folder and moves an edited copy to the folder of kept files.

## New versions

Once a day, the first Claude Code or Codex session to start looks for a new version of each source you follow. It runs inside the session start, in the foreground, and gives up when its time is up: 2 seconds for Claude Code and 4 for Codex, never past the hook's own limit. It fetches each source once, with no retry, under the same lock as the `gskills follow` commands, so two sessions starting at once fetch once. It sends nothing beyond the fetch itself, installs nothing, and leaves nothing running when the session start ends. A source that didn't fit goes first the next day. Each fetch adds one line to `~/.gskills/follow/logs/fetch.log`, which keeps its last 200 lines, and a failure gskills has no name for writes a trace under `~/.gskills/traces/`.

The agent gets one line, once, naming what waits for you. Nothing new ever loads before your yes: the version you approved keeps loading.

- **A new version** changes a file one of your skills loads: its own files, or a file it points at outside its folder, compared by path, mode and contents. The line names the skills it changes, removes or adds, and `gskills follow review <source>`.
- **A commit that changes nothing your skills load**, such as an edit to the README or to a skill you didn't choose, is recorded and never shown.
- **Rewritten history** (diverged): the new head doesn't build on the version you approved, so `gskills follow review` shows the whole listing and asks for a full yes.
- **Unknown**: gskills' copy of the history stops short, so it can't tell. `gskills follow fetch <source> --deepen` fetches the rest.
- **Couldn't check**: offline, sign-in needed, not found (a host may answer this for a private repository too), moved, or another failure. The line names the code, the log and the next step: `gskills follow fetch <source>` once you're online, the `gh` command for a sign-in, `gskills follow <its new address> --replace-source <source>` for a move, or `gskills unfollow <source>`.

```
gskills follow fetch [<source>] [--deepen]
gskills follow review [<source>]
gskills follow --pin <source> | --unpin <source>
gskills follow auto off | on
```

- `gskills follow fetch` does the daily look now, for every source or one, and prints what it found.
- `gskills follow review [<source>]` shows a new version: the check's verdict for each skill, what changed (with the files your skills reference), what it removes and adds, and where the skills load. Like a follow, it asks for `yes` in a terminal outside your agent and returns `GSKILLS_NEEDS_PERSON` with the exact command otherwise. `no` keeps the version you approved, and gskills won't ask about that version again. With no source, it goes through every source with something waiting.
- `--pin` keeps a source on the version you approved: the daily look skips it and nothing asks. `gskills follow fetch <source>` still looks when you name it, and `--unpin` undoes the pin. `gskills follow list` shows which sources are pinned.
- `gskills follow auto off` stops the daily look on this machine; `gskills follow fetch` still works. `auto on` turns it back on.

## Your edits to a followed skill

gskills records what it wrote for each followed skill, in each of the three places a copy lives: Codex's folder (`~/.gskills/followed/skills/<name>`), the folder Claude Code loads (`~/.gskills/follow/claude-marketplace/plugins/<plugin>`), and Claude Code's cached copy of that plugin while it is the version gskills built. A copy whose files differ from that is your edit.

Before any change replaces an edited copy (a new version, an unfollow, `--replace-source`, `--undo`, a rollback, or holding a source out of Codex), gskills saves the edit to the history of your skills in `~/.gskills/mine` as a followed-edit, on a ref of its own under `refs/gskills/local/`. It stays on this machine: it is never treated as a skill of your own, and never synced, shared, published or proposed. The command prints one line per saved copy with its commit, `git -C ~/.gskills/mine show --stat <commit>` to see it and a command that copies it back out. If the save fails, the change stops with `GSKILLS_FOLLOW_DRIFT`, naming each copy, and changes nothing.

When a new version of a skill you edited waits, `gskills follow review` names each edited copy and asks `theirs` or `yours`. `theirs` saves your edit, then loads the new version, in one journaled change. `yours` keeps your edit and the version you approved, and gskills won't ask about that version again.

## When gskills updates

The check gets stricter over time. After an install or upgrade of gskills, every followed source approved under an older check is checked again from its approved commit, offline. A skill the new check refuses is unloaded at once, from Claude Code and Codex, after any edited copy is saved; the rest of its source still loads, and when nothing of a source passes any more, gskills stops following it until you follow it again. The install prints `GSKILLS_FOLLOW_NOW_REFUSED` with each skill's rule ids, file and line, each copy it unloaded, and the next steps, and the next session start says it once more. A skill that passes now but was refused when you approved waits for your yes in `gskills follow review`. A source gskills can't check again keeps what it has, and the next update tries again.

## Reporting a refusal

`gskills follow report-refusal <source> [<skill>]` drafts a report for the source's author: the rule ids, the check's version, the source, the commit and each file and line. It never includes the text a rule matched, a path on your machine or a credential, in the report or its address. For a public GitHub repository you follow, it prints an address that opens a new issue with the report filled in; nothing is sent until you submit it. For a private repository, a folder on your machine, or a source you no longer follow (gskills can't tell then whether it was private), it opens nothing, and prints the report for you to copy.

## Safety-diff checks on upstream updates

When you update an already-followed source (via `gskills follow review [<source>]`, `gskills follow <source>`, `--confirm <digest>`, or `--replace-source`), gskills runs the deterministic offline safety-diff auditor (`lib/gate/safety-diff.mjs`, zero network calls) on every changed skill between the commit you approved and the new commit before prompting or modifying any harness copy.

- If an update removes safety guards, adds unguarded outbound actions, introduces stealth suppression or hidden instructions, adds network/write/exec capabilities to helper scripts, weakens frontmatter guards, or introduces secrets, gskills stops with `GSKILLS_FOLLOW_SAFETY_BLOCKED` (`Changes made: none`), prints the exact rule and file:line summary, keeps the previously approved version loaded, and appends a redacted schema-v1 record to `~/.gskills/private/opt-memory.jsonl` (mode `0600`).
- To adopt a reviewed change intentionally, re-run with `--allow-safety-change`; the explicit override is printed and recorded in `opt-memory.jsonl`.
- To opt into a cross-family LLM diff audit (Layer 2) after Layer 1 passes, pass `--safety-audit-model <provider/model>` (or set `GSKILLS_SAFETY_AUDIT_MODEL`). Layer 2 fails closed with `GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED` on API errors, provider safety-filter stops, or ambiguous verdicts.
- If the auditor cannot start, the update stays pending. The printed retry command keeps your audit flags, including an explicit `--author-model` (also accepted as `--safety-author-model`).
- An update is checked against the skills it replaces, including skills transferred from another followed source. Unloading a skill that no longer passes the load check does not require approving an update.
- If an applied update's audit entry could not be written, run `gskills follow --resume <review id>` to retry. This works even when installation already finished and does not repeat an entry already recorded for that change.

## Exit codes

A follow exits 0 when everything you chose loaded, 4 when some skills were refused and the rest loaded, 5 when nothing loads, a safety-diff check blocked the update (`GSKILLS_FOLLOW_SAFETY_BLOCKED`), or you didn't say yes, 6 when it needs your yes in a terminal, 7 when a confirmed review is stale, and 8 when it stopped part way or a Layer 2 safety audit failed closed (`GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED`). `gskills follow fetch` exits 0 when every source was checked, 4 when some couldn't be, and 8 (or the failure's own code) when none could. [ERRORS.md](../lib/install/ERRORS.md) explains each code.

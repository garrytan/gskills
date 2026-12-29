# The guard: tools that ask before they send, spend, delete or publish

At levels 2 and 3, gskills asks before Claude Code or Codex uses a listed MCP tool to send a message, move money, delete something for good, or publish it. Drafting, labelling, reading and writing to your brain keep running as before. Grok Build and Muse Code have no native hooks in this release; `gskills status` and `gskills guard` report `guard: not applied (Level 0, no hooks)`.

The list is [guard.json](../guard.json), and [Guarded tools](guarded-tools.md) shows it as a table. Each name was read from the published code of the MCP server it belongs to, not guessed.

## How it works

Claude Code already has a switch that makes a tool ask every time: an `ask` rule in your settings. gskills writes one rule per tool on its list into your user settings file, `~/.claude/settings.json` (or the one under `CLAUDE_CONFIG_DIR`):

```json
{
  "permissions": {
    "ask": ["mcp__*__send_email", "mcp__*__slack_post_message", "..."]
  }
}
```

`mcp__*__send_email` matches a tool named `send_email` on every MCP server, including servers from a plugin and connectors such as `claude_ai_Gmail`. You don't have to list your servers, and a server you add later is covered without running anything. Claude Code checks ask rules before allow rules, so the rule asks in every permission mode, `bypassPermissions` and `--dangerously-skip-permissions` included. No gskills code runs when a tool is called; the lock is Claude Code's own.

What you see is Claude Code's prompt, for example "Rule mcp__*__send_email from user settings says to ask." Say yes and the email goes out; say no and it doesn't.

The lock was tested on Claude Code 2.1.332. On an older Claude Code, gskills keeps the reminder only and says why; update Claude Code, then run `gskills guard sync`.

## How it works in Codex

Codex has the same switch per tool: `approval_mode = "prompt"` under a server's tool in `~/.codex/config.toml` (or the one under `CODEX_HOME`). Codex has no rule that matches a tool on every server, so gskills writes one entry per guarded tool under each MCP server your `config.toml` defines, just after that server's table:

```toml
[mcp_servers.gmail]
command = "npx"
args = ["gmail-mcp"]

[mcp_servers."gmail".tools."send_email"] # gskills guard
approval_mode = "prompt" # gskills guard: asks first; gskills guard allow codex:gmail/send_email stops it; gskills guard sync after removing the server
```

Every line gskills writes ends in `# gskills guard`, so you can find them. `codex mcp add` and `codex mcp remove` write the servers back without comments; gskills still knows its entries by server and tool, and `gskills guard off` still takes them out. A server you add later isn't covered until the next install, upgrade or `gskills guard sync`. The entry asks even when the server sets `default_tools_approval_mode = "approve"`, and Codex then offers only Allow and Cancel for that call, with no "always allow". No gskills code runs when a tool is called; the lock is Codex's own.

gskills reads the file as text and changes only its own lines, so your comments, order and spacing stay as they were. Before writing, it checks that the file parses to the same settings apart from its entries, then has Codex itself load the new file in a private temporary folder (`codex features list`, for at most 30 seconds, which contacts no MCP server). If Codex refuses the entries for one server, gskills leaves that server as it was, writes the others and names the lines it couldn't write (`GSKILLS_GUARD_CODEX_REFUSED`). That check runs on a copy of the file; the file can still change between the check and the swap, as described under "How gskills edits your settings file".

gskills writes nothing under a server it can't edit safely, and names it as a gap: a server defined inline (`mcp_servers = { ... }`) or with its tools as dotted keys, a table name in single quotes, a table that ends in a multi-line string, and the `gbrain` server that `gbrain setup codex` writes, since GBrain's setup refuses to update that table once anything is added under it. None of the tools on gskills' list come from GBrain.

The lock was tested on Codex 0.172.0; on an older Codex gskills keeps the reminder only and says why. In `codex exec`, with nobody there to answer, a guarded call is refused with "MCP tool call requires approval, but approval policy is never" or "MCP tool call cancelled: interactive approval is unavailable in exec mode", and the run carries on (see [Scheduled runs](#scheduled-runs)).

## What each level does

| Level | The guard |
| --- | --- |
| 0 | Off: no reminder and no lock. |
| 1 | The reminder only. Level 1 neither drafts nor briefs, so it has no "drafts and never sends" promise to keep, and the lock waits for level 2. |
| 2, 3 | The reminder and the lock. |

`gskills level` changes the lock with the level. `gskills guard off` keeps the reminder only at every level, `gskills guard on` adds the lock at level 1 too, and `gskills guard auto` goes back to the table above. gskills remembers your choice through level changes, upgrades and reinstalls.

## When it's turned on

An install or upgrade at level 2 or 3 turns the guard on and prints a "Newly guarded" block naming every tool that now asks. It prints the block again whenever a new version of the list adds a name, and names any tool that stops being guarded. With `--json`, the install's last line is `{"guard": {"table": {"from", "to", "added", "removed"}, "harnesses": {...}}}`, with empty lists when nothing changed.

## See what's guarded

```bash
gskills guard          # the mode, every guarded tool, your exceptions and what the lock can't see
gskills guard --json   # the same as JSON
gskills status         # one guard line per harness
```

Each harness reads one of:

- **asks first**: every tool on the list asks, on any server.
- **partly**: the lock is on, and some tools don't ask: ones you allowed, or ones whose rule was removed from the file without gskills (see "removed, not confirmed" below). Each is named.
- **reminder only**: the agent is told to ask, and nothing stops it. The reason is named: level 1, the guard off, an older Claude Code or Codex, a `config.toml` gskills can't read, settings that load only your organisation's managed rules, a gskills with no list, or a harness gskills doesn't lock yet.
- **off**: level 0.

In Codex, `gskills status` counts the entries and the servers they're on, and it reads "partly" for as long as ChatGPT apps are on, because gskills can't lock those (see below). It also reads "partly" while any guarded tool on a server isn't asking: a server gskills skipped or that refused its entries, a tool you allowed, or an entry that was changed or removed. On an OpenClaw host it reads "reminder only (GBrain plugin guard pending)": the lock there will come from GBrain's own plugin, which can tell who is asking.

`gskills status` says what gskills wrote into the file. It can't see how each session is started, so it never claims more than that.

## Turn one tool back, or the whole guard off

```bash
gskills guard allow send_email   # send_email stops asking, on every server
gskills guard lock my_send_tool  # a tool that isn't on the list asks too
gskills guard reset send_email   # back to the list's default
gskills guard off                # the reminder only; gskills takes out the rules it wrote
gskills guard on                 # the lock at every level above 0
```

Each takes `--dry-run` to show the change without making it, and `--json`. When you allow and lock the same tool, the later command wins and says so. A tool name changes the tool in every harness gskills guards, on every server. Bare tool names fold punctuation such as `.` and spaces to Claude Code's canonical rule spelling (for example, `send.email` resolves to `send_email`); to target an exact Codex MCP tool spelling, use `codex:<server>/<tool>`.

In Codex, `codex:<server>/<tool>` changes one tool on one server, where the server is one your `config.toml` defines:

```bash
gskills guard allow codex:gmail/send_email   # stops asking on the gmail server only
gskills guard lock codex:gmail/my_send       # a tool that isn't on the list asks on that server
gskills guard reset codex:gmail/send_email   # back to the list's default
```

To let one `codex` run through without changing the file, start it with `-c`: `codex -c 'mcp_servers.gmail.tools.send_email.approval_mode="approve"' exec "..."`. Write the names bare, as here; Codex takes quote marks in a `-c` key as part of the name.

On Claude Code one rule covers a tool name on every server, so these commands take a tool name only. `gskills guard allow mcp__gmail__send_email` is refused with the command to use instead. A guarded tool has no way around the prompt for one run: an ask rule wins over `--allowedTools` and over an allow in `--settings`. `gskills guard allow <tool>` is the way to stop one asking.

Claude Code's "Yes, and don't ask again" doesn't stop a guarded tool asking. It writes an allow rule into the project's `.claude/settings.local.json`, and the ask rule still wins. `gskills status` and `gskills guard`, run in that project, name such a rule with the `gskills guard allow` command that does what you meant.

## Your own allow rules

- **An allow rule for one server's tool**, such as `mcp__gmail__send_email` in your user settings, is your choice, and gskills leaves that tool alone. Because one rule can't single out a server, leaving it alone means it doesn't ask on any server. The install says so, and `gskills guard lock send_email` guards it after all. This applies to the run that first guards the tool. An allow you add later doesn't take the lock off, and if you delete the allow, the next sync guards the tool again and names it.
- **An allow rule for a whole server**, such as `mcp__slack__*`, or one with a wildcard, such as `mcp__*__send_email`, is overridden: the guarded tools it covers still ask, and the install, `gskills guard` and `gskills guard sync` name the rule.
- **An ask rule you wrote yourself** for a tool on the list stays yours. gskills doesn't claim it and never removes it.

In Codex:

- **An `approval_mode` you set yourself** for a guarded tool, such as `"approve"`, is your choice, and gskills leaves it alone and names it. `gskills guard lock codex:<server>/<tool>` sets it to `"prompt"`, and `gskills guard reset codex:<server>/<tool>` or `gskills guard off` puts your value back. One you set to `"prompt"` stays yours, and gskills counts the tool as guarded.
- **`default_tools_approval_mode = "approve"` on a server** is overridden: the guarded tools on that server still ask, and the install and `gskills guard` name the server.

## Removed, not confirmed

If a rule gskills wrote disappears from the file without gskills removing it (or, in Codex, an entry's lines change or go), gskills doesn't take that as your consent, and it doesn't quietly write the rule back either. It records the tool as "removed, not confirmed". `gskills status` shows Claude Code as partly guarded with the tool named, every install and sync summary names it, and `gskills doctor` fails on it. `gskills guard allow <tool>` confirms you meant it; `gskills guard reset <tool>` guards it again, or `gskills guard lock <tool>` for a tool you added with `lock`. The message names the right one.

Claude Code rewrites `settings.json` when gskills installs or updates its plugin. gskills copies the ask rules before that and puts its own back afterwards. Claude Code 2.1.332 kept them anyway when we tested it.

## Where the lock doesn't reach

The rule asks wherever Claude Code loads your user settings and a person answers its prompts. It doesn't reach:

- **A session that leaves out your user settings**: `claude --setting-sources project` (tested: the send went out), or an Agent SDK app that doesn't load them.
- **Something that answers the prompt for you**: a PermissionRequest hook, `--permission-prompt-tool`, or an installed mod.
- **Tools not on the list.** `gskills guard lock <tool>` adds one.
- **Tools that send only for some arguments**, such as calendar tools that notify attendees only when told to, or a tool that runs any request you give it. A rule matches a tool by its name, not its arguments, so gskills lists these as "can't lock by argument" and leaves them alone.
- **Shell commands** (`git push`, `curl`, a script that sends). gskills doesn't lock them.

In Codex the entries ask wherever Codex loads your `config.toml` and a person answers. They don't reach:

- **A session that skips approvals**: `codex --dangerously-bypass-approvals-and-sandbox` runs every call without asking.
- **Codex's auto-review**, `--approve-for-me` or `approvals_reviewer = "auto_review"`, which answers for you. Codex 0.180.0 turned it on by itself in `codex exec -s workspace-write` with an OpenAI sign-in, and the send went out. With `-c 'approvals_reviewer="user"'` the call was refused.
- **A `-c` override or a `--profile` at launch** that sets a guarded tool's `approval_mode`. A profile in `config.toml` that does this is named.
- **ChatGPT apps**, such as a Gmail connector signed in with your ChatGPT account. They run with Codex's own approvals; `features.apps = false` in `config.toml` turns them off.
- **Servers from plugins, and servers in a project's `.codex/config.toml`.** gskills names those it finds in plugins and trusted projects, and a project file that sets a guarded tool to `"approve"`.
- **The `gbrain` server `gbrain setup codex` writes**, and the other servers gskills can't edit, named above.
- **Tools that send only for some arguments, tools not on the list, and shell commands**, as in Claude Code.

`gskills guard` lists the first three, since no settings file shows them.

**Removing a server.** Codex refuses to start when `config.toml` has a tool table under a server it no longer defines; it stops with "invalid transport in `mcp_servers.<id>`". After you delete a server's table, run `gskills guard sync`: it takes out gskills' entries for that server. If the file holds such a table gskills didn't write, or one you changed, the sync stops with `GSKILLS_GUARD_ORPHAN` and names the lines to delete.

## Scheduled runs

With nobody there to answer, a guarded call is refused, the run carries on and it still exits 0. gskills makes that visible in two places:

- **The job's answer** begins with a line such as "Not done: send_email was refused, because nobody was there to approve it. To let jobs use it, run: gskills guard allow send_email." gskills asks the agent for that line when the run starts, so the agent writes it, not gskills.
- **Your next session** in Claude Code or Codex says once which tools were refused, how often, when and in which folder, with the same command. gskills reads this from the transcripts of those runs. It can't for a run that keeps none (`claude -p --no-session-persistence`, `codex exec --ephemeral`); the ephemeral Codex run doesn't get the first line either.

`gskills guard allow <tool>` takes gskills' question away, on every server and in your own sessions too. A job that never had permission for the tool is still refused after that: add `--allowedTools mcp__<server>__<tool>` to `claude -p`, or `-c 'mcp_servers.<server>.tools.<tool>.approval_mode="approve"'` to `codex exec`.

A scheduler can check it too. `claude -p` lists the call in `permission_denials` in its result, in every permission mode:

```bash
claude -p "Send the weekly update to reader@example.com" --output-format stream-json --verbose > run.jsonl
node tools/guard/check-run.mjs --tool send_email run.jsonl
echo $?
```

```
blocked, not sent: mcp__gmail__send_email (nobody was there to approve it in this run). Ask a person to approve this one action before anything sends it. Do not resend it from a script, and do not allow the tool for good to get it through.
4
```

Codex refuses a guarded call in `codex exec` the same way, and the run exits 0:

```bash
codex exec --json "Send the weekly update to reader@example.com" > run.jsonl
node tools/guard/check-run.mjs --tool send_email run.jsonl
```

```
blocked, not sent: gmail/send_email (nobody was there to approve it in this run). Ask a person to approve this one action before anything sends it. Do not resend it from a script, and do not allow the tool for good to get it through.
```

[tools/guard/check-run.mjs](../tools/guard/check-run.mjs) is a reference checker to copy into your scheduler. It reads Claude Code's `--output-format stream-json --verbose` or `--output-format json` result, and Codex's `codex exec --json` events. Use `stream-json`: the `json` result lists the calls that were refused but not the ones that ran, so a `json` result with a refusal comes out unknown. It exits:

| Exit | Outcome | What to do |
| --- | --- | --- |
| 0 | completed | Nothing. With `--output-format json` it means "not refused", because that result doesn't list the calls that ran. |
| 4 | blocked, not sent | Ask a person to approve this one action. It says this only when the harness itself recorded the refusal, and it tells a refusal with nobody to ask apart from a person cancelling. |
| 6 | not called | The run never asked for the tool. |
| 8 | unknown | The call failed for any other reason, including a denial or a timeout, or never finished; some calls went through while others were blocked; a `json` result had a refusal; or part of the run isn't readable. It may have reached the service, so check the service itself, such as the sent folder, before any retry. |

It never retries anything, and nothing it prints suggests allowing a tool for good to get a refused action through.

## How gskills edits your settings file

- It changes only the rules in `permissions.ask` that it wrote, one by one, and records each one in `~/.gskills/state.json`. Everything else in the file stays as it is.
- It records what it's about to write before writing it, so a run that stops part way is sorted out from the file at the next run: a rule that's there was written, a rule that isn't was never written.
- It reads the file again just before replacing it. If something changed it in between, it plans again, up to three times, and then stops with `GSKILLS_GUARD_BUSY`, having written nothing.
- It keeps a copy of the file as it was just before each write in `~/.gskills/guard/claude-settings.displaced.json`, readable only by you. gskills can't stop another program editing the file at the same moment, so it writes the new file beside the old one first, then reads the old one into that copy and swaps the new one in. An edit that lands before that last read is kept in the copy; one that lands in the instant between the read and the swap is lost.
- It won't write through a symbolic link, into a file that isn't valid JSON, or when `permissions.ask` isn't a list. It names the file and leaves it alone.
- `gskills uninstall` takes out only the rules gskills wrote.

Codex's `config.toml` gets the same care: gskills records each entry it writes (and anything it's about to write) in `state.json`, plans again up to three times when the file changes under it, keeps a copy of the file as it was in `~/.gskills/guard/codex-config.displaced.toml`, readable only by you, and won't write through a symbolic link or into a file it can't read as TOML (`GSKILLS_GUARD_CONFIG_UNREADABLE`, naming the line and column). Nothing gskills prints shows the file's text. `gskills guard off` and `gskills uninstall` take out only gskills' lines, and put back an `approval_mode` of yours that `gskills guard lock` replaced.

## Troubleshooting

| You see | What it means | Fix |
| --- | --- | --- |
| `GSKILLS_GUARD_BUSY` | `settings.json` kept changing while gskills wrote it. Nothing was written. | Wait a moment, then `gskills guard sync`. |
| `GSKILLS_USAGE` (exit 2): "Another gskills command that changes the install is running" | A background index refresh (triggered by a routing turn) or another install command holds `~/.gskills/install.lock`. | Wait a few seconds and retry `gskills guard sync`. Never delete `install.lock` while its process is still running; gskills clears stale locks automatically once a dead process exits. |
| `GSKILLS_GUARD_PARTIAL` (exit 3) | The level or install you asked for is done; the guard isn't fully written. | Fix what it names, then `gskills guard sync`. |
| "reminder only (Claude Code 2.1.x is older than 2.1.332 ...)" | The lock was tested from 2.1.332. | Update Claude Code, then `gskills guard sync`. |
| "removed, not confirmed" | A rule gskills wrote is gone from the file. | `gskills guard allow <tool>`, or the `reset` or `lock` command the message names. |
| `GSKILLS_DOCTOR_GUARD` | A rule is gone or was never written, or the installed list isn't the one the install wrote. | As above, or run `install.mjs` again from your checkout. |
| A guarded call in `claude -p` "didn't happen" | It was refused, and the run carried on. | Read the first line of the job's answer, or check the run with [check-run.mjs](#scheduled-runs). |
| A guarded call in `codex exec` says "requires approval, but approval policy is never" or "interactive approval is unavailable in exec mode" | It was refused, and the run carried on. | The same: check the run with [check-run.mjs](#scheduled-runs). |
| Codex won't start: "invalid transport in `mcp_servers.<id>`" | `config.toml` has a tool table under a server it no longer defines. | `gskills guard sync` takes out gskills' own entries there; delete any other lines it names (`GSKILLS_GUARD_ORPHAN`). |
| `GSKILLS_GUARD_CODEX_REFUSED` | Codex refused gskills' entries for a server; that server was left as it was. | Add the lines it lists by hand, or `gskills guard allow codex:<server>/<tool>`. |
| `GSKILLS_GUARD_CODEX_UNAVAILABLE` | Codex couldn't check the change (not on PATH, crashed or took over 30 seconds). Nothing was added. | Check that `codex features list` runs, then `gskills guard sync`. |
| `GSKILLS_GUARD_CONFIG_UNREADABLE` | gskills can't read `config.toml`, or Codex doesn't load it even before gskills' change. | Fix the line named, then `gskills guard sync`. |
| "partly" in Codex, naming ChatGPT apps | gskills can't lock ChatGPT apps. | Nothing, or `features.apps = false` in `config.toml` if you don't use them. |

`gskills guard sync --check` shows what a sync would change and writes nothing. Every error code is in [ERRORS.md](../lib/install/ERRORS.md).

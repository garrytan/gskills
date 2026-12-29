# gskills never blocks your tools

gskills puts no lock on your tools. No install, update, level or `gskills guard sync` makes a connected tool ask before it runs, and gskills refuses nothing your agent or your jobs do.

At levels 1 to 3 your agent gets one line of text with every message: "Ask the user before an action that cannot be undone (sending, spending, deleting, publishing), unless they asked for it or set up the job that does it." It stops nothing. At level 0 the line isn't there.

Only your own settings in Claude Code or Codex decide which tools ask, and which tools a job may use when nobody is watching.

## If your tools asked first after an earlier release

Releases up to 1.7.0 locked about 30 kinds of connected tools at levels 2 and 3, such as the ones that send email. Those tools asked before every call, and a job with nobody there was refused. That was a mistake, and the next install or update takes it out:

- In Claude Code it removes the `ask` rules gskills wrote into `~/.claude/settings.json`.
- In Codex it removes the `approval_mode` lines gskills wrote into `~/.codex/config.toml`, and puts back a value of yours that one of them replaced.

It removes only entries gskills recorded when it wrote them. Your own rules, your comments and the order of the file stay as they were, and it tells you in one line what it took out. `gskills guard sync` does the same on its own.

A job may still be refused after that, because Claude Code and Codex refuse a tool nobody allowed when there is nobody to ask. [Scheduled runs](#scheduled-runs) says how to allow it.

## Tools you locked yourself

If you ran `gskills guard on` or `gskills guard lock <tool>` yourself, that was your choice, and gskills keeps it through updates and level changes. To see it, and to end it:

```bash
gskills guard                    # what asks first because of you
gskills guard allow send_email   # this tool stops asking
gskills guard auto               # only the tools you locked by name keep asking
gskills guard off                # nothing asks; gskills takes out every entry it wrote
```

Each takes `--dry-run` to show the change without making it, and `--json`. In Codex, `codex:<server>/<tool>` names one tool on one server. `gskills guard on` uses the list in [Guarded tools](guarded-tools.md), and `gskills guard reset <tool>` forgets your choice for one tool. Tools locked by name ask from level 2; after `gskills guard on` they ask from level 1.

In Claude Code such a lock is one `ask` rule per tool, for example `mcp__*__send_email`, which covers that tool on every server and wins over any allow rule, `--allowedTools` and `bypassPermissions`. In Codex it is an `approval_mode = "prompt"` line under the tool, marked `# gskills guard`, for each server in your `config.toml`. It was tested on Claude Code 2.1.332 and Codex 0.172.0; on older versions gskills writes nothing and says why. No gskills code runs when a tool is called.

`gskills status` shows one line per program: "reminder only" when nothing is locked, "asks first" or "partly" when you locked something. "Partly" names what isn't covered, for example ChatGPT apps in Codex, which gskills can't lock.

If one of your locks disappears from the file without gskills, gskills doesn't write it back. It calls the tool "removed, not confirmed" until you say what you want: `gskills guard allow <tool>` if you meant it, or the command the message names if you didn't.

An allow rule of yours for one server's tool, such as `mcp__gmail__send_email`, or an `approval_mode` you set yourself, is left alone when you turn the whole list on, and gskills names it.

### Where such a lock doesn't reach

The rule asks wherever Claude Code loads your user settings and a person answers its prompts. It doesn't reach:

- **A session that leaves out your user settings**: `claude --setting-sources project` (tested: the send went out), or an Agent SDK app that doesn't load them.
- **Something that answers the prompt for you**: a PermissionRequest hook, `--permission-prompt-tool`, or an installed mod.
- **Tools not on the list**, unless you locked them by name.
- **Tools that send only for some arguments**, such as calendar tools that notify attendees only when told to, or a tool that runs any request you give it. A rule matches a tool by its name, not its arguments, so gskills lists these as "can't lock by argument" and leaves them alone.
- **Shell commands** (`git push`, `curl`, a script that sends). gskills doesn't lock them.

In Codex the entries ask wherever Codex loads your `config.toml` and a person answers. They don't reach:

- **A session that skips approvals**: `codex --dangerously-bypass-approvals-and-sandbox` runs every call without asking.
- **Codex's auto-review**, `--approve-for-me` or `approvals_reviewer = "auto_review"`, which answers for you. Codex 0.180.0 turned it on by itself in `codex exec -s workspace-write` with an OpenAI sign-in, and the send went out. With `-c 'approvals_reviewer="user"'` the call was refused.
- **A `-c` override or a `--profile` at launch** that sets a guarded tool's `approval_mode`. A profile in `config.toml` that does this is named.
- **ChatGPT apps**, such as a Gmail connector signed in with your ChatGPT account. They run with Codex's own approvals; `features.apps = false` in `config.toml` turns them off.
- **Servers from plugins, and servers in a project's `.codex/config.toml`.** gskills names those it finds in plugins and trusted projects, and a project file that sets a guarded tool to `"approve"`.
- **The `gbrain` server `gbrain setup codex` writes**, which belongs to GBrain, and servers written in a shape gskills doesn't edit. `gskills guard` names them.
- **Tools that send only for some arguments, tools not on the list, and shell commands**, as in Claude Code.

`gskills guard` lists the first three, since no settings file shows them.

**Removing a server.** Codex refuses to start when `config.toml` has a tool table under a server it no longer defines; it stops with "invalid transport in `mcp_servers.<id>`". After you delete a server's table, run `gskills guard sync`: it takes out gskills' entries for that server. If the file holds such a table gskills didn't write, or one you changed, the sync stops with `GSKILLS_GUARD_ORPHAN` and names the lines to delete.

## Scheduled runs

When a job runs with nobody watching (`claude -p`, `codex exec`), Claude Code and Codex refuse a connected tool that needs an approval. The run carries on and exits 0, so the job looks like a success. gskills makes that visible in two places:

- **The job's answer** begins with a line such as "Not done: mcp__gmail__send_email was refused, because nobody was there to approve it", with how to let the job use it. gskills asks the agent for that line when the run starts, so the agent writes it, not gskills.
- **Your next session** in Claude Code or Codex says once which tools were refused, how often, when and in which folder, and what to change. gskills reads this from the transcripts of those runs. It can't for a run that keeps none (`claude -p --no-session-persistence`, `codex exec --ephemeral`); the ephemeral Codex run doesn't get the first line either.

To let a job use a tool, allow it in the job's own command:

```bash
claude -p "Send the weekly update to reader@example.com" --allowedTools mcp__gmail__send_email
codex exec -c 'mcp_servers.gmail.tools.send_email.approval_mode="approve"' "Send the weekly update to reader@example.com"
```

Write the names in Codex's `-c` bare, as here; Codex takes quote marks in the key as part of the name. An `ask` rule in your Claude Code settings wins over `--allowedTools`, so take that rule out as well if there is one.

A scheduler can check it too. `claude -p` lists the call in `permission_denials` in its result, in every permission mode:

```bash
claude -p "Send the weekly update to reader@example.com" --output-format stream-json --verbose > run.jsonl
node tools/guard/check-run.mjs --tool send_email run.jsonl
echo $?
```

```
blocked, not sent: mcp__gmail__send_email (nobody was there to approve it in this run). Nothing was sent. If this job may do it, allow the tool in the job's own command, then run it again.
4
```

Codex refuses a call in `codex exec` the same way, and the run exits 0:

```bash
codex exec --json "Send the weekly update to reader@example.com" > run.jsonl
node tools/guard/check-run.mjs --tool send_email run.jsonl
```

```
blocked, not sent: gmail/send_email (nobody was there to approve it in this run). Nothing was sent. If this job may do it, allow the tool in the job's own command, then run it again.
```

[tools/guard/check-run.mjs](../tools/guard/check-run.mjs) is a reference checker to copy into your scheduler. It reads Claude Code's `--output-format stream-json --verbose` or `--output-format json` result, and Codex's `codex exec --json` events. Use `stream-json`: the `json` result lists the calls that were refused but not the ones that ran, so a `json` result with a refusal comes out unknown. It exits:

| Exit | Outcome | What to do |
| --- | --- | --- |
| 0 | completed | Nothing. With `--output-format json` it means "not refused", because that result doesn't list the calls that ran. |
| 4 | blocked, not sent | Allow the tool in the job's own command, or run it with a person there. It says this only when the harness itself recorded the refusal, and it tells a refusal with nobody to ask apart from a person cancelling. |
| 6 | not called | The run never asked for the tool. |
| 8 | unknown | The call failed for any other reason, including a denial or a timeout, or never finished; some calls went through while others were blocked; a `json` result had a refusal; or part of the run isn't readable. It may have reached the service, so check the service itself, such as the sent folder, before any retry. |

It never retries anything.

## How gskills edits your settings file

- It changes only the rules in `permissions.ask` that it wrote, one by one, and records each one in `~/.gskills/state.json`. Taking rules out leaves every other byte as it was. Adding one you asked for writes the file in the two-space form Claude Code itself uses.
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
| `GSKILLS_GUARD_PARTIAL` (exit 3) | The level or install you asked for is done; gskills couldn't take its entries out, or write the ones you asked for. | Fix what it names, then `gskills guard sync`. |
| "reminder only (Claude Code 2.1.x is older than 2.1.332 ...)" | You locked tools, and that was tested from 2.1.332. | Update Claude Code, then `gskills guard sync`. |
| "removed, not confirmed" | A lock you set is gone from the file. | `gskills guard allow <tool>`, or the `reset` or `lock` command the message names. |
| `GSKILLS_DOCTOR_GUARD` | A lock you set is gone or was never written, or the installed list isn't the one the install wrote. | As above, or run `install.mjs` again from your checkout. |
| A tool in `claude -p` "didn't run" | Nobody was there to approve it, and the run carried on. | [Allow it in the job's own command](#scheduled-runs). |
| A tool in `codex exec` says "requires approval, but approval policy is never" or "interactive approval is unavailable in exec mode" | Nobody was there to approve it, and the run carried on. | [Allow it in the job's own command](#scheduled-runs). |
| Codex won't start: "invalid transport in `mcp_servers.<id>`" | `config.toml` has a tool table under a server it no longer defines. | `gskills guard sync` takes out gskills' own entries there; delete any other lines it names (`GSKILLS_GUARD_ORPHAN`). |
| `GSKILLS_GUARD_CODEX_REFUSED` | Codex refused gskills' entries for a server; that server was left as it was. | Add the lines it lists by hand, or `gskills guard allow codex:<server>/<tool>`. |
| `GSKILLS_GUARD_CODEX_UNAVAILABLE` | Codex couldn't check the change (not on PATH, crashed or took over 30 seconds). Nothing was added. | Check that `codex features list` runs, then `gskills guard sync`. |
| `GSKILLS_GUARD_CONFIG_UNREADABLE` | gskills can't read `config.toml`, or Codex doesn't load it even before gskills' change. | Fix the line named, then `gskills guard sync`. |
| "partly" in Codex, naming ChatGPT apps | gskills can't lock ChatGPT apps. | Nothing, or `features.apps = false` in `config.toml` if you don't use them. |

`gskills guard sync --check` shows what a sync would change and writes nothing. Every error code is in [ERRORS.md](../lib/install/ERRORS.md).

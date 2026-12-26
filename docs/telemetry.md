# Usage counts

gskills can count how it's used, so we can see what breaks and which skills help. **It is off unless you turn it on.** An install or an update never turns it on for you.

| Command | What it does |
| --- | --- |
| `gskills telemetry anonymous` | Turns the counts on, without your name or any ID. |
| `gskills telemetry community` | Turns them on with a random ID for this install, so we can tell one install that failed ten times from ten that failed once. You can have what you sent deleted. |
| `gskills telemetry off` | Turns them off and deletes what was waiting to go out. |
| `gskills telemetry show` | Shows the last report as it was sent, and the next one so far. |
| `gskills telemetry forget` | Turns them off, and asks the server to delete everything sent with your random ID. |

## What is sent

At most one report a day, and only these fields:

| Field | Values |
| --- | --- |
| `v` | `1`, the version of this format |
| `tier` | `anonymous` or `community` |
| `id` | the random ID, only with `community` |
| `os`, `arch` | your kind of system, such as `darwin` and `arm64` |
| `day` | the day something happened, in UTC, without the time |
| `version` | your gskills version, or `null` when you installed from a git checkout |
| `event` | `install`, `update`, `doctor` or `skills` |
| `ok` | for an install or update: did it work |
| `from`, `to` | for an update: the version before and after |
| `result` | for `gskills doctor`: its overall result, at most once a day |
| `counts` | for skills: the names of gskills' own skills that were used, and how often |

A whole report looks like this:

```json
{"v":1,"tier":"anonymous","os":"darwin","arch":"arm64","events":[
  {"day":"2026-12-27","version":"1.2.0","event":"install","ok":true},
  {"day":"2026-12-28","version":"1.2.0","event":"skills","counts":{"qr-code":2}}]}
```

Never sent: your prompts, files, folder names, error text, settings, repository names, or the names of skills that aren't gskills' own. gskills builds each report from [fixed lists](../lib/install/telemetry-lists.json) of allowed values, and the server checks it against the same lists again.

Skill use is counted where gskills has a hook that sees it, which today is Claude Code and Hermes Agent. A skill counts when gskills installed it and its name is on the list.

## When

- The first report waits until the day after you turned the counts on, in your own time.
- A report goes out after a `gskills` command or when a session starts, in a process of its own, so nothing waits for it.
- When a report fails, gskills tries again a day later. Counts older than a week are dropped.
- Nothing is counted or sent when `CI` or `DO_NOT_TRACK` is set, or when `~/.gskills` is in a temporary folder.

Your choice is in `~/.gskills/telemetry/choice.json`, and what waits and what was sent last is next to it. `gskills uninstall` deletes all of it but the choice, so that a later install doesn't start counting again after you turned it off. Delete `~/.gskills` yourself to remove that too.

## Where it goes

Reports go to a database that only gskills' maintainers can read. It stores the fields above, the day a report arrived, and no IP address. Like every web request, a report shows your IP address to the company that hosts the server (Supabase). Rows are deleted after 90 days.

The server's code is in [supabase/gskills-telemetry](../supabase/gskills-telemetry/README.md).

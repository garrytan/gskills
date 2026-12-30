# Usage counts

gskills counts how it's used, without your name or any ID, so we can see what breaks and which skills help.

| You | Counts |
| --- | --- |
| install gskills for the first time, outside Europe | on, and the installer tells you. Nothing goes out before the next day. |
| install it for the first time in Europe, or on a computer set to UTC or without a time zone | off, unless you say yes to the installer's question. No answer means no. |
| already had gskills, whatever you update or install again | as they were: off, unless you turned them on yourself |
| turned them off | off, also after an update, a new install, or an uninstall and an install |
| get it with GBrain, as somebody new to both | the same as a first install: on outside Europe, and GBrain shows you the notice. Off if GBrain's own counts are off. |
| get it with GBrain, and had GBrain before | off, and off is saved |
| install it in a container, on a cloud agent's machine, in CI, with `--quiet`, or with `DO_NOT_TRACK` set | off, and nothing asks |

To turn them off: `gskills telemetry off`.

## What the installer says

Outside Europe:

```text
gskills is open source. Garry Tan is constantly gardening it, and this helps him make it better:
gskills counts how it's used, without your name or any ID.
  Sent, at most once a day: whether installs, updates and checks worked, which of
    gskills' own skills were used, your gskills version and your kind of system.
  Never sent: your prompts, files, folder names, error text or your own skills' names.
Nothing has been sent yet. The first counts go out tomorrow at the earliest.
Turn it off: gskills telemetry off      See what is sent: gskills telemetry show
```

In Europe:

```text
gskills is open source. Garry Tan is constantly gardening it, and this helps him make it better:
May gskills count how it's used, without your name or any ID?
  Sent, at most once a day: whether installs, updates and checks worked, which of
    gskills' own skills were used, your gskills version and your kind of system.
  Never sent: your prompts, files, folder names, error text or your own skills' names.
Nothing is sent unless you say yes. You can change it later with gskills telemetry off.
Send these counts? [y/N]
```

When an agent runs the installer, it is told to show you this text. In Europe it is also told to ask you and to turn the counts on only if you say yes.

With `--yes`, as in the command in the README, the installer does not wait for an answer. In Europe the question then ends without "[y/N]", followed by "Usage counts are off. Turn them on: gskills telemetry anonymous".

gskills goes by your computer's time zone. "Europe" covers every `Europe/` zone, so also the UK, Switzerland, Norway and Turkey, and the European places filed elsewhere, such as Iceland, the Canaries, Madeira, the Azores, the Faroes, Cyprus, Ceuta and the French overseas regions. The list is in [one file](../lib/install/telemetry-where.mjs).

## Commands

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

- The first report waits until the day after the counts were turned on, in your own time.
- A report goes out after a `gskills` command or when a session starts, in a process of its own, so nothing waits for it.
- When a report fails, gskills tries again a day later. Counts older than a week are dropped.
- Nothing is counted or sent when `CI` or `DO_NOT_TRACK` is set, or when `~/.gskills` is in a temporary folder.
- Counts that a first install turned on also stop while your computer's time zone is in Europe, or when `~/.gskills` was moved into a container. `gskills telemetry anonymous` turns them on there.

Your choice is in `~/.gskills/telemetry/choice.json`, and what waits and what was sent last is next to it. `gskills uninstall` deletes all of it but the choice, so that a later install doesn't start counting after you turned it off. If there was no choice, it writes down that the counts are off. Delete `~/.gskills` yourself to remove that too; gskills then can't tell that you had it before.

## Where it goes

Reports go to a database that only gskills' maintainers can read. It stores the fields above, the day a report arrived, and no IP address. Like every web request, a report shows your IP address to the company that hosts the server (Supabase). Rows are deleted after 90 days.

The server's code is in [supabase/gskills-telemetry](../supabase/gskills-telemetry/README.md).

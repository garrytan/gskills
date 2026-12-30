---
name: cron-doctor
version: 1.2.0
description: "Finds scheduled jobs that fail, stopped, or say ok while nothing came out: cron, OpenClaw, timers, GitHub Actions. A job list alone misses those."
triggers:
  - "are my scheduled jobs really working"
  - "are my scheduled jobs running"
  - "which cron jobs are broken"
  - "which of my cron jobs say they are fine but nothing comes out"
  - "did my nightly job run"
  - "did any scheduled job fail last night"
  - "do all my automations still work"
  - "which of my scheduled tasks stopped"
  - "is anything that runs on a schedule failing"
  - "cron doctor"
  - "cron health check"
  - "cron report card"
  - "crontab audit"
  - "diagnose broken crontab"
  - "cron DST"
  - "cron flock"
  - "audit crontab for DST flock PATH and logging"
  - "check data freshness"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - GSKILLS_RUN_LOG_DIR
  - OPENCLAW_STATE_DIR
  - CLAUDE_CONFIG_DIR
---

# Cron doctor: do the scheduled jobs really work

A scheduled job fails without telling anyone: it errors every night, it stops
being started, or it reports success while its message never arrived. A script
finds the jobs by itself and judges each one from what its scheduler recorded.
It changes nothing, starts nothing, calls no model, and prints no message
text and no command arguments.

## Your answer has two parts

The person sees only your answer, not what the command printed.

1. **First, the script's whole output, pasted as it is.** Start at the bold
   first sentence and stop after the last line. All five columns, every row,
   every line below the table, every link and every note, word for word. Not in a code block, and with
   nothing of yours before or inside it. A shortened or rebuilt table is a
   wrong answer, also when the question is about one job.
2. **Then your explanation,** short, below what you pasted: what to do first
   and why. No second table.

## Run it

Run the script before anything else. Don't answer from the scheduler's own job
list or tool: it shows `ok` for a job whose message was lost or whose result was
an error.

```bash
D=<this skill's folder>/scripts/doctor.mjs
node $D                                 # every scheduled job found on this computer
node $D --repo OWNER/NAME               # and the scheduled workflows of a GitHub repository; repeat for more
node $D --name backup                   # jobs with this in their name
node $D --broken                        # only what needs attention
node $D --all                           # a long list in full
node $D --no-names                      # numbers instead of names, to show someone else
node $D --json                          # the same for another program
```

`<this skill's folder>` is the full path of the folder you read this file from.
If a tool handed you only this text, it is on its "Skill folder:" line, else
`${GSKILLS_HOME:-$HOME/.gskills}/skills/cron-doctor`. Don't search the disk.

Add `--repo` when the person names a repository, or asks about jobs of the
repository you are in (`gh repo view --json nameWithOwner`). It uses their
`gh` sign-in and only reads.

It needs Node.js 22.13 or newer, and exits 0 also when jobs need attention.

| Where it looks | How it knows the result |
|---|---|
| OpenClaw (`--openclaw-dir`, else `OPENCLAW_STATE_DIR` or `~/.openclaw`) | its run history (7 days) and the state of each job, delivery included |
| crontab of this account, `/etc/crontab`, `/etc/cron.d` | cron keeps no result: only when a job started, if the system's log is readable, and the run log `cron-retrofit` adds |
| systemd timers, the system's and the person's own | the last result and the journal |
| run logs in `GSKILLS_RUN_LOG_DIR` or `--logs` | each run's own finish line |
| GitHub Actions, with `--repo` | the scheduled runs, and the parts inside the newest one |

It says what it didn't check. macOS's launchd, the Windows Task Scheduler and
Claude Code's own scheduled tasks are not read; say so if the person means
those.

## What the states mean

- **stopped**: it should have run and didn't, or its scheduler switched it off.
- **stuck**: a run has been going for more than 6 hours. An old mark of a run
  that broke off doesn't count: the job has run since, or days have passed and no
  run is due.
- **fails** and **failed last time**: two or more failed runs in a row, or one.
- **says ok, but**: the run counts as a success, yet its message didn't arrive,
  its result reads like an error, or a part of a green workflow failed.
- **often fails**: the last run worked, but a quarter or more of the recent ones
  didn't.
- **went silent**: it usually had a result, and its latest runs, at least three
  and over more than a day, ended without an error and without any.
- **runs twice**: another job does the same thing at the same time.
- **nothing comes out**: every run was silent. That can be right: a job that
  only speaks up when something is wrong should be silent.
- **no schedule found**: only its run log is left, and no scheduler here starts
  it. Nobody can say whether a run is missing, so it isn't counted as a live job.
- **not known**: nothing records the result. Never call such a job fine.

With more than 15 jobs, the table has only what needs a look. The jobs that
were always silent, the crontab jobs without a result and those without a
schedule each become one line below it; `--all` lists every one.

"Works" is what the log says, not that the result was good.

This skill only reads. Don't repair, rerun, switch off or edit a job unless the
person asks for that. Never suggest a weaker model as a fix.

## Your own list: files that must be fresh, jobs with limits

The script can't guess how old a file may get. For that, give it a job list,
`jobs.json` (the same file `cron-script-first` uses works):

```json
{"jobs": [
  {"name": "inbox-sweep", "script": "~/agent/jobs/inbox-sweep.mjs"},
  {"name": "calendar-sync", "script": "~/agent/jobs/calendar-sync.mjs", "maxSilentHours": 2,
   "output": "~/notes/calendar", "outputMaxAgeHours": 3},
  {"name": "weekly-review", "enabled": false}
]}
```

and, for freshness, a list of data sources with the limit the user picks for
each, `sources.json`:

```json
{"sources": [
  {"name": "calendar", "path": "~/notes/calendar", "slaHours": 2},
  {"name": "mail digest", "path": "~/notes/mail", "slaHours": 8},
  {"name": "notes folder", "path": "~/notes", "slaHours": 24}
]}
```

A path may start with `~/` for the home folder. Ask the user which
sources matter and how stale is too stale; don't guess limits for them.

```bash
node $D --jobs jobs.json --sources sources.json      # grouped report; exit 1 when anything needs attention
node $D --jobs jobs.json --broken                    # shows failures only (the exit code and --json still cover everything)
node $D --jobs jobs.json --name calendar --json      # one job, machine-readable
```

Logs are read from `GSKILLS_RUN_LOG_DIR` (default
`~/.local/state/gskills/run-logs`) or `--logs`.

With `--jobs` or `--sources` it checks only what is in your lists.
For each enabled job, from its last 20 runs:

- **Broken**: one or more failed runs in a row at the end, or a run that
  started more than 6 hours ago, never wrote its finish line (crashed,
  killed, or out of memory) and has no finished run after it.
- **Silent**: the last run is older than three times the job's usual gap
  between runs, or older than `maxSilentHours` when you set it. The job may
  have been unscheduled, disabled by mistake, or its machine is down. A job
  behind a `cron-script-first` gate only runs when there is work, so set its
  `maxSilentHours` to its longest normal quiet stretch.
- **Ghost**: the last three successful runs reported no summary. It runs and
  says nothing; check it still does something. A job wrapped by
  `run-log.mjs wrap` always reports `<job>: ok`, so this check only sees it
  when it logs its own summary or uses `--summary-from-output`.
- **Stale output**: the newest file in `output` is older than
  `outputMaxAgeHours`. This is checked even for a job with no run log.
- **No log**: a job with a script but no run log. Fix it with
  `cron-retrofit`. A job with no script (a prompt only) shows as unknown:
  check it from the scheduler's own run history instead.

For each data source: **OK** within its limit, **STALE** past it, **ERROR**
when nothing exists at the path. Directories are searched two levels deep,
ignoring hidden files.

## Weak spots in a crontab

When the person asks for an audit of the crontab itself, or supplies one, read
its entries (`crontab -l`, never edit it) and flag:

- **DST / timezone traps**: fixed-time schedules in local DST transition hours
  (North American zones skip `02:00–02:59` on spring-forward and repeat
  `01:00–01:59` on fall-back; UK (`Europe/London`) skips `01:00–01:59` on
  spring-forward and repeats `01:00–01:59` on fall-back; Central European
  zones skip and repeat `02:00–02:59`; other zones use different local
  windows). Behavior is daemon-dependent: Vixie/Debian cron and cronie run
  skipped fixed-time jobs soon after spring-forward and avoid re-running the
  repeated fall-back hour, whereas other schedulers can skip or double-fire.
  `CRON_TZ=UTC` is honored by cronie, whereas Debian/Ubuntu Vixie
  cron (`cron` 3.0pl1), macOS BSD cron, and BusyBox cron silently ignore
  `CRON_TZ=`—on those daemons, run the host/daemon in UTC (`TZ=UTC`) or move
  jobs outside local transition windows;
- **Missing overlap locking (`flock`)**: frequent or long-running jobs without
  `flock -n` (or an equivalent lockfile) that can pile up concurrent runs;
- **Minimal `PATH` and environment**: bare commands (`node`, `bun`, `python3`,
  `psql`, `uv`) without an explicit `PATH=` header or absolute binary paths;
- **Log redirection and syntax hazards**: missing `>> /path/to/log 2>&1` or
  `>/dev/null 2>&1` discarding errors, unescaped `%` characters in commands
  (cron turns bare `%` into a newline unless escaped as `\%`), and unchecked
  exit status;
- a job whose model was retired or renamed by its provider (compare with the
  provider's current model list, or [config/models.json](../../config/models.json));
- a user-facing job whose delivery is switched off.

GBrain users: GBrain's `cron-scheduler` keeps a report per run under
`reports/<job>/`; a job with no recent report there is silent too.

## Next steps for your own list

| Finding | Next step |
|---|---|
| Broken | read the failed run's log file; fix the cause, not the schedule |
| Silent | check the job is still registered and enabled, and its machine is up |
| Ghost | check whether the job still finds work; gate it (`cron-script-first`) or retire it |
| Stale output or STALE source | find the job that feeds it and check that job |
| No log | `cron-retrofit` |

If the person wants the check scheduled, register
it through `cronify` and GBrain's `cron-scheduler`, as a plain script job:
it needs no model. Without GBrain, a crontab line or system timer works.

With `--jobs`, the report repeats run summaries and paths from the logs; keep it
with the person, and don't post it to a wider channel without reading it first.

Not for planning new schedules (`cronify`), adding a check before a model starts
(`cron-script-first`), giving a script a run log (`cron-retrofit`), or what the
jobs cost (`cost-audit`).

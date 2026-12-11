---
name: cron-doctor
version: 1.0.0
description: "Read-only health audit of scheduled jobs, crontabs, and data freshness: runs doctor.mjs on run logs and output freshness for failure streaks or silent jobs, and reviews crontab entries for DST traps, missing flock locking, PATH gaps, and silent log redirection without changing anything."
triggers:
  - "cron doctor"
  - "crontab audit"
  - "diagnose broken crontab"
  - "cron DST"
  - "cron flock"
  - "audit crontab for DST flock PATH and logging"
  - "which cron jobs are broken"
  - "cron health check"
  - "are my scheduled jobs running"
  - "check data freshness"
  - "cron report card"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - GSKILLS_RUN_LOG_DIR
---

# Cron doctor: are the jobs running, and is the data fresh

A scheduled job fails in quiet ways: it errors every run, it stops being
scheduled, it crashes before it can say so, or it "succeeds" while doing
nothing. And the user usually notices only when something downstream is old:
yesterday's calendar, a feed that stopped a week ago. This check answers both
questions, from evidence, and changes nothing.

It reads the run logs that `cron-retrofit` adds to job scripts, and the
files your jobs produce. It needs no model and makes no network calls.

## What you give it

A job list, `jobs.json` (the same file `cron-script-first` uses works):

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

## Run it

```bash
D=skills/cron-doctor/scripts/doctor.mjs
node $D --jobs jobs.json --sources sources.json      # grouped report; exit 1 when anything needs attention
node $D --jobs jobs.json --broken                    # shows failures only (the exit code and --json still cover everything)
node $D --jobs jobs.json --name calendar --json      # one job, machine-readable
```

Logs are read from `GSKILLS_RUN_LOG_DIR` (default
`~/.local/state/gskills/run-logs`) or `--logs`.

## What it checks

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

## Reading the scheduler too

`doctor.mjs` only reads `jobs.json`, `sources.json`, and JSONL run logs; it
does not parse crontabs. The logs say what the job did; the scheduler says what
it was asked to do. When the user supplies a crontab or `crontab -l` is
reachable, inspect the entries read-only (never edit the crontab) and flag:

- **DST / timezone traps**: fixed-time schedules in local DST transition hours
  (North American zones skip `02:00–02:59` on spring-forward and repeat
  `01:00–01:59` on fall-back; UK (`Europe/London`) skips `01:00–01:59` on
  spring-forward and repeats `01:00–01:59` on fall-back; Central European
  zones skip and repeat `02:00–02:59`; other zones use different local
  windows). Behavior is daemon-dependent: Vixie/Debian cron and cronie run
  skipped fixed-time jobs soon after spring-forward and avoid re-running the
  repeated fall-back hour, whereas other schedulers can skip or double-fire.
  `CRON_TZ=UTC` is honored by cronie (and fcron), whereas Debian/Ubuntu Vixie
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
- a user-facing job whose delivery is switched off;
- a job the scheduler shows as erroring that has no run log yet.

GBrain users: GBrain's `cron-scheduler` keeps a report per run under
`reports/<job>/`; a job with no recent report there is silent too.

## Report

Group the result: broken first, then no log, then needs attention, then
healthy. Every line names the job and what to look at. For each problem say
the next step:

| Finding | Next step |
|---|---|
| Broken | read the failed run's log file; fix the cause, not the schedule |
| Silent | check the job is still registered and enabled, and its machine is up |
| Ghost | check whether the job still finds work; gate it (`cron-script-first`) or retire it |
| Stale output or STALE source | find the job that feeds it and check that job |
| No log | `cron-retrofit` |

This skill only reads. It never edits, disables or reruns a job; propose the
fix and let the user decide. If the user wants the check scheduled, register
it through `cronify` and GBrain's `cron-scheduler`, as a plain script job:
it needs no model. Without GBrain, a crontab line or system timer works.

The report repeats run summaries and paths from your logs; keep it with the
user, and don't post it to a wider channel without reading it first.
## Hardening notes

- **Scope & anti-triggers:** Standalone read-only diagnostic (Node.js 20.11+). Use for auditing failed, stale, or silent scheduled jobs; not for planning/deduplicating schedules (`cronify`), adding precheck gates (`cron-script-first`), or retrofitting run-log wrappers (`cron-retrofit`).
- **Large-log safety:** `node <this skill's folder>/scripts/doctor.mjs` uses stack-safe `.reduce()` aggregation (avoiding argument-spread stack overflows on large run-log histories), handles malformed JSONL lines without crashing, and never mutates live crontabs or job state.
- **Actionable reporting:** Lead with broken/stale jobs, exact last-success timestamps, and concrete repair commands rather than raw log dumps.

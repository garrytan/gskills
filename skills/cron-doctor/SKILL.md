---
name: cron-doctor
version: 1.0.0
description: |
  A read-only health check of your scheduled jobs and the data they keep
  fresh. From each job's run log it finds failure streaks, runs that never
  finished, jobs that went silent, jobs that run but report nothing, stale
  outputs and jobs with no logging; for each data source you name it checks
  the newest file against the freshness limit you set. Prints a grouped
  report and changes nothing. Not for schedule deduplication or placement
  (cronify), cutting idle model token waste (cron-script-first), or fixing
  output quality complaints (cron-feedback-loop).
triggers:
  - "cron doctor"
  - "which cron jobs are broken"
  - "cron health check"
  - "are my scheduled jobs running"
  - "are my cron outputs fresh"
  - "check scheduled job data freshness"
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

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires Node.js 20.11+ for `doctor.mjs` (no model or network calls).

A scheduled job fails in quiet ways: it errors every run, stops being
scheduled, crashes before finishing, or succeeds while doing nothing. This
read-only check inspects `cron-retrofit` run logs and job output files to
verify both job health and data freshness.

## What you give it

A shared job list `jobs.json` (`{"jobs": [...]}` or a bare JSON array, shared
with `cron-script-first`). Every job's `name` MUST be its lower-case
`cron-retrofit` run-log key (`[a-z0-9._-]`, e.g. `inbox-sweep`, not `Inbox
Sweep`). Include `script` (or `"hasScript": true`) for every script-backed job
so unlogged scripts flag as **NO LOG** instead of prompt-only **UNKNOWN**
(include `schedule` and optional `schedulerName` if sharing the file with
`cron-script-first`):

```json
{"jobs": [
  {"name": "inbox-sweep", "script": "~/agent/jobs/inbox-sweep.mjs", "schedule": "*/15 * * * *"},
  {"name": "calendar-sync", "script": "~/agent/jobs/calendar-sync.mjs", "maxSilentHours": 2,
   "output": "~/notes/calendar", "outputMaxAgeHours": 3},
  {"name": "weekly-review", "enabled": false}
]}
```

And for freshness, `sources.json` (each entry requires `name`, `path`, and a
finite non-negative numeric `slaHours` chosen by the user—never guess limits):

```json
{"sources": [
  {"name": "calendar", "path": "~/notes/calendar", "slaHours": 2},
  {"name": "mail digest", "path": "~/notes/mail", "slaHours": 8},
  {"name": "notes folder", "path": "~/notes", "slaHours": 24}
]}
```

Paths may start with `~/` (expanded for `--logs`, `GSKILLS_RUN_LOG_DIR`,
`output`, and source `path`).

## Run it

Resolve the script from this skill's installed directory (never assume a
repository root CWD; use absolute paths if scheduling in crontab):

```bash
D="<this-skill-dir>/scripts/doctor.mjs"
node "$D" --jobs jobs.json --sources sources.json      # grouped report
node "$D" --jobs jobs.json --broken                    # failures only (exit code & --json still cover all)
node "$D" --jobs jobs.json --name calendar --json      # jobs & sources whose name contains "calendar"
```

Logs are read from `GSKILLS_RUN_LOG_DIR` (default
`~/.local/state/gskills/run-logs`) or `--logs`. Exit codes: `0` all checked
items healthy, disabled, or `UNKNOWN` (prompt-only with no log); `1` one or
more findings (`BROKEN`, `NO LOG`, `CHECK`, `STALE`, `ERROR`); `2` usage
error, invalid job key, unmatched `--name` filter, or malformed `jobs.json` /
`sources.json` (never misread exit 2 as a health finding).

## What it checks

For each enabled job (cadence and streaks from its **last 20 runs**; unfinished
crashes checked across all runs after the last finished run):

- **Failure streak (BROKEN):** consecutive recent finished runs with `ok: false`.
- **Unfinished / repeated crash (BROKEN):** any unfinished `start` older than
  6 hours after the last finished run, OR `>= 2` consecutive trailing starts
  older than 5 minutes that never called `finish()` (avoids false positives on
  brief concurrent starts while catching fast-cadence OOM/SIGKILL loops).
- **Silent (CHECK):** time since the latest finished run exceeds `maxSilentHours`
  (when set) or `max(3 × median gap, 1.5 × largest recent gap)` across the last
  20 runs. Automatic cadence needs at least 3 runs; jobs with 1–2 runs older
  than 24h without `maxSilentHours` flag **CHECK** so a newly retrofitted job
  that dies cannot look healthy. Set `maxSilentHours` explicitly for gated
  (`cron-script-first`), business-hours, and weekday-only jobs.
- **Ghost (CHECK):** last 3 successful runs had an empty summary. Note: jobs
  wrapped by `run-log.mjs wrap` always emit `<job>: ok` when stdout is empty,
  so ghost detection covers jobs that call `log.summary(...)` directly (not
  plain wrapped shell commands).
- **Stale output (CHECK):** newest file in `output` is older than
  `outputMaxAgeHours` (checked even with no run log).
- **No log (NO LOG):** job with `script` or `hasScript: true` and no run log
  (fix with `cron-retrofit`). Prompt-only jobs without `script` show as
  **UNKNOWN** unless their output is stale.

For each data source: **OK** within `slaHours`, **STALE** past it, **ERROR**
when nothing exists at the path (directories scanned 2 levels deep, ignoring
dotfiles); an invalid config entry is a usage error (exit `2`). Passing
`--broken` shows every actionable non-healthy finding (BROKEN, NO LOG, CHECK,
STALE, ERROR), matching exit code `1`.

## Reading the scheduler too

When the host scheduler is reachable (`crontab -l`, `systemctl --user list-timers --all`,
`launchctl list`, or your harness's schedule status command), also check for:

- a job whose model was retired or renamed by its provider (compare with the
  provider's current model list, or `config/models.json` inside a gskills checkout);
- a user-facing job whose delivery is switched off;
- a job the scheduler shows erroring that has no run log yet.

If GBrain is installed, inspect its per-run reports under `<brain-dir>/reports/<job>/`
(or via your harness's job-history viewer if available) to confirm whether model turns errored.

## Report

Group findings: broken first, then no log, then needs attention, then healthy.
Name the next step for each finding:

| Finding | Next step |
|---|---|
| Broken | read the failed run's log file; fix the cause, not the schedule |
| Silent | verify the job is registered, enabled, and its host is up |
| Ghost | check whether the job still finds work; gate it (`cron-script-first`) or retire it |
| Stale output / STALE source | inspect the job that feeds that path |
| No log | add structured logging with `cron-retrofit` |

This skill is strictly read-only: propose fixes and wait for user approval.
To schedule `doctor.mjs` itself as a plain script job, use `crontab`/system
timer with absolute paths (or `cronify` if linked GBrain is installed). Keep
reports private until reviewed—summaries and paths come from local logs.

---
name: cronify
version: 1.0.0
description: |
  Plan and tidy the jobs that run on their own on a timer (cron jobs,
  scheduled agent tasks, timed scripts, automatic reminders and checks).
  Before something goes on autopilot, decide whether it should be automatic
  at all, which machine or scheduler should run it and how often, after
  checking nothing existing already does it. Audit everything that fires on
  its own for duplicates (two jobs doing one thing, a reminder firing twice),
  abandoned jobs, gaps and intervals that no longer fit; recommend keep,
  retire or reschedule. Registration and quiet hours go to GBrain's
  cron-scheduler.
triggers:
  - "cronify"
  - "should this be a cron job"
  - "put this on autopilot"
  - "add a recurring job"
  - "audit my cron jobs"
  - "what's set to run on its own"
  - "how often should this job run"
  - "why is this running twice"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
---

# Cronify: should this job exist, where, and how often

Scheduled jobs pile up. Each one made sense the day it was added; a year
later two jobs read the same inbox, one runs a script that was deleted, and a
model turn costs real money every five minutes to find nothing. This skill is
the planning layer in front of the scheduler. It has three modes: **add**,
**audit** and **recommend**.

The mechanics belong to GBrain's `cron-scheduler` skill: one job per
five-minute slot, quiet hours in the user's time zone, thin job prompts that
point at a skill, and a report per run. When GBrain is installed, hand every
registration to it. Without it, apply the same rules yourself: pick a minute
offset no other job uses, keep alerts out of the user's quiet hours, and write
the job's prompt as one line that names the skill to run.

## Where scheduled work can live

List every place before you add or audit anything. Most setups use two or
three of these:

| Where | What runs there | How to read it |
|---|---|---|
| The agent harness's scheduler | Model turns: the job needs reading, judging or writing | the harness's job list |
| The system crontab, a systemd timer or launchd | Plain scripts, no model | `crontab -l`, `systemctl list-timers`, `launchctl list` |
| GBrain's job queue (`minion-orchestrator`) | Long or parallel script work, submitted by a scheduled job | `gbrain jobs list` |
| Startup and restore scripts | Crontab lines that must come back after a machine restart | the script that rebuilds the crontab |
| A heartbeat or periodic checklist the agent reads | "Check X every so often" notes | the file the agent reads on each beat |

GBrain's own background cycle (sync, embed, lint) also runs on a timer; know it
exists and don't add jobs to it.

### Placing a new job

```
Does the job need a model to read, judge or write?
├─ yes → the harness scheduler (a model turn)
│        └─ does it also run long scripts? → the turn submits them to GBrain's job queue
└─ no  → is it a script that finishes in about a minute?
         ├─ yes → system crontab or timer (no model cost)
         └─ no, or it needs parallel workers → GBrain's job queue, submitted by a crontab line
                                                (without GBrain: a crontab line or timer that runs the
                                                 script with its own progress file, one copy at a time)
```

The job queue has no clock of its own: something scheduled submits to it. A
crontab line on a machine that is rebuilt on restart must also go in the
restore script, or it silently disappears. Never put one job in two places.

## Mode 1: add

Run this pre-flight before registering anything, and show the result. The
pre-flight changes nothing: register, test and enable only after the user
says yes to the job as proposed, and only with sources and destinations they
already use.

1. **Does it already exist?** For every job in every place above, compare
   - the source it reads (same API, same inbox, same folder),
   - the place it writes (same notes folder, same channel, same file),
   - the work itself (could an existing job do this as one more step?).

   Full overlap: extend the existing job instead. Partial overlap: add a step
   to the existing job, or say why both should stay.
2. **Does it fit the landscape?** Put every job in one category:
   ingestion, health and monitoring, maintenance, alerting, enrichment. Two
   jobs in one category on one source are a duplicate. A category with no
   job is a gap worth naming. A one-time job whose time has passed is clutter.
3. **How often?** Weigh these signals:

   | Signal | Run more often when | Run less often when |
   |---|---|---|
   | How fast the source changes | it changes faster than you check | it changes slower than you check |
   | Cost per run | a local script, no paid calls | model turns or a paid API |
   | Cost of stale data | the user acts on it within the hour | a day late changes nothing |
   | Work per run | small batches each time | one big batch gives the same result |
   | Damage from a bad run | idempotent and safe to retry | side effects that can double |
   | Contention | runs alone | competes with other jobs for CPU or API quota |

   Typical bands: every 1 to 2 minutes for local health checks; 5 to 15
   minutes for light syncs and token refreshes; 30 to 60 minutes for mail or
   feed sweeps with model triage; every 2 to 4 hours for heavier ingestion;
   daily for enrichment and lint; weekly for deep audits.

   The deciding question is **what does missing one cycle cost?** If the user
   would walk into a meeting unprepared, run it more often. If a page is two
   hours stale and nobody notices, run it less often. If nobody would ever
   notice, the job may already run too often.
4. **Register** through GBrain's `cron-scheduler` (or its rules, as above):
   a free five-minute slot, quiet hours for anything that alerts, a one-line
   prompt naming the skill.
5. **Run it once by hand** with delivery and other side effects off (its
   dry-run mode, or output to a scratch folder), read the output, then enable
   the schedule.

If a model turn would mostly find nothing, put a cheap check in front of it
first: see `cron-script-first`.

Report the pre-flight like this:

```markdown
## Pre-flight: inbox-sweep
- Already exists? Partial overlap with mail-digest (same inbox). Recommend: add a step to mail-digest.
- Category: ingestion. Gap filled: no. Duplicate introduced: partial.
- Frequency: proposed every 15 min; inbox gets ~20 mails/day; model triage per run (moderate cost);
  stale cost low. Recommended: every 60 min, 08:00 to 20:00.
- Where: harness scheduler, slot :35, quiet hours on.
```

## Mode 2: audit

Run on request, or weekly if the user wants it scheduled.

1. List every job from every place above in one table:

   | # | Name | Schedule | Where | Category | Last success | Cost per run | Health |
   |---|---|---|---|---|---|---|---|

2. Check each job for:
   - a one-time job whose time has passed;
   - two jobs on one source at similar frequency;
   - a job with no name, or a long prompt pasted into the schedule instead of
     a pointer to a skill (see `cron-script-first` for thinning prompts);
   - a script or skill the job runs that no longer exists;
   - a frequency far from how often new data arrives (hourly polling of a
     source that changes daily);
   - heavy jobs in the same slot;
   - an alerting job that ignores quiet hours;
   - a known source with no job at all;
   - a crontab line missing from the restore script.
3. Score each job: **green** (named, points at a skill, right frequency, no
   overlap, tested), **yellow** (unnamed, slight overlap, frequency doubtful),
   **red** (stale, dead, heavy overlap, alerts in quiet hours). The landscape
   score is the share of green jobs; aim for 80% or more.
4. Write the table and the fixes, most damaging first. Change nothing until
   the user agrees to the fixes; then register changes through
   `cron-scheduler`.

For whether jobs are actually succeeding, and whether the data they feed is
fresh, use `cron-doctor`.

## Mode 3: recommend

For one job:

1. Read its recent runs (run logs, the harness's run history, or the job's
   own output) and count the runs that found new data.
2. **Hit rate** = runs with new data ÷ all runs. Below 10%: it probably runs
   too often. Above 80%: data may be piling up between runs; consider running
   more often.
3. Check whether the user acts on the output quickly, and what one run costs.
4. Recommend a frequency with the numbers behind it. Change the schedule only
   after the user agrees.

## Mistakes to avoid

- Adding a job without checking every place jobs live.
- A model turn every few minutes for work a script could check.
- Leaving one-time jobs behind after they ran.
- Several jobs writing the same file or notes folder without knowing about
  each other.
- Never auditing: duplicates and dead jobs accumulate quietly.
## Hardening notes

- **Standalone & optional GBrain mode:** Works standalone (`brain_mode: optional`) across local OS schedulers (`crontab -l`, `systemctl --user list-timers --all`, `launchctl list`, and harness cron configs); when a GBrain installation is linked, also inspects `gbrain jobs list` run history and routes model-turn registrations to GBrain's `cron-scheduler`.
- **Scope & anti-triggers:** Planning and schedule-landscape audit only—not diagnosing failed/stale runs (`cron-doctor`), adding precheck gates (`cron-script-first`), or building a brand-new workflow skill (`automate-workflow`).
- **Overlap & quiet-hour discipline:** Treat two jobs on the same source as a review candidate (compare trigger, work, destination, and side effects before merging); ask once for local quiet hours if unconfigured, and require explicit confirmation before adding, retiring, or rescheduling live jobs.

## Remote GBrain (`connect` mode)

- **Remote-ready steps:** Schedule audits and drafting job specs work in standalone or remote mode using local OS schedulers and read-only remote lookups (`search`, `get_page`, `list_pages`).
- **Host-only boundary:** Registering or mutating host-side `gbrain jobs` schedules and daemon cron entries requires a local GBrain host engine; when a thin client returns `requires_local_engine`, hand the printed host-admin command to the host admin instead of probing `~/.gbrain`.
- **Read-only discipline:** Never assume local `~/.gbrain` state exists on a hosted container, and ask for explicit confirmation before modifying any live local scheduler.

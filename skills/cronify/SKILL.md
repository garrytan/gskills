---
name: cronify
version: 1.0.0
description: |
  Plan and tidy the jobs that run on their own on a timer (cron jobs,
  scheduled agent tasks, timed scripts, automatic reminders and checks).
  Decides whether work should be scheduled, where it belongs, and how often,
  audits all schedulers for duplicates, abandoned jobs, and quiet-hour
  conflicts, and routes registration to GBrain's cron-scheduler (model turns)
  or the host OS scheduler (deterministic scripts). Requires a linked GBrain
  installation. Not for checking failed or stale runs
  (cron-doctor), adding precheck gates to cut idle token spend
  (cron-script-first), or building a brand-new workflow skill
  (automate-workflow).
triggers:
  - "cronify"
  - "should this be a cron job"
  - "find duplicate cron jobs"
  - "audit my cron schedule"
  - "what's set to run on its own"
  - "how often should this job run"
  - "why is this job running twice"
  - "schedule a recurring job"
  - "put this script on a schedule"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
---

# Cronify: should this job exist, where, and how often

**Prerequisites:** (1) A linked GBrain installation (`brain_mode: required`)
for `gbrain jobs list` run history and GBrain's `cron-scheduler` conventions;
(2) optionally the `scheduled-jobs` skill set (`gskills add scheduled-jobs`)
for companion health/gate tools. Also inspects local OS schedulers (`crontab`,
`systemd`, `launchd`) so duplicates across schedulers are caught.

This skill is the planning and landscape-audit layer in front of the scheduler,
with three modes: **add**, **audit**, and **recommend**. If quiet hours are not
already configured in the user's preferences, ask once (e.g. 22:00–07:00 local)
before scoring quiet-hour violations.

## Where scheduled work can live

Inventory every scheduler on the machine for **schedule definitions** before
adding or auditing (GBrain records run history via `gbrain jobs list`, while
the host scheduler owns the firing schedule):

| Where | What runs there | How to read schedule definitions |
|---|---|---|
| User/system crontab | Shell/Node/Python scripts & wrapped jobs | `crontab -l` (and `/etc/cron.*` if applicable) |
| `systemd` user timers (Linux) | Persistent local timers | `systemctl --user list-timers --all` and unit files in `~/.config/systemd/user/` |
| `launchd` (macOS) | User/system LaunchAgents | `launchctl list` and `plutil -p ~/Library/LaunchAgents/*.plist` (check `StartCalendarInterval`) |
| Harness scheduled tasks | Harness-native recurring agent turns | host harness schedule list / cron config (e.g. OpenClaw `openclaw cron list`, Claude/Codex automation config) |

## Mode 1: add a new job

1. **Should it be scheduled?** Only if the work repeats on a cadence or checks
   a changing source. If it needs a full multi-step skill design first, hand
   off to `automate-workflow`.
2. **Check for overlap across every scheduler above.** Two jobs on the same
   source and category are a **review candidate**, not automatically a
   duplicate: compare their trigger condition, actual work performed,
   destination, and side effects. Consolidate only when they overlap in work
   or destination; allow distinct alerts on the same queue when they serve
   different conditions or recipients.
3. **Pick the right runtime:** deterministic script (OS timer/crontab) when no
   judgment is needed; model turn via `cron-scheduler` conventions only when
   judgment is needed (pair with `cron-script-first` if mostly idle).
4. **Pick cadence & slot:** match how often new data actually arrives, keep
   alerts out of quiet hours, and pick an unused 5-minute slot.
5. **Isolated dry-run BEFORE any registration:** Test the command or prompt
   without registering anything in any scheduler, using a true dry-run that
   suppresses all outbound writes, acknowledgements, and cursor advances—or
   copied inputs with disposable state and disabled external actions.
6. **Confirm BEFORE registering (even disabled):** Present the job plan
   (runtime, schedule, slot, cost class: local script vs. paid API vs. model
   turn, overlap check, dry-run result) and **wait for the user's explicit yes**
   before mutating any scheduler. Once approved:
   - **Model-turn jobs:** hand registration to GBrain's `cron-scheduler`.
   - **Deterministic local scripts:** back up first, then register in the host
     scheduler (e.g. `(umask 077; mkdir -p ~/.local/state/gskills && crontab -l > ~/.local/state/gskills/crontab-backup-$(date -u +%Y-%m-%d).txt)`
     before appending the `crontab` entry, or write a `~/.config/systemd/user/<job>.{service,timer}`
     unit left disabled until enabled).

## Mode 2: audit the landscape

1. Inventory every scheduler above into one table:
   `| Name | Scheduler | Schedule | Runtime/Cost class | Source & Destination | Overlap/Slot Notes | Score |`
   Also write the inventory as `jobs.json` (`{"jobs":[{"name":"<lower-case-key>","script":"...","schedule":"...","enabled":true}]}`
   in `cron-doctor`'s format) so you can run health checks directly:
   `node "<cron-doctor-dir>/scripts/doctor.mjs" --jobs /path/to/jobs.json --json`.
2. Check each job for:
   - expired one-time jobs still registered;
   - overlapping work/destinations across schedulers or crowded 5-minute slots;
   - unnamed jobs or scripts/skills that no longer exist on disk;
   - polling cadence far faster than source updates;
   - alerts firing during the user's quiet hours;
   - known critical sources with no scheduled job;
   - bloated prompts (hand off prompt thinning to `cron-script-first`).
3. Score each job on observable properties: **green** (named, target exists,
   clean slot, right cadence, no unintended overlap, quiet-hours compliant),
   **yellow** (minor naming, slot, or cadence doubt), **red** (dead target,
   expired one-time job, unintended duplicate, or quiet-hours violation).
   Aim for >= 80% green.
4. Present the table and prioritized recommendations. **Change nothing until
   the user agrees.** Before applying any removal or edit, save an owner-only dated backup
   of the prior schedule (`(umask 077; mkdir -p ~/.local/state/gskills && crontab -l > ~/.local/state/gskills/crontab-backup-$(date -u +%Y-%m-%d).txt)`,
   and copy affected timer/harness entries) and include the backup path in the
   confirmation.

## Mode 3: recommend cadence for one job

1. Gather recent run data from `cron-script-first` `gate.mjs --stats` /
   `gates-state.json`, GBrain run history (`gbrain jobs list`), or
   `cron-retrofit` run logs (if structured work counts are absent, report
   `unknown — add cron-retrofit or cron-script-first`).
2. **Confirmed hit rate** = `confirmedWork / (evals - failOpen)` (equivalently
   `(fired - failOpen) / (evals - failOpen)`), excluding inconclusive
   `failOpen` observations from both numerator and denominator. If
   `failOpenShare > 20%` or reliable sample `< 20`, report `unknown — fix
   flaky gate or gather >= 20 reliable runs first`:
   - **< 10% hit rate:** If late results cost little, **lower the frequency**
     here. If fast reaction matters and a cheap read-only check exists, keep
     the frequency and add a precheck gate via `cron-script-first` instead.
   - **> 80% hit rate:** Work may be backing up; consider running more often.
3. Factor in cost class (local script vs. paid API vs. model turn) and user
   response urgency. Propose the new schedule with the numbers and wait for
   the user's yes before changing anything.

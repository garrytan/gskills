---
name: cron-script-first
version: 1.0.0
description: |
  Make timed or scheduled AI jobs cheaper. When a recurring job wakes the
  model or bot just to find an empty inbox, folder or queue, put a cheap
  script check in front (a precheck: is there a new file, a changed count, an
  unreviewed entry?) so the model only runs when there is work. When a job's
  prompt is full of fixed rules (file names, dates, folders, exceptions),
  move those rules into ordinary code and hand the model only the cases that
  need judgment. Measure idle runs first; verify quiet and busy cases. Not for
  diagnosing broken/silent jobs (cron-doctor), deduplicating schedules
  (cronify), or fixing output quality complaints (cron-feedback-loop).
triggers:
  - "cron waste"
  - "make this cron job cheaper"
  - "this job runs the model for nothing"
  - "check before waking the model"
  - "gate a cron job"
  - "move the rules out of the prompt into code"
  - "cron prompts are too long"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env:
  - GSKILLS_CRON_GATES
---

# Script first: the model runs only when there is work

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires Node.js 20.11+ for `audit.mjs` and `gate.mjs`.

A scheduled model turn that reads "0 new" and stays silent still pays for the
whole turn. Put a cheap, deterministic precheck script in front so the model
runs only when there is work, and move fixed `if`-rules out of bloated prompts
into tested code.

**Rules go in scripts. Judgment stays in prompts.**

**Gate vs. lower frequency (`cronify`):** If late results cost nothing, lower
the run frequency instead (use `cronify` if linked GBrain is installed, or edit
your scheduler directly). Keep the fast cadence behind a precheck gate here
when low latency matters AND a cheap read-only check exists.

## 1. Which jobs to gate

Gate an enabled model job when all three hold:

- **High frequency:** 6 or more scheduled runs/day.
- **Mostly idle:** >= 80% of classified runs over >= 20 runs are quiet (not
  delivered and <= 1,000 output tokens).
- **Cheap read-only check exists:** a local script can test for work in a few
  seconds with zero side effects.

## 2. Measure idle runs first

Prepare the shared `jobs.json` (`{"jobs": [...]}` or array; `name` is the
lower-case key, optional `schedulerName` if your scheduler logs under a
different title, `script` for `cron-doctor`, `schedule` 5-field POSIX cron or
`@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly`, optional `runsPerDay`
override for non-cron timers, `enabled`, `model: false` to exclude non-model
scripts, `prompt`) and a scheduler run export `scheduler-runs.jsonl` (distinct from
`cron-retrofit`'s `runs.jsonl`; one JSON object per line, e.g.
`{"job":"inbox-sweep","status":"ok","delivered":false,"outputTokens":212}` —
only `status: "ok"` counts as quiet, and rows missing `delivered` or
`outputTokens` are counted as unclassified). If your scheduler has no token
log, tally quiet runs from the job's own logs instead:

```bash
A="<this-skill-dir>/scripts/audit.mjs"
node "$A" waste --jobs jobs.json --runs scheduler-runs.jsonl
node "$A" prompts --jobs jobs.json
```

`audit.mjs` skips disabled (`enabled: false`) and non-model (`model: false`)
jobs, flags candidates with fewer than 20 classified runs via `lowSample: true`
and a stderr note (wait for 20+ classified runs before attaching a gate), and
exits `2` on invalid inputs or wrong log format.

## 3. Write a read-only gate script

A gate script **only reads**—never marks items read, advances live cursors, or
sends messages. Keep timeout <= 25s. Print either a non-negative integer count
(`parse: "count"`) or a JSON verdict on the last stdout line:

```json
{"work": true, "summary": "2 unread from VIP senders", "key": "msg-8821,msg-8822"}
```

Include `key` for alert deduplication so repeated evaluations for the same
incident stay quiet until the condition clears or changes. Transient `failOpen`
errors preserve `lastKey` rather than clearing alert memory.

## 4. Register and run the gate

Store your registry **outside** the skill install folder (so skill upgrades
never overwrite it), e.g. `/home/you/.config/gskills/cron-gates.json`, and
point `GSKILLS_CRON_GATES` at it (see [gates.example.json](gates.example.json);
note that any relative `cwd` or command path resolves from the registry file's
directory, so prefer absolute paths).

Resolve `gate.mjs` from this skill's installed directory and use absolute paths
for `node`, `gate.mjs`, `--registry`, and `--state` inside crontab entries:

```bash
G="<this-skill-dir>/scripts/gate.mjs"
# Observational audit of all gates without advancing live dedup state:
node "$G" --all --state /home/you/.local/state/gskills/gates-state.json --no-commit
# Single-line crontab/wrapper command using quiet exit code 10 so Node/path errors (1, 2, 127) still fail open:
/usr/local/bin/node /abs/path/gate.mjs inbox-sweep --registry /home/you/.config/gskills/cron-gates.json --state /home/you/.local/state/gskills/gates-state.json --exit-code --quiet-code 10; [ $? -eq 10 ] || /abs/path/run-job.sh
```

For alerts that must never be dropped if the downstream job crashes after the
gate fires, use `--defer-key` (persists `--stats` counters and clears
`lastKey` on quiet ticks while holding `lastKey` on `work: true` until
`--ack-key`):

```bash
RC=0
OUT=$(node "$G" inbox-sweep --registry "$REG" --state "$STATE" --defer-key --exit-code --quiet-code 10) || RC=$?
[ "$RC" -eq 10 ] && exit 0
KEY=$(printf '%s\n' "$OUT" | node -e 'const fs=require("fs");const l=fs.readFileSync(0,"utf8").trim().split("\n").pop()||"";const m=l.match(/^CRON_GATE (\{.*\})$/);if(m){const j=JSON.parse(m[1]);if(j.key)process.stdout.write(String(j.key));}')
/abs/path/run-job.sh
if [ -n "$KEY" ]; then
  node "$G" --state "$STATE" --ack-key "$KEY" inbox-sweep
fi
```

**Fail-open contract:**
- Under `--exit-code`, missing registry, invalid JSON, unknown/malformed flags,
  empty gate list, timeout (default 20s, max 25s), non-zero script exit, or
  unparseable output all emit `failOpen: true` (`work: true`, exit `0`) so
  the job still runs (without `--exit-code`, config/flag errors exit `2`).
- If the state file cannot be saved, `gate.mjs` warns on stderr, skips dedup
  for that tick (so alerts still fire), and preserves raw quiet verdicts.
- State updates run checks outside the lock, then lock, re-read, merge, and
  atomically write `0600`; `--stats` separates `confirmedWork` and
  `confirmedHitRate` from `failOpen`.

Test both quiet and busy cases against a disposable temp `--state` file before
attaching the gate.

## 5. Thin the long prompts

`audit.mjs prompts --jobs jobs.json` ranks prompts (>2,000 chars candidate,
>3,000 priority). Audit first without changing anything; classify risk (low:
plumbing; medium: mixed rules + judgment; high: prose/briefing quality—trim
boilerplate only).

Convert one job at a time, lowest risk first:

1. Write a wrapper script for the fixed steps whose last stdout line is JSON:
   `{"ok": true, "alert": false, "alertText": ""}` plus counts.
2. **Isolated replay before touching live jobs:** Replay the wrapper against
   saved inputs and disposable state with **all outbound side effects disabled**
   (never run a mutating sync/relay live just to test it). If effects cannot be
   isolated, stop and ask the user for explicit authorization naming the exact
   side effects.
3. **Confirm and preserve rollback:** Show the before/after prompt or schedule
   command, save a backup copy of the old prompt/command, and **wait for user
   confirmation** before updating the live job (via GBrain `cron-scheduler` if
   installed, or your local scheduler directly).
4. One job per commit with before/after prompt length.

## Weekly check

Run `audit.mjs waste` and `gate.mjs --stats --state ~/.local/state/gskills/gates-state.json`
weekly. Flag any gate with `failOpenShare > 20%` (`warn: true`) or any job
crossing the idle threshold again.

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
  need judgment. Measure idle runs first; verify quiet and busy cases.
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

A scheduled model turn that runs a script, reads "0 new" and stays silent
still pays for the whole turn: the instructions, the context and the tool
calls, tens of thousands of tokens, to learn nothing. Over a day of runs every
15 minutes that is most of the job's cost. Put a cheap, deterministic check in
front and the model only runs when there is something to do.

The same jobs tend to have a second problem: every time a run misbehaved,
someone pasted another rule into the prompt. After a few months the prompt is
a long, brittle rulebook the model rereads every run, and fixed rules are
being enforced by a reader that sometimes skips them.

**Rules go in scripts. Judgment stays in prompts.** If a condition can be
written as an `if`, it is a rule. If it needs taste, it is judgment.

Registering or changing schedules goes through GBrain's `cron-scheduler`
skill when GBrain is installed; without it, edit the job in your scheduler
directly and keep its slot, quiet hours and delivery unchanged. Where a job
should live at all is `cronify`.

## 1. Which jobs to gate

Gate a job when all three hold:

- a deterministic command can answer "is there anything to do?" (a count, a
  pending list, a status line);
- most runs end idle. Six or more model runs a day with 80% or more idle is
  the audit threshold, but any job whose idle runs cost more than a check is
  a candidate;
- the check can be **read-only**: it looks without taking the work.

Don't gate a decision the model is there to make. A job that searches the
web every run and decides what matters is not idle just because it is often
silent.

## 2. Measure first

Export the job list and recent runs from your scheduler into two files.
`jobs.json` lists each job's name and schedule (and its prompt, for step 5):

```json
{"jobs": [{"name": "inbox-sweep", "schedule": "*/15 8-20 * * 1-5", "prompt": "Run the inbox sweep skill..."}]}
```

`runs.jsonl` holds one run per line: the job name, its status (`ok` or
not), whether anything was delivered to anyone, and the model's output tokens.

```json
{"job": "inbox-sweep", "at": "2026-01-05T09:15:00Z", "status": "ok", "delivered": false, "outputTokens": 140}
```

```bash
A=skills/cron-script-first/scripts/audit.mjs
node $A waste --jobs jobs.json --runs runs.jsonl     # ranked table: runs/day, idle share, idle runs/day
```

Two traps the script handles for you:

- **Silent is not idle.** A job that posts through a tool also ends with no
  delivered reply. A run counts as idle only when it succeeded, delivered
  nothing **and** wrote at most 1,000 output tokens (`--idle-tokens`).
- **Runs per day come from the schedule**, counted over a full year, not from
  the span of recent runs: a weekday business-hours job looks twice as busy
  if you divide its runs by the hours between the first and the last. For a
  schedule the script can't read, give `"runsPerDay"` in the job list.
  Runs without token counts or without a `delivered` field are left
  unclassified.

## 3. Pick the lightest fix

| Fix | Use when | Shape |
|---|---|---|
| **(a) Plain script job, no model** | the whole job is mechanical and its message is fixed text or nothing | run the script from the crontab or the harness's command jobs; no output means silent, a non-zero exit is a failed run that should alert |
| **(b1) Gate in front of the model turn** (the default) | the model still judges or writes, but a script can tell "nothing to do" | the harness runs the gate before the turn and skips the turn when it says quiet; or a crontab line runs `gate.mjs <name> --exit-code` and starts the job only on exit 0 |
| **(b2) Script that does the work and sends a fixed-format note** | mechanical work plus a templated message | one script, no model |

(b1) is the default because it changes nothing about what the job tells
people: same prompt, same tools, same delivery. It only skips the idle runs.
A script job changes who writes the words.

### The gate contract

Gates live in a registry file (`GSKILLS_CRON_GATES`, or `--registry`). The
one in this skill, [gates.json](gates.json), ships empty; copy
[gates.example.json](gates.example.json) for the shape:

```json
{"gates": {"inbox-sweep": {"command": ["node", "jobs/inbox-sweep.mjs", "--dry-run", "--count"], "cwd": ".", "parse": "count", "timeoutSeconds": 20}}}
```

The command runs the job's own script in a read-only mode. Its last line of
output is either a number (`"parse": "count"`, work when above zero) or JSON
(`"parse": "json"`, the default): `{"work": true, "summary": "3 new", "key": "..."}`.
Relative `cwd` values are resolved from the registry file's folder.

```bash
G=skills/cron-script-first/scripts/gate.mjs
node $G inbox-sweep                       # CRON_GATE {"gate":"inbox-sweep","work":false,"summary":"0 pending"}
node $G --all --state gates-state.json    # every gate; keeps counts for the weekly audit
node $G inbox-sweep --exit-code && run-the-job   # exit 1 only on a real quiet verdict; anything else runs the job
```

The rules the script enforces, and the ones you must:

1. **One line out:** `CRON_GATE {"gate","work","summary","key"?}`.
2. **Fail open.** A gate that errors, exits non-zero, prints no verdict or
   runs past its timeout (at most 25 seconds) says `work: true` with
   `failOpen: true`. A broken gate costs tokens; it never drops work.
3. **Never take the work.** A script that marks items as seen needs a
   dry-run mode before it can be a gate, or the gate eats the item and the
   real run finds nothing.
4. **A `key` stops repeat alerts** for findings the job doesn't clear: with
   `--state`, the same key on two evaluations in a row reads as quiet; a
   quiet verdict or a different key resets it. The key counts as handled once
   the gate fires, so use keys only for alerts, never for work that must be
   retried after a failed run. Keep keys and summaries free of private
   details: they are stored in the state file.
5. **With `--exit-code`, only a real quiet verdict skips the job.** A missing
   or broken registry, an unknown gate, a gate that hangs (it is killed at
   its timeout), a crash inside `gate.mjs` or a state file that can't be
   saved still lets the job run, with the problem on stderr; when the state
   can't be saved, a repeated key is not held back either. Only a
   `gate.mjs` that can't be found at all exits 1 under `&&`, so check the
   path when you add the line.
6. **Read the job back after editing it.** The gate is attached and the
   prompt, schedule, delivery, owner and enabled state are exactly as before.

## 4. Verify

- Run the gate on today's state and check its verdict against the truth (the
  pending folder, the row count, the last runs' output).
- Prove the busy case too: a real pending item, or a fixture that makes the
  gate's command report work. Prove the failure case: point the gate at a
  command that exits 1 and see `failOpen`.
- After the next scheduled time, check the scheduler's record: the gate
  evaluated, quiet and fired counts move, no error. A forced or manual run
  usually **skips** the gate, so it proves nothing about it.

Keep a before-and-after table:

| Job | Fix | Gate | Before: runs/day, idle | After: expected model runs/day | Verified |
|---|---|---|---|---|---|
| inbox-sweep | b1 | `gate.mjs inbox-sweep` | 52, 96% | about 2, plus fires | quiet and busy checked |

## 5. Thin the long prompts

```bash
node $A prompts --jobs jobs.json     # longest first; over 2,000 characters is a candidate, over 3,000 a priority
```

**Audit first, change nothing.** For each candidate, mark what has grown into it:

- (a) lists of exceptions and "never do X" rules: fixed checks written as prose;
- (b) shell commands, SQL or code pasted into the prompt;
- (c) formatting and validation rules repeated across many jobs;
- (d) the same "stay silent when there is nothing" boilerplate in every job.

Give each job a risk: **low** for plumbing (syncs, relays): convert freely;
**medium** for a mix: move the fixed part, keep the judgment; **high** where
the model's wording is the product (drafts, briefings): trim boilerplate
only, never turn it into a script.

**Then convert one job at a time**, lowest risk first:

1. Write a wrapper script that does every fixed step: the pipeline, the
   exception list, the thresholds, the alert conditions.
2. Its last line is a JSON verdict: `{"ok": true, "alert": false, "alertText": ""}`
   plus any counts.
3. Run the wrapper on real data **before** touching the job, and test the
   alert detector's edge cases.
4. Replace the prompt with a short dispatch: run the wrapper, read the last
   line, post `alertText` word for word when `alert` is true, otherwise stay
   silent. Leave schedule, model, timeout and delivery as they were.
5. One job per commit, with its before and after prompt length.

When three or more jobs share nearly the same logic (several monitors that
differ only in what they watch), make one script with a `--list <name>`
option and a small file per job. Rules every job shares go in one file each
prompt points at.

Prompt length is a smell, not the goal: 4,000 characters of real creative
direction is healthy; 1,500 with a pasted SQL query is not.

## Weekly check

Run `audit.mjs waste` weekly (or schedule it, through `cronify`). Flag a
job that crosses the threshold again, or a gate that fails open on more than
a fifth of its runs. Measure a newly gated job only from the day it was gated.
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use for adding deterministic precheck gates and deferral guards in front of expensive LLM cron turns; not for diagnosing broken jobs (`cron-doctor`) or planning schedules (`cronify`).
- **Strict CLI validation & `set -e` safety:** `node <this skill's folder>/scripts/gate.mjs` validates `--quiet-code` strictly within `1..125`, refuses unknown flags, and documents `set -e`-safe `--defer-key` exit handling (`rc=0; node ... || rc=$?`) so quiet exits are never misread as job crashes.
- **Audit helper:** `node <this skill's folder>/scripts/audit.mjs` checks `gates.example.json` / live gate configs for missing quiet codes, unbounded retries, and unredacted command arguments.

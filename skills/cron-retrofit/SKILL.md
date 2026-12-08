---
name: cron-retrofit
version: 1.0.0
description: |
  Give an existing scheduled job script structured run logging, so you can
  tell afterwards what each run did, why, and whether it failed. Adds a small
  logger at the job's entry point, log calls at its decision points, a
  one-line summary per run and a closing record even on failure, then runs
  the job once to prove the log lands. Works for any language through a
  wrapper command.
triggers:
  - "add logging to this cron job"
  - "retrofit logging"
  - "give this job a run log"
  - "this job has no logging"
  - "I can't tell what the cron job did"
  - "fix logging for this scheduled job"
tools:
  - read
  - edit
  - write
  - exec
mutating: true
proactive: on-request
env:
  - GSKILLS_RUN_LOG_DIR
---

# Cron retrofit: structured run logs for a job script

A scheduled job that only prints to a log nobody reads is a black box. When
it goes quiet or starts doing the wrong thing, there is no record of what it
decided or when it last worked. This skill adds a run log: one JSON line per
event, one file per run, and an index of every run's start, finish, outcome
and summary that `cron-doctor` reads.

Use it when `cron-doctor` reports a job with no run log, when a new job's
script has no logging yet, or when a rewrite stripped the old logging. Don't
use it for a job that is only a model prompt with no script, or inside a
shared library many jobs call: logging belongs to the job that calls it.

## The logger

[scripts/run-log.mjs](scripts/run-log.mjs) has no dependencies. Copy it next
to the job's scripts so the job does not depend on where skills are installed:

```bash
cp skills/cron-retrofit/scripts/run-log.mjs ~/agent/jobs/scripts/run-log.mjs
```

Logs go to `GSKILLS_RUN_LOG_DIR` (default `~/.local/state/gskills/run-logs`):

```
run-logs/<job-name>/runs.jsonl                    one start and one finish line per run
run-logs/<job-name>/<YYYY-MM-DD>/<run-id>.jsonl   every event of one run
```

The key is the **job's name**, not the script's file name, so the doctor can
match them: lower-case letters, digits, dots, dashes and underscores (write
`Inbox Sweep` as `inbox-sweep`, and use the same name in the doctor's job
list). The log folder and files are created readable by you only.

## Steps

### 1. Find and read the script

Look up the job in the scheduler and read every script it runs.

### 2. Map the decision points

| Where in the code | Call | Why |
|---|---|---|
| start of the entry function | `log.info("Starting")` | marks the run |
| before an outside API or service call | `log.debug("Calling the calendar API", { since })` | traces outside calls |
| a classification, score or other judgment | `log.reasoning("Marked urgent: sender is on the watch list")` | an audit trail for decisions, without quoting the item |
| after a fetch or a batch | `log.info("Found 12 new items", { counts })` | milestones with numbers |
| a rate limit, a fallback, a missing optional input | `log.warn("Rate limited, retrying", { retryAfter })` | trouble that didn't stop the run |
| every `catch` | `log.error("Run failed", { code: e.code ?? e.name })` | failures, by error code or class; never the raw message, which can carry a token |
| the end | `log.summary(...)` then `log.finish()` | the closing pair, always |

Log at decisions, not on every line.

### 3. Edit the script (edit, don't rewrite)

```js
import { createRunLog } from "./scripts/run-log.mjs";

async function main() {
  const log = createRunLog("inbox-sweep");
  log.info("Starting");
  try {
    const items = await fetchNew();
    log.info("Fetched", { count: items.length });
    for (const it of items) {
      const verdict = classify(it);
      log.reasoning(verdict.label + " because " + verdict.rule);
    }
    const urgent = items.filter((it) => it.urgent).length;
    log.summary(items.length + " new, " + urgent + " urgent, 0 errors");
    log.finish();
  } catch (e) {
    log.error("Run failed", { err: e.code || e.name });
    log.finish({ ok: false });
    throw e;
  }
}

main().catch((e) => { console.error("inbox-sweep failed: " + (e.code || e.name)); process.exit(1); });
```

A script with no entry function gets one: wrap its top-level work in
`main()` and keep its exit code on failure. `finish()` runs once; later
calls do nothing. Without `{ ok }` it reports success when no error was
logged.

**Shell, Python or anything else:** wrap the command instead of editing it.
The wrapper logs the start (the program's name only, never its arguments,
which can hold tokens), the exit code and an `ok` or `failed` summary. Add
`--summary-from-output` to use the command's last line of output as the
summary, only when you know that line is a safe one-line count. The wrapper
holds the command's output until it exits and stops a command that prints
more than 64 MiB, logging it as failed; send a very chatty job's output to a
file instead:

```bash
node ~/agent/jobs/scripts/run-log.mjs wrap --name backup-photos -- ~/agent/jobs/backup-photos.sh
```

Point the scheduler at the wrapped command.

### 4. Write the summary line

At most 200 characters (longer ones are cut), answering "what did this run
do?" with counts and topics, never quoted messages or personal details,
because summaries end up in digests and chats:

- `5 new mentions (1 urgent, 2 worth a reply, 2 noise). Top: a launch thread`
- `Scanned 42 messages, archived 38, kept 4 (2 invoices, 1 meeting request)`
- `0 new items to backfill; 3 still waiting for media`

If the script already prints a result object, build the summary from it.

### 5. Run it once

Run it where it can't send, archive or change anything: its dry-run mode, a
copy pointed at test data, or a job whose only effect is reading.

```bash
node ~/agent/jobs/inbox-sweep.mjs --dry-run
tail -3 ~/.local/state/gskills/run-logs/inbox-sweep/runs.jsonl
```

The index must show a start and a finish line for the run. If the job fails
for an unrelated reason (a missing key, no network), the finish line must
still be there with `"ok": false`: that proves the `catch` path works.

### 6. Check with the doctor

Run `cron-doctor` for this job; it should no longer report missing logging.

## Rules

- **Always finish**, on success and on failure.
- **The job's name is the key**, not the file name.
- **No personal data or secrets in summaries or log data.** Counts, labels
  and error codes only: no message text, item ids, raw exceptions or API
  responses, which can carry tokens. Strings in log data are cut at 500
  characters, but don't rely on that.
- **The logger lives at the entry point**, never inside helper functions or
  shared libraries.
- **Status goes through the logger**, not `console.log`: the log is what
  can be replayed later.
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use for wrapping existing scheduled job scripts with structured JSONL run logging; not for diagnosing existing failures (`cron-doctor`) or adding precheck skip gates (`cron-script-first`).
- **Secret & URL redaction:** `node <this skill's folder>/scripts/run-log.mjs` redacts URL userinfo (`user:pass@host`) and sensitive query parameters before writing structured log entries, enforces bounded field lengths, and preserves the wrapped script's exact exit code.
- **Non-destructive rollout:** Dry-run the wrapped command and inspect one emitted JSONL record before swapping the live cron entry.

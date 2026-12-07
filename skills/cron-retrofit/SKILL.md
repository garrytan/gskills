---
name: cron-retrofit
version: 1.0.0
description: |
  Give an existing scheduled job script structured run logging, so you can
  tell afterwards what each run did, why, and whether it failed. Adds a small
  logger at the job's entry point, log calls at its decision points, a
  one-line summary per run and a closing record even on failure, then runs
  the job once to prove the log lands. Works for any language through a
  wrapper command. Not for checking health across existing logs (cron-doctor)
  or gating idle runs (cron-script-first).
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

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires Node.js 20.11+ for `run-log.mjs`.

This skill adds structured JSONL run logs (`runs.jsonl` index + per-run event
file) that `cron-doctor` reads. By default `run-log.mjs` **fails open** on log
I/O errors (warns once on stderr and lets the job run unchanged; pass
`--strict-log` / `{ strictLog: true }` only if missing logs must abort the
job).

Use it when `cron-doctor` reports **NO LOG**, when a new script lacks logging,
or when a rewrite stripped logging. Skip prompt-only jobs and shared libraries.

## The logger

[scripts/run-log.mjs](scripts/run-log.mjs) has zero dependencies. Stage it into
`<job-dir>/scripts/run-log.mjs` only as part of the Step 3 diff/confirmation below (if
a `run-log.mjs` already exists there, compare it first and include any
replacement in the same approved diff and rollback backup—never overwrite live
helper code silently before confirmation).

Logs land in `GSKILLS_RUN_LOG_DIR` (leading `~/` expanded identically to
`cron-doctor`; default `~/.local/state/gskills/run-logs`), created owner-only
(`0700`/`0600`):

```
run-logs/<job-name>/runs.jsonl                    one start and one finish line per run
run-logs/<job-name>/<YYYY-MM-DD>/<run-id>.jsonl   every event of one run
```

Key by the **job's lower-case name** (`[a-z0-9._-]`, e.g. `inbox-sweep`), matching
`jobs.json` in `cron-doctor`.

## Steps

### 1. Find and read the script

Locate the job in the scheduler and read every script it runs.

### 2. Map decision points

| Where in the code | Call | Why |
|---|---|---|
| start of entry function | `log.info("Starting")` | marks the run |
| before an outside API call | `log.debug("Calling calendar API", { since })` | traces calls (`Date`, `URL`, `Error`, and cycles serialize safely) |
| each branch/skip/rule | `log.reasoning("Skipped newsletter", { rule })` | explains decisions |
| non-fatal retry/warning | `log.warn("Rate limited", { retryAfter })` | flags degradation |
| failure (`catch`) | `log.error("Sync failed", { code: e.code ?? e.name })` | error code/class only, never raw message |

### 3. Wire the logger (show diff and confirm before changing live jobs)

**Node.js (ESM):** wrap top-level work in `main()` and add an idempotent
`process.once("exit", ...)` guard so an early `process.exit()` inside legacy
code still writes a finish record. (For CommonJS `.js` files, load via
`const { createRunLog } = await import("./scripts/run-log.mjs")` inside an
`async` IIFE, or use the CLI wrapper below.)

```js
import { createRunLog } from "./scripts/run-log.mjs";

async function main() {
  const log = createRunLog("inbox-sweep");
  process.once("exit", (code) => log.finish({ ok: code === 0 }));
  log.info("Starting");
  try {
    const result = await runSweep(log);
    log.summary(`${result.scanned} scanned, ${result.kept} kept`);
    if (!process.exitCode) log.finish();   // leaves ok: false if log.error() was recorded
  } catch (e) {
    const errCode = e?.code ?? e?.name ?? "Error";
    log.error("Run failed", { code: errCode });
    log.summary("inbox-sweep: failed (" + errCode + ")");
    log.finish({ ok: false });
    throw e;
  }
}

main().catch((e) => { console.error("inbox-sweep failed: " + (e?.code ?? e?.name ?? "Error")); process.exit(1); });
```

**Shell, Python, or any executable:** wrap the command instead of editing it
(use absolute paths for both `node` and `run-log.mjs` in crontab entries). By
default the wrapper inherits stdout/stderr directly (streaming live with no
buffer cap), logs only the command basename (never args or raw spawn messages),
and emits `<job>: ok` or `<job>: failed (...)`. Add `--summary-from-output`
only for short-output commands whose last stdout line is a safe one-line count
(that opt-in mode buffers up to 64 MiB and stops the command if exceeded; empty
stdout still records `<job>: ok`, so wrapped commands are not covered by
`cron-doctor`'s empty-summary ghost check):

```bash
/usr/bin/env node /abs/path/scripts/run-log.mjs wrap --name backup-photos -- /abs/path/backup-photos.sh
```

**Confirmation & rollback:** Before editing a live script or updating a
scheduler entry, show the script diff and old vs. new scheduler command, get
the user's yes, and keep the old scheduler command for rollback.

### 4. Write the summary line

Keep summaries under 200 characters using counts and topics only—never quoted
messages, tokens, or personal details.

### 5. Prove it once in isolation

Test against a dry-run mode or test data, pointing `GSKILLS_RUN_LOG_DIR` at a
scratch folder so test runs do not pollute live `cron-doctor` history (if the
job has no dry-run mode and mutates state, ask the user before running it):

```bash
TMP_LOG="$(mktemp -d)"
GSKILLS_RUN_LOG_DIR="$TMP_LOG" node ~/agent/jobs/inbox-sweep.mjs --dry-run
tail -3 "$TMP_LOG/inbox-sweep/runs.jsonl"
rm -rf "$TMP_LOG"
```

Confirm both a `start` and `finish` record appear (exit code `2` on `wrap`
can indicate a bad `--name`/CLI usage error or the wrapped command's own exit `2`;
exit `127` can indicate the command was not found or its own exit `127`).

### 6. Check with the doctor

After the first real scheduled run, run `cron-doctor` to confirm the job moves
out of **NO LOG**.

## Rules

- **Always finish** on success, failure, and early `process.exit()`.
- **Fail open on log errors:** logging must never stop the scheduled work.
- **No PII or secrets in log data:** counts, labels, and error codes (`code`)
  only—never raw messages, item IDs, or API bodies (`--summary-from-output`
  records stdout only on exit `0`, falling back to `<job>: failed (exit N)` on
  non-zero exits).
- **Retention:** Periodically preview per-run day folders older than 90 days
  (`find "${GSKILLS_RUN_LOG_DIR:-$HOME/.local/state/gskills/run-logs}" -mindepth 2 -maxdepth 2 -type d -mtime +90`)
  and delete only after explicit user confirmation.
- **Entry-point logging only:** keep the logger out of shared libraries.
- **In edited Node jobs**, route status through `log.*` rather than
  `console.log`.

---
name: system-load
version: 1.0.0
description: |
  Check whether this computer, server or container has room before a heavy
  job (a render, a big export, a batch of conversions or thumbnails, a
  build), and hold the job until it does. Measures real current CPU (two
  samples, never the lifetime averages ps shows), memory, disk and the
  container's own CPU and memory limits, and explains slowness or jobs killed
  for memory. Batch scripts can wait for capacity with backoff, using limits
  the user sets. Not for cleaning scratch directories (scratch-space) or
  auditing scheduled-job logs (cron-doctor).
triggers:
  - "system load"
  - "check cpu"
  - "check RAM usage"
  - "is the machine busy"
  - "what's using the cpu"
  - "wait until the machine is free"
  - "does this box have room for the batch"
  - "the job keeps getting killed for memory"
  - "am I cpu bound"
tools:
  - exec
mutating: false
proactive: event
---

# System load: real numbers, and waiting while the machine is busy

**Prerequisites:** Standalone (no GBrain required; Node.js 20.11+; Linux
cgroup v2 for container limits — cgroup v1 containers fall back to host
metrics). Exit codes: `0` report/under-limits, `1` busy or wait timed out,
`2` invalid options.

`ps aux` shows a process's CPU as its total CPU time divided by the time
since it started. For a long-running service that had a busy start, that
number stays high for days after it went idle, and you can lose an hour
chasing a process that is doing nothing. Current CPU needs two samples a
moment apart: that is what `top` does, and what this skill's script does.

Inside a container, the host's numbers mislead too: a container limited to 2
CPUs on a 64-core host is full at 2, not at 64, and the host's load average
counts every other tenant's work. The script finds the process's own cgroup
(v2) and the limits set on it or its parents (`cpu.max`, `memory.max`), and
measures the container's own CPU use against that limit.

Use it before starting anything heavy (a build, a backfill, a big
download, a batch of model calls), when the user asks why the machine is
slow, and inside batch scripts so they slow down when the machine is busy.

## Report

Resolve the helper from this skill's installed directory:

```bash
S="<this-skill-dir>/scripts/load.mjs"
node "$S"                     # load, current CPU, memory, cgroup OOM counts, disk, top 10 processes
node "$S" --top 20 --disk /data
node "$S" --json
```

It reads `/proc` and `/sys/fs/cgroup` on Linux and needs nothing else. It
shows process names only, never their command lines, which can hold tokens.
On macOS and other non-Linux systems it reports load and `os.freemem()` (which
understates macOS reclaimable cache memory — pass `--min-mem 0` on macOS to
rely on the load gate) and says per-process CPU isn't available there; use
`top` or Activity Monitor's current column.

| | OK | Watch | Alert |
|---|---|---|---|
| Load (1 minute) per core (host) | under 0.7 | 0.7 to 1.5 | over 1.5 |
| Container CPU (% of cgroup limit) | under 70% | 70 to 90% | over 90% |
| Memory available | over 30% | 15 to 30% | under 15% |
| Disk used | under 80% | 80 to 90% | over 90% |

## Before a heavy job

```bash
node "$S" check --max-load 0.8 --min-mem 20 --disk /data --max-disk 85
node "$S" wait --max-load 0.8 --min-mem 20 --disk /data --max-disk 85 --timeout 900
```

The limits are the user's call; ask once and reuse them. Defaults are 1.0
load per core and 15% memory available; `--max-cpu` caps current CPU percent,
and passing `--disk <path>` (with optional `--max-disk <pct>`, default 90%)
also gates `check` and `wait` on disk room. Inside a container with a CPU limit, the check uses the
container's own CPU use instead of host load: `--max-cpu`, or `--max-load`
times 100, as a percent of the limit. A limit that can't be measured counts
as busy, and says so. `wait` checks, then
sleeps 5 seconds, doubling each time up to a minute, until the machine is
under the limits or the timeout runs out. A scheduled job that finds the machine busy should exit cleanly instead of
failing (`node "$S" check --max-load 0.8 --disk "${GSKILLS_SCRATCH_DIR:-$HOME}" || { echo "skipped: busy"; exit 0; }`)
and let its next run try again.

## Inside a batch script

```js
import { waitForCapacity } from "./scripts/load.mjs";

for (const item of items) {
  const r = await waitForCapacity({ maxLoad: 0.8, minMem: 20 }, { timeoutMs: 5 * 60000 });
  if (!r.ok) { console.log("stopping, machine busy: " + r.why.join("; ")); break; }
  await processItem(item);
}
```

Copy [scripts/load.mjs](scripts/load.mjs) into a `scripts/` folder beside
the batch script (it has no dependencies). Checking between items costs about a second each, since
it takes two samples; for thousands of fast items, check every 20 to 50
items instead. Stop at a clean point with progress saved, so a rerun
resumes; see `progressive-batch` if installed for running big jobs in steps.

## Reading the numbers

- Load average counts processes running or waiting, including waiting on
  disk. High load with low CPU means the disk or network is the bottleneck,
  not the processor.
- Available memory, not free memory: Linux uses spare memory as file cache
  and gives it back on demand.
- One process at 100% on a many-core machine is one busy core, not a full
  machine.
- A process that is high in `ps` but near zero here is idle. Believe the
  sampled number.

## Diagnosing jobs killed for memory (OOM)

1. Run `node "$S"` and check `OOM events (cgroup memory.events): oom=..., oom_kill=...`
   (printed when non-zero; note this counter is cumulative across the cgroup
   hierarchy, so correlate deltas/timestamps with the failed job before
   attributing a kill).
2. On Linux hosts with kernel-log access, check `dmesg -T | grep -iE 'oom|killed process' | tail -n 20`
   (or `journalctl -k -n 50 --no-pager | grep -iE 'oom|killed'`) to confirm
   which process was killed and its RSS at kill time.
3. Compare peak RSS against the cgroup `memory.max` shown in the report, then
   lower batch concurrency, stream inputs in chunks, or raise the container
   memory limit.

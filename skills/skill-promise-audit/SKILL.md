---
name: skill-promise-audit
version: 1.0.0
description: |
  Check what each skill's SKILL.md promises against what is really on disk:
  the scripts it says it runs, the files and folders it says it writes, the
  documents it says to read, and whether it claims a schedule no job runs.
  Each claim and each skill gets a verdict: kept, stale-doc, unimplemented
  or unverifiable — printed by default, and written to a dated ledger or JSON
  file only when asked.
  Not for checking cron run-log health or failure streaks (cron-doctor).
triggers:
  - "skill promise audit"
  - "does this skill do what it says"
  - "are my skills' docs out of date"
  - "audit the skills behind my cron jobs"
  - "doc drift in skills"
  - "check skills against their code"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Skill promise audit: does each skill still do what its SKILL.md says

A skill's SKILL.md is a promise: "runs this script", "writes the digest to
that folder", "read that guide first". Code moves, folders get renamed,
scripts are deleted, and the doc keeps promising. When a scheduled job runs
such a skill, it can report success every day while doing none of the work.
This audit finds those gaps from evidence before someone notices the missing
output.

## Run it

**Prerequisites:** Standalone (no GBrain required; Node.js 20.11+; optional `git` for commit-time history). Read-only by default; writes files only when `--ledger` or `--json` is explicitly passed (refusing to overwrite audited `SKILL.md` or `--jobs` inputs).

Resolve the helper from this skill's installed directory:

```bash
P="<this-skill-dir>/scripts/audit.mjs"
node "$P" --root ~/agent                                   # every skill in ~/agent/skills, resolved against ~/agent
node "$P" --root ~/agent --skill inbox-sweep --skill digest
node "$P" --root ~/agent --jobs jobs.txt --from-jobs       # only skills a scheduled job runs (missing skill folders flag unimplemented)
node "$P" --root ~/agent --jobs jobs.txt --ledger ~/agent/skill-promise-audit.md --json audit.json
```

`--root` is the agent's workspace (default: the current folder); `--skills`
points at the skills folder if it isn't `<root>/skills`. `--jobs` is any
text file listing scheduled jobs: `crontab -l > jobs.txt`, or your
harness's job list exported as JSON (a `jobs` list or a plain array). A job
counts as running a skill when its line or prompt mentions `skills/<name>/`
or the skill's name as a word. Commented-out crontab lines and jobs marked
`"enabled": false` don't count. `--days` sets how recent a
change must be to count (default 14).

It prints the report and, with `--ledger`, writes it as a dated section at
the top of that file (a rerun on the same date replaces that day's section);
`--json` writes the full results to a second, different file. It writes
nothing else and never edits, disables or deletes a skill, script
or job.

## What it checks

Claims come from the SKILL.md body. Frontmatter is skipped, and so is
everything under a Changelog, History, Deprecated or Superseded heading.
Inside code blocks, only paths on lines that run something (`node`, `bash`,
`python`, an import) count, so example data doesn't raise false alarms.

| Claim | Found as | Verdict |
|---|---|---|
| **code** | a path ending in `.mjs`, `.js`, `.ts`, `.sh`, `.py` | exists (from the skill folder or the root): **kept**; the same file name elsewhere: **stale-doc** (moved); nowhere: **unimplemented** |
| **write-path** | a path on a line that says writes, saves, appends, creates, stores, records | changed within the window: **kept**; a scheduled job runs the skill but nothing there changed (or nothing exists): **unimplemented**; otherwise **unverifiable**, since some jobs only write when there is something to say |
| **ref-path** | a file after read, see, per, follow, consult | exists: **kept**; missing: **stale-doc** |
| **schedule** | "runs daily", "on a schedule" and the like | with a job list: a job runs it, **kept**; none does, **stale-doc**. Without one: **unverifiable** |

A path with a placeholder (`<date>`, `{name}`, `$DIR`) is checked by the
concrete parent folder before the placeholder (paths that start directly with a
placeholder such as `$DIR/out.json` stay **unverifiable**). "Changed" takes the
newer of the last git commit touching the path and the newest on-disk file
modification time two levels down, so freshly written git-ignored outputs are
recognized.

**A skill's verdict is its worst claim:** unimplemented, then stale-doc,
then kept, then unverifiable (a skill with no checkable claims).

## What to do with the result

The ledger's "To fix" list names each failing claim with its line and the
evidence. For each one, either fix the code so the promise holds, or fix the
doc so it stops promising. A verdict is evidence, not an order: read the
job's purpose before acting, because an alerting job may rightly write
nothing for weeks. Change nothing without the user's go-ahead.

## Limits

- Claims are found by pattern. A promise only prose carries ("posts a
  summary to the team") is not checked unless it names a path or a schedule.
- Code checks are about existence, not data flow: a script that exists but
  no longer writes the promised file still reads as kept on the code claim;
  the write-path claim catches it when the output goes stale.
- Paths are resolved from the skill folder and the root only.

If the user wants it weekly, schedule it as a plain script job (no model) in
your OS scheduler (`crontab`/`systemd`) or via `cronify` if installed. Exit
codes: `0` audit completed, `2` invalid flags, missing folder, or unsafe output path.

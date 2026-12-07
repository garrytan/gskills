---
name: cron-feedback-loop
version: 1.0.0
description: |
  When the user complains about an automatic, recurring output
  (a weekly email or roundup, a morning briefing, a monthly summary, an alert
  or ping, a digest), turn that complaint into one small fix: find the exact
  rule, filter, threshold or template line that causes it (duplicates, wrong
  items included, the important item buried, wrong counts), stage and replay
  only that change in isolation, confirm with the user before applying live,
  and log the before and after so the next round starts from there. Not for
  one-off linter/classifier complaints, broken or silent jobs (cron-doctor),
  or cutting idle token spend (cron-script-first).
triggers:
  - "this recurring digest is useless"
  - "this recurring digest has too many false positives"
  - "the scheduled briefing missed"
  - "the weekly email keeps listing"
  - "the alert keeps pinging me about"
  - "fix the cron output"
  - "tune this recurring report"
  - "stop flagging this in the recurring alert"
tools:
  - exec
  - read
  - edit
  - write
mutating: true
proactive: on-request
---

# Cron feedback loop: one complaint, one targeted fix

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness).

Recurring output gets tuned by feedback: "too long", "why is this here", "you
missed the important one". Avoid rewriting prompts from scratch or patching
data bugs in prose. Always **diagnose -> draft on a copy -> replay in
isolation -> confirm with the user -> apply live**.

Use this on explicit user feedback about a scheduled job's recurring output
(or during a user-opted burn-in window on a newly created job; always stop for
user approval before touching any live file or schedule).

## 1. Capture the complaint word for word

```
Feedback: "<user's exact words, or [self-noticed] + concrete defect observed>"
Job: <name>
Output it was about: <link, file or run summary>
```

Don't paraphrase user feedback—exact words carry the signal.

## 2. Name one kind of failure

| Kind | What it looks like | Sounds like |
|---|---|---|
| **Scope** | watching the wrong things entirely | "I don't care about this category", "why aren't you checking the forum?" |
| **Data** | made-up, stale or missing facts | "she left that company last year", "that post is from 2023" |
| **Classification** | wrong items surfaced, right ones missed | "why is this here?", "it missed the big one" |
| **Threshold** | too sensitive or not sensitive enough | "too many alerts", "this should have been flagged" |
| **Format** | structure or voice wrong | "too long", "put the important part first", "less formal" |

When several apply, fix the most upstream first: scope -> data ->
classification -> threshold -> format.

## 3. Read prior change logs and locate the owning layer

First read the newest 2–3 prior change logs for this job (partitioned by
lower-case job key `^[a-z0-9][a-z0-9._-]{0,79}$` matching `cron-doctor` and
`cron-retrofit`, never `.`, `..`, or leading `-`) so you never undo an
earlier fix by accident:

```bash
ls -1t ~/.local/state/gskills/job-changes/<job>/*.md 2>/dev/null | head -n 3 | xargs -r head -n 80
```

Then find the layer that owns the failure:

| Kind | Where the fix goes | What changes |
|---|---|---|
| Scope | queries, sources, watch lists | add or drop a source, adjust search terms |
| Data | collection or enrichment script | add validation, freshness check, or source fix (never patch bad data in prompt prose) |
| Classification | filter rules, classifier, or prompt rubric | add one specific rule or example |
| Threshold | config constant or score cutoff | adjust one number |
| Format | output template or voice line | edit one section or style line |

## 4. Stage one minimal fix (never edit the live job yet)

Draft the smallest change that addresses the diagnosed line as a diff or in a
private staged copy created with `STAGE="$(mktemp -d)"` **outside** the live
job path so a scheduled tick cannot fire an untested edit (remove `"$STAGE"`
after Step 6):

- If the proposed diff touches more than ~20% of the file, stop and recheck
  the diagnosis.
- Handle multiple complaints one at a time so each change is verified
  independently.

## 5. Replay on recent inputs with every side effect off

Run the **staged copy** against the last 2–3 periods with **every side effect
disabled**: nothing sent, nothing archived/deleted/marked read, no live cursor
or progress state advanced. Use the job's dry-run mode or copied inputs plus
disposable scratch state (redirecting output alone is NOT enough if the job
still mutates upstream state). Many schedulers' "run now" button delivers for
real—never use it for testing. If isolated replay is impossible, stop and ask
the user how to test safely before touching live files.

- Does the replay fix the exact complaint?
- Did everything that previously worked stay intact?

## 6. Confirm with the user, then apply live

Show the user: (1) the 1-line diagnosis, (2) the exact diff, and (3) the
before/after replay summary. **Wait for explicit user confirmation** before
applying the edit to live job scripts/prompts or changing scheduler settings
(save a rollback copy first, e.g. `cp -p <live-file> <live-file>.bak-$(date -u +%Y%m%d-%H%M%SZ)`, or commit in git). When
GBrain is installed, schedule/model/delivery changes go through GBrain's
`cron-scheduler` skill; otherwise update the local scheduler directly. Once
applied, state in one line what changed and when the next run will show it.

## 7. Log the change (collision-safe, owner-only)

Create one new file per change under the job's private subfolder with UTC
timestamp, random suffix, owner-only permissions (`0700`/`0600`), and
no-clobber creation. Keep the user's complaint verbatim in the current
conversation, but replace any embedded credentials, emails, or private output
snippets with `[REDACTED]` before writing the file:

```bash
JOB_DIR="$HOME/.local/state/gskills/job-changes/<job>"
(umask 077; mkdir -p "$JOB_DIR")
f="$JOB_DIR/$(date -u +%Y-%m-%d-%H%M%S)-$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' ')-<kind>.md"
(umask 077; set -o noclobber; cat > "$f") <<'EOF'
# <job> change, <YYYY-MM-DDTHH:MM:SSZ>
...
EOF
```

```markdown
# inbox-digest change, 2026-04-02T14:30:00Z

## Feedback
> "too many newsletters, I only want people"

## Diagnosis
- Kind: classification
- Cause: sender rules lack a bulk-header check; newsletters score like people
- Where: jobs/inbox-digest.mjs line 48

## Change
- Before: sender rules without bulk-sender check
- After: skip senders with a List-Unsubscribe header unless in contacts

## Replay test
- Last 3 days isolated replay: 41 items -> 9 from people; both invoices kept
- Fixes complaint: yes. Regressions: none

## Watch
- Legitimate mailing lists the user reads; allowlist any that drop
```

## When it isn't converging

Most jobs settle in 2–4 rounds. Still getting complaints after 5 usually signals
a scope mismatch (watching the wrong source or goal); say so and propose
redefining or retiring the job.

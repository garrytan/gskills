---
name: cron-feedback-loop
version: 1.0.0
description: |
  When the user complains about an automatic, recurring output
  (a weekly email or roundup, a morning briefing, a monthly summary, an alert
  or ping, a digest), turn that complaint into one small fix: find the exact
  rule, filter, threshold or template line that causes it (duplicates, wrong
  items included, the important item buried, wrong counts), change only that,
  replay it on the inputs that showed the problem, and log the before and
  after so the next round starts from there. No rewrites.
triggers:
  - "this digest is useless"
  - "too many false positives"
  - "the briefing missed"
  - "the weekly email keeps listing"
  - "the alert keeps pinging me about"
  - "fix the cron output"
  - "tune this recurring report"
  - "stop flagging this"
tools:
  - exec
  - read
  - edit
  - write
mutating: true
proactive: event
---

# Cron feedback loop: one complaint, one targeted fix

Recurring output gets tuned by feedback: "too long", "why is this here", "you
missed the important one". The usual failure is overcorrection: the prompt
gets rewritten from scratch, months of tuning vanish, and the next complaint
is about something that used to work. Or the fix lands in the wrong layer: a
prompt line asking the model to "only mention posts that still exist" when
the real fix is a check in the data pipeline.

Use this whenever the user gives feedback on a scheduled job's output, when
you notice an output is plainly wrong, and for the first few runs of a new
job.

## 1. Capture the feedback word for word

```
Feedback: "<the user's exact words>"
Job: <name>
Output it was about: <link, file or the run's summary>
```

Don't paraphrase: the exact words carry the signal.

## 2. Name one kind of failure

| Kind | What it looks like | Sounds like |
|---|---|---|
| **Scope** | watching the wrong things entirely | "I don't care about this category", "why aren't you checking the forum?" |
| **Data** | made-up, stale or missing facts | "she left that company last year", "that post is from 2023" |
| **Classification** | wrong items surfaced, right ones missed | "why is this here?", "it missed the big one" |
| **Threshold** | too sensitive or not sensitive enough | "too many alerts", "this should have been flagged" |
| **Format** | structure or voice wrong | "too long", "put the important part first", "less formal" |

When several apply, fix the most upstream first: scope, then data, then
classification, then threshold, then format.

## 3. Find the layer that causes it

| Kind | Where the fix goes | What changes |
|---|---|---|
| Scope | the queries, sources and watch lists | add or drop a source, change search terms |
| Data | the pipeline that fetches the data | request parameters, a freshness filter, an existence check |
| Classification | the rules or examples the job judges by | one rule, or one right and one wrong example |
| Threshold | the numbers the job filters on | a score cutoff, a minimum count |
| Format | the output template or voice line | the structure or one instruction |

Read the job's definition in the scheduler, its prompt or skill, and the
scripts it runs. Point at the **exact line or setting** that produces the
complaint. If you can't, you don't understand the failure yet: go back to
step 2.

## 4. Make the smallest fix

- Classification: add one rule or one example; don't rewrite the prompt.
- Threshold: change the number; don't redesign the scoring.
- Missing source: add the source; don't rebuild the pipeline.
- Tone: adjust the one voice line; don't restructure the output.
- Data: fix it in the data. A prompt can't fix data.

If the change touches more than about a fifth of the file, stop and recheck
the diagnosis. Several complaints at once: fix and check them one at a time,
or you won't know which change did what.

## 5. Test on recent real data

Run the job's work on the last two or three periods with **every side
effect off**: nothing sent, nothing archived, deleted or marked as read, no
saved progress moved forward. Use the job's dry-run mode, or a copy of the job
reading a saved copy of the input and writing to a scratch folder with a
throwaway copy of its state. Changing only where the output goes is not
enough: a run can still mark items done, so the real run finds nothing. If
neither is possible, say so and ask the user how to test before changing
anything live. Many schedulers' "run now" button delivers for real.

- Does the new output fix the exact complaint?
- Did anything that worked before break?

## 6. Log the change

One file per change, kept privately where the user keeps notes about their
jobs (a `job-changes/` folder, or a page in their GBrain notes). Quote only
the feedback itself, not the private content of the output it was about:
`job-changes/<job>-<YYYY-MM-DD>.md`

```markdown
# inbox-digest change (example), <YYYY-MM-DD>

## Feedback
> "too many newsletters, I only want people"

## Diagnosis
- Kind: classification
- Cause: the rule list has no newsletter rule; bulk senders score like people
- Where: jobs/inbox-digest.mjs line 48, the sender rules

## Change
- Before: (rule list without a bulk-sender rule)
- After: skip senders with a List-Unsubscribe header unless they are in the contacts list

## Test
- Last 3 days rerun: 41 items → 9, all from people; the two invoices still there
- Fixes the complaint: yes. Anything broken: no

## Watch
- Mailing lists the user actually reads; add them to an allow list if they vanish
```

Read the earlier logs for the same job before each new change, so you never
undo an earlier fix by accident.

## 7. Deploy

A script or prompt file edit is live at the next run. A change to the job's
own settings (schedule, model, delivery) goes through the scheduler, and
through GBrain's `cron-scheduler` skill when GBrain is installed. Tell the
user what changed in one line and when the next run will show it.

## When it isn't converging

Most jobs settle in two to four rounds when each fix hits the right layer.
Still getting complaints after five usually means a scope problem: the job is
watching the wrong thing, not watching it badly. Say so, and propose
changing what the job is for.
## Hardening notes

- **Scope & anti-triggers:** Standalone. Use on explicit user complaints about recurring scheduled output (digests, briefings, alerts) or during an opted-in burn-in window; not for one-off linter complaints, broken/silent jobs (`cron-doctor`), or cutting idle token spend (`cron-script-first`).
- **Safe edit loop:** Always follow **diagnose -> draft on a copy -> replay in isolation on the triggering input -> show before/after diff -> confirm with the user -> apply live**. Never rewrite prompts from scratch or patch upstream data bugs with prose instructions.
- **Audit trail:** Log the exact complaint verbatim, root-cause layer (filter/query/threshold/template), and verified before/after sample so the next iteration builds on evidence.

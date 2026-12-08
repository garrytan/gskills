---
name: progressive-batch
version: 1.0.0
description: |
  Run any large batch job (a backfill, a bulk import, processing thousands of
  files or records, anything that costs money per item) on a rising ladder:
  1, then 10, then 100, then the rest. After each rung, count that the output
  really landed, read a random sample, and check the error rate; never climb
  on a failed rung. Show the cost and time estimate and get one yes before the
  big run, then finish it without asking again.
triggers:
  - "run it on all of them"
  - "backfill everything"
  - "bulk import"
  - "process the whole archive"
  - "batch this safely"
  - "do the whole thing"
  - "ramp up the batch"
tools:
  - exec
  - read
  - write
mutating: true
proactive: event
env:
  - ANTHROPIC_API_KEY
  - OPENAI_API_KEY
  - GEMINI_API_KEY
  - XAI_API_KEY
  - GSKILLS_MODELS_FILE
credentials:
  - provider: anthropic
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: OPENAI_API_KEY
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: GEMINI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: XAI_API_KEY
---

# Progressive batch: 1, 10, 100, then the rest

A batch job that runs at full size straight away fails at full size: every
insert silently rejected by a constraint, every API call made with an expired
token, every output written to the wrong folder, and the bill arrives with
nothing to show for it. Ten items with a count before and after would have
caught it in a minute.

Use this ladder without being asked for any job that touches more than about
50 items, calls an outside API in a loop, writes to a database or a notes
folder in bulk, runs more than a few minutes, or costs money per item.

## The ladder

```bash
L=skills/progressive-batch/scripts/ladder.mjs
node $L plan --total 32000                            # 1, 10, 100, 1000, 10000, 32000; checkpoint after 100
node $L start --state "$JOB/ladder.json" --total 32000
node $L next --state "$JOB/ladder.json"               # what to run now
node $L record --state "$JOB/ladder.json" --processed 9 --written 9 --errors 0 --cost 0.12 --seconds 40 --sample-ok yes
node $L approve --state "$JOB/ladder.json"            # only after the user says yes at the checkpoint
node $L status --state "$JOB/ladder.json"
```

The rungs are 1, 10, 100, then ten times more each step until the total. A
job of ten items or fewer runs 1, then the rest. You may add smaller rungs
for an expensive or risky job; you may never skip one. `record` refuses a
skipped rung and fails a rung when:

- fewer or more items were processed than the rung covers;
- the output count doesn't match: `--written` (how many of the rung's items
  have their output in the destination) is not `--processed` minus `--errors`;
- more than 2% of items errored;
- the sample check didn't pass or wasn't recorded.

After a failed rung, fix the cause and run the same rung again, counting the
rung's whole range: `--processed` is the rung's size, `--written` is how
many of its items have output now (an earlier attempt's outputs count), and
`--errors` is how many still have none. Never climb on a failure. When the
last rung passes with a few errors, `next` reports them as `errored`:
rerun those items or tell the user which ones are missing.

## Each rung

1. **Count before.** Rows in the table, files in the folder, pages in the
   notes, whatever the job writes.
2. **Run the rung's items only**, skipping items already done.
3. **Count after.** On a first attempt the difference is `--written`; on a
   retry, count the rung's items that have output. A script that exits 0 and
   prints "done" is not evidence; the destination is.
4. **Read a random sample** (3 on small rungs, 5 to 10 on large ones). Are
   the fields filled, the values sensible, the links resolving, the text
   right? For judgment work (summaries, tags, scores), read them as the user
   would. When a score comes out the same for almost every item, a heuristic
   is doing a judge's job (see `regex-discipline`).
5. **Record the rung** with its cost and time, so the estimate is real.

For output that takes judgment, you can also have a model from another lab
grade the sample with yes-or-no questions:

```bash
node skills/progressive-batch/scripts/judge.mjs --task "one-paragraph summaries of each scanned letter" \
  --questions "Is it one paragraph of plain English?;Does it name who wrote the letter and when?" \
  out/letter-0412.md out/letter-0907.md out/letter-1311.md
```

The judge sees only the files you give it, so ask questions the output can
answer, or put the source text in each sample file when the question is
whether the output matches it. It sends at most 10 items, each cut at 6,000
characters, with at most 8 questions, in one request (no automatic retry) to
the `reviewer` model in [config/models.json](../../config/models.json)
(`--model` picks another role or model). Without `--yes` it only says what
it would send, to which model and provider: that is a paid call that sends
the sample to an outside service, so ask the user first, then rerun with
`--yes`. It passes when every question gets yes
on at least 70% of the items (`--pass`); failed items come back with the
model's reason, which is your fix list. If the model declines, tell the user;
don't switch models to get an answer.

## The one checkpoint

After the checkpoint rung passes (100, or the last rung before the full run),
stop once and show the user:

- the receipts so far (`status`): items, errors, what the samples showed;
- the estimate for the rest: items left, cost and time from the measured
  rates;
- your recommendation, or the problem the small rungs found.

Ask one plain question: "Good to run the remaining 31,900?" On yes, run
`approve` and finish the job without asking again: keep counting and sampling
at every rung, stop only on a failed rung or a hard blocker (credentials
gone, rate limit exhausted, corrupt input), and say "done" only when
`next` says every rung passed. Re-asking after a yes is its own defect.

A job that costs money asks before its first paid item even when it is too
small to have a checkpoint, and a job that sends, publishes or deletes
anything, or replaces the user's files, asks before its first rung. Replace a
file by writing the new version beside it and swapping it in only after it
checks out. If the user says "just run it all", skip the
checkpoint but keep every rung's checks. If they say "only a sample", stop
there.

## What the job's script needs

A script that runs at scale has:

1. **Resume**: progress in a state file, so a restart skips finished items
   and loses no work.
2. **Idempotence**: running an item twice gives the same result, not a
   duplicate.
3. **Per-item failure handling**: log the bad item and carry on; one bad
   response never kills the run.
4. **Backoff** on rate limits and server errors: start at about 10 seconds,
   double each time, cap at 5 minutes.
5. **Regular saves**: commit or flush every 20 to 50 items.
6. **A dry run** for metered APIs: show what would happen without spending.
7. **Its own process per item** for model work, or a pool of a few: one long
   agent conversation doing thousands of items one by one runs out of context
   and stalls. For durable queues and long jobs, GBrain's
   `minion-orchestrator` skill covers the job queue.

No resume and no idempotence means it is not ready to run at scale.

## What this catches

- Writes that silently fail (a constraint, a wrong column, a wrong table).
- A schema that changed under the script.
- Credentials that work for the first call and expire in bulk.
- Rate limits that only show at volume.
- Memory that fits 10 items and not 10,000.
- Output that is technically there and useless.

## Hardening notes

- **Strict state validation, metered checkpoints, and lockfiles:** `scripts/ladder.mjs` validates boolean flags and checkpoint state strictly, enforces the `<=10` metered scale checkpoint before scaling paid jobs (keeping free local batch examples separate from `--metered` paid runs), serializes concurrent state updates with a lockfile, and computes `secondsComplete` across all attempts.
- **Judge safety:** `scripts/judge.mjs` validates JSON output shapes and sample indices fail-closed, checks priced vs unpriced attempt counts, and exits non-zero on invalid model configs or malformed judge payloads.

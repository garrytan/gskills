---
name: progressive-batch
version: 1.0.0
description: |
  Scale any large (>50 items), metered, or destructive multi-item job
  (backfills, bulk updates, processing thousands of independent files,
  records, or paid API items) on a tenfold ladder: 1, 10, 100, then tenfold
  rungs to the total. Verifies output counts, error rates, and sample quality
  at each rung; asks before rung 1 on metered/destructive jobs and asks once at
  the scale checkpoint with measured cost and time before scaling up.
triggers:
  - "backfill thousands of records safely"
  - "process thousands of files in safe batches"
  - "bulk update thousands of items safely"
  - "scale a paid API batch job with checkpoints"
  - "progressive batch ladder"
  - "run this migration across thousands of rows safely"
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

# Progressive batch: 1, 10, 100, then tenfold rungs to the total

A batch job that runs at full size straight away fails at full size: every
insert silently rejected by a constraint, every API call made with an expired
token, every output written to the wrong folder, and the bill arrives with
nothing to show for it. One item and ten items with verified output checks
catch those failures in a minute.

## When to use and boundaries

- **Use** without being asked for any **multi-item** job made of independently
  processable units touching more than ~50 items, calling an outside API in a
  loop, writing to a database or notes folder in bulk, or costing money per item.
- **Skip / hand off:** single monolithic tasks that cannot split into item
  rungs belong to an upfront planning skill; small free reversible local loops
  (<50 items) need no ladder; GBrain
  folder ingestion manifests belong to `bulk-ingestion` or
  `file-archive-ingestion`.

## Prerequisites

- **Node 20.11+ (or Bun):** `<this skill's folder>/scripts/ladder.mjs` needs
  **zero environment variables**, works standalone without GBrain, and runs
  from any working directory (creating parent state directories with mode
  `0700` and serializing state writes through a lockfile).
- **Optional cross-lab judge (`judge.mjs`):** requires the full gskills install
  tree (`lib/models.mjs` + `config/models.json`) and the API key matching the
  chosen provider (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
  or `XAI_API_KEY`; optional `GSKILLS_MODELS_FILE` roster override). If copied
  without `lib/models.mjs`, `judge.mjs` exits `2` with a plain install-tree
  error instead of looking like a quality failure.

## The ladder

Every command block below is self-contained for fresh-shell harnesses:

```bash
L="<this skill's folder>/scripts/ladder.mjs"
JOB="${XDG_STATE_HOME:-$HOME/.local/state}/progressive-batch/<job-name>"

node "$L" plan --total 32000                                       # 1, 10, 100, 1000, 10000, 32000; checkpoint at 100
# Free, local, non-destructive job:
node "$L" start --state "$JOB/ladder.json" --total 32000           # optional: --rungs 1,5,25,100,1000,32000
# Metered or destructive job (REQUIRED --metered or --destructive; next returns action=ask before rung 1):
node "$L" start --state "$JOB/ladder.json" --total 32000 --metered
node "$L" next --state "$JOB/ladder.json"                          # returns rung=1, size=1 first
node "$L" record --state "$JOB/ladder.json" --processed 1 --written 1 --errors 0 --cost 0.01 --seconds 4 --sample-ok yes
node "$L" next --state "$JOB/ladder.json"                          # returns rung=10, size=9 next
node "$L" record --state "$JOB/ladder.json" --processed 9 --written 9 --errors 0 --cost 0.12 --seconds 40 --sample-ok yes
node "$L" status --state "$JOB/ladder.json"
```

Only when `next` returns `"action": "ask"` (either a pre-run gate on a
`--metered` job or the scale checkpoint) and the user says yes:

```bash
L="<this skill's folder>/scripts/ladder.mjs"
JOB="${XDG_STATE_HOME:-$HOME/.local/state}/progressive-batch/<job-name>"
node "$L" approve --state "$JOB/ladder.json"                       # refused unless an ask gate is due
```

`ladder.mjs` exit codes: `0` command succeeded / rung passed, `1` rung failed
(fix and retry the same rung), `2` unknown flag, invalid boolean, bad
argument, or damaged/incomplete state file (refuses `finished` unless
completed coverage equals `total`).

The default rungs are `1, 10, 100`, then tenfold until the total (10 or fewer
items runs `1, <total>` with no checkpoint unless `--metered` is passed). For an
expensive or risky job, pass custom ascending rungs starting with `1` and ending
with `total` via `--rungs 1,5,25,...` (for any `total > 10`, the checkpoint is
the last non-final rung `<= 100`, or rung `1` on a two-rung plan such as
`1,50000`, so large custom ladders never bypass approval). Pass `--rung N` on
`record` to assert the exact expected rung explicitly.

`record` refuses a skipped rung and fails a rung when:

- `--processed` does not match the rung's exact `size` returned by `next`;
- `--written` (items with verified output in the destination) is not
  `--processed` minus `--errors`;
- more than 2% of items errored;
- `--sample-ok yes` was not recorded.

Omit `--cost` only when cost is unknown (never fake `0`): `estimate` reports
`costKnown`, `spentComplete`, `secondsComplete`, `unpricedAttempts`, and
`spentTotal` (the known subtotal across all attempts, including failed ones;
missing `--seconds` on any attempt marks `secondsComplete: false` and
`remainingMinutes: null`). Unit cost and time
projections include **all** priced attempts on rungs that eventually passed, so
retried rungs never understate the remaining bill. When any attempt is unpriced
(`spentComplete: false`), disclose the missing attempts before quoting spend.

## Each rung

1. **Snapshot the rung's target IDs before running.**
2. **Run the rung's items only**, skipping items already completed.
3. **Verify outputs by the rung's item IDs and expected fields/content** — count
   that exact set of verified outputs as `--written`. (A destination row/file
   count delta is valid only for isolated, append-only jobs; in-place backfills
   and file replacements leave total counts unchanged, and concurrent writes
   skew deltas.) A script that exits `0` and prints "done" is not evidence; the
   destination is.
4. **Read a random sample** (all 1 on rung 1, 3 on small rungs, 5–10 on large
   ones). Check fields, values, links, and text. For judgment work, read them
   as the user would. If scores look identical across items, a heuristic is
   doing a judge's job (see `regex-discipline`).
5. **Record the rung** with its measured cost and seconds (or omit `--cost` if
   unmeasured) so the checkpoint estimate is grounded.

For output that takes judgment, optionally grade the sample with a model from
**another provider** in `config/models.json` (pass `--exclude-provider <worker-lab>`
and a bare roster model id such as `claude-opus-5-5` or a role such as
`writer` / `reviewer` / `judge`):

```bash
J="<this skill's folder>/scripts/judge.mjs"
node "$J" --task "one-paragraph summaries of each scanned letter" \
  --questions "Is it one paragraph of plain English?;Does it name who wrote the letter and when?" \
  --exclude-provider openai --model claude-opus-5-5 \
  out/letter-0412.md out/letter-0907.md out/letter-1311.md
```

`judge.mjs` sees only the files you pass, sends at most 10 items (each capped
at 6,000 chars) and 8 questions in one request (no retry). Without `--yes` it
prints what would be sent, to which model and provider, and exits `3`: ask
the user before sending sample data to a paid external API, then rerun with
`--yes`. It passes (exit `0`) when every question gets yes on at least 70% of
items (`--pass`), exits `1` on quality fail, and exits `2` on bad arguments,
missing files, or missing install-tree errors. If the model declines, tell the
user; never switch models on your own.

## The one checkpoint

After the checkpoint rung passes, stop once and show the user:

- the receipts so far (`status`): items, errors, what the samples showed;
- the estimate for the rest: remaining items, `spentTotal` (noting
  `spentComplete` and any `unpricedAttempts`), and projected remaining
  cost/time (if `costKnown` is `false` on a metered job, measure cost first
  rather than presenting `$0`);
- your recommendation, or the problem the small rungs found.

Ask one plain question: "Good to run the remaining 31,900?" On yes, run
`approve` and finish the job without asking again: keep verifying outputs and
sampling at every rung, stop only on a failed rung or a hard blocker (expired
credentials, exhausted rate limit, corrupt input), and say "done" only when
`next` says `finished` (and if `finished` reports `errored > 0`, rerun or
explicitly list every missing errored item before calling the job complete).

Start metered or destructive jobs (anything that sends, publishes, deletes, or
replaces user files) with `--metered` so `next` asks before rung 1 (replace
files via write-beside-and-swap after verification). If the user already said
"just run it all" upfront on a free local job, that counts as the checkpoint
yes — still run `approve` when `next` returns `ask`, and keep every rung's
verification checks. On metered jobs with non-trivial projected spend, still
surface the measured cost estimate at the checkpoint before continuing.
If they say "only a sample", stop there.

## What the job's script needs

1. **Resume:** progress in a state file so restarts skip finished items.
2. **Idempotence:** running an item twice yields the same result, no duplicates.
3. **Per-item failure handling:** log bad items and continue; one failure never
   kills the run.
4. **Backoff** on 429/5xx: start ~10s, double each time, cap at 5 minutes.
5. **Regular saves:** flush/commit every 20–50 items.
6. **Dry run** for metered APIs.
7. **Isolated worker per item** (or small pool) for model work: one long agent
   turn over thousands of items runs out of context.

No resume and no idempotence means it is not ready to run at scale.

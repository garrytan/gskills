---
name: model-bakeoff
version: 1.0.0
description: |
  Find out which model is actually best at one of your own real tasks. Every
  model answers the same task, then every model judges all the answers
  blind, scoring five dimensions; the result is a leaderboard corrected for
  lenient judges and a table of which models rate their own answers above
  what their peers give them. Models come from the roster; there's a hard
  output-token ceiling, an optional dollar estimate, and confirmation before
  paid calls. Use model-bakeoff to
  choose which model performs a prompt best; use cross-modal-eval when grading
  an existing draft or plan.
triggers:
  - "model bakeoff"
  - "which model is best for this"
  - "compare models on my task"
  - "blind test the models"
  - "should I switch models"
  - "run a bake-off"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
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
    any_of_min: 2
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: OPENAI_API_KEY
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: GEMINI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: XAI_API_KEY
---

# Model bake-off: a blind panel on your own task

Public benchmarks say which model is best at the benchmark. Whether a new
model is better at writing your briefings, triaging your inbox or answering
in your voice is a different question, and the cheapest honest answer is a
blind comparison on a real task. Use this when a new model comes out, when
choosing the model for a recurring job, or when the user asks "is X actually
better for this?"

## How it works

1. **Every model answers** the same task prompt.
2. **Every model judges** all the answers, its own included, without knowing
   which is which: answers receive randomized blind labels (A, B, C, ...) and
   their presentation order is counterbalanced (rotated) across judges to cancel
   position bias.
   Each judge scores every answer from 1 to 10 on instruction fidelity,
   reasoning, fit to the voice and format asked for, specificity and
   judgment.
3. **Scores are combined** two ways: the raw mean, and an adjusted mean that
   puts every judge on the same scale: each score has that judge's own
   average taken out and is divided by how widely that judge spreads its
   scores, then put back on the panel's overall average and spread so it reads
   like a score. So neither a
   generous judge nor one that spreads its scores widely decides the result:
   each judge's ordering counts the same. The receipt also lists each judge's
   leniency (how far its average sits above or below the panel's).
4. **Self-rating**: each model's score for its own answer against the mean its
   peers gave the same answer. A model that rates itself more than a point
   above its peers is flagged.

## Write the task

One self-contained Markdown file, the way the job would really ask: the
instructions, the voice and format rules, and the context the model would
have (pasted, not linked). Use a real task with the user's private details
replaced by placeholders; the whole file goes to every provider in the panel.
Under 20,000 characters.

## Run it

**Prerequisites:** Node.js 20.11+ and a full gskills checkout/install (the
helper imports `lib/models.mjs` and `config/models.json`). **Provider API
keys:** Only providers included in the run need keys:
`anthropic` -> `ANTHROPIC_API_KEY`, `openai` -> `OPENAI_API_KEY`, `google`
-> `GEMINI_API_KEY`, `xai` -> `XAI_API_KEY`. The script preflights required
keys before asking for `--yes` or making any paid call; pass `--models` to
run with fewer keys.

Resolve the helper from this skill's installed directory:

```bash
B="<this-skill-dir>/scripts/bakeoff.mjs"
node "$B" task.md                                         # preflights keys + shows plan; no paid call
node "$B" task.md --models claude-opus-5-5,gpt-6.2-sol --prices prices.json --max-dollars 5
node "$B" task.md --models claude-opus-5-5,gpt-6.2-sol --prices prices.json --max-dollars 5 --yes --out bakeoff.json
```

The models are the `panel` in [config/models.json](../../config/models.json)
(one per lab), or `--models` with roster ids or roles, 2 to 8 of them. Edit
the roster, or point `GSKILLS_MODELS_FILE` at your own copy, to add a model.

**The cost cap & token limits.** Each model makes two calls: one answer (default
4,000 output tokens, tunable with `--answer-tokens N`) and one judging call
(default 2,000 output tokens, tunable with `--judge-tokens N` for long or
reasoning-heavy runs). Those output limits are sent with every request, so the
output-token ceiling in the plan is a hard bound (`--max-output-tokens`
refuses a run above a total you set). Truncated replies keep their text in the
`--out` receipt and are labelled `hit the output limit`. Without `--yes` the
script only shows the plan. Prices change, so supply current per-million-token
prices via `--prices` for a rough dollar **estimate** (not a billing maximum,
since input tokens vary by tokenizer); decline hard-dollar-budget guarantees
unless a real upper bound exists.

```json
{"claude-opus-5-5": {"input": 1.0, "output": 2.0}, "gpt-6.2-sol": {"input": 1.0, "output": 2.0}}
```

(Placeholder numbers, not real prices: fill in today's from each provider; keys match canonical model IDs or roster role names.) Show the user the plan and
ask before the first paid call; always pass `--out bakeoff.json` with `--yes` so answers, per-dimension scores, and judge notes are saved instead of discarded. **Exit codes:** `0` leaderboard printed; `3` plan shown (waiting for `--yes`); `1` refused/failed (missing keys, over cap, or <2 usable answers/judges); `2` usage error.

## Reading the result

```
| Rank | Model | Adjusted | Raw | Judges | Self minus peers | Self-rating |
```

- When the adjusted and raw columns rank the models differently, one judge's
  wide spread of scores was carrying the raw ranking; read that judge's notes
  before trusting either.
- Top frontier models often land within a few tenths of each other. A gap
  of 0.1 or 0.2 on one task is noise: run two or three different real tasks
  before switching anything.
- Look at the dimension the job cares most about (in the receipt's
  judgments), not only the total. For a job with strict rules, instruction
  fidelity matters most.
- The self-rating column describes how each model scores itself against
  how its peers score it. It is a useful hint about self-assessment, not a
  measured test of whether a model catches its own mistakes.
- The `--out` receipt (readable by you only) keeps every answer, every
  judge's scores and notes, the blind map and any provider error text. A
  failed run prints only each model's status. If the receipt can't be
  written, it is saved to a private (`0600`) file in the system temp folder
  and the run names it; if that fails too, the default is a status-only error
  so model answers are not dumped into harness logs (pass `--stderr-fallback`
  only if you explicitly opt in to printing the full result to stderr). Read the top answers yourself
  before recommending a switch.

## Rules

- A model that declines to answer or to judge is recorded as declined and
  left out. Never swap in another model to get past a refusal, and never
  reword the task to get around one.
- Judging needs at least two usable judges, and the board needs at least
  two answers.
- The task goes to every provider in the panel: no private data the user
  hasn't agreed to send.
- One request per call, no automatic retry, so the plan's ceiling holds.

---
name: fail-improve-loop
version: 1.0.0
description: |
  Shrink the work a model does in place of code. When deterministic code (a
  parser, a regex, a matcher) fails and a model fills in, log the input and
  the model's answer; then regularly turn the most common logged cases into
  new code plus tests, checked by a person, so the model is needed less each
  round. Includes the logger and a weekly report of how much code handles.
triggers:
  - "fail improve loop"
  - "the model keeps handling what the regex misses"
  - "log the fallback cases"
  - "make the parser learn from failures"
  - "replace the model fallback with code"
  - "how often does the fallback fire"
tools:
  - exec
  - read
  - write
  - edit
mutating: true
proactive: on-request
env:
  - GSKILLS_FALLBACK_LOG_DIR
---

# Fail-improve loop: the model teaches the code that replaces it

Many pipelines have the same shape: code handles the common cases (a regex
pulls an amount out of an email, a parser reads a date, a pattern sorts
senders), and a model handles whatever the code can't. Left alone, the model
stays in that seat forever, slower and costlier than the code, and a little
different every time.

The loop: every time the model stands in for code, log the input and its
answer. Every week or so, read the common cases, extend the code to handle
them, and turn each case into a test. The fallback fires less each round.
The model's main job becomes producing the examples the code learns from.

## 1. Log every fallback

Copy [scripts/fallback-log.mjs](scripts/fallback-log.mjs) into a
`scripts/` folder beside your pipeline (no dependencies), and wrap the
function:

```js
import { logCodeHit, logFallback } from "./scripts/fallback-log.mjs";

async function extractAmount(text) {
  const byCode = parseAmount(text);
  if (byCode != null) {
    logCodeHit({ skill: "receipts", fn: "extractAmount" });
    return byCode;
  }
  const byModel = await askModelForAmount(text);
  logFallback({ skill: "receipts", fn: "extractAmount", input: text, codeResult: null, modelResult: byModel, reason: "no amount pattern matched" });
  return byModel;
}
```

Logs go to `GSKILLS_FALLBACK_LOG_DIR` (default
`~/.local/state/gskills/fallbacks`), one folder per skill, created readable
by you only. Every logged field (input, both results, reason) is cut at 500
characters. If inputs can hold personal details, pass a `redact` function in
the options (`logFallback(entry, { redact })`): it runs on every field before
anything is written. Never copy a logged case into a test, commit or review
without checking it holds nothing private; rewrite it as a synthetic example
with the same shape.

Logging code hits too is what makes the rate measurable. For a very hot
path, call `logCodeHit({ skill, fn, sample: 10 })` on every hit: it keeps
about one in ten at random, and the report weights those and says they were
sampled. If your code already logs only one hit in ten itself, pass
`every: 10` instead: it weights each row by ten and samples nothing more.

## 2. Watch the rate

```bash
L=skills/fail-improve-loop/scripts/fallback-log.mjs
node $L stats --skill receipts       # per function and week: calls, share handled by code, fallbacks
```

## 3. Improve, on a schedule

Weekly, or when a function passes about 20 new fallbacks:

1. **Pull the cases:** `node $L cases --skill receipts --fn extractAmount`
   gives the distinct inputs with the model's answers.
2. **Group them by shape.** "Totals written as words", "amounts after
   'reached'", "European decimal commas". Ignore one-off oddities.
3. **Check the answers.** The model's answer is a draft, not ground truth.
   Read each case you will turn into a test and confirm the expected value
   from the input itself; drop cases you can't confirm.
4. **Extend the code** for the biggest groups. Add patterns or branches;
   don't remove working ones.
5. **Turn every confirmed case into a test**, and run the whole suite, old
   cases and new. Never ship a change that breaks an existing test.
6. **Ship it as a normal change** (a commit or pull request the user can
   review) with the before and after code share.
7. **Mark the cases handled:** `node $L handled --skill receipts --fn extractAmount --through <time of the newest case you used>`
   records a marker, so `cases` lists only newer ones and says how many older
   ones it left out; `cases --all` lists those too. The log itself is never
   rewritten, so the weekly numbers keep every call.

When a group needs real judgment (tone, intent, a summary), it stays with
the model. The goal is code for everything that has a rule, not zero model
calls.

## 4. Where it fits

Use this loop when there is a deterministic step with a model fallback and
the same kinds of inputs keep coming back: extracting amounts, dates and
names; classifying senders; parsing semi-structured messages or feeds;
cleaning up titles. It pairs with `regex-discipline`, for when a pattern is
the wrong tool to begin with.

## Safety

- Every improvement is a reviewable change with tests; nothing rewrites
  production code unattended.
- Additive changes only; a regression gets reverted, not patched over.
- The log holds real inputs: keep it private, redact what you can, and
  delete the log when you no longer need it.
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use for recording repeated agent/tool fallbacks into a structured improvement log and turning top patterns into permanent fixes; not for scheduled cron diagnostics (`cron-doctor`).
- **Bounded redaction & deterministic sorting:** `node <this skill's folder>/scripts/fallback-log.mjs` enforces a 4 KB pre-redaction input cap, requires separator characters on `sk`/`pk` secret prefixes (avoiding false-positive redaction of ordinary words), supports deterministic `--sort time` ordering by `atMs`, and writes logs with owner-only permissions.
- **Close the loop:** Record root cause, recurrence count, and the concrete regression test or guard added once fixed.

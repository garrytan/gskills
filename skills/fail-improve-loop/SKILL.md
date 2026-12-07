---
name: fail-improve-loop
version: 1.0.0
description: |
  Shrink the work a model does in place of code. When deterministic code (a
  parser, a regex, a matcher) fails and a model fills in, log the redacted
  input and the model's answer; then regularly turn the most common logged
  cases into new code plus tests, checked by a person, so the model is needed
  less each round. Includes the logger, weekly report, and retention pruning.
  Not for model provider failover, scheduled job precheck gates
  (cron-script-first), or prompt-only output tuning (cron-feedback-loop).
triggers:
  - "fail improve loop"
  - "the model keeps handling what the regex misses"
  - "log the fallback cases"
  - "make the parser learn from failures"
  - "replace the model fallback with code"
  - "how often does the code-to-model fallback fire"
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

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires Node.js 20.11+ for `fallback-log.mjs` (non-Node pipelines
can append the same JSONL schema directly).

When deterministic code handles common cases and a model fills in the misses,
log redacted fallback cases and periodically graduate the highest-frequency
shapes into tested code so model share shrinks every round.

## 1. Log every fallback (fail-open I/O, fail-closed redaction)

Copy [scripts/fallback-log.mjs](scripts/fallback-log.mjs) from this skill's
installed directory into `./scripts/fallback-log.mjs` beside your pipeline (zero
dependencies). Logging **fails open** on disk/permission errors (warns once on
stderr and never crashes your production pipeline), handles circular objects
and `BigInt` safely, and **fails closed** on redaction: built-in
`defaultRedact` scrubs URL credentials, emails, and bearer/API tokens by
default, and custom `redact` functions **compose** with `defaultRedact`
automatically (so adding domain-specific phone/name/account-ID rules never
disables built-in token or URL-credential scrubbing; if either stage throws,
`"[redaction failed]"` is stored instead of raw text):

```js
import { logCodeHit, logFallback } from "./scripts/fallback-log.mjs";

const redactPii = (s) => s
  .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
  .replace(/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[phone]");

async function extractAmount(text) {
  const byCode = parseAmount(text);
  if (byCode != null) {
    logCodeHit({ skill: "receipts", fn: "extractAmount" });
    return byCode;
  }
  const byModel = await askModelForAmount(text);
  logFallback(
    { skill: "receipts", fn: "extractAmount", input: text, codeResult: null, modelResult: byModel, reason: "no amount pattern matched" },
    { redact: redactPii }
  );
  return byModel;
}
```

For high-volume code paths, pass `sample: 10` (logs ~1 in 10 with weight 10)
or `every: 10` (if the caller already samples). Logs go to
`$GSKILLS_FALLBACK_LOG_DIR/<skill>/calls.jsonl` (default
`~/.local/state/gskills/fallbacks`, owner-only `0700`/`0600`). Strings are
clipped at 500 chars and marked `"truncated": true` when cut.

**Non-Node JSONL schema** (append to `calls.jsonl` with UTC ISO-8601 `Z` timestamps; `cases`, `stats`, and `prune` parse timestamps with `Date.parse` and skip unparseable rows):
- Code hit: `{"t":"<UTC-ISO-Z>","fn":"<fn>","by":"code","w":1}`
- Model fallback: `{"t":"<UTC-ISO-Z>","fn":"<fn>","by":"model","input":"<redacted>","codeResult":null,"modelResult":...,"reason":"...","truncated":false}`

## 2. Check weekly code share

```bash
L="./scripts/fallback-log.mjs"   # or "<this-skill-dir>/scripts/fallback-log.mjs"
node "$L" stats --skill receipts
```

## 3. Improve, on a schedule

Weekly, or once a function passes ~20 new fallbacks:

1. **Pull cases sorted by frequency (or time):** `node "$L" cases --skill receipts --fn extractAmount` (or `--sort time` to inspect the chronological prefix before advancing `handled --through`)
   returns distinct redacted inputs sorted by `count` descending, with `firstAt`,
   latest `at`, `conflictingAnswers`, and `truncated`. *(Note: `cases` prints
   logged inputs into the transcript—ensure `redact` ran at capture time.)*
2. **Group by shape** (e.g. written numbers, European decimal commas). Ignore
   one-off oddities and inspect any case marked `truncated: true` or
   `conflictingAnswers > 0` carefully.
3. **Confirm expected answers independently.** The model's answer is a draft,
   not ground truth; drop cases you cannot verify from the input.
4. **Extend code additively** for the biggest confirmed groups without breaking
   existing paths.
5. **Add unit tests for every confirmed case** and run the full test suite.
6. **Ship as a reviewable change / PR** showing before/after code share.
7. **Advance watermark carefully:** `node "$L" handled --skill receipts --fn extractAmount --through <ISO>`
   hides every occurrence of that function with `Date.parse(t) <= Date.parse(through)`
   (pass the latest `at` of the last case you handled; occurrences logged after
   it still appear). Advance `--through` only across a contiguous prefix whose
   cases have an explicit disposition (fixed or consciously deferred); use
   `cases --all` to revisit deferred groups.

## 4. Retention & safety

- Every code upgrade is a tested, human-reviewed change—never rewrite
  production code unattended.
- Prune old logs only after previewing the exact cutoff and affected row count
  with `--dry-run` and getting user confirmation (Node callers and `fallback-log.mjs append --skill <S> --record '<json>'`
  share the lockfile with `prune`; if a non-Node producer appends directly to
  `calls.jsonl`, pause it during `prune` so concurrent lines are not lost):
  ```bash
  node "$L" prune --skill receipts --before 2026-01-01T00:00:00Z --dry-run
  node "$L" prune --skill receipts --before 2026-01-01T00:00:00Z
  ```
- Pairs with `regex-discipline` when a regex is the wrong tool to begin with.

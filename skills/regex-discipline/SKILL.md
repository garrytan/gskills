---
name: regex-discipline
version: 1.0.0
description: |
  Decide whether a regex, keyword list or scoring heuristic is the right tool
  before you write one. The model judges a real sample first; a pattern is
  earned only for a signal that holds on every item you read, that a machine
  emitted in one fixed shape, and that nobody could imitate to fool it.
  Anything that takes judgment (quality, importance, intent, tone, spam or
  not) stays with the model.
triggers:
  - "write a regex"
  - "should I use a regex for this"
  - "keyword filter to classify"
  - "heuristic to score these"
  - "auto-sort these with a pattern"
  - "filter these by keywords"
  - "pattern match to decide"
tools:
  - exec
  - read
mutating: false
proactive: event
---

# Regex discipline: judgment first, a pattern only when it has earned it

The reflex is to see text and a task and write a pattern straight away. The
discipline is to do the work as the model first, on real data, and turn into
a regex only the parts you have shown are mechanical. A pattern that tries to
make a judgment call rewards surface features (keywords, length, punctuation)
and misses the thing you wanted.

Apply this whenever you are about to write a regex, a keyword list, a weighted
score or a filter that decides something, whether or not the user asked about
regexes.

## The one question

Before any pattern, answer: **did a machine emit this exact string in one
shape, or could a person phrase it a hundred ways?**

- **A machine emitted it in one shape: a pattern is the right tool.**
  Timestamps in a known format, file extensions, a fixed subject prefix a
  calendar adds to invitation replies, an exact sender domain you have
  confirmed, a URL or ID shape, a front-matter fence, a bot's fixed template.
- **A person could phrase it many ways: the model decides.** Is this email
  important, is this clip good, is this the paragraph with the thesis, is this
  a real contact, is this title any good, what is the tone. A pattern here
  will score everything the same, or score the wrong things highly.

If you can't answer the question, you haven't read enough of the data yet.

## The adversary test

If the thing you would match is exactly what someone would imitate to get
through, a pattern is not a filter, it's a hole. "Action required", "verify
your account", "wire instructions" and "sign this document" are what a
phishing message writes on purpose. Telling a real request from a spoof takes
checking the sender's domain against the brand it claims, the thread's
history and the account's context, which is judgment.

## How a pattern gets earned

1. **Do the work by hand on a small real sample.** Read the items and make the
   calls yourself. For a big job, use the `progressive-batch` skill: 10 items,
   then more.
2. **Notice a tell that is truly mechanical:** it holds on every item you
   read, with no judgment in it, and you can state it exactly ("every
   transcript line starts with `[mm:ss]`").
3. **Then write the pattern**, to do that mechanical step cheaply, not to make
   the decision.
4. **Keep the decision with the model.** The pattern may narrow the
   candidates or format the result; the model still decides anything that is
   not mechanical.

Jumping to step 3 is the bug this skill exists to stop.

| Layer | Tool |
|---|---|
| Find or format the rote part | a pattern |
| Decide anything about meaning, quality or intent | the model |
| Prove a tell is rote before trusting it | the model, reading real samples |

## Red flags: you're about to write a premature pattern

- You're writing `score()` with keyword lists and weights to rank quality.
- You haven't read a representative sample of the data.
- The pattern decides something a sensible person would call a judgment call.
- You're reaching for it because it's faster than reading, not because the
  signal is rote.
- You're already waving away exceptions ("mostly it's...").
- What you match is what an adversary would write on purpose.
- You couldn't defend it against ten counterexamples you haven't looked for.

When a scoring step gives nearly every item the same top score, suspect a
pattern doing a judge's job.

## Green lights

- Extracting a format you've confirmed is consistent.
- Splitting on a known, stable delimiter.
- Detecting a file type from its first bytes.
- Formatting a value the model already chose (a slug from a title, trimmed
  whitespace).
- A pre-filter that only narrows candidates for the model, after you've
  checked it drops no real positives.

## Worked example

The user wants their inbox sorted into "needs a reply", "newsletter" and
"automated".

- Earned patterns: a sender like `noreply@` or `notifications@`, a
  `List-Unsubscribe` header, the exact prefix a calendar puts on invitation
  replies. Each is a machine-made string in one shape.
- Not earned: "can you talk this week", "following up", "urgent",
  "invoice attached". People write these a hundred ways, newsletters trip
  them constantly, and the last two are what a scam writes. These go to the
  model, with the sender's history from the user's notes as context.

Even the earned patterns are triage hints, not proof: a sender name, a
header or a domain can be forged. Use them to sort and to save the model
work, never as the reason to trust a message or to delete one.

## Hardening notes

- **Holdout benchmark bar and ReDoS guard:** Treat any proposed pattern as **advisory** until it passes a labeled holdout of `>=50` rows (`>=10` positives, explicit boolean labels, explicit `keep|exclude` mode) with zero dropped positives, positive `work_removed_pct`, and bounded per-row execution inside a `vm` timeout to prevent catastrophic backtracking (ReDoS).

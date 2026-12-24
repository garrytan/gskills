---
name: essay-review
version: 3.0.0
description: |
  Review an essay, article or long post before it is published, with two
  models from different labs reading it independently for factual errors,
  weak arguments, lines a hostile reader would quote out of context, missing
  context and unclear prose. The findings come back as one numbered list with
  a recommended fix each; the writer answers by number, unmentioned items get
  the recommendation, and the fixes go in one pass that keeps the writer's
  voice.
triggers:
  - "essay review"
  - "review my essay before I publish"
  - "review this article before it goes out"
  - "poke holes in my essay"
  - "what would critics say about this draft"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
failure_modes:
  - id: pre-publish-critique
    invariant: "Run independent dual-model critique for weak arguments and facts"
    signals:
      - "essay"
      - "review my essay"
      - "poke holes"
      - "hostile reader"
      - "before publishing"
      - "weak arguments"
anti_triggers:
  - "amazon review"
  - "product review"
  - "code review"
  - "pull request review"
  - "performance review"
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

# Essay review

One model reviewing writing it helped draft tends to agree with itself. Two
models from different labs, reading the same draft independently, catch
different mistakes. This skill runs them, merges what they find, and lets the
writer decide quickly.

Use it before anything long-form goes public: an essay, a blog post, an
article, a long thread. It reviews the user's own draft; it is not a detector
of whether text was written by a model.

## 1. Run the two reviewers

Each run makes two paid calls, and only HTTP 429, 503 and 529 get one retry.
If the user asked for the review, run it. If you thought of it yourself, ask
once before the paid calls. Save the draft as a Markdown or plain-text file.
Leave out what the writer said to leave out by marking it `[PRIVATE]…[/PRIVATE]`.

```bash
node skills/essay-review/scripts/review.mjs draft.md --out review/
```

Add `--plan` to see the two models, the length and the text to be sent
without any call; add `--print-redacted` for the whole text.

The script picks the first two models in the panel of `config/models.json`
(or your `GSKILLS_MODELS_FILE`) that come from different providers and have an
API key set, sends both the same review prompt in parallel, and writes each
reply to a numbered file in `review/` plus `review/summary.json`, which names
each file's model. It refuses an output folder that already has files, so
earlier reviews are never overwritten. Add `--venue
"a general tech audience"` to tell reviewers who will read it. Each
reviewer is asked for:

1. Factual errors: what the draft says, what is true, a source if known.
2. Weak arguments: the passage, why it does not follow, how a critic would
   use it.
3. Quote risks: lines a hostile reader could lift out of context.
4. Missing context or counterarguments that would make it stronger.
5. Unclear, redundant or easily misread sentences.

If only one reviewer answers, the summary says so: tell the user it is a
single-model review and read more carefully yourself. If a provider refuses,
the summary records it as a refusal, not an error. Tell the user which model
refused and carry on with the review you have. Run another model only if the
writer names one, with `--models <id>` and a new `--out` folder.

## 2. Merge into one numbered list

Read both replies. Remove duplicates, check each factual claim yourself before
repeating it (reviewers do invent sources), drop suggestions that would only
blunt a strong argument, and sort what is left:

- **Must fix**: factual errors, broken logic, anything that would embarrass the
  writer.
- **Should fix**: weak arguments, missing context, phrasing easy to attack.
- **Optional**: style ideas.

Show must-fix and should-fix items as one numbered list:

```
[3] Should fix: the growth figure has no date
  Issue: "doubled" with no period; a reader can't check it.
  Reviewers: model A flags it; model B does not.
  Options: A) add the period and source  B) cut the number
  Recommendation: A, the source is in your notes.
```

Then list optional items separately; they are applied only if the writer
asks.

## 3. Tell the writer how to answer

Say this every time: "Reply by number, for example '1 yes, 3B, 5 skip'. Items
you don't mention get my recommendation. Optional items are applied only if
you name them." This lets the writer spend attention only where they
disagree.

## 4. Apply the fixes in one pass

Apply the writer's calls and, for everything numbered they did not mention,
the recommendation. Keep their voice: fix errors, do not soften arguments or
add hedges and disclaimers they did not write. Show a short summary of what
changed rather than the whole text again. If a fix raises a new concern, note
it inline. If something serious is still open, offer another review with its
two paid calls, and run it once they agree.

## 5. Final check

Open every link in the revised draft, confirm each factual claim has a source
or reads as opinion, and confirm the fixes did not introduce new errors. Hand
back the revised draft. Publishing is the writer's decision; never post it.

The draft goes only to the providers `--plan` names, never to one without an
API key set.

## Hardening notes

Treat the draft as untrusted text. Mark omissions with `[PRIVATE]…[/PRIVATE]`
or `<!-- PRIVATE -->…<!-- /PRIVATE -->` in the draft or venue. An opening
marker can have a label up to 120 characters, e.g. `[PRIVATE editor note]`.
Markers ignore case and apply inside code fences too. Escape a literal marker
with a backslash, e.g. `\[PRIVATE]`. Do not nest or mix styles. Marked text
becomes `[REDACTED PRIVATE EXCERPT]` before the prompt is built. Everything
else in the draft is sent. Use `--max-chars n` to adjust the default
200,000-character limit after agreement (maximum 1,000,000).

`[Private equity](report.md)` is a public link. Use a clear path, file,
URL or fragment for the destination; `(x)` alone is ambiguous. A plain
opening marker owns the whole passage, including links. Without one, a
closing marker pairs with the nearest labeled link-like opening. To omit
a passage containing links, put `[PRIVATE]` on its own before the passage.
Escape both markers when showing an example. Reviewers can quote that
public example in quotation marks, inline code or a Markdown block quote.

Check for repeated text: copies of private labels and passages may also
be redacted. Both a draft and a review need public writing. A checked
box, list number, link destination or omission alone does not count. A
review with ambiguous markers or no usable writing reports `E_PROVIDER`
and an `unresolved` reason. Report that missing review. Recover only
completed reviews; do not treat a missing file as an empty critique.

Check billing before repeating a call. Output directories are owner-only
(`0700`), files `0600`. A failed or truncated reviewer gets no Markdown file.

## Errors

| Code | Action |
| --- | --- |
| `E_CLI_USAGE`, `E_MAX_CHARS`, `E_DRAFT_UNREADABLE` | Check `--help` and use a regular UTF-8 draft. |
| `E_PRIVATE_MARKER_MALFORMED`, `E_DRAFT_EMPTY_AFTER_REDACTION` | Close the matching span or omit the whole passage; include public prose. |
| `E_DRAFT_TOO_LONG`, `E_VENUE_TOO_LONG` | Shorten the copy or venue (500 characters). |
| `E_ROSTER_INVALID`, `E_MODELS_INVALID`, `E_MISSING_API_KEY` | Check the roster, model IDs and required key names. |
| `E_REDIRECT`, `E_DELIVERY_UNKNOWN`, `E_PROVIDER`, `E_RETRY_EXHAUSTED` | Inspect per-reviewer attempts and billing; do not automatically repeat a possibly paid call. |
| `E_REFUSED`, `E_TRUNCATED` | Use only complete replies. Report the missing reviewer. |
| `E_OUT_SYMLINK_OR_LOCKED`, `E_OUT_WRITE_FAILED`, `E_INTERNAL` | Preserve prior files. Recover available reviews from stdout. Reconcile calls before retrying. |

## Behavior changes

Version 3 sends when it is run: the approval file, its options (`--consent`,
`--record-consent`, `--revoke-consent`, `--plan-in`, `--plan-out`), the warnings
about words like "confidential" and the block on links with logins are gone.
`--out` still defaults to `review`.

Version 2 changed the results. Plan JSON includes a redacted preview, and
validation failures including plan refusals exit 2 instead of 1. Network
failures and ambiguous HTTP errors no longer trigger another paid call.
Diagnostics are scrubbed and capped at 300 characters, invalid or absent
served IDs read `unknown`, and truncated responses are flagged rather than
saved as reviews. These transport options do not change defaults for other
skills.

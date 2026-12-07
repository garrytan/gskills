---
name: govuk-style
version: 1.0.0
description: |
  Rewrite or score a report, briefing, memo, status update, or documentation
  against the GOV.UK plain English style guide: conclusion first, active voice,
  everyday words, sentence-case headings, clean lists, no unnecessary emphasis,
  and no Latin abbreviations, preserving every fact and nuance. Not for personal
  essays, posts, or speeches with a voice (essay-review) or structural
  findings-vs-Methodology conversion (declarative-document-voice).
triggers:
  - "govuk style"
  - "gov.uk style guide"
  - "govuk rewrite of this report"
  - "plain english rewrite of this report"
  - "plain english scorecard for this report"
  - "score this write-up against gov.uk"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Plain English in the GOV.UK style

Text a reader skims to make a decision should be clear on the first read. Plain
does not mean dumbed down: preserve every number, caveat, actor, and
qualification; remove only what slows comprehension.

Use when the user asks for GOV.UK style, plain-English editing, or a clarity
scorecard on reports, memos, status updates, or documentation. **Not for:**
essays, posts, speeches, or jokes meant to carry a personal voice
(`essay-review`), or structural conversion that splits findings from a
Methodology appendix (`declarative-document-voice` — run that first for
structure, then `govuk-style` for sentence-level plain English).

**Prerequisites:** Standalone (`brain_mode: none`). The self-contained check
script requires Node.js 18+ (or Bun) with zero external dependencies. Resolve
`<skill-dir>/scripts/plain-check.mjs` relative to this `SKILL.md`.

## 1. Fix the structure first

- Lead with what the reader needs to decide or know (document, section, and
  paragraph level; defer to `declarative-document-voice` when separating
  findings from Methodology).
- One topic per paragraph and one idea per sentence.
- Replace abstractions with specific numbers, names, and dates; delete filler.

## 2. Sentences and word choice

- Active voice with a named actor ("the team checked the figures", not "the
  figures were checked").
- Aim for 15-20 words per sentence; keep sentences to **25 words at most**.
- Prefer everyday words ("use" not utilise/leverage, "help" not facilitate,
  "about" not in relation to, "to" not in order to, "start" not commence,
  "enough" not sufficient; never "impact" as a verb).
- Spell out Latin abbreviations and "via" ("for example", "that is", "and so
  on", "through").

## 3. Formatting

- Sentence case for titles, headings, and table headers; no trailing full stop
  or colon on headings.
- **Clean lists:** introduce bullet lists with a lead-in line ending in a colon,
  start fragments lowercase with parallel phrasing and no trailing full stops,
  or use full sentences throughout.
- **Emphasis:** remove bold and italic emphasis when GOV.UK house style is
  requested (except literal UI control labels). On generic plain-English edits
  of structured reports, keep structural list lead-ins (such as `## Methodology`
  labels) unless the user asks for strict GOV.UK formatting.
- No ampersands in prose; no exclamation marks; descriptive link text (never
  "click here" or "read more").
- Dates in UK form ("4 June 2026") when matching full GOV.UK house style unless
  the user specifies another regional convention.

## 4. Run the check script

```bash
node <skill-dir>/scripts/plain-check.mjs report.md --json --max-words 25
```

Both `--json` and `--max-words 25` are optional and may be omitted for plain
line output at the default 25-word limit.

The script flags candidate issues by line: sentences over `--max-words`
(default 25), likely passive voice (regular `-ed`/`-en` and common irregular
participles), plain-words jargon (including `impact`/`impacts`/`impacted`/
`impacting` as a verb), Latin abbreviations including `via`, ampersands,
bold/italic emphasis, title-case headings, trailing full stops or colons on
headings, style issues inside headings, generic Markdown link text, and
exclamation marks. It skips frontmatter, fenced code blocks (``` and `~~~`),
Markdown tables (with or without outer pipes), blockquotes, and inline code.
Read each flag and judge in context; exit code 2 means bad CLI arguments or an
unreadable file.

## 5. Score mode

Score each of the 10 criteria from **0 to 10** (total out of **100**), quoting
the offending line for any score below 8:

1. **Floor:** Conclusion comes first in the document and each section.
2. One idea per sentence.
3. Active voice with a named actor.
4. Everyday words, no jargon or buzzwords.
5. Sentence length (25 words at most).
6. No unnecessary emphasis formatting (bold/italics).
7. Sentence-case headings (no trailing stop/colon) and clean lists.
8. Specific numbers, names, and dates instead of abstractions.
9. No words left to cut (10 = tight, 0 = bloated).
10. **Floor:** A non-specialist can follow it in one read.

**Pass/fail rule:** Each floor (items 1 and 10) fails below **7/10**. The
document **passes** only when total **>= 70/100** AND **both floors >= 7**.
*(Borderline example: total 78/100 with item 1 = 6 and item 10 = 8 -> FAIL
because floor 1 is below 7.)* Return the scorecard, both floor verdicts, the
total, the single highest-impact rewrite, and offer a full rewrite.

## 6. Rewrite mode

Return pasted-text rewrites in chat by default. For file inputs, return the
rewrite in chat or write to an unused sibling file (for example
`<name>-plain.md`) only with the user's agreement — never overwrite the
original unless asked. Keep every fact, number, actor, caveat, qualification,
and link intact. Summarize what changed rather than printing both versions.
Re-run `plain-check.mjs` on the rewrite and fix confirmed flags while keeping
justified exceptions (such as literal UI button labels).

Before: "It should be noted that, going forward, the team will seek to leverage
three robust tools in order to cut review time from two days to one."
After: "The team will try to use three tools to cut review time from two days to
one."

## Source

Adapted in our own words from the Government Digital Service GOV.UK style guide
(Open Government Licence v3.0; see `THIRD_PARTY_NOTICES.md`).

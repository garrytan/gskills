---
name: compendium-format
version: 1.0.0
description: |
  The shape for a plan, proposal, memo, brief, research write-up or dossier,
  whether you are writing it fresh or reordering one that buries the point:
  the decision or ask first, so a busy reader who stops after the top still
  knows what to do; then an action list that works on its own; then the
  options and the one tradeoff that matters. Notes, sources, method,
  corrections and a kit to redo the work all move below a rule into an Errata
  section at the end, never in the body.
triggers:
  - "write this up as a plan"
  - "recommendation first"
  - "lead with the decision"
  - "reorder this memo for a busy reader"
  - "move the research notes to the end"
  - "turn the research into a briefing"
  - "add an errata section"
tools:
  - read
  - write
mutating: false
proactive: event
---

# Compendium format

Use this shape for every plan, proposal, memo, research write-up, briefing and
dossier on a topic (a trip, a purchase, a vendor choice, a technical decision).
When someone hands you an existing document that buries the point, reorder it
into this shape without dropping anything: what does not belong in the body
moves to Errata.

The reader should know what to do after the first screen, and a stranger should
be able to rebuild the work from the bottom of the page.

Process notes are not worthless; they are misplaced. Keep them out of the body
and keep all of them at the end.

## The body, in this order

1. **The recommendation.** What to do, concretely: times, places, numbers,
   names of products or options. First thing on the page.
2. **What someone else needs to act.** The list a third party could book, buy or
   execute without reading anything else.
3. **The options.** The real alternatives, so the choice stays open.
4. **The tradeoff,** if exactly one matters: name it, decide it, one sentence on
   why.
5. **Open questions,** only those that block progress.
6. A horizontal rule, then **Errata**.

Deeper research lives in a linked page, never inlined above Errata.

## Kept out of the body

- Counts of what was gathered ("reviewed 140 listings").
- How the research ran: tools, queries, passes.
- Organising the page by confidence tiers. Mark a single item UNCONFIRMED inline
  where it matters, and keep the full table for Errata.
- Revision narration ("an earlier version said...", "this changes the picture").
- Self-reference ("this document", "as noted above").
- Score columns invented to look rigorous.
- Hedges that defer the call. Make the call and note the risk in one line.

Every item on that list is required in Errata.

## Required in the body

- The answer on the first screen.
- Plain words: "book these", not "the recommended allocation".
- Every hard constraint the user gave, visibly honoured; when something collides
  with a fixed commitment, say what not to book.
- Facts checked against a source, not remembered.

## Errata, in six parts

1. **What we know and how sure.** For each load-bearing claim: verified,
   single source, inferred or unverified, and what would upgrade it.
2. **Source order.** Numbered in the order found, because order shaped the
   conclusions: what it was, what it added, what it contradicted.
3. **Corrections.** Each wrong call along the way, its cause and its fix. Never
   fix a mistake quietly; if the user caught it, say so.
4. **Notes on method.** Framing, revision history, counts, tiers: everything
   exiled from the body, written plainly.
5. **Reproduction kit.** Enough for another agent with no access to this
   conversation: every input with exact identifiers (URLs, file paths, page
   names), literal commands, tools and versions, environment variable names
   (never values), every user constraint word for word with its date, any
   ranking criteria and weights, and what could not be retrieved and why.
   Exact never means secret: drop any login or token from a URL, leave out
   signed or private share links, and describe a private identifier (an account
   number, someone's address) by what it is. If the user needs the exact value
   to redo the work, it stays in their private notes, not in a page they share.
6. **Open threads.** Unverified claims and things that will change, with when to
   check again.

## Frontmatter for a brain page

```yaml
---
title: "<Subject>: <what this is> (<dates or scope>)"
type: project
subtype: plan
status: active
audience: [who reads and acts on this]
---
```

Use canonical `type: project` (with `subtype: plan`) for plans, or
`type: analysis` (with `subtype: compendium` or `subtype: brief` for topic
files; never a file on a private person). Keep any privacy label the source material
or the folder already carries; a page with no label is private, and nothing is
cleared for publishing by leaving a label out.

## Before handing it over

- The first screen holds the recommendation.
- No sentence above the rule describes the research process.
- The action list works on its own.
- Every hard constraint is visible, with collisions named.
- Errata has all six parts, and the reproduction kit uses literal paths and
  commands, not descriptions of them.

## Hardening notes

- **Output and secret hygiene:** Return formatted Markdown in chat by default; ask before creating or overwriting files. Strip API keys, tokens, passwords, private keys, and signed URLs from every Errata reproduction kit—even in private drafts—referencing environment variable names instead.
- **Provenance integrity:** When reordering an existing draft, never invent missing search counts, tool commands, or source discovery order; write `not recorded in source draft` and mark unverified claims `UNCONFIRMED` inline.

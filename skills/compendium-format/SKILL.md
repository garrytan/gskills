---
name: compendium-format
version: 1.0.0
description: |
  Format a decision proposal, vendor brief, operational plan, or logistics
  packet handed to someone who must execute: put the concrete recommendation
  and standalone action list on the first screen (~25 lines), keep real options
  and the single key tradeoff visible, and move provenance, corrections, and a
  secret-redacted reproduction kit below a rule into a six-part Errata section.
  Not for analytical findings reports (declarative-document-voice), multi-source
  research folders (research-compendium), pasteable brain action plans
  (brain-plan), factual corrections or standalone published-article correction
  notices (fact-check), or short status updates.
triggers:
  - "compendium format"
  - "write this up as a plan, recommendation first"
  - "write this up as a decision plan"
  - "decision packet with action list"
  - "decision brief with reproduction kit"
  - "vendor proposal recommendation first"
  - "logistics packet someone else can execute"
  - "move research notes under a closing methodology and source appendix"
tools:
  - read
  - write
mutating: false
proactive: on-request
---

# Compendium format

Use this shape for **decision and action packets** handed to a reader who must
act: operational plans, vendor/purchasing proposals, and trip or logistics
packets. When reordering an existing draft that buries the call, preserve its
facts and move process material into **Errata**.

**Output safety (`mutating: false`):** Return the formatted Markdown **in chat
by default**. Ask before creating any new file (e.g. `<name>-compendium.md`) or
companion research page, previewing the exact path(s), and obtain separate
explicit consent before overwriting any existing file.

**Not for:** analytical or data findings reports using `## Bottom line` and
`## Methodology` (`declarative-document-voice`), multi-source research folders
(`research-compendium`), pasteable GBrain execution plans (`brain-plan`),
factual verification/corrections (`fact-check`), archive consistency audits
(`back-catalog-check`), or short one-paragraph updates.

**Prerequisites:** Standalone (`brain_mode: none`, no GBrain required); works
in plain Markdown with no external tools.

## The body, in this order

Keep the **first screen (~25 lines)** focused on items 1–2 (Recommendation and
standalone Action list); items 3–5 (Options, Tradeoff, Open questions) follow
immediately above the rule:

1. **Recommendation.** Concrete call: dates, places, numbers, exact product or
   vendor names, every hard constraint visibly honoured (name any collision
   explicitly: "do not book X because Y"). Plain words ("book these", not
   "the recommended allocation").
2. **Action list.** Everything a third party needs to book, buy, or execute
   without reading the rest of the document.
3. **Options.** Real alternatives kept visible so the decision stays inspectable.
4. **Tradeoff** (if one dominates): name it, make the call, one sentence why.
5. **Open questions.** Only items that block execution.
6. Horizontal rule (`---`), then **Errata**.

Raw research notes longer than one screen belong on a linked companion page
(e.g. `<slug>-research-notes`, created only with user approval) referenced from
Errata part 2, never inlined above the rule. Any companion page MUST inherit at
least the plan's `visibility: private` restriction, and a public plan must NEVER
link to a private companion page.

## Kept out of the body

**Move to Errata (below `---`):**
- Research counts ("reviewed 140 listings") and how searches ran (tools, queries, passes).
- Full confidence-tier tables (mark an unverified item `UNCONFIRMED` inline
  where it matters, and put the full table in Errata part 1 only).
- Revision history ("an earlier draft said...").

**Delete outright (neither in body nor in Errata):**
- Self-reference ("this document", "as noted above").
- Score columns invented to look rigorous.
- Hedges that defer the call (make the call and state the risk in one line).

Verify every factual claim against a source rather than recalling from memory.

## Errata, in six parts

For reorders of existing prose where parts of the audit trail were not
captured, write `none` or `not recorded in source draft` — **never invent
commands, source order, or history**.

1. **What we know and how sure.** Per load-bearing claim: verified, single
   source, inferred, or unverified (full confidence-tier table lives here),
   plus what would upgrade it.
2. **Source order.** Numbered in discovery order (linking any approved companion
   research page): what it was, what it added, what it contradicted.
3. **Corrections.** Wrong calls along the way, cause, and fix (note when the
   user caught it).
4. **Notes on method.** Framing, revision history, and search counts moved out
   of the body.
5. **Reproduction kit.** Exact inputs (URLs, file paths, page names), command
   templates, tool versions, environment variable *names* (never values), dated
   verbatim user constraints, ranking criteria/weights, and retrieval gaps.
   **Strict secret redaction (private AND shared artifacts):** strip API keys,
   tokens, passwords, private keys, signed share URLs, and sensitive account
   identifiers before writing ANY copy — private notes and companion pages
   included. Reference an environment-variable name or secret-store entry
   instead of preserving raw credentials.
6. **Open threads.** Unverified claims and time-sensitive items, with recheck dates.

## Canonical Markdown skeleton

```markdown
# <Decision or Action Packet Title>

## Recommendation
<Concrete call in plain words with dates, numbers, and hard constraints honoured.>

## Action list
1. <Step a third party can execute without reading further>

## Options
- **Option A (recommended):** <facts>
- **Option B:** <facts>

## Tradeoff
<Single dominating tradeoff and one-sentence reason for the call.>

## Open questions
- <Blocking question only, or "None.">

---

## Errata

### 1. What we know and how sure
### 2. Source order
### 3. Corrections
### 4. Notes on method
### 5. Reproduction kit
### 6. Open threads
```

## Optional frontmatter (only when saving to GBrain)

Skip for standalone Markdown. When saving to GBrain (separate user-approved
save step; check for target slug collisions first — e.g.
`projects/<slug>` or `analyses/<slug>` — and disclose GBrain's default paid
fact extraction before the first save), include `visibility: private` on
non-public plans:

```yaml
---
title: "<Subject>: <what this is> (<dates or scope>)"
type: project
subtype: plan
status: active
visibility: private
audience: ["<who reads and acts on this>"]
---
```

Use canonical `type: project` (`subtype: plan`) for plans or `type: analysis`
(`subtype: compendium` or `subtype: brief`) for topic briefs; never create a
compendium page about a private person.

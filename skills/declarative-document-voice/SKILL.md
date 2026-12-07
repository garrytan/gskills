---
name: declarative-document-voice
version: 1.0.0
description: |
  Restructure an analytical report, data memo, or research write-up so it opens
  with its conclusions and removes investigation narration from the body,
  placing reproducible methods in one closing Methodology appendix. Not for
  decision plans with Errata (compendium-format), plain-English style checks
  (govuk-style), step-by-step tutorials (eli5-compendium), prose critique
  (essay-review), or narrative writing.
triggers:
  - "state the findings first"
  - "put findings up top and repeatable steps at the end"
  - "separate findings from workflow in this memo"
  - "put the method in a methodology section"
  - "make this report declarative"
  - "open with the conclusions and move the procedure to the end"
  - "this reads like a diary, make it a findings memo"
tools:
  - read
  - write
mutating: false
proactive: event
---

# Findings first, method last

An analytical document states what is true, not the diary of how it was
written. Open with the conclusions; move commands, queries, and **minor**
caveats into one closing provenance appendix (keep load-bearing limits inline
beside the finding they constrain).

**Scope and precedence:**
- Apply when drafting **your own** analytical reports, data-backed memos, and
  research write-ups that will outlive the chat.
- **Exempt genres (exit immediately without restructuring):** narrative writing,
  meeting notes, short personal memos without analysis, verbatim quotations,
  chat replies, and existing user-authored documents unless the user explicitly
  asks to convert them into a findings memo.
- **Cross-skill boundaries:** Use `compendium-format` for operational, vendor,
  or logistics decision plans needing an action checklist + `## Errata` (never
  mix `## Errata` and `## Methodology`). If `analysis-pdf-replication-appendix`
  governs a data memo, brain page, or PDF, keep its `## Replication appendix`
  instead of adding a duplicate `## Methodology`. For sentence-level house-style
  checking after structural conversion, use `govuk-style` (note that full
  GOV.UK house style removes bold lead-ins). Delegate step-by-step study
  guides to `eli5-compendium` and prose critique to `essay-review`.
- **Non-destructive default:** Return converted text in chat by default. When
  writing a file, pick an unused sibling path (for example
  `<name>-declarative.md`, or `<name>-declarative-2.md` if that exists) and ask
  before replacing any existing file, including a previous sibling conversion.

**Prerequisites:** Standalone (`brain_mode: none`); plain Markdown, no external
tools or brain required. `proactive: event` is unpinned across turns and
surfaces via turn-time prompt matching in `gskills`'s standalone resolver or
GBrain's resolver rather than automatically intercepting every report-writing
turn; invoke explicitly whenever restructuring a draft.

## Document skeleton (analytical documents only)

1. **Title + opening verdict** (first sentence states the main finding).
2. **Findings sections** (ordered by reader importance; every findings heading
   is a declarative statement; load-bearing caveats appear inline).
3. **Optional `## Open questions`** (unresolved gaps that need follow-up data,
   sits immediately before the closing provenance section when needed).
4. **One closing provenance section** (pick exactly one):
   - `## Replication appendix` — when `analysis-pdf-replication-appendix`
     governs the deliverable.
   - `## Methodology` (8 parts below) — for quantitative or data-backed
     analyses with counts, rates, metrics, or calculated comparisons.
   - **Source & method note** (sources, selection scope, key assumptions) — for
     qualitative analytical memos without numerical calculations.

## Banned in the body

| Don't write | Why | Write instead |
|---|---|---|
| "You asked how X compares to Y..." | The request is not a finding | Open with the comparison's result |
| "The obvious approach gets this wrong" | Condescending framing | State what is true |
| "My first pass said X, but..." | Revision diary | State the current finding |
| "This is the most interesting result" | Self-grading | Put it first and let the reader judge |
| "This holds up against every caveat below" | Arguing with an imagined critic | Put load-bearing limits inline; put minor limits in Methodology |
| "I couldn't get the 2023 numbers" | First-person process | Under `## Open questions`: "2023 figures require a finance export" |
| "First I pulled X, then I computed Y" | Work chronology | Methodology |
| "It's worth noting", "Interestingly" | Filler | Delete |

Two quick checks:
- **First-sentence test:** Could the opening sentence stand alone as the whole
  answer?
- **Heading test:** Is every **findings** heading a declarative statement, not
  a step or topic label? Structural trailing sections (`## Open questions`,
  `## Methodology`, `## Replication appendix`) keep their standard labels.

## Closing Methodology appendix (8 parts)

**Audience and privacy first:** Determine whether the document is internal or
externally shared *before* populating provenance.
- **Credentials (never anywhere):** Substitute named placeholders (`$API_KEY`,
  `<warehouse-host>`) *before* writing any command to a scratch list, private
  note, or appendix, and record where the credential lives.
- **Private identifiers (externally shared copies):** Parameterize customer
  emails, account IDs, private person names, and private local paths in
  outward-facing appendices (e.g. `WHERE account_id = :account_id`); keep any
  authorized exact reproduction material in a separate internal file.

Include these 8 parts when `## Methodology` is selected:

1. **Data sources and snapshot dates.** Tables, files, APIs, and retrieval
   dates (parameterized for external audiences).
2. **Scope and exclusions.** What was included, filtered out, and why.
3. **Queries and commands.** Reproducible commands behind headline numbers in
   document order (scrubbed per Audience and privacy first).
4. **Calculation.** Explicit formulas over named values so a reader can plug in
   their own numbers.
5. **Assumptions.** Each assumption that could flip the conclusion and which
   direction it pushes the result.
6. **Cross-checks.** Independent reconciliations and why any residual gap exists.
7. **Traps.** Gotchas that would silently mislead a reproducer (default row
   limits, stale caches, misnamed fields). Frame mistakes as warnings ("The
   export caps at 10 rows without `--limit`"), never first-person confessions.
8. **How to rebuild.** Exact command turning source data into the deliverable.

**Restructuring pre-existing drafts:** When converting an older draft whose
original queries, commands, or snapshot dates were not recorded, mark those
fields explicitly as `not recorded in source draft` under `## Methodology` or
`## Open questions` — never reconstruct or guess commands from memory.

## Procedure

1. Confirm the document is analytical (not an exempt genre) and determine its
   audience (internal vs externally shared).
2. Draft findings only; move process sentences into a provenance scratch list
   (scrubbing credentials and external private identifiers before recording).
3. Log queries, snapshot dates, and traps as you run them.
4. Order findings sections by importance to the reader, never by chronology.
5. Run the first-sentence test and findings-heading test on every findings
   section.
6. Place optional `## Open questions` immediately before the single selected
   closing provenance section (`## Replication appendix`, 8-part
   `## Methodology`, or **Source & method note**).
7. Keep findings and the selected closing provenance section updated together
   on every revision.

## Check before handing over

- First sentence states the main finding; every **findings** heading is a
  declarative statement.
- Zero first-person process narration or self-praise outside the provenance
  section.
- Zero raw credentials anywhere, and zero private identifiers in externally
  shared appendices.
- Provenance reproduces every number (or flags `not recorded in source draft`)
  with assumption directions stated.

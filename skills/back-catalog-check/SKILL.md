---
name: back-catalog-check
version: 1.0.0
description: |
  Before the user publishes a post, essay, talk, or announcement, check its
  central claims against what they have written or said before in their own
  GBrain archive. Lists sourced matches where an earlier statement contradicts,
  undercuts, or awkwardly echoes the draft, with verbatim quotes, location, and
  likely reader objection. Read-only and private; not for external fact-checking
  (fact-check), prose critique (essay-review), comparing two draft revisions
  (redline-diff), or reordering a decision brief (compendium-format).
triggers:
  - "check my draft against what I've said before"
  - "have I said the opposite before"
  - "does this draft contradict my earlier writing"
  - "flip-flop on positions I took in old essays"
  - "self-consistency check against my earlier writing"
  - "did I already reuse this anecdote"
  - "check my archive before I publish this"
tools:
  - exec
  - read
  - list_pages
  - query
  - search
  - get_page
mutating: false
proactive: on-request
---

# Back-catalog check

Fact checks ask whether a claim is true. Editing asks whether the draft is good.
This check asks whether the writer previously said the opposite in their own
writing or talks.

Use this check when the user asks to compare a draft against their prior writing
before publishing. Not for verifying factual accuracy against external sources
(`fact-check`), critiquing prose or argument quality (`essay-review`), comparing
two revisions of the same draft (`redline-diff`), checking internal
contradictions inside a single draft alone, or reordering a memo into a
recommendation-first action brief (`compendium-format`).

**Prerequisites:** Linked GBrain (`brain_mode: required`, GBrain `0.60.781.0+`;
installed on linked setups) via MCP (`search`, `query`, `get_page`) or CLI
(`gbrain search`, `gbrain query`, `gbrain get`). As an in-session degraded
fallback if GBrain is temporarily unavailable and the user points to a local
Markdown archive folder, run `rg -n -i --glob '*.md' -e '<term1|term2>' <folder>`
(or portable `find <folder> -type f -name '*.md' -exec grep -ni -e '<term>' {} +`
if `rg` is absent) and label every claim under **Partial coverage (local
keyword-only)**; if neither is available, stop and say so.

## 1. Pull the claims that carry weight

Read the draft and extract every load-bearing position the writer is staking
their name on (up to 10; for short posts with 0, 1, or 2 claims, check those
without padding): predictions, recommendations, "always"/"never" rules, verdicts
on a company/tool/idea, and personal stances. Skip connective prose and hedges.
If there are more than 10, show the list so the user can pick priorities.

## 2. Search the user's own record for each claim

**Start with strict keyword-only search (zero external API calls):**
Default `search` / `gbrain search` on GBrain `0.60.781.0+` is **hybrid** and
embeds query text with the configured provider (which may be hosted) unless
keyword mode is explicitly selected (or `search.mcp_keyword_only=true` is set).
Before any consent gate, run keyword mode ONLY with pagination so matches are
not silently clipped:

- MCP: `search` with `match: "keyword"` and `limit: 50`, following the reply's
  `next` cursor until empty (stop at 5 pages per claim and move any still-capped
  claim to **Partial coverage**).
- CLI: `gbrain search --match keyword --json --limit 50 "<2-3 specific terms>"`;
  always inspect exit code and stderr so access or no-brain errors land in
  **Not checked** instead of being misread as zero hits.

Run keyword queries for both each claim and its **opposite position** (e.g.,
"remote teams are slower" when the draft claims "remote teams are faster"),
since contradictions rarely share phrasing.

**Hybrid / semantic privacy gate (before ANY hybrid `search` or `query`):**
Both `gbrain query` / MCP `query` and default hybrid `search` embed query text.
Check the configured embedding provider first via `gbrain doctor --json` or
`gbrain config get embedding_model`. If the provider is hosted — or if you are
in an MCP-only session and cannot confirm embeddings are strictly local — treat
it as hosted, disclose the provider (or "unknown/possibly hosted"), and ask the
user before sending unpublished, confidential, or sensitive draft claims. If
local or approved, run semantic `query` / `gbrain query "<claim>"` (and its
opposite) as well.

## 3. Verify owner provenance and judge each hit

Open every candidate page (`get_page` or `gbrain get <slug>`) and confirm it is
the **user's own record** before counting a collision:

- Reject any page with `origin: guest` and check folder prefix/frontmatter
  (`originals/`, `writing/`, `posts/`, `talks/`, `journals/`, `daily/`,
  `ideas/`, `notes/`, or `author` matching the user — versus clipped
  third-party `media/` or `articles/`).
- On **every** candidate page (not only `meetings/` transcripts or `atoms/`),
  read surrounding context and speaker attribution so quoted opponents, reported
  arguments, or another speaker's lines are never misattributed to the user.
- If a result page is saturated with third-party clipped pages or hits the
  search cap, filter/refine to owner folders or page further; if coverage is
  still capped, place that claim in **Partial coverage** and report how many
  owner hits were actually reviewed.

Classify each verified owner match:

- **Contradicts:** the earlier statement asserts the opposite.
- **Undercuts:** weakens the draft (dropped caveat, changed metric, missed prediction).
- **Echoes awkwardly:** near-identical phrasing or recycled anecdote a reader would spot.
- **Consistent:** no collision; drop it.

Rate kept collisions **high**, **medium**, or **low** by how easily a hostile
reader could place both quotes side by side and how public the earlier statement is.

## 4. Report, worst first

For each collision:

- **Draft line** and **earlier line**, both quoted verbatim.
- **Source:** page slug plus public URL and date if published; tag hits from
  private journals, meetings, or unpublished notes `[PRIVATE — unpublished]` so
  private statements are not accidentally quoted in public copy.
- **Likely reader objection** in one sentence.
- **Options:** acknowledge the shift (published sources only: "I used to think X;
  here is what changed"), narrow the claim, or keep as is.

Every reported collision requires an exact source; never report unsourced
recollections. End with three explicit coverage buckets so incomplete retrieval
is never mistaken for a clean bill of health:

1. **Checked — no collision found in indexed notes** (list claims).
2. **Partial coverage** (e.g., keyword-only search, local folder fallback, or
   capped/saturated results — naming owner hits reviewed per claim).
3. **Not checked** (failed commands or inaccessible sources, naming the error).

State plainly that the check covers only the searched archive, not everything
the user has ever said.

## Rules

- **Read-only and private:** Present the report only in the user's conversation.
  Never publish it, quote it elsewhere, or edit the draft or write brain pages
  as part of this skill.
- If the user later asks to save the report or edit the draft, treat that as a
  separate user-initiated step (any brain save requires `visibility: private`
  and GBrain's paid fact-extraction consent gate first).
- Changing one's mind is normal; the goal is deliberate visibility, not blocking publication.

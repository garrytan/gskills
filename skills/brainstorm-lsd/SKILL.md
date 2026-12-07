---
name: brainstorm-lsd
version: 1.1.0
description: |
  Bisociation brainstorm: collide two or three saved concepts with the user's
  own experience, kill mashups, book reports and hand-waves with five tests, and
  keep the few survivors with their mechanism. Use when the user
  wants a novel idea synthesized from their GBrain concepts and lived
  experience; not for extracting quotes from one source (content-atom-extractor),
  culling or deduplicating saved atoms (atom-keep-delete), mining recent
  meetings for software ideas (idea-miner), or generic brainstorming without notes.
triggers:
  - "brainstorm lsd"
  - "cross-pollinate my saved concepts"
  - "collide two saved concepts"
  - "bisociation"
  - "connect my reading notes with my experience"
  - "what do my notes and experience explain about each other"
  - "novel insight from my concepts"
tools:
  - exec
  - list_pages
  - query
  - search
  - get_page
  - put_page
mutating: true
writes_pages: true
writes_to:
  - ideas/
proactive: on-request
credentials:
  - provider: gbrain_llm
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: gbrain_connector
    env_fallback: null
---

# Brainstorm LSD: cross-pollinating saved ideas

Most combinations of two ideas are a Venn diagram: "A and B both say hardship
makes you stronger". This skill aims for the rare combination that says
something neither source says, grounded in something the user has actually seen.

**Not for:** extracting verbatim quotes or atoms from one source
(`content-atom-extractor`), culling or deduplicating stored atom cards
(`atom-keep-delete`), mining recent meetings/journals for buildable software
or automations (`idea-miner`), or generic ideation without saved concepts and
lived experience.

**Prerequisites:** Linked GBrain (`brain_mode: required`, GBrain `0.60.781.0+`).
Run `gbrain --version` first if using the optional paid CLI fast path
(`gbrain brainstorm` / `gbrain lsd`). On GBrain `0.60.794.0+`, those commands
automatically exclude any `atoms/` slug with a path segment starting with `_`
and load the owner's calibration profile (falling back cleanly to cold-start
when fewer than 5 owner takes are resolved); on earlier versions or MCP-only
setups, manually skip any `atoms/` slug with a path segment starting with `_`
(such as `atoms/_review/...` and `atoms/<date>/_extraction-*`). Keep calibration
diagnostics read-only (`gbrain calibration --json`); never resolve takes,
regenerate profiles, or change `emotional_weight.user_holder` without separate
explicit approval. If the CLI is unavailable or the user declines a paid run,
use the zero-extra-cost **Full path** below. If GBrain is temporarily
unavailable or holds fewer than 2 concept pages, either stop and report the gap
or ask the user to paste 2–3 concept notes and one personal experience note to
collide in chat (saving nothing to GBrain).

## Ingredients

- **Concepts:** pages under `concepts/` (frameworks, mental models, book ideas).
- **The user's own experience:** their originals, reflections, retrospectives,
  meeting notes, and journal pages. Only the user's own material: never another
  person's private notes or voice.

## Fast path: GBrain's commands (optional, paid)

Choose `gbrain brainstorm` to stay close to the question with heavy citations,
`gbrain lsd` (Lateral Synaptic Drift) to pull distant or forgotten pages with an
inverted novelty judge (`--limit` overrides how many), or skip straight to the
zero-extra-cost **Full path**.

**Ask before every paid run:** Both commands send the user's question and top
matched brain pages to GBrain's configured chat/embedding model as paid API
calls. Before running either command:

1. Check the configured models (`gbrain config get models.default` and
   `gbrain config get embedding_model`, or `gbrain doctor --json`), verify
   whether your brain stores `origin: guest` or third-party private notes that
   the paid command could sample across the corpus (if strict owner-only
   filtering is needed before any external transmission, use the local **Full
   path** below instead), and state which command you will run, what text it
   sends (question + matched brain pages), and to which model.
2. State the rough cost from `gbrain brainstorm --help` or `gbrain lsd --help`
   and the `--max-usd` cap you will pass (`1` suits most runs; default is `5`).
3. Wait for an explicit yes (or an earlier standing yes given after this
   disclosure within the same cap; any higher cap needs a new yes). Pass
   `--yes` only after approval.
4. Always pass `--no-save` on `gbrain brainstorm` (and omit `--save` on
   `gbrain lsd`) so `ideas/<slug>` stays the single save location instead of
   writing duplicate files under `wiki/ideas/`.

```bash
gbrain brainstorm "why do small teams ship faster in this market?" --json --no-save --max-usd 1 --yes
gbrain lsd "the hidden assumption in how we price" --json --max-usd 1 --yes
```

Useful flags: `--limit N`, `--max-far-set N` (default 50), `--strict-budget`
(abort past 5x estimate), `--judge-model MODEL`, and `--list-runs` /
`--resume RUN_ID`. Open every cited page with `get_page` to reject
`origin: guest` pages and verify owner speaker attribution on meeting
transcripts, then run the quality gate below on every returned candidate.

## Full path (zero extra model or embedding cost)

1. **Load (local-only by default).** Pick 2 or 3 `concepts/` pages and one
   specific piece of the user's experience, skipping any `atoms/` slug with a
   path segment starting with `_` (such as `atoms/_review/...` and
   `atoms/<date>/_extraction-*`):
   - When no topic is named, enumerate `concepts/` and recent experience folders
     via `list_pages` (CLI: `gbrain list`) and read pages with `get_page`,
     rejecting any `origin: guest` page and verifying owner speaker attribution
     on multi-party `meetings/` transcripts.
   - When a topic is named, use keyword-only `search` (`match: "keyword"`) and
     `get_page` (applying the same owner/guest check) so nothing is sent to a
     hosted embedding API.
   - Use semantic `query` ONLY after confirming embeddings are local
     (`gbrain doctor --json` / `gbrain config get embedding_model`) or obtaining
     explicit hosted-embedding consent.
2. **Generate ten or more candidates.** For each: "What does this combination
   say that none of the sources says alone? What mechanism does it reveal?"
3. **Kill.** Any one of these kills a candidate. Expect most to die.
   1. *Venn diagram (mashup):* merely notes that two ideas agree.
   2. *Book report:* requires explaining the source concepts before it lands.
   3. *So what:* changes nothing about what anyone does.
   4. *Substitution:* deleting the concept names leaves the point unchanged.
   5. *Hand-wave:* "X is like Y" with no mechanism.
4. **Pass.** A survivor must pass all four:
   1. *Surprise:* someone who knows both sources would still be surprised.
   2. *Experience:* the user's lived experience is load-bearing, not decoration.
   3. *Stands alone:* stateable in 2-3 sentences with no "as X argues".
   4. *Mechanism:* explains *why*, not merely *that*.
5. **Write up** each survivor (typically 2 to 4 of 10+): plain-language insight,
   one line on the mechanism, and source page slugs.

## Example

- Killed (book report): "Disruption theory and the chasm model both describe
  adoption, but disagree on who drives change."
- Killed (experience as decoration): "As I keep seeing, teams that scale too
  early fall into a growth trap."
- Passed: "When a customer's current alternative is nothing at all, the usual
  adoption playbook stops applying. They don't need references or a finished
  product; they need it to work at all. In a market where the bar is zero, ship
  before you polish." Mechanism: acute pain makes cautious buyers act like early
  adopters. Sources: two concept pages and one project retrospective.

## Saving

1. **Audience, privacy inheritance & collision check:** Before proposing writes,
   inspect every source page's visibility/sensitivity and set `ideas/<slug>` to
   the **most restrictive** audience of any source (if any source is private or
   from a private journal/meeting, set `visibility: private`). Write ONLY under
   `ideas/` — do not mutate source pages in other folders (outbound markdown
   links from `ideas/<slug>` populate `gbrain backlinks` automatically without
   leaking private ideas onto wider-visibility source pages). Check each target
   slug with `get_page ideas/<slug>` first; if it already exists, pick a fresh
   slug (or ask) — never silently overwrite an existing idea page with `put_page`.
2. **Ask once before writing, then stop your turn:** Preview the exact survivor
   slugs (`ideas/<slug>`) and their visibility. Before the first `put_page` (or
   CLI `gbrain put`) in a session, disclose that GBrain's fact extraction is on
   by default and can trigger a paid chat-model call on each write
   (`gbrain config set facts.extraction_enabled false` disables it), ask once,
   and stop your turn to wait for a clear yes. A first-turn request does not
   count as prior approval; a standing yes applies only if given after this
   disclosure in an earlier turn or scheduled-job setup. When nobody can answer,
   save nothing and include the survivors in your report.
3. **Write (after approval):** Create each survivor with `put_page` (or CLI
   `gbrain put ideas/<slug> --file <temp-file>` when MCP is unavailable) at
   `ideas/<slug>` using this frontmatter template:
   ```yaml
   ---
   title: "<Plain-language insight title>"
   type: concept
   subtype: idea
   origin: brainstorm-lsd
   visibility: private   # include whenever any source is private or narrower
   ---
   ```
   Include the insight, mechanism, and outbound source links in the body so
   GBrain's backlinks index connects them without modifying source pages.
   Turning an insight into a post is a separate user-started step; this skill
   never publishes.

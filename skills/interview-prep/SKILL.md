---
name: interview-prep
version: 1.0.0
description: |
  Prepare the user for a meeting with people outside their circle: an
  interview they are giving or running, a podcast, panel or fireside, a
  partner, customer or investor call, a dinner. Reads what the brain already
  holds, fills gaps from professional public sources, lints a crux-first brief
  with dated numbers, and asks before saving a private prep page.
triggers:
  - "prep me for my interview with"
  - "prep me for my call with"
  - "investor call prep brief"
  - "customer call prep brief"
  - "prep brief for my dinner guests"
  - "meeting prep brief for my call"
tools:
  - exec
  - web_search
  - search
  - query
  - get_page
  - put_page
mutating: true
proactive: on-request
audience: owner
credentials:
  - provider: google
    kind: oauth2
    scopes:
      - gmail:readonly
      - calendar:readonly
    mutating: false
    offline_capable: false
    optional: true
    via: gbrain_connector
    env_fallback: null
---

# Interview prep

A great prep brief fits on one screen, answers *why this person matters today*,
and hands the user specific questions to ask—never a Wikipedia dump or undated
numbers.

## Boundaries with sibling skills

- Use `interview-prep` for **general meeting, call, customer, investor,
  dinner, or guest preparation**.
- Hand off **hosting an on-stage fireside, panel, or show as moderator** to
  `stage-interview-prep`.
- Do not load this skill for coding/job-interview practice, bare guest-list
  lookups (`query`), quick since-last-visit summaries (`catch-up`), or
  post-meeting transcript audits (`meeting-gold-standard`).

## Prerequisites and availability

- **Node 20.11+ (or Bun):** `<this skill's folder>/scripts/brief-lint.mjs` is
  self-contained and runs from any working directory.
- **Linked GBrain install:** this skill is marked `brain_mode: required` in
  `brain-modes.json` (it reads private brain notes via `search`/`query`/`get_page`
  and can save private `prep/` pages via `put_page`). If GBrain tools are
  unavailable in a session, draft and lint from public professional sources
  only and keep the brief in chat.

## Step 0 — Audience, privacy, and anti-profiling gate (BEFORE any lookup)

- **Owner-only for private history:** read private GBrain notes/emails and
  include `HISTORY` / `WATCH` sections **only** in a verified owner-only
  session. In any shared or group conversation, refuse reading private GBrain
  history and offer either a public-sources-only brief or a private handoff.
- **Never leak private brain context into `web_search`:** search queries sent
  to public search engines may contain ONLY the person's public name, company,
  or public role—never private deal terms, internal email details, or brain
  notes.
- **Anti-profiling rule for private individuals:** for dinner guests, customers,
  or private individuals, use only what the owner's brain already holds plus
  professional public facts (bio, company site, public talks/articles). Never
  scrape people-search sites, data brokers, or private personal life (home
  address, family, health, personal contacts).

## Step 1 — Gather context

1. **Brain first (owner-only sessions):** `search` / `query` / `get_page` for
   prior emails, meetings, deals, and person/company pages.
2. **Public professional gaps:** use `web_search` with public-only query terms
   to get recent news, launches, talks, or metrics.
3. **Date every metric:** every dollar amount, percentage, user/subscriber/
   customer/headcount/employee count, multiplier (`10x`), or ranking (`#1`,
   `ranked #3`) MUST carry a concrete date in the **same sentence or clause**
   (e.g. `$12M ARR (Q3 2025)`, `500 employees (Dec 2025)`). Never use vague
   dates like `as of now` or fake slash dates like `24/7/365`.

## Step 2 — Draft the brief in the exact schema

Start line 1 with `CRUX:` (three filled parts separated by `·`). Required
sections (write `none` if nothing applies): `CRUX`, `ASK`, `DO`, `WHEN`,
`PEOPLE`, `NOW`, `QUESTIONS`, `TAKE`. Optional sections: `HISTORY`, `WATCH`,
`LINKS`.

- Every `PEOPLE` entry (unless `none`) MUST be a `-` bullet with `→` (or `->`)
  followed by a concrete question ending in `?`.
- Every `QUESTIONS` entry (unless `none`) MUST be a numbered question ending
  in `?`.

## Step 3 — Run the mandatory lint gate (`brief-lint.mjs`)

Do not present the brief until `brief-lint.mjs` exits `0` with `"ok": true`.
Exit codes: `0` pass (or `--help`), `1` lint defects (fix and re-run), `2`
usage error, `3` unreadable file.

**POSIX (bash / zsh / sh):**

```bash
node "<this skill's folder>/scripts/brief-lint.mjs" --stdin <<'BRIEF_EOF'
CRUX: Alex Example, host of a weekly tech show · booked for the AI tooling episode · land the two product points
...
BRIEF_EOF
```

**Windows PowerShell:**

```powershell
@'
CRUX: Alex Example, host of a weekly tech show · booked for the AI tooling episode · land the two product points
...
'@ | node "<this skill's folder>/scripts/brief-lint.mjs" --stdin
```

Or pass a saved file path directly in any shell:
`node "<this skill's folder>/scripts/brief-lint.mjs" "<brief.txt>"`.

## Step 4 — Present and optionally save a private prep page

1. Present the linted brief in owner-only chat (or public-only version in a
   shared chat).
2. Offer to save to `prep/<YYYY-MM-DD>-<slug>` via `put_page` — **ask once
   before saving** and save only on explicit yes. Disclose when asking that
   saving to GBrain can run paid fact extraction when a chat-model key is
   configured (`gbrain config set facts.extraction_enabled false` disables it
   globally).
3. When saving, use canonical `gbrain-base-v2` frontmatter (`type: analysis`
   with `subtype: prep`) and ordinary body wikilinks:

```yaml
---
type: analysis
subtype: prep
visibility: private
date: 2026-04-12
---
```

Link people in the body as `[[people/<slug>]]`. Immediately read the saved page
back with `get_page` to verify `visibility: private`; if private storage cannot
be confirmed, keep the brief in owner-only chat instead of writing.

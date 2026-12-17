---
name: personalized-travel-atlas
version: 1.4.1
description: "Build personalized illustrated city and destination handbooks with date-ranked experience cards, verified visitor research, neighborhood maps, menu and admission checks, and phone-friendly PDF navigation."
triggers:
  - "personalized travel atlas"
  - "build an illustrated city guide for our trip"
  - "create a personalized destination handbook"
  - "make a phone-friendly trip guide PDF with neighborhood maps and restaurant picks"
  - "rank museums, experiences, and dining for each day of our trip"
  - "refresh our trip guide with verified opening hours and menus"
tools:
  - web_search
  - web_fetch
  - exec
  - read
  - write
  - search
  - query
  - get_page
  - edit_page
  - put_page
mutating: true
proactive: on-request
audience: owner
---
# Personalized travel atlas

Read references/production.md before every build as the canonical workflow. Use references/exemplars.md as the design compendium.

Build a decision aid, not a directory. The reader should know what to do next if the first choice disappears. Use a destination index when dates are fluid; add day sheets when dates are fixed. For a refresh, preserve confirmed commitments and stable stop IDs; highlight only consequential changes up front.

## Boundaries
Use this skill for multi-day destination handbooks combining ranked experiences, visitor research, dining, route timing, ticket checks, and phone-friendly PDF navigation. For a fixed-programme film, music, or arts festival schedule with screening credits and critic-vs-buzz ranking, use `festival-guide` instead (or pair it for a festival day inside a wider trip). For converting an existing Markdown note directly into a plain PDF, use `render-pdf`; for standalone print typography without destination research, use `page-layout`.

## How to use this skill
1. Run the capability preflight in references/production.md first to determine whether GBrain is linked or running standalone, and freeze the traveler brief privately. When GBrain is linked, bind all discovery, reads, writes, and readback to the single verified connection from preflight (either active MCP tools `search`/`query`/`get_page` or the verified absolute `"$GBRAIN_BIN"` CLI—never mix both); in standalone mode, read the user-supplied brief, prior guide, current decisions, and vetoes locally. Follow references/production.md sections 1–5 in order. Use its clock and evidence ledger exclusively. Do not publish a timed itinerary if required inputs are missing.
2. For any ticket, dish, order or upgrade run the decision protocol below before recommending. For each card give a concrete choice, cost difference, downside and specific alternative. Keep the approved design; reduce image height before shrinking type. Put the actionable review finding and citation on the relevant PDF page, never only in chat or a database.
3. Run the production checks, then the eight tests below. Mark each PASS with evidence, FAIL with correction, or N/A with scope reason. Any unsupported hard claim must be removed or downgraded and all affected checks rerun. Never label partial work verified.

## Explain the experience before selling it
Every one-pager must make sense forwarded alone to someone who has never heard the name. First sentence names the literal category, who does what, and the traveler’s role. Resolve ambiguous subjects and unfamiliar terms immediately. “People in fox masks carry lanterns; you watch from the sidewalk.” Never “the foxes change clothes.” Attribute the local legend and tell enough of it to explain what the people do.

Distill a venue brief rather than stacking search snippets. Look for multiple substantive sources (operator, program, firsthand accounts, dissent, traveler history), keeping a claim-to-source record. Synthesize a coherent visit: what happens first, how it unfolds, a surprising concrete moment, what choice changes the experience, and the downside. Give a labeled realistic on-site time budget separate from opening hours, queue and transfers. Distinguish estimates from running times; note the latest sensible entry. A named film needs a premise, a performance needs the sound or action, a walk needs endpoints, a shop needs something specific to try. Keep facts, visitor judgments and suggestions distinguishable. Never pad sources to meet a quota.

The bottom-right recommendation must make a case: tie a verified detail to a known preference or constraint and say what that changes compared to the next-best use of time. Avoid invented intimacy, repeated camera games or merely restating the attraction. If it fits another venue unchanged, rewrite. Hide pictures and title. Ask a cold reader what it is, what they would actually do, how long it takes, what they could miss, why these travelers, and when to skip. Fail unanswered questions. Verify the meaning of every page as well as its layout. Preserve substantive text by scaling imagery first. Review the extracted delivered candidate and visual samples before sending.

## Design for thumbs
On phone PDFs, make every action discoverable before tapping. Separate hit area from visual weight. Reserve a compact filled button for at most one primary action, such as Directions; use none when there is no clear priority. Use quiet underlined text for secondary links. Give contents rows a full-width invisible hit area with hairline separators, aligned folios and a small chevron. Preserve the original type, palette, images and whitespace. Reject stacked filled rows or competing button bars. Distinguish in-document jumps from external actions with arrows and words. Never simulate links on status text, maps or decorative rows. Keep a return path from every page. Aim for 44 CSS px at displayed width for primary controls; increase padding, separate adjacent targets, and disclose small secondary targets. Shrink images before text. Check rendered phone-size previews, then inspect the final PDF link annotations, hit rectangles and actual destinations against the source manifest, including after reordering. Report anything not tested on a physical device.

For a PDF page of width `W_pt` displayed at 390 CSS px phone width, the 44 CSS px primary target floor equals `min_rect_pt = 44 * (W_pt / 390)` in PDF points. Never infer hitbox pass from renderer exit 0 or `pdfinfo` alone: inspect `$BUILD_TMP/<stem>-report.json` (`guide-report.json`) for `phone.skipped` / `phone.failed` (when preflight found `pdftoppm` missing, omit `--phone` or pass `--no-phone` because explicit `--phone` exits `2` before Chrome, and emit `DEGRADED — UNTESTED: phone previews`), inspect rendered 390 px previews, and verify the emitted `$BUILD_TMP/<stem>.pdf` (`guide.pdf`) `/Subtype /Link` `/Rect` hit rectangles and destinations with a real PDF annotation inspector (`qpdf --json` or local `python3` `pypdf`/`fitz`), treating headless Chrome DOM `getBoundingClientRect()` strictly as a supplementary pre-render check; if no PDF annotation inspector ran, emit `DEGRADED — UNTESTED: link hit rectangles` in the release manifest and delivery note.

## Rank before layout
When the traveler requests a growing guide, use variable-length daily collections. Keep previously useful alternatives; no seven-item cap, no filler. Assign stable IDs separate from physical page or rank. Remove vetoed, impossible or unavailable options before ranking; label conditional choices, always provide a feasible substitute and tell the traveler what would move a waitlist up. Lead with the strongest usable pick. Sort by concrete fit with a stated interest, uniqueness on that date, then reliability and travel burden. For multi-person trips (party size N ≥ 2), break ties in favor of shared experiences. This is editorial judgment, never a fake review rating. Order the day’s list AND the physical pages best first. Separate recommendation order from travel order; identify mutually exclusive time slots.

Reserve space at the lower right above the footer of every experience for “Why this fits your party” (e.g., “Why you two” for a pair, or “Why this fits you” for a solo traveler). In one or two short sentences connect an actual detail to a known interest, a shared activity or the tradeoff that lowers its rank. No invented memories, intimate biography, generic praise or duplicate rationales. Shrink the photo before shrinking the type. Add per-person and party totals (omit party total when N = 1) with fee status, approach and return by district, and fallback conditions. State where estimates replace schedules.

Regression fixture: insert an eighth choice at rank 2 and move yesterday’s first to third. Generate pin labels, lists, pages, auxiliary notes, anchors, print folios and contents from one ordered manifest. Extract the final PDF: require 1..N exactly once per day in order, one unique reason per card, matching pin IDs and working destinations including last appendix. Inspect bottom-right bounds against text and footer and recheck maps after every insertion. No stale counts or old page numbers. Author each reason against an immutable activity ID and title, never by array position. Before sending, compare each PDF reason to its keyed source, then confirm its subject matches the activity. Regression: shuffle concert, film and falconry; reject any mismatched drum, director or bird clue. Wait for any requested review pass before delivering the final guide. Reject clipped or mismatched builds.

## Decision protocol — one ledger for every claim
ID | branch and product | claim | source URL and locator | checked ISO with offset | effective date | state | evidence paraphrase | fallback | PDF page | Brain slug. Use production §2 states; never infer support from HTTP status. Record negative holiday searches in local language, including operator notices, booking calendar and exact dates. Refresh volatile facts this build, inventory at recommendation time. Match each showing to explicit audio or subtitle language, separately from the format; DCP alone cannot prove 4K. Reconcile entrance and branch with operator address and second map source; otherwise label approximate, no door claim.

**Tickets:** Log event ID, local session, party, tier, display currency, tax, fees, minimums, refund and late-entry rules, time and evidence. LISTED ≠ ON SALE ≠ PARTY SELECTABLE (quantity N) ≠ ADJACENT (when N ≥ 2) ≠ HELD ≠ PAID. Default to unauthenticated, read-only schedule, price, and seat-map views; obtain explicit user opt-in before any interactive cart or checkout-step probe. When opted in, verify live same-session quantity N (e.g., two for a pair) only where the site allows inspecting party selectability at a nonbinding step without initiating a timed hold, recording timestamped redacted proof; for N ≥ 2 adjacency require explicit guarantee or contiguous seat IDs on a matching plan (omit adjacency check when N = 1). A party package may share a table. Standing has no seats. If adding creates a hold, stop beforehand. Unknown fees → partial total; waitlist or login wall → no availability assertion. No transactions. If a probe unexpectedly triggers a cart or seat hold, login wall, or CAPTCHA, mark `side_effects: partial`, clear or release the cart immediately if possible (or record auto-expiry), enforce `retries_safe: 0` (never retry in that session), record `HELD (unintended)`, downgrade availability to `LISTED` / `UNKNOWN` (price-only), and escalate with a redacted URL (strip userinfo, `?query` tokens and session IDs, `#fragment` tokens, and opaque cart/session path segments—strip query-string tokens and session IDs on all escalated URLs), timestamp, and cart-clear confirmation.

**Food:** Read current official menu for branch, service, season, holiday and guest eligibility. Record exact item, portion, price, included sides, tax/service, minimum, substitutions and allergy uncertainty. Historical favorite absent now → ask about it, never promise. Verify allergies directly before reliance. Compare two real options or state what evidence is missing.

**Reviews and Brain Pages:** For each decision enumerate public sources in local language and English, including negative and recent reports. When full coverage is requested, work in batches of 25 and checkpoint the page cursor, seen IDs and remaining count. Continue until exhausted; stop at blocks, rate limits or time budget and explicitly mark partial with next cursor. For ordinary decisions without a full-read request, bound to 30 recent and 10 critical unique accounts per source, or fewer if exhausted. Expand full texts; deduplicate translations, cross-posts and excerpts by author/date/text. Log pages reached, distinct reviews actually read versus displayed total (ratings separately), dates, gaps and stopping reason per source. Only say all for a named, reconciled corpus. No snippets as reviews. Separate firsthand, prior edition, venue-only, sponsored and operator statements. Tie every insight to its own permalink or dated locator. Preserve dissent and base counts; one observation stays singular. Distinguish advice from evidence.

Follow local privacy and write rules. Determine Brain mode strictly from preflight (see references/production.md): if GBrain is verified unconfigured (`brain_state: standalone_unconfigured`, code `ATLAS_BRAIN_UNCONFIGURED`), read and write the traveler brief and ledger locally inside the private `0700` `<out-dir>`, set `Brain slug` to `none (standalone)`, and mark the Brain export row `N/A (standalone — verified unconfigured at preflight)`. When linked GBrain is detected (`brain_state: linked`), bind all discovery, reads, writes, and readback to the single verified connection from preflight (either the active MCP session `search`/`query`/`get_page`/`edit_page`/`put_page`/`get_write_request` or the verified absolute `"$GBRAIN_BIN"` CLI `search`/`query`/`get`/`edit --expected-revision`/`put`/`write-request`—never mix MCP with ambient `gbrain` on `PATH`), carrying `source_id` on multi-source brains and using canonical `type: analysis` or `type: note` (never `type: meeting`). Merge a dated decision summary with the ledger, options, recommendation, tradeoff, dissent, coverage, links and recheck trigger; no bulk copying or personal reviewer data. Before any Brain save, check destination visibility (`whoami.shared` / effective readers) and remote write admissibility (`state.remote_capabilities` / `whoami --json`); never write owner travel PII to a shared/team brain without explicit user consent, and if remote writes are unavailable or prefix-fenced, stay read-only and save a local private draft. Before the first Brain save in an interactive session (unless pre-authorized in the brief), disclose that GBrain's default LLM fact extraction can incur model calls (host admins can disable it with `gbrain config set facts.extraction_enabled false`, which is host-only on remote MCP) and ask once before saving; in unattended runs without prior write authorization, never silently write—validate `<slug>` against `^[a-z0-9][a-z0-9/_-]*$` (rejecting `..` and leading `/`), flatten `/` to `--` into `<safe-slug>`, verify the resolved path stays inside `<out-dir>`, write `<out-dir>/brain-draft-<safe-slug>.md` (mode `0600`, no symlink following / `O_NOFOLLOW`), and report `Brain: pending — no write consent in unattended run` (`ATLAS_BRAIN_WRITE_PENDING`). For existing pages, read the complete page first via `get_page` (paging >256 KiB windows and handling `quoted` envelopes verbatim before merging), then apply revision-aware `edit_page` (or `"$GBRAIN_BIN" edit --expected-revision`; reserve `put_page` / `put` for new slugs only), attach a caller-generated UUID `request_id`, pass absolute paths to CLI `--file`, and verify readback via `get_page` and search on the same connection; on uncertain or `write_pending` responses, reconcile via `get_write_request` (or `"$GBRAIN_BIN" write-request`) or `get_page` readback before at most 1 retry. If any linked read, write, or readback fails, keep the sanitized private draft and report `Brain: FAIL — pending (<cause>)` (never fall back to `N/A (standalone)`). Keep personal detail out of public research and evaluation. Refresh on menu, season, venue or inventory changes. Given 12 visible/300 ratings and no next page: record 12 visible, total reviews unknown; never 300 read. Given an old report about another room: exclude from the room claim.

## Nonnegotiable checks before export
Every applicable row needs an evidence ID or the prescribed downgrade. A failed row blocks the affected claim, not unrelated choices.
- Tickets (party size N): requested quantity N, date, tier, timestamp and nonbinding proof all match → state exactly what was selectable. Otherwise list price only. For N ≥ 2, no adjacent claim without seat evidence.
- Food: current service menu matches exact branch → name order and full known costs. Else use “ask if available” with historical date, no guaranteed price.
- Reviews: dedupe, count, date, link, exact venue and observer role match → attribute. Otherwise omit; never turn an employee comparison into visitor consensus.
- Holidays and language: exact date, performance and edition match the operator notice → retain; else mark unknown and replace as anchor.
- Directions: same branch, entrance and map destination → route; otherwise area only. Test route feasibility with upper times and check the return.
- Brain: authorized source readback matches slug and decision → saved; verified unconfigured at preflight → `N/A (standalone — verified unconfigured at preflight)`. Otherwise report draft, pending sync, or `Brain: FAIL — pending (<cause>)` accurately.
- PDF: hash, page count, expected links, visible notes, map aspect, vetoes, no overflow, 390 px phone previews (`phone.skipped`/`phone.failed` absent), and PDF `/Rect` hitbox audit all pass → eligible for delivery. Never mark PASS from renderer exit 0 alone; emit `DEGRADED — UNTESTED: link hit rectangles` (or `UNTESTED: phone previews`) and label remaining resolution or printer issues explicitly.

Synthetic ledger examples (fictional IDs, no live evidence):
ID | branch/item | claim | source/locator | checked | effective | state | evidence | fallback | page | slug
---|---|---|---|---|---|---|---|---|---|---
A01 | hall A/show | two adjacent | fixture:T/row4 | 2026-01-01T12:00+09:00 | Jan 3 | UNKNOWN | quantity 2, no seat IDs | ask box office | 3 | demo/hall
B01 | quay/dinner | fish served | fixture:M/lunch | 2026-01-01T12:00+09:00 | Jan 3 | UNKNOWN | lunch only | request dinner menu | 4 | demo/quay

## Release checks and traceability
Each row must pass or be explicitly out of scope. E numbers refer to the companion exemplar compendium. The checks stand alone.

Law | E | Section | Dimension | Binary test
---|---|---|---|---
1 Fit | 3,5 | 1 | PERSONAL_FIT | A preference changes a choice or unknown fit is labeled
2 Geography | 1,2 | 3 | FIELD_USABILITY | Every core ID resolves to a unique arrival point
3 Local texture | 1,8 | 3 | PLACE_SPECIFICITY | Every anchor has a sourced detail specific to it
4 Cut | 3,5 | 3 | PERSONAL_FIT | A credible alternative loses for a stated reason
5 Clock | 1,7 | 4 | ROUTE_FEASIBILITY | Leg and visit totals fit each window or remain unclocked
6 Exceptions | 4,8 | 2 | EVIDENCE | Each volatile claim is dated and sourced or excluded from reliance
7 Escape | 5,7 | 4 | ROUTE_FEASIBILITY | Each day has a viable exit and a trigger
8 Layers | 2,6 | 5 | FIELD_USABILITY | Overview and cards agree and work without map access

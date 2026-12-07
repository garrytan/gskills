---
name: atom-keep-delete
version: 1.0.0
description: |
  Audit existing content atoms (the note-card quotes, stories, and insights
  already stored under atoms/ in GBrain) to keep, merge into a stronger
  canonical atom, rewrite, or delete. Scores each atom on six weighted axes,
  enforces substance gates so wording cannot rescue a hollow idea, splits
  clusters by privacy audience, and asks before applying edits or deletions.
  Not for extracting atoms from raw text (content-atom-extractor) or
  synthesizing cross-concept insights (brainstorm-lsd).
triggers:
  - "audit my atoms"
  - "cull my atoms"
  - "which atoms should I keep"
  - "clean up my content atoms"
  - "cull my saved atom cards"
  - "deduplicate my stored atom cards"
  - "triage my saved excerpts and toss duplicates"
  - "should I delete this atom"
tools:
  - exec
  - read
  - write
  - list_pages
  - search
  - get_page
  - edit_page
  - append_page
  - delete_page
mutating: true
writes_pages: true
writes_to:
  - atoms/
proactive: on-request
---

# Atom keep or delete

Review existing atom pages under `atoms/<YYYY-MM-DD>/<slug>` (created by
`content-atom-extractor`) and decide what stays, merges, rewrites, or goes.
Use this only for auditing stored atom cards; for raw articles, talks, or
transcripts not yet atomized, run `content-atom-extractor` first; for colliding
concepts with lived experience into novel ideas, use `brainstorm-lsd`; for
generic non-atom notes outside `atoms/`, triage them directly instead of running
this audit.

**Prerequisites:** Linked GBrain (`brain_mode: required`, GBrain `0.60.781.0+`)
and Node.js 20.11+ (or Bun). If GBrain is temporarily unavailable, you can still
audit exported atom Markdown files read-only (reporting that
brain edits/deletions were skipped); if neither GBrain nor exported atom files
are available, stop and say so.

## 1. Pick the set

Audit one batch at a time: one extraction run
(`atoms/<YYYY-MM-DD>/_extraction-<source>`), one source, or one topic. Enumerate
dated folders with `list_pages` (CLI: `gbrain list`) or search using
**keyword-only mode by default** — MCP `search` with `match: "keyword"` or CLI
`gbrain search "<topic>" --match keyword` — so query terms are never sent to a
hosted embedding provider before consent (use hybrid/semantic search only after
confirming local embeddings via `gbrain doctor --json` or getting explicit user
consent). Read each atom page with `get_page`, set its batch `source` field to
`source_slug` (else `source_url`), and assign a shared `cluster` slug to atoms
expressing the same core idea. Only include dated atom cards
(`atoms/<YYYY-MM-DD>/<slug>`, never `_extraction-*` summaries or non-atom pages).

## 2. Score each atom (1 to 5 per axis)

Three substance axes count double; three packaging axes count once (weighted
total out of 45). The initial 0-100 triage `score` written by
`content-atom-extractor` is separate from this audit; leave it unchanged unless
the user asks to update it.

**Substance (weight 2)**

- `insight`: carries a mechanism, non-obvious cause, inversion, or hidden cost?
  1 = platitude; 3 = familiar idea with a specific angle; 5 = reusable named mechanism.
- `originality`: fresh frame or cliché? 1 = fortune cookie; 3 = known idea
  through a specific lens; 5 = newly coined and portable.
- `specificity`: concrete and self-contained? 1 = vague or cut off; 3 = complete
  but generic; 5 = evidenced, stands alone.

**Packaging (weight 1)**

- `voltage`: 1 = flat; 3 = clean; 5 = quotable.
- `voice`: 1 = generic; 3 = compatible with the user; 5 = unmistakably theirs.
- `usefulness`: 1 = inert trivia; 3 = usable with work; 5 = ready to use.

Use the full range. If most atoms score 4 or 5, recalibrate against the anchors.

## 3. Flags and labels

- `flags` (any one forces `delete`): `platitude` (true but says nothing),
  `fragment` (needs missing context), `garbled` (bad transcript, truncated, or
  heading posing as an atom), `thin-source` (no real quote and too thin to stand
  alone), `off-topic` (unrelated to the user's interests), `unsupported`
  (demonstrably false or unrecoverable claim not worth rewording).
- `grounding` for factual claims: `verified` (accurate and sourced), `opinion`
  (framed as a view), `needs-source` (plausible claim missing a citation — turns
  a surviving verdict into `rewrite` unless the score or gates already make it
  `delete`), `unsafe` (wrong or misleading — goes to `rewrite` if `insight >= 3`,
  else `delete`).
- `sensitivity`: copy from the atom page (`public`, `needs-review`, or
  `private`). Missing or blank sensitivity is treated as `private` and clustered
  only with other unlabelled atoms.
- `risk`: boolean (`true` or `false`). Set `true` if the atom could
  misrepresent the user; it goes to `rewrite` regardless of score.
- `overrides`: rescue a low score only if intelligible — `voice` (uniquely the
  user's), `project` (feeds an active project), `provenance` (irreplaceable
  real moment with content).

## 4. Run the scorer

Create an owner-only scratch folder outside the repository and chain commands
in one shell call (or substitute the printed literal path in later shell calls,
since shell variables do not persist across calls):

```bash
TMP=$(mktemp -d) && chmod 700 "$TMP" && echo "$TMP"
```

The scorer takes a JSON array at `<TMP>/batch.json` (resolve `<skill-dir>/scripts/score.mjs` relative to this `SKILL.md`):

```json
[
  { "slug": "atoms/2026-01-15/claims-clerks", "cluster": "hidden-labor",
    "source": "media/articles/example-source", "sensitivity": "public",
    "scores": { "insight": 4, "originality": 4, "specificity": 5, "voltage": 3, "voice": 3, "usefulness": 4 },
    "grounding": "verified" },
  { "slug": "atoms/2026-01-15/paperwork-again", "cluster": "hidden-labor",
    "source": "media/articles/another-source", "sensitivity": "public", "adds": "",
    "scores": { "insight": 3, "originality": 3, "specificity": 3, "voltage": 3, "voice": 2, "usefulness": 2 } }
]
```

```bash
node <skill-dir>/scripts/score.mjs "<TMP>/batch.json" > "<TMP>/plan.json"
node <skill-dir>/scripts/score.mjs "<TMP>/batch.json" --table
```

If local file writes were not requested, pipe the batch via stdin (`-`) so
nothing is written to disk:

```bash
node <skill-dir>/scripts/score.mjs - --table <<'JSON'
[ ... ]
JSON
```

Verdicts from weighted percentage `round((2*(insight+originality+specificity)+voltage+voice+usefulness)/45*100)`:

| Score | Verdict | Also required |
|---|---|---|
| 85%+ | `elite` | no axis < 3; at least two 5s, one on a substance axis (an 85%+ atom missing an elite gate is judged by the `keep` gates) |
| 75-84% (or 85%+ missing elite gates) | `keep` | `insight >= 3`, `originality >= 3`, `insight >= 4` or `originality >= 4`, `specificity >= 3`, and `voice >= 3` or `usefulness >= 4` |
| 55-74% (or 75%+ missing keep gates) | `merge`, `rewrite`, `weak-keep`, or `delete` | override -> `weak-keep`; else if `insight < 3` -> `delete`; else if `specificity < 3` or `voltage < 3` -> `rewrite`; else `merge` |
| below 55% | `delete` | `weak-keep` only with an override |

Atoms going to `rewrite` or `delete` take no part in clustering. Among the rest,
clusters split strictly by audience (`public`, `needs-review`, `private`, and
unlabelled never cross-merge). Within each cluster, the highest-scoring strong
keeper (`elite` or `keep`, falling back to `weak-keep` when no strong keeper
exists) becomes the canonical atom (an override-rescued `weak-keep` never
absorbs a higher-scoring eligible atom — stronger mid-band members go to
`rewrite` instead); up to two additional non-override keepers stay only if their
`adds` field names a distinct angle not already covered by the canonical atom or
an earlier keeper (members carrying a `project` override with a distinct angle
stay without consuming those two slots; verify semantic distinctness yourself);
remaining eligible members `merge` into the canonical atom. If no member is a
keeper, every member goes to `rewrite`. A lone `merge` atom also goes to
`rewrite`. Only eligible (non-delete, non-rewrite) atoms count toward
`concept_page_candidates`. The plan includes `delete_needs_approval`,
`delete_after_merge_needs_approval`, and `concept_page_candidates` (clusters
with 5+ distinct sources, flagging `unlabelled: true` when unlabelled).

## 5. Review and apply the plan

1. **Approve edits and brain-save cost first, then stop your turn:** Show the
   plan table naming every planned `merge` and `rewrite`. Before the first
   brain write (`append_page` or `edit_page`) in a session, disclose that
   GBrain's fact extraction is on by default and can trigger a paid chat-model
   call on each write (`gbrain config set facts.extraction_enabled false` disables
   it), ask once for approval of the merge/rewrite plan and save cost, and stop
   your turn to wait for a clear yes. A first-turn request does not count as
   prior approval; a standing yes applies only if given after this disclosure
   in an earlier turn or scheduled-job setup. When nobody can answer, write
   nothing and report the proposed plan.
2. **Merge (after approval):** Re-read the canonical page with `get_page` to
   confirm its `type: atom` and visibility (never copy private atom text onto a
   page with wider visibility). Add the facet line ("as seen in `<source>`:
   <its angle>", with its short quote) under `## Facets`: if the canonical page
   has no `## Facets` heading yet, append `## Facets` and the line together with
   `append_page` (or `edit_page` / CLI `gbrain append` if `append_page` is
   unavailable on a remote MCP server); if `## Facets` is not the last section,
   insert with `edit_page`.
   Keep absorbed source slugs inside `## Facets`; reserve `related_atoms` for
   surviving atom slugs only. Never replace the canonical page wholesale.
   Re-read the canonical page to confirm the facet landed before listing the
   absorbed page for deletion. Report `concept_page_candidates` for the user to
   promote if desired.
3. **Rewrite (after approval):** Fix approved `rewrite` atoms in place with
   `edit_page` (complete the thought, add the citation, or soften an unsourced
   claim into a view).
4. **Delete (separate explicit approval):** Never delete without asking. Present
   `delete_needs_approval` and `delete_after_merge_needs_approval` with a
   one-line reason per atom, noting that `delete_page` on GBrain `0.60.781.0+`
   is a soft delete with a 72-hour restore window, and wait for a separate yes.
   Before deleting each approved slug, verify via `get_page` that it is an
   `atoms/<YYYY-MM-DD>/<slug>` page (`type: atom`, not `subtype: extraction-summary`),
   then delete via `delete_page` (MCP) or `gbrain delete <slug>` (CLI). If
   neither delete tool is available, hand the user the list and stop. An
   override never authorizes deletion or publication. Keep `private` atoms out
   of anything shown outside the user's own conversation.

## 6. Report

Summarize counts per verdict, elite atoms with lessons, applied merges/rewrites,
any `concept_page_candidates`, and pending deletions awaiting approval. Delete
the temporary scratch folder once finished unless the user asked to keep it,
and report if anything remains on disk.

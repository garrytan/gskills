# Canonical Dual-Mode Book Atom Schema

Book atoms share one deterministic validator (`lib/books/verify.mjs`) across standalone local stores and linked GBrain graphs (`gbrain-base-v2`).

## Required & Canonical Frontmatter Fields

| Field | Type | Contract |
|---|---|---|
| `title` | string (`<= 80` chars) | Concise descriptive claim or concept title. |
| `type` | `"atom"` | Canonical GBrain page type. |
| `atom_type` | enum (11 values) | `insight \| anecdote \| quote \| framework \| statistic \| story_angle \| strategy_angle \| strategy \| endorsement \| critique \| collection`. |
| `technical_kind` | enum (6 values) | Additive domain tag: `principle \| heuristic \| framework \| failure_mode \| case_study \| quote`. |
| `dream_generated` | `true` | Mandatory anti-loop guard preventing recursive atom extraction in GBrain. |
| `visibility` | `"private" \| "public"` | Defaults to `"private"` for commercial books; candidates can never widen book visibility. |
| `sensitivity` | `"private" \| "needs-review" \| "public"` | Strictly clamped against book privacy. |
| `lesson` | string | Actionable, self-contained engineering or operational rule/insight. |
| `concepts` | `string[]` | Kebab-case domain concepts used for deterministic `book-index.json` matching and graph backlinks. |
| `digest_slug` | string | Canonical digest slug: `media/books/<shelf>/<book-slug>` (`type: media`, `subtype: book-digest`). |
| `book_quote` | string | Verbatim unique slice (`>= 8` words or `>= 40` chars) verified strictly inside the Stage-1 chunk sent to the model. |
| `book_quote_offset` | `[start, end]` | UTF-16 code-unit offsets inside the exact Stage-1 chunk. |
| `book_quote_verified` | `true` | Namespaced flag (never sets GBrain's `source_quote_verified: true` when the quote does not live verbatim in the bound GBrain page). |
| `book_chunk_sha256` | 64-hex | SHA-256 of the exact Stage-1 chunk text verified against. |
| `original_source_sha256` | 64-hex | SHA-256 of the immutable raw source book file. |
| `normalized_sha256` | 64-hex | SHA-256 of Stage-1 `normalized.txt` (catches OCR/normalizer drift on `--trace`). |
| `normalizer_version` | string | Version tag of the Stage-1 normalizer (e.g. `books-norm-v1`). |
| `source_offset` | `[globalStart, globalEnd]` | Global character span inside `normalized.txt` for 4-layer `--trace`. |
| `original_source_ref` | string | Local immutable source path (kept local/private; validated under `<book-root>` containment). |
| `page_range` | `[startPage, endPage]` | Mandatory for PDF sources; optional for EPUB/Markdown. |
| `chapter` | string (optional) | Chapter heading when present in TOC/outline. |
| `tradeoff_with` | `string[]` (optional) | Preserved competing atom slugs when numeric bounds or polarity conflict. |

## Slug Parity & Provenance Links

- **Slug format:** `atoms/<YYYY-MM-DD|undated>/<stem>-<8-hex>`, where the 8-hex hash is `sha256(digest_slug + "\0" + rawTitle).slice(0, 8)` matching GBrain's `atomSlug` byte for byte.
- **GBrain graph edges:** Emit `add_link({ from: digest_slug, to: atom_slug, link_source: "atom-provenance" })` in the same source, and batch `put_pages` with one deterministic `request_id` per ordered batch for idempotent reply-loss replay.
- **Compatibility with `content-atom-extractor`:** `lib/books/verify.mjs` accepts both `mode: "book"` (strict single-chunk verbatim `book_quote*` verification) and `mode: "social"` (article/newsletter atoms with social draft angles).

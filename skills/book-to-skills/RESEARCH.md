---
skill: book-to-skills
tier: full
last_researched: 2026-12-08
refresh_cadence_days: 180
research_scope: Open specifications for EPUB3 containers, PDF document structure, CommonMark normalization, and Node.js child-process isolation for deterministic book ingestion and verifiable provenance.
sources:
  - url: https://www.w3.org/TR/epub-33/
    title: "W3C EPUB 3.3 Recommendation"
    checked_at: 2026-12-08
    license_class: public_spec
  - url: https://www.rfc-editor.org/rfc/rfc8118.html
    title: "IETF RFC 8118 — The application/pdf Media Type"
    checked_at: 2026-12-08
    license_class: public_spec
  - url: https://spec.commonmark.org/0.31.2/
    title: "CommonMark Specification 0.31.2"
    checked_at: 2026-12-08
    license_class: public_spec
  - url: https://nodejs.org/api/child_process.html
    title: "Node.js Child Process Documentation"
    checked_at: 2026-12-08
    license_class: official_docs
---

# Research Basis: Books to Atoms to Composable Skills

## Current State of the Art

Deterministic document ingestion pipelines separate container parsing, text extraction, and optical character recognition (OCR) from downstream language-model synthesis so every extracted claim remains auditable against immutable source bytes:

- **EPUB 3.3 containers (W3C):** An EPUB publication is an Open Container Format (OCF) ZIP archive declaring `META-INF/container.xml`, an OPF package spine ordering XHTML content documents, and an optional `META-INF/encryption.xml` manifest signaling protected resources. Reading only manifest-declared text entries avoids inflating large embedded raster assets into memory.
- **PDF media structure (RFC 8118):** PDF files carry heterogeneous per-page content streams that may mix selectable vector text with scanned image-only pages or tables. Reliable extraction evaluates text density and encoding health per page rather than assuming a single document-wide average represents every page.
- **Canonical Markdown normalization (CommonMark 0.31.2):** Normalizing extracted chapters into deterministic UTF-8 Markdown with recorded heading spans and page anchors yields stable byte offsets (`source_offset`) and reproducible SHA-256 digests (`normalized_sha256`) for single-chunk verbatim quote verification.
- **Isolated external tool orchestration (Node.js):** Invoking user-installed OS binaries with `shell: false`, explicit process-group cleanup, bounded stdout/stderr caps, and live scratch-directory quota monitoring prevents argument injection, `ENOBUFS` failures, and disk exhaustion on malformed inputs.

## Edge Cases & Failure Modes

- **EC-1 (Mixed-layout PDFs with single scanned tables):** A 250-page technical manual with 248 clean text pages and 2 scanned parameter tables passes a document-wide average character-density check yet loses the exact tables needed by downstream engineering queries. Per-page OR-based density and garble gating catches isolated scanned pages and applies targeted per-page OCR only to flagged pages.
- **EC-2 (Header-only scanned PDFs skipped by naive OCR flags):** Scanned PDFs stamped with a running page header or page number contain a tiny selectable text layer; naive skip-text OCR modes skip those pages entirely. Targeted per-page forced OCR on flagged pages recovers full page text and splices it into exact page slots.
- **EC-3 (EPUB XML entity expansion and large media payloads):** Real-world EPUB3 chapters include `<!DOCTYPE html>` declarations and named HTML entities (`&nbsp;`, `&mdash;`) alongside hundreds of megabytes of illustrations. Selective ZIP entry reading plus a tolerant non-expanding XHTML tokenizer rejects XXE/entity-expansion payloads while parsing standard HTML entities safely.
- **EC-4 (Short-lived CLI process lock races):** Multi-stage pipelines run as discrete CLI invocations, so PID-only locks misclassify live workflows as stale when one subcommand exits. Run-scoped UUID leases with wall-clock expiry, periodic heartbeats, and a crash-safe mutex eliminate stale-takeover races.
- **EC-5 (Mid-lease source replacement or OCR offset drift):** If a user replaces a source book file between Stage 1 and commit or re-runs OCR with a different engine version, stored offsets can point at unrelated text. Binding both `original_source_sha256` and `normalized_sha256` on commit and `--trace` fails closed on drift.
- **EC-6 (Multi-sender prompt leakage in automatic book surfacing):** Surfacing personal book indexes on multi-sender messaging hosts without authenticated sender verification can disclose private library entries to third parties. Enforcing `visibility === "public"`, active-store scoping, and authenticated `audience: owner` keeps multi-sender turns fail-closed.

## Practical Reference & Guardrails

1. Keep raw source books read-only and outside tracked git worktrees; store transient chunks, normalized text, and leases under a store-scoped state directory with `0600` file / `0700` directory permissions.
2. Verify every candidate atom quote strictly inside the exact Stage-1 chunk sent to the extractor (`>= 8` words or `>= 40` characters, unique match) and preserve numeric or conditional contradictions as explicit trade-offs rather than collapsing them.
3. Require `>= 5` verified actionable technical atoms before opt-in Stage-4 distillation, keep personal book-derived skills local-only via `gskills mine add --local-only`, and restrict public candidate handoffs to structural briefs rebuilt from `>= 2` independent open standards per invariant.

## Verified Primary Sources

- [W3C EPUB 3.3 Recommendation](https://www.w3.org/TR/epub-33/) — Container structure, OPF spine ordering, XHTML content documents, and encryption manifest rules.
- [IETF RFC 8118 — The application/pdf Media Type](https://www.rfc-editor.org/rfc/rfc8118.html) — PDF media type semantics, encryption/security considerations, and stream processing constraints.
- [CommonMark Specification 0.31.2](https://spec.commonmark.org/0.31.2/) — Deterministic ATX heading and block parsing rules for canonical Markdown normalization.
- [Node.js Child Process Documentation](https://nodejs.org/api/child_process.html) — Non-shell subprocess spawning, detached process-group termination, and stream buffering behavior.

# Hardening notes: render-pdf

- **Scope & boundaries:** Standalone (Node.js >= 18 + local PDF renderer such as Chrome/Chromium or `pandoc`/`weasyprint`). Use for clean Markdown-to-PDF conversion; use `page-layout` for custom grid-designed print pages, `make-doc` for editable `.docx`, and `pdf-ingest` for ingesting PDFs into GBrain.
- **Image & path confinement:** `scripts/render-pdf.mjs` confines inline Markdown, reference-style Markdown, and raw HTML image paths to the source directory (blocking traversal, symlink escapes, and remote/unsafe schemes unless explicitly allowed).
- **No-clobber & atomic output:** Refuses to overwrite existing PDFs without `--overwrite`, rejects input-equals-output aliasing, publishes via temp file with `COPYFILE_EXCL` fallback, and verifies table/overflow checks cleanly.

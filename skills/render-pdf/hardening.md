# Hardening notes: render-pdf

- **Scope & boundaries:** Standalone (Node.js >= 18 + local PDF renderer such as Chrome/Chromium or `pandoc`/`weasyprint`). Use for clean Markdown-to-PDF conversion; use `page-layout` for custom grid-designed print pages, `make-doc` for editable `.docx`, and `pdf-ingest` for ingesting PDFs into GBrain.
- **Image & path confinement:** `scripts/render-pdf.mjs` confines inline Markdown, reference-style Markdown, and raw HTML image paths to the source directory and refuses remote image URLs (`http://`, `https://`) — save images locally inside the source folder first.
- **Credential & secret-URL guard:** Scans the full Markdown source (including fenced code blocks) and refuses login URLs and sensitive query-string tokens/signatures before rendering.
- **No-clobber & atomic output:** Refuses to overwrite existing PDFs without `--overwrite`, rejects input-equals-output aliasing, publishes via temp file with `COPYFILE_EXCL` fallback, and when local PDF inspection tools are absent refuses to replace an existing PDF even with `--overwrite` so a verified file is never replaced by an unchecked build.

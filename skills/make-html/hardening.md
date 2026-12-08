# Hardening notes: make-html

- **Scope & boundaries:** Standalone (Node.js >= 18; zero npm packages). Use for authoring/checking clean single-file offline HTML pages; use `single-page-html` for pandoc-converted Markdown bundles, `page-layout` for designed print layouts, and `render-pdf` for PDFs.
- **Offline self-containment checks:** `scripts/check.mjs` detects external network references across attribute-order-independent `<meta http-equiv="refresh">`, `data-src`, `srcset`, `<link>`, `<script>`, and grouped CSS `url(...)` / `@import` rules, plus inline event handlers or unsafe schemes.
- **Safe file handling:** `scripts/build.mjs` enforces opt-in `--overwrite` with atomic temp-file publish and `COPYFILE_EXCL` fallback, rejects input-equals-output aliasing, and confines inlined assets to allowed local roots.

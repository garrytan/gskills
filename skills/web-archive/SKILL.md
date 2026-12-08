---
name: web-archive
version: 1.0.0
description: |
  Save a lasting copy of a web page before it changes or disappears: one
  self-contained HTML file with its styles and images inlined, a screenshot,
  and a receipt with the capture time and a SHA-256 checksum to detect later
  changes. Works on one URL, a list, or a file of URLs. Not for historical
  Wayback lookups, image-only captures (use web-screenshot), archiving local
  folders (use archive-data), or converting local files to styled HTML (use
  single-page-html).
triggers:
  - "archive this web page"
  - "save a lasting copy of this url"
  - "archive these links"
  - "preserve this web page"
  - "snapshot this url before it changes"
tools:
  - exec
  - read
  - append_page
mutating: true
writes_pages: true
proactive: on-request
env:
  - GSKILLS_BROWSER
  - GSKILLS_MONOLITH
---

# Web archive: a lasting, checkable copy of a page

Pages change and links rot. When the user asks to preserve a URL (terms, pricing, policy, announcement) — or gives a standing instruction to archive sources — capture a passive offline HTML file, a screenshot, and a SHA-256 receipt. When a user merely cites a URL without asking to archive it, offer first rather than fetching or writing files automatically.

## What it needs

- Node.js 20.11+ and the intact skill layout (`<this skill's folder>/scripts/archive.mjs` imports `lib/fetch-page.mjs` and `lib/browser.mjs`).
- Optional `monolith` (`brew install monolith` or `cargo install monolith`, or set `GSKILLS_MONOLITH`) for single-file asset inlining, plus local headless Chrome/Chromium/Edge (`GSKILLS_BROWSER` if not on PATH) for screenshots and client-rendered pages. Without `monolith`, the script saves rendered HTML (marked `partial: true`; external assets are blocked by the offline CSP, and `note` says whether a screenshot was captured).
- Works locally for HTML/PNG/receipt archival with zero GBrain runtime dependency; `append_page` is only needed if the user also wants the receipt recorded on a GBrain page.

## Run

```bash
# One URL or several (passive --no-js offline HTML is the CLI default)
node <this skill's folder>/scripts/archive.mjs https://example.com/terms --out ./web-archive

# From a file (one URL per line, # comments and blank lines skipped)
node <this skill's folder>/scripts/archive.mjs --file urls.txt --out ./web-archive [--yes]
```

- **Passive default (`--no-js`):** strips `<script>` blocks, inline `on*` handlers, `srcdoc`, `javascript:` links, and `<meta http-equiv="refresh">` tags, and injects a strict offline CSP so reopening the saved HTML cannot execute scripts or trigger automatic remote requests. Pass `--keep-js` **only after getting explicit user approval** (it keeps live page scripts and marks `scripts: "kept"`).
- **Cross-site redirects:** preflight refuses cross-domain redirects (such as shortlinks) for safety and returns `redirectTo` in the JSON error; inspect the target domain with the user and re-run on the resolved URL if intended.
- **Batch cap:** batches over 50 URLs require user confirmation and `--yes`. Each URL runs in its own error boundary.
- **Exit codes:** `0` all URLs archived (or `--help`), `1` one or more URLs failed or were skipped (inspect per-URL JSON `ok`/`skipped`), `2` usage error, empty `--file`/`--out`, unknown flag, unreadable `--file`, or `>50` URLs without `--yes`.

## Rules & verification

- **Public pages only & secret hygiene:** refuses URLs carrying `user:pass@`, strips `monolith`'s source-URL metadata comment, sanitizes existing and injected `<base href>` tags (stripping credentials, queries, and fragments), redacts secret/sharing query parameters from receipts, stdout, and error text, routes `monolith` and browser requests through the internal-address guard, checks monolith, plain HTML, and rendered SPA DOM for access walls or 429/error pages, and fails closed if a script-shell SPA cannot render.
- **Checksum verification:** compare later with `sha256sum <slug>.html` (POSIX), `shasum -a 256 <slug>.html` (macOS), or `Get-FileHash <slug>.html` (Windows). For stronger tamper evidence beyond a local sidecar receipt, record the SHA-256 outside the archive folder (in a brain page or version control).
- **Optional brain filing:** if the user has GBrain linked and wants the receipt recorded alongside the citing note, append the local archive path and SHA-256 with `append_page`. Saving to the brain can cost money: GBrain's fact extraction is on by default when a chat-model key is configured (`gbrain config set facts.extraction_enabled false` disables it). Tell the user and ask once per session before the first brain write (standing routines cover their own saves; if unattended with no consent, report what you would have saved instead).

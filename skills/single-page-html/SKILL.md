---
name: single-page-html
version: 1.0.0
description: |
  Convert a Markdown document into one strict, zero-script, zero-network
  self-contained HTML file suitable for offline archival or email attachment.
  Strips YAML frontmatter, embeds only verified local images inside the
  document folder, refuses login/token URLs and executable HTML, and verifies
  zero leftover network requests before writing.
triggers:
  - "convert markdown to an offline html file"
  - "make this markdown an html page I can email"
  - "export markdown as a self-contained html file"
  - "strict zero-script single-file html"
  - "offline html archive from markdown"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Single-page HTML (strict Markdown archive)

Convert Markdown into a single locked-down, zero-script HTML file that opens
offline, travels cleanly as an email attachment, and makes zero network
requests.

Choose a sibling skill when it fits better:
- Hand-authored HTML layouts, custom CSS grids, or linting an existing HTML file -> `make-html`.
- Printable PDF from Markdown -> `render-pdf` (or `brain-pdf` for a GBrain page).
- Editable Word document -> `make-doc`.

## Prerequisites

- **Node.js 20+** (zero npm packages).
- **pandoc 2.19+** on `PATH` (if missing, tell the user to install it rather than silently switching tools).

## 1. Input rules enforced before rendering

- **Verified local images only:** every Markdown image must exist as a non-empty regular image file (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.avif`, `.bmp`, `.ico`, <= 20 MB) inside the source Markdown's folder (remote URLs, non-image extensions, `../` escapes, escaping symlinks, and SVGs containing scripts or external references are refused before rendering; ask the user before downloading any web image).
- **No scripts or loading HTML:** raw HTML (outside harmless `<!-- ... -->` comments) that executes scripts (`<script>`, `on*` handlers, `javascript:` URIs) or loads external assets (`<img>`, `<link>`, `<iframe>`, etc.) is refused by item position.
- **No credentials or tokens:** URLs (absolute, protocol-relative or relative) carrying a username, password, or secret query/hash parameter (`token`, `api_key`, `sig`, `password`, etc.; benign params like `?key=ENG-42` are allowed) are refused without echoing the secret.
- **YAML frontmatter:** automatically stripped from a temporary copy before conversion (its `title:` sets the HTML title when `--title` is omitted; H1 detection inspects the parsed document outside fenced code blocks so `# comments` inside code samples never suppress the document's `<h1>`).

## 2. Convert

```bash
S=<this skill's folder>/scripts
node "$S/single-html.mjs" report.md out/report.html [--title "Quarterly review"] [--overwrite]
```

- Runs `pandoc` inside a clean temporary staging folder holding only approved local images, embeds them with a readable print-friendly stylesheet, and verifies zero scripts and zero external network loads (including SVG `href`/`xlink:href`, `<object data>`, `srcset`, `<base href>`, and `<meta http-equiv="refresh">`) before publishing atomically with exclusive creation unless `--overwrite` is passed.
- Creates missing output parent directories cleanly and refuses to overwrite an existing `.html` file unless `--overwrite` is passed after user agreement.
- Exit codes: `0` written cleanly, `1` refused or failed (nothing written), `2` invalid CLI flags or usage.

## 3. Check and deliver

- Inspect the opening of the generated `.html` file to confirm title, headings and reasonable file size.
- Hand over the output path as the delivered file; emailing or sharing it is the user's call.

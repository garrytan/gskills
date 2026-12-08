---
name: make-html
version: 1.0.0
description: |
  Author, custom-style, or lint a standalone single-file HTML page that opens
  offline and prints cleanly: inline CSS in one style block, embedded local
  images, system fonts, and an automated offline/design linter. Supports
  hand-written custom HTML layouts and pandoc Markdown builds.
triggers:
  - "make a styled single-file html page"
  - "lint this standalone html file"
  - "hand-written single-file html report"
  - "check this html file for offline and design issues"
  - "standalone html page with custom layout"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Make and lint a single-file HTML page

Use this skill when you need a **custom-styled or hand-authored single-file HTML
page** (such as a comparison grid, styled report, or custom layout) or want to
**lint an existing standalone HTML file** for offline self-containment and design
mistakes.

Choose a sibling skill when it fits better:
- For quick, strict zero-script Markdown-to-emailable-HTML archival conversion, use `single-page-html`.
- For a PDF, use `render-pdf`; for a print grid poster/flyer, use `page-layout`; for an editable Word file, use `make-doc`.
- For a hosted interactive web app or multi-file site, build a normal web project.

## Prerequisites

- **Node.js 20+** (zero npm packages).
- **pandoc 2.19+** on `PATH` (for `--sandbox`) only when building from Markdown via `build.mjs` (not needed for hand-written HTML + `check.mjs`).

## The single-file rules

1. **CSS in one `<style>` block** in `<head>`. No stylesheet links, CDN URLs or web fonts; system font stacks only.
2. **No external JavaScript.** Documents need none; if minimal interaction is genuinely required, inline it.
3. **Local images embedded** as `data:` URIs (confined to the input folder; SVG files containing scripts or external references are rejected).
4. **Print-ready:** include an `@media print` block with clean print styling.
5. **Width-safe:** `table { width: 100% }`, `img { max-width: 100% }`, and a `<meta name="viewport">` tag.

## From Markdown

```bash
S=<this skill's folder>/scripts
node "$S/build.mjs" notes/q3-review.md out/q3-review.html [--overwrite]
```

- Embeds local regular-file PNG, JPEG, GIF, WebP and clean SVG images (<= 20 MB) inside the input folder as `data:` URIs while leaving fenced and inline code samples untouched; remote images are never fetched (query strings are stripped from signed URLs so tokens never leak into HTML or warnings).
- Refuses login URLs (password before `@` or username on web addresses; `ssh`, `git`, `sftp` usernames allowed), same input/output path, non-`.html`/`.htm` outputs, and overwriting an existing file unless `--overwrite` is passed (published atomically with exclusive creation when `--overwrite` is omitted).
- Converts via `pandoc --sandbox`, wraps in [assets/page.css](assets/page.css), runs `check.mjs`, and writes the output only when error-free.
- Exit codes (shared by `build.mjs` and `check.mjs`): `0` clean, `3` warnings to review, `1` errors (nothing written / check failed), `2` bad usage or unreadable input (JSON error on stdout, never a raw stack trace).

## Written by hand (or linting existing HTML)

Start from this minimal shell and copy rules from [assets/page.css](assets/page.css), keeping semantic HTML (`h1`–`h3`, `p`, `table`, `figure`, `figcaption`):

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Document title</title>
<style>/* paste assets/page.css plus custom layout rules here */</style>
</head>
<body><main><h1>Document title</h1></main></body>
</html>
```

Validate any hand-written or edited file:

```bash
S=<this skill's folder>/scripts
node "$S/check.mjs" out/page.html
```

- **Errors (exit 1)** break offline self-containment: external stylesheets, external or SVG scripts (`src`, `href`, `xlink:href`), inline script network calls (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, remote dynamic `import()`), `<meta http-equiv="refresh">` redirects, `<base href>`, legacy `background=` attributes, media (`src`, `srcset`, `poster`), objects, SVG external refs, iframes, CSS `@import` / non-`data:` `url()` inside `<style>` or `style=`, or missing charset/viewport/title.
- **Warnings (exit 3)** flag design issues: missing `@media print`, multiple `<style>` blocks or `<style>` inside `<body>`, tables/images without width caps, centred body text, emoji headings, visible placeholders (`lorem ipsum`, `TODO`, `TBD`, `{{var}}`), >2 text typefaces, or >20 inline `style=` attributes.

## Visual check & deliver

Open the rendered file locally in a browser at desktop and mobile widths to verify layout (or, if you want an automated screenshot and have Chrome/Playwright installed, use `web-screenshot`, noting any paid vision inspection requires user approval). Hand over the single HTML file with its file size; publishing or emailing it is the user's call.

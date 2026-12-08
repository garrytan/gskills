---
name: compendium-export
version: 1.0.0
description: |
  Turn a research folder (a synthesis page plus one summary page per source,
  the layout research-compendium writes) into one self-contained PDF and
  Word (.docx) file to hand to someone: a table of contents, the synthesis
  first, every source section below it, links between pages rewritten to
  jump inside the file, and links to the original sources kept live. Not for
  creating a compendium (research-compendium), linting compendium format
  (compendium-format), adding a replication appendix (preserve existing
  appendices unchanged during export), or rendering a single Markdown file
  (render-pdf, make-doc).
triggers:
  - "export the compendium"
  - "turn this research folder into one pdf"
  - "compendium as a docx"
  - "bundle research folder into one document"
  - "hand someone the whole research pack"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_PDF_ENGINE
---

# Compendium export

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires Node.js 20.11+, `git` (when auto-detecting the notes
repository remote), `pandoc` (3.8.3+ when paired with current `typst`), and one
PDF engine (`typst` by default, or `weasyprint`, `wkhtmltopdf`, `xelatex`,
`lualatex`, `pdflatex`, `tectonic` via `GSKILLS_PDF_ENGINE`).

A research compendium lives as a folder of pages whose links point into a local
repository an external reader can't open. This skill packages it into one
self-contained Markdown, PDF, and Word document with a clickable table of
contents, rewritten internal jumps, live external source links, and private
notes-repository links stripped.

## 1. Check the folder

It expects the `research-compendium` layout on disk:

```
research/<topic>/compendium.md          the synthesis
research/<topic>/summaries/NN-<name>.md one summary per source
research/<topic>/sources/NN-<name>.md   the full source texts (optional)
```

Export packages existing material; it does not author, edit, or verify it
(preserve any existing replication appendix unchanged). If `fact-check` is
installed and the compendium has not been checked yet, run it first; on
standalone installs without `fact-check`, state clearly at delivery that the
contents were packaged without a fact-check pass.

## 2. Export

Resolve the bundled script relative to this skill's installed directory (never
assume the repository root is your working directory). Prefer `--out` outside
a synced notes repository so generated artifacts are not committed into your
notes tree:

```bash
node "<this-skill-dir>/scripts/export.mjs" --dir research/tool-sheds --out /tmp/tool-sheds-compendium
```

| Flag | Effect |
|---|---|
| `--dir <path>` | required research folder containing `compendium.md` |
| `--out <basepath>` | output path without extension (default `<dir>/export/<topic>-compendium`; keep out of synced notes repos) |
| `--title "..."` | document title (default: synthesis title) |
| `--sources` | append full source texts (ask the user before sharing externally) |
| `--pdf` or `--docx` | render one format only (default builds both; the merged `.md` is always written beside them and counts toward `--overwrite`) |
| `--overwrite` | replace existing `.md`, `.pdf`, or `.docx` output files (only after user confirmation) |
| `--notes-repo <url>` | web URL or git remote of the notes repo to strip (required if folder has no git `origin`) |
| `--no-notes-repo` | confirm the folder is not in any notes repo (required instead of guessing when no `origin` exists) |

Exit codes: `0` succeeded; `1` validation, login, broken-link, or render
failure; `2` usage/unknown-flag error.

### Built-in safety and rollback guarantees

- **Atomic publish (`files`, `errors`):** Renders into a temp stage and swaps
  all outputs only after every requested format succeeds; if publishing fails
  mid-way, prior files are restored (and if any backup restore fails, the backup
  stage is preserved intact and its `recoveryDir` is reported). Missing
  `pandoc` or PDF engine is reported honestly, never worked around.
- **Broken internal links (`broken`):** Stops before rendering if any link
  targets a missing heading (links back to `compendium.md` resolve to
  `#synthesis` and its headings).
- **Credential scrub (`login`):** Stops before rendering if any URL in a page
  body, `source_url`, title, or assembled Markdown carries a login, password,
  token, or signed query/fragment parameter—reporting only the page/field name,
  never the secret.
- **Images (`images`):** Replaces image tags with visible `*[Image not
  included]*` markers and lists every omitted image.
- **Private notes-repo stripping (`delinked`):** Drops inline links, reference
  links, autolinks, bare addresses, and `Original` lines pointing to the notes
  repository; stops rather than guessing when no git `origin` exists.
- **Code preservation:** Heading demotion, H1 detection, link/image rewriting,
  notes-URL stripping, and anchor checks all skip fenced code blocks and inline
  backtick spans so replication queries and code expressions stay untouched
  (credential URLs anywhere, including inside code, still block export rather
  than being silently edited).

## 3. Check the result

- Inspect `delinked`: if an omitted notes link matters to the reader, copy that
  page into the folder and re-export.
- Inspect `images` and tell the user which visuals were omitted.
- If `report-quality-gate` is installed, run it on the merged Markdown to
  verify external links still resolve.
- Open the PDF and spot-check the first, middle, and last pages plus TOC jumps.

## 4. Deliver

Tell the user where the files are, how many sections they contain, whether
`--sources` was included, and whether a fact-check ran. Sending the document
to someone else is the user's call: draft the note if asked, and if they want a
hosted link and `brain-storage` is installed, offer to upload only after they
say yes.

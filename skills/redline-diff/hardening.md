# Hardening notes: redline-diff

- **Standalone & optional GBrain mode:** Works standalone on local Markdown or plain-text files (`brain_mode: optional`; uses `gbrain search` in step 1 only when a brain is linked to locate earlier versions). Convert `.docx` or `.pdf` inputs first via `pandoc` or `pdftotext`.
- **Scope & anti-triggers:** For prose document redlines only—not source-code git diffs, pull-request review (`code-pr`), or UI screenshot comparisons (`pixel-match`).
- **Lazy PDF import & exit codes:** `node <this skill's folder>/scripts/diff.mjs` runs HTML generation with Node.js 20.11+ and no browser dependency; `--pdf` / `--pdf-only` lazily imports `lib/browser.mjs` (local Chrome/Chromium/Edge via `GSKILLS_BROWSER`; add `--no-sandbox` in root Linux containers). Exit codes: `0` complete, `1` PDF failed while `diff.html` + `manifest.json` remain valid (`pdf_error` recorded), `2` usage or existing-folder refusal.
- **Privacy:** Never publish the generated HTML page to a public host because it embeds the full text of both document versions.

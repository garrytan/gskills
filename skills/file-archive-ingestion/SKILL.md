---
name: file-archive-ingestion
version: 1.0.0
description: |
  Ingest a large personal file archive (Dropbox, Google Drive, Takeout,
  old laptop, emails, documents) into a GBrain knowledge base over days
  or weeks. Builds a resumable manifest, classifies by value tier, extracts
  text, files into the brain, and tracks progress without losing work.
  Not for single PDFs (use pdf-ingest), single-page PDF rendering (use
  brain-pdf), bulk-ingestion manifest patterns for already-structured
  sources (use bulk-ingestion), chat transcript archiving (use
  conversation-archive), off-machine backups (use archive-data), or
  audio/video transcription (use media-enrichment).
triggers:
  - "ingest my dropbox archive into my brain"
  - "ingest my google drive archive"
  - "ingest my google takeout"
  - "file archive ingestion"
  - "ingest my old laptop files into my brain"
  - "ingest decades of files into my notes"
tools:
  - exec
  - read
  - search
  - get_page
  - put_page
  - edit_page
mutating: true
writes_pages: true
writes_to:
  - people/
  - companies/
  - projects/
  - concepts/
  - sources/
  - journal/
  - personal/
proactive: on-request
---

# File archive ingestion

A big personal archive — ten years of Dropbox, a Google Takeout, an old laptop, a mailbox export — cannot be ingested in one session. Treat it as a resumable pipeline: crawl and hash locally first, get approval on scope and model spend, then work tier by tier from a private checkpoint manifest.

Read [../_brain-filing-rules.md](../_brain-filing-rules.md) before filing any page (privacy, ownership, and naming rules).

## What it needs

- Node.js 20.11+ (`<this skill's folder>/scripts/crawl.mjs` uses Node built-ins only; no network needed for Stages 1–2).
- Linked GBrain via MCP (`search`, `get_page`, `put_page`, `edit_page`) or local `gbrain` CLI (`BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"`). Note that `brain-modes.json` currently marks GBrain required in the pack; Stages 1–3 run locally without GBrain, and if no brain write path is available, Stage 6 writes local Markdown drafts to `$WORK/drafts/` instead.
- Private scratch workspace (`$WORK`): the crawler creates a new `--out` directory with mode `0700`, refuses overlapping or symlinked `--out` paths, and writes `manifest.json` atomically with mode `0600`. Keep `$WORK` outside both the source archive and `$BRAIN_DIR`.
- Optional format preflight (Stage 3): check available local tools before starting (`command -v python3 tesseract` plus any installed local PDF text extractor or local PST converter).

## The pipeline

```mermaid
flowchart LR
  S1[1. Scope] --> S2[2. Crawl & manifest] --> S3[3. Extract text] --> S4[4. Screen & classify] --> S5[5. Deduplicate] --> S6[6. File to brain] --> S7[7. Sync & verify]
```

### Stage 1 — Scope (read-only)

Before touching anything, confirm with the user:
- Archive source path(s) and label (never pass a symlink as root; pass the real directory).
- Which folders or categories are private/skip (tax, medical, passwords, legal privileged) — pass each excluded root-relative folder via `--exclude <relpath>` so excluded subtrees are pruned before listing or hashing.
- Default visibility (`private` for personal/correspondence files, never `world` without explicit approval).

### Stage 2 — Crawl & resumable manifest

Point the crawler at a local folder (desktop sync folder or downloaded export). Pass repeatable `--exclude` flags for user-excluded folders; exclusions persist in `manifest.json` across incremental re-crawls:

```bash
C="<this skill's folder>/scripts/crawl.mjs"
WORK="$HOME/.gskills/archive-work/<archive-label>"
node "$C" /path/to/archive --out "$WORK" --source "<archive-label>" --exclude "Taxes" --exclude "Medical"
node "$C" next --manifest "$WORK/manifest.json" --tier 1 --limit 20
node "$C" next --manifest "$WORK/manifest.json" --status unpack_needed --limit 20
node "$C" mark "notes/2018-journal.md" --manifest "$WORK/manifest.json" --status extracted
node "$C" mark "notes/2018-journal.md" --manifest "$WORK/manifest.json" --status written --page "journal/2018-reflections"
```

**Manifest status lifecycle:** `pending` -> `extracted` -> `classified` -> `written` (plus `skip`, `error` with `--error "<reason>"`, and `unpack_needed` for nested `.zip`/`.tar` archives). Always update each item's status via `mark` at the end of each stage so `next --status <stage>` resumes cleanly.

| Exit code | Meaning |
|---|---|
| `0` | Success (or `--help`) |
| `1` | Unreadable root or corrupt manifest JSON |
| `2` | Usage error, symlink/overlapping `--out`, wrong-archive `--out`, invalid status, or unknown entry |

- **Crawler behavior:** deterministic path sort, SHA-256 deduplication up to `--max-mb` (default `50` MB; preserves already-ingested hash dedup across re-crawls), skips symlinks and `.git`/`node_modules`/`__MACOSX`, retires entries replaced by symlinks or exclusions.
- **Nested archives (`unpack_needed`):** inspect listing and verify uncompressed size cap (e.g. `<= 2 GB` and no `..` / absolute entry paths) before unpacking into a separate `0700` folder `$WORK/unpacked/<item-id>/`, then crawl that unpacked folder into its **own** `--out "$WORK/unpacked-manifests/<item-id>"` (a second crawl into the parent `$WORK` is refused as another archive).

| Tier | Contents | Priority |
|---|---|---|
| **1 — Personal & correspondence** | Emails (`.mbox`, `.eml`, `.pst`, `.msg`), chat exports, journals/diaries/essays/notes | First (highest value & highest sensitivity) |
| **2 — Documents & specs** | PDFs, Office docs (`.docx`, `.pptx`, `.odt`, `.odp`, `.pages`, `.key`), Markdown/text/HTML | Second |
| **3 — Data & nested archives** | Spreadsheets, CSV/JSON/XML, images, nested `.zip`/`.tar` (`unpack_needed`) | Third |
| **4 — Skip by default** | OS metadata, binaries, raw media, source code (unless user opts in) | Skip |

### Stage 3 — Extract text locally (no external API calls)

Write extracted plain text under `$WORK/extracted/<id>.txt` (`0600`), using `sha256` when present or `sha256(relpath).slice(0, 16)` for files above `--max-mb` that have no file hash. Mark each item `extracted` (or `skip`/`error` with `--error`) as you go:
- **Plain text / Markdown / HTML / CSV / JSON:** read directly (strip HTML tags locally).
- **XML-packaged Office & eBooks (`.docx`, `.pptx`, `.xlsx`, `.odt`, `.odp`, `.ods`, `.epub`):** extract locally with Python `zipfile` + `xml.etree.ElementTree`, checking per-entry and total `ZipInfo.file_size <= 100 MB` before reading XML members to guard against zip/XML bombs.
- **`.rtf`:** strip control words locally or use `textutil -convert txt` (macOS) / `python3`.
- **`.pdf`:** use an installed local PDF text extractor (or `pdf-ingest` / local `tesseract` OCR for scanned PDFs after approval).
- **Standalone `.eml`:** parse single messages directly with Python `email.message_from_binary_file` (do **not** pass `.eml` to `mailbox.mbox`).
- **Multi-message mailboxes (`.mbox` / `.pst`):** convert `.pst` with an installed local PST converter if available, then stream `.mbox` message by message with Python `mailbox.mbox` (never load whole multi-GB mailboxes into memory). Checkpoint per mailbox path in `$WORK/mbox-progress.json` (`0600`):

```json
{
  "mail/sent.mbox": {
    "last_index": 450,
    "last_message_id": "<msg-id>",
    "processed": 450,
    "skipped_bulk": 120,
    "updated_at": "2026-12-07T00:00:00Z"
  }
}
```

  Process bounded slices (`<= 200` messages or `<= 50 MB` per batch), updating `$WORK/mbox-progress.json` after each slice so restarts resume at `last_index + 1`.
- **Unsupported legacy / proprietary binaries (`.pages`, `.key`, `.numbers`, legacy `.doc`/`.ppt`/`.xls`, `.msg`, non-OCR images):** if no approved local converter is installed, mark `skip` with `--error "no local extractor"` and report the skipped counts to the user rather than improvising broken XML parsing.

### Stage 4 — Local secret screening & classification

Before sending **any** extracted excerpt to an external LLM for classification, run a local secret screen over `$WORK/extracted/`, write hits to `$WORK/quarantine.json` (`0600`), mark those manifest entries `skip --error "quarantined secret"`, and do not proceed while unquarantined hits remain:

```bash
set +e
grep -rEl -e '-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|(api[_-]?key|access[_-]?token|secret[_-]?key|password)[[:space:]]*[:=][[:space:]]*[^[:space:]]{8,}' "$WORK/extracted" > "$WORK/quarantine-hits.txt"
rc=$?
set -e
[ "$rc" -eq 0 ] || [ "$rc" -eq 1 ] || { echo "secret screen failed (exit $rc); stopping before classification" >&2; exit "$rc"; }
```

Present the Tier 1–3 file counts, skipped/quarantined counts, total extracted characters, model provider/tier, and rough cost estimate, and **wait for explicit approval** before running any paid LLM classification or writing pages. Classify in small resumable batches (`next --tier 1 --status extracted --limit 20`), marking each `classified` and routing personal/sensitive files to `journal/` or `personal/` with `visibility: private`.

### Stage 5 & 6 — Deduplicate and file

Saving to the brain can cost money. GBrain's fact extraction is on by default when a chat-model key is configured (`gbrain config set facts.extraction_enabled false` disables it). Tell the user and ask once before the first save in a session (standing consent covers approved batches).

- **MCP host:** check existing pages (`search` / `get_page`), merge or append via `edit_page` / `put_page`, stamp `source_archive: <label>` and `source_path: <relpath>`, then mark `written --page <slug>` and verify with `get_page`.
- **Local GBrain CLI host:** write under `$BRAIN_DIR/<target-slug>.md`, commit **only** the newly written/updated note files (never `$WORK`), run `gbrain sync --no-pull --no-embed`, verify with `gbrain get <slug>`, and mark `written --page <slug>`.
- **No GBrain (local drafts fallback):** write structured Markdown drafts under `$WORK/drafts/<target-slug>.md` (`0600`), mark `written --page drafts/<target-slug>`, and report the draft folder path.

### Stage 7 — Verify & clean up

Offer paid embedding (`gbrain embed --stale`) separately with page count when using GBrain. Delete `$WORK/extracted/`, `$WORK/unpacked/`, and `$WORK/quarantine-hits.txt` when finished (`manifest.json` and `mbox-progress.json` may stay in `0700` `$WORK` if future incremental re-crawls are planned).

## Not this skill

- **Single PDF ingestion:** `pdf-ingest`
- **Rendering a brain page to PDF:** `brain-pdf`
- **Archiving coding/chat transcripts:** `conversation-archive`
- **Audio/video transcription:** `media-enrichment`
- **Cold encrypted backups / freeing disk space:** `archive-data`
- **Manifest pattern for structured bulk sources:** `bulk-ingestion`

---
name: brain-export
version: 1.0.0
description: |
  Zip a folder or selection of pages with the folder structure kept, after a
  privacy check when it is meant for someone else; read-only. Not for
  off-machine cold storage or freeing disk space (use archive-data), one
  combined PDF or Word handoff of a research folder (use compendium-export),
  single-page PDFs (use brain-pdf), or arbitrary non-notes downloads.
triggers:
  - "zip my notes"
  - "zip archive of my notes"
  - "markdown files as a zip"
  - "export a brain folder as zip"
  - "export these notes as a zip"
tools:
  - exec
  - read
  - search
mutating: false
writes_pages: false
env:
  - BRAIN_DIR
proactive: on-request
audience: owner
---

# Brain export: a folder of notes as a zip

Build a clean `.zip` of a folder or selection of notes with relative folder structure preserved, without modifying any notes. (Use `archive-data` for off-machine backup/space-freeing, `compendium-export` for one compiled PDF/DOCX handoff, and `brain-pdf` for a single page PDF.)

## What it needs

- `zip`, `unzip`, and Node.js 20.11+ with the intact skill layout (`<this skill's folder>/scripts/export-check.mjs` imports `lib/env.mjs` and `lib/privacy-check.mjs`; if invoking it prints `MODULE_NOT_FOUND`, link the skill from the repository root rather than copying the folder alone). If `zip` or `unzip` is missing, ask before installing; never swap in an archiver that follows symlinks or packs dotfiles.
- GBrain linked (`brain_mode: required` in this install; used to resolve `BRAIN_DIR` and for optional database-only export). Always resolve `BRAIN_DIR` explicitly and fail closed if empty or missing:

```bash
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR is unset or not a directory" >&2; exit 1; }
```

## Steps

1. **Pin down scope, delivery audience, and private marked staging folder.**
   - Identify the exact relative paths inside `$BRAIN_DIR`: a folder (`research/solar/`), named pages, or paths from `gbrain search` / `find`. Confirm the list when large or ambiguous.
   - **Verify who can read the destination:** owner-only mode applies **only** when delivering in a private 1:1 conversation or owner-only local path. Any group channel, shared folder, or external recipient requires strict privacy review (`--strict`) and explicit approval naming everyone with access.
   - Create a fresh `0700` marked staging folder and record the printed `STAGE` path for every later shell call:

```bash
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/brain-export.XXXXXX")" && chmod 700 "$STAGE" && touch "$STAGE/.brain-export-stage" && mkdir -p "$STAGE/tree" && echo "STAGE=$STAGE"
```

2. **Snapshot regular files into `$STAGE/tree` and run `export-check.mjs` on that frozen snapshot** (run this step for **every** export so the symlink-free regular-file list and `referenced_attachments` are always generated and live edits during review cannot alter zipped bytes; omit `--strict` only for verified owner-only 1:1 delivery):

```bash
STAGE="<recorded STAGE>"
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR missing" >&2; exit 1; }
C="<this skill's folder>/scripts/export-check.mjs"
# Enumerate regular files safely (no symlinks, no dotfiles), then copy the exact bytes into $STAGE/tree
node "$C" --root "$BRAIN_DIR" research/solar/ people/jordan-lee.md > "$STAGE/preflight.json"
node -e 'const fs=require("fs"),p=require("path"),d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")),src=process.argv[2],dst=process.argv[3]; for(const f of d.files){const to=p.join(dst,f); fs.mkdirSync(p.dirname(to),{recursive:true}); fs.copyFileSync(p.join(src,f),to);}' "$STAGE/preflight.json" "$BRAIN_DIR" "$STAGE/tree"
# After user approves any listed referenced_attachments, copy only those approved attachment files into $STAGE/tree as well and append them to $STAGE/approved-files.txt
# Scan the frozen staged tree (use --strict for any shared/external delivery; omit --strict only for verified owner-only 1:1)
node "$C" --root "$STAGE/tree" --strict . > "$STAGE/scan.json"
```

   `export-check.mjs --strict` exits `0` when clean, `1` when `needs_review` is true, and `2` on invalid args or traversal. Review `$STAGE/scan.json`:
   - `private_markers`: pages with non-public `visibility:` (anything other than `world`/`public`), non-public `sensitivity:`, `audience: owner`, or `readable_by:` restrictions (including block-scalar YAML and `book-mirror` / `book-mirror-synthesis`) — exclude unless explicitly approved.
   - `malformed_frontmatter`: pages whose YAML frontmatter could not be parsed cleanly — inspect manually before including.
   - `personal_paths`: files under any `personal/`, `journal/`, `journals/`, `health/`, `finance/`, `money/`, or `private/` segment — exclude unless approved.
   - `privacy_findings`: secrets, private keys, emails, phone numbers, and personal home paths from `lib/privacy-check.mjs` (never prints matched secret text) — redact or exclude.
   - `binary_files`: non-text files carrying no frontmatter — confirm manually.
   - `skipped_symlinks`: nested symlinks skipped by the scanner — never pack into the zip.
   - `referenced_attachments`: local `attachments/` files linked from selected pages — offer to include them so exported pages keep their images.
   - `remote_images`: external/bucket image URLs, full-size companion links, and `bucket-key:` references (`brain-image-embed`) — note that remote/bucket media is not bundled inside the `.zip`.
   For shared/external delivery, list all findings and ask the user what to omit; write the final approved regular-file list (one relative path per line, strictly a subset of `$STAGE/scan.json`'s `files`) to `$STAGE/approved-files.txt` (for verified owner-only 1:1 exports, copy `files` plus any wanted `referenced_attachments` from `preflight.json`).
3. **Build and verify the zip strictly from `$STAGE/tree` and `$STAGE/approved-files.txt`** (never re-walk live `$BRAIN_DIR` with `zip -r`):

```bash
STAGE="<recorded STAGE>"
command -v zip >/dev/null && command -v unzip >/dev/null || { echo "zip and unzip are required" >&2; exit 1; }
OUT="$STAGE/<descriptive-name>-$(date +%Y-%m).zip"
(cd "$STAGE/tree" && zip -q "$OUT" -@ < "$STAGE/approved-files.txt")
unzip -l "$OUT"
```

   Confirm the `unzip -l` listing matches `$STAGE/approved-files.txt` entry for entry with relative paths only (no leading `/` and no dotfiles).
4. **Deliver and clean up** (re-bind `STAGE`, verify prefix and marker before removing):
   - Harnesses with file attachments: deliver `$OUT` to the approved private conversation/destination with a one-line summary (folders, file count, any unbundled `remote_images`), then clean up:

```bash
STAGE="<recorded STAGE>"
case "$STAGE" in */brain-export.*) [ -f "$STAGE/.brain-export-stage" ] && rm -rf "$STAGE" ;; esac
```

   - Terminal/headless harnesses: move `$OUT` to a user-confirmed local path, print its absolute path and summary, then run the verified cleanup above.
   - Sending to anyone other than the user (mail, chat, shared channel, upload) requires an explicit yes naming the recipients or channel audience.

## Alternatives

- **Database-only pages:** Run `gbrain sources status` to find `<id>`, export into `$STAGE/tree` (`gbrain export --dir "$STAGE/tree" --source <id> --slug-prefix <prefix>`), scan with `export-check.mjs --root "$STAGE/tree" --strict .`, zip from the approved list, and run the verified cleanup.
- **Combined research handoff (PDF/DOCX):** use `compendium-export`.
- **Single page PDF:** use `brain-pdf`.
- **Password-protected HTML:** use GBrain's `publish` skill (create and send separately; never put the password in the same message as the file).

## Avoid

- Running `cd "$BRAIN_DIR"` without verifying `$BRAIN_DIR` is non-empty and exists.
- Zipping directly from live `$BRAIN_DIR` after review or running `zip -r` instead of zipping the reviewed frozen `$STAGE/tree` list.
- Absolute paths inside the archive, tarballs when a zip was asked for, or `rm -rf` on an unmarked directory.

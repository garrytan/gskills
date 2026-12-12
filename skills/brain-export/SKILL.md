---
name: brain-export
version: 1.0.0
description: "Export a folder or selection of GBrain Markdown notes as a zip bundle preserving vault folder structure, running a privacy check before sharing with a collaborator; read-only."
triggers:
  - "zip my brain notes"
  - "zip archive of my notes under"
  - "export a brain notes folder as zip"
  - "markdown notes as a zip for another editor"
  - "brain-export"
mutating: false
writes_pages: false
proactive: on-request
audience: owner
env:
  - BRAIN_DIR
---

# Brain export: bundle a GBrain notes folder

Sometimes the user wants the files themselves: a research folder to hand to a collaborator, a project's notes to open in another tool, a backup of one area. This skill builds the zip and delivers it. It never changes the notes.

## Steps

1. **Pin down what to export.** A folder (`research/solar/`), named pages, or everything matching a search (`gbrain search` or `find` with a pattern). Confirm the list when it is large or ambiguous ("the project notes" could be one folder or five).
2. **Check for private material** when the zip is meant for someone else: scan the selection for pages marked private in frontmatter, personal folders (`personal/`, journals, health, money), contact details, and mail or chat excerpts. List what you found and ask whether to leave it out. Exporting for the user's own use needs no check.
3. **Build the archive** from the notes root so paths inside it start at the folder, not at `/`:

```bash
out="$(mktemp -d)/<descriptive-name>.zip"
cd "$BRAIN_DIR" && zip -r -q -y "$out" research/solar/ people/jordan-lee.md -x "*/.*"
unzip -l "$out"
```

   Name the file for its contents and date (`solar-research-2026-01.zip`). A fresh temporary folder means no old zip gets appended to; `-y` stores symlinks as links instead of following them out of the notes, and hidden files are left out. Read the full listing before delivering a zip meant for someone else, and check it holds exactly the reviewed selection. If `zip` is missing, ask before installing it; don't swap in another archiver, because the others follow symlinks and include hidden files.
4. **Deliver** it to the user in the current conversation, with a one-line caption saying what is inside (folders, page count). Sending it to anyone other than the user, by mail, chat or upload, waits for the user's explicit yes naming the recipient.

## Alternatives

- `gbrain export --dir <out> --source <id> --slug-prefix <prefix>` writes pages out of the database as Markdown, which helps when a folder is partly database-only. Name the source, check the output folder holds only what was asked for, and zip it the same way.
- One page as a PDF: the `brain-pdf` skill.
- A password-protected HTML file: GBrain's `publish` skill. Creating the file and sending it are separate steps, and the password never goes in the same message as the file.

## Avoid

- Zipping the whole notes repository when a subset was asked for.
- Absolute paths inside the archive.
- A tarball when the user asked for a zip.
- Delivering without saying what is inside.

## Hardening notes

- **Added flags and env:** `scripts/export-check.mjs` supports `--strict` (fails on any secret, credential pattern, private contact detail, or symlink escape inside the staging tree) and `--root <dir>` (honors `BRAIN_DIR` when configured).
- **Safe staging and cleanup:** Stage exports in a `0700` directory, verify `export-check.mjs --strict` passes before creating or transferring the archive, and wipe one-time credential or key files only after transfer finishes (avoiding premature `EXIT` traps that race with transfer commands).
- **PEM and secret scanning:** Scan patterns use `grep -e` (or the Node scanner in `export-check.mjs`) so patterns beginning with `-----BEGIN` are never parsed as flags.

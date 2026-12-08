---
name: brain-image-embed
version: 1.0.0
description: |
  Image standard for pages: host a copy you control, embed inline with
  descriptive alt text, keep a full-size link, and lint for bare image links,
  weak alt text, expiring links and broken images. Applies only to brain and
  notes Markdown pages (not HTML/React codebases, website debugging, or
  standalone image captioning without a target notes page).
triggers:
  - "embed the screenshot on my notes page"
  - "inline images on my notes page"
  - "broken images in my brain notes"
  - "alt text on my notes page"
  - "image gallery on my notes page"
tools:
  - exec
  - read
  - edit_page
mutating: true
writes_pages: true
proactive: event
---

# Brain image embed

A notes page with a bare `"see photo"` link hides what matters. Whenever an image is attached to or linked from a **brain/notes Markdown page** (the event that triggers this skill), keep a copy the user controls, show it inline with descriptive alt text, and link the full size.

## What it needs

- Node.js 20.11+ and `<this skill's folder>/scripts/check-images.mjs` (imports `lib/fetch-page.mjs`; if invoking it prints `MODULE_NOT_FOUND`, link the skill from the repository root rather than copying the folder alone).
- Notes root: `BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path 2>/dev/null)}"` (verify non-empty and exists before linting local files).
- `file` command for verifying real image files; optional `exiftool` (to inspect/strip GPS/location EXIF before external uploads); optional `sips` (macOS) or ImageMagick `magick` to downsize >25 MP images; optional `brain-storage` (`<brain-storage skill folder>/scripts/store.mjs`) for >1 MB uploads.

## The rule: keep, show, link

For every image that belongs on a notes page (for example `companies/acme.md`):

1. **Keep a copy the user controls.** Never hot-link a third-party URL.
   - Under ~1 MB: save it in `$BRAIN_DIR/attachments/<page-slug>/<name>.<ext>` and link relative to the page (from `companies/acme.md` that is `../attachments/acme/<name>.jpg`; from a top-level page that is `attachments/<page-slug>/<name>.jpg`).
   - Larger (~1 MB+) or many images: upload with `brain-storage` (`node "<brain-storage skill folder>/scripts/store.mjs" put <file> <key>`).
     - If using a **publicly readable stable URL**, ask the user first (and check/strip photo GPS EXIF metadata first), then embed a `<= 1 MB` preview (or the stable URL) with `[Open full image](<stable-url>)` right underneath.
     - If the bucket is **private with no stable URL** (never paste expiring signed URLs), commit a downsized preview (`<= 1 MB`) under `attachments/<page-slug>/` for the inline embed and place `Full-size key: `<bucket-key>`` right below it — `check-images.mjs --check-full-links` accepts both a companion `[Open full image](url)` link and a `Full-size key:` line.
2. **Show it inline** with descriptive alt text (view the image first to describe what it actually shows; alt text is also what search indexes):
   `![Kitchen with the new shelving, looking east](../attachments/acme/kitchen.jpg)`
3. **Link the full size** right below it:
   `[Open full image](../attachments/acme/kitchen.jpg)`

## Steps

1. **Acquire & verify locally.** If starting from a remote image URL, download it first with the built-in guarded downloader (HTTPS-only, public-IP pinned, refuses cross-origin redirects unless listed in `--allow-hosts`, verifies `image/*` content-type, caps size, and refuses overwrite without `--overwrite`; never hot-link directly):

```bash
I="<this skill's folder>/scripts/check-images.mjs"
node "$I" download "https://example.com/photo.jpg" "$BRAIN_DIR/attachments/<page-slug>/photo.jpg" --max-mb 10
```

   Verify each staged file is a real image (`file <path>`). Before uploading a user photo outside the local repo, check for GPS/location EXIF metadata and ask whether to strip it. If inspecting a >25 MP image with a vision model to write alt text, downsize a working copy first (`sips -Z 4096 <in> --out <out>` or `magick <in> -resize 4096x4096\> <out>`).
2. **Store** each image using the `<1 MB` attachment or `brain-storage` rule above.
3. **Embed** each image in place inside the section it supports (`edit_page`, or edit `$BRAIN_DIR/<page>.md` directly). If you used `edit_page`, sync first (`gbrain sync --no-pull --no-embed`) and verify `$BRAIN_DIR/<page>.md` contains the new embed before linting so you never lint a stale local file; for DB-only pages not checked out on disk, export the updated page before running Step 4.
4. **Lint locally first** (no outbound requests by default):

```bash
I="<this skill's folder>/scripts/check-images.mjs"
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path 2>/dev/null)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR missing" >&2; exit 1; }
node "$I" "$BRAIN_DIR/companies/acme.md" --check-full-links        # local lint (default, offline)
node "$I" "$BRAIN_DIR/companies/acme.md" --check-full-links --json # machine-readable JSON findings
```

   Only pass `--check-urls` (which sends outbound HEAD/GET requests to remote image hosts) when the user explicitly asked to verify remote URLs or approved the list of distinct remote hosts first:

```bash
node "$I" "$BRAIN_DIR/companies/acme.md" --check-full-links --check-urls --allow-hosts cdn.example.com
```

   Passing `--allow-hosts` restricts both initial fetches and redirects to the user-approved host list (cross-host redirects emit `unapproved-redirect` without fetching the new host). Exit codes: `0` clean, `1` findings, `2` bad args. Emitted rules: `bare-link`, `weak-alt`, `expiring-link`, `missing-file`, `bad-path`, `no-page`, `missing-full-link` (with `--check-full-links`), `broken`, `not-an-image` (non-`image/*`, empty `Content-Type`, or `204`), `private-address`, `login-in-link`, and `unapproved-redirect`. Fix all findings until exit 0.
5. **Commit & sync:** Stage the updated page, plus `attachments/<page-slug>/` only when that folder was created (`[ -d "$BRAIN_DIR/attachments/<page-slug>" ] && git -C "$BRAIN_DIR" add "attachments/<page-slug>"`), commit (`git -C "$BRAIN_DIR" commit -m "Embed images on <page-slug>"`), run `gbrain sync --no-pull --no-embed`, and return the updated page path/link to the user.

## What it does on its own, and what it asks

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI, or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. Before the first save in a session, tell the user that and ask once; after a yes, save without asking again (a yes that starts a routine covers that routine's saves; if nobody is there to answer, don't save and report what you would have saved). Embed images in place (`edit_page`) rather than replacing the page.

- **On its own (after session first-save approval):** store `<1 MB` local attachments, embed inline, write alt text, and run offline `check-images.mjs --check-full-links` on the user's own pages.
- **Asks first:** uploading an image to any publicly readable URL (including stable bucket URLs), hosting a photo carrying GPS/location EXIF outside the local repo, adding a photo of a private person to a shared page, or running `--check-urls` against remote hosts.
- **Never:** invents placeholder visuals to fill missing captures, alters captured images, or strips watermarks or credits.

## Avoid

- `[Photo](url)` with no inline embed, or an inline embed with no full-size link / `Full-size key:` reference.
- Uploading an image without updating the target page, or hot-linking / pasting expiring signed URLs.

---
name: brain-image-embed
version: 1.0.0
description: |
  Image standard for pages: host a copy you control, embed inline with
  descriptive alt text, keep a full-size link, and lint for bare image links,
  weak alt text, expiring links and broken images.
triggers:
  - "embed the screenshot"
  - "inline images"
  - "broken images"
  - "alt text"
  - "image gallery on the page"
mutating: true
writes_pages: true
proactive: event
---

# Brain image embed

A page that says "see photo" with a bare link hides the thing that matters. If the image is worth keeping, it is worth showing. This skill applies one rule every time a page involves images, and checks the result.

## The rule: keep, show, link

For every image that belongs on a page:

1. **Keep a copy the user controls.** Never hot-link a third-party site: listings come down, posts get deleted, CDNs rotate links.
   - Under about 1 MB: save it in `attachments/<page-slug>/<name>.<ext>` at the top of the notes repository, and refer to it by a path relative to the page (from `companies/acme.md` that is `../attachments/acme/<name>.jpg`).
   - Larger, or many images: upload to the user's bucket with the `brain-storage` skill (its `store.mjs put <file> <key>` command). Use its stable link when the user has set one up; a signed link expires, so commit the image to the repository instead, or keep only the key on the page.
2. **Show it inline** with a description of what it shows: `![Kitchen with the new shelving, looking east](attachments/acme-office/kitchen.jpg)`. "image 1" is not a description; the description is also what search finds.
3. **Link the full size** on the next line: `[Open full image](attachments/acme-office/kitchen.jpg)`.

## When it applies

- A page that mentions a visual source: a post, a screenshot, a chart, a slide, a headline card, a meme.
- The user sends a photo to attach to a person, place or project page.
- Scraping a gallery or listing the user asked about: embed what was recovered, and say on the page if images were missing. Never invent or generate an image to fill a gap, and never alter a screenshot.
- Migrating an old page that has bare image links.

## Steps

1. **Stage** the images locally and confirm they are real images (`file <path>`, or `python3 -c "from PIL import Image; print(Image.open('<path>').size)"`). Shrink anything over about 25 megapixels before showing it to a vision model.
2. **Store** each one as above.
3. **Embed** each image in the section it supports. For a gallery, one embed per image, each with its own description.
4. **Check** the page:

```bash
node skills/brain-image-embed/scripts/check-images.mjs "$BRAIN_DIR/companies/acme.md"                # embed rules and local files
node skills/brain-image-embed/scripts/check-images.mjs "$BRAIN_DIR/companies/acme.md" --check-urls   # also request each remote image and confirm it is an image
```

   It exits 0 when clean and 1 with one line per problem: `bare-link`, `weak-alt`, `expiring-link`, `missing-file`, `broken`, `private-address` (a link or redirect that points at a local or private network address, which it does not request) or `login-in-link` (a link or redirect with a login in it, which it does not request). Fix and run it again; a page with images is done when it passes.
5. **Commit** the page and its attachments together and give the user a link to the page (GBrain's `brain-link-discipline`).

## What it does on its own, and what it asks

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. So before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a page that already exists, append to it (`append_page`) instead of replacing it, unless this skill says otherwise.

- **On its own:** store, embed, describe and check images on the user's own pages.
- **Asks first:** uploading an image somewhere other people can open it, or adding a photo of a private person to a page that is shared with others.
- **Never:** fabricates or edits an image to look like a real screenshot, or strips a watermark or credit.

## Avoid

- `[Photo](url)` with no inline image.
- Uploading an image and never touching the page.
- Linking the original site's image URL directly.
- A signed link pasted into a page; it works today and fails next week.

## Hardening notes

- **Added flags:** `scripts/check-images.mjs` supports `--check-full-links`, `--allow-hosts <csv>`, `--overwrite`, `--max-mb <n>`, and `--out <path>`.
- **Network and SSRF guards:** Image downloads block private, loopback, and link-local hosts unless explicitly permitted via `--allow-hosts`, enforce byte caps (`--max-mb`), validate image magic bytes and extensions, and refuse path traversal outside the target media folder.
- **Privacy and recovery:** Never embed images containing unredacted secrets or private tokens into public pages; if an image fetch fails or exceeds the size limit, keep the note's prose intact and record the skipped asset clearly.

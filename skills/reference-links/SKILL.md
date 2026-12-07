---
name: reference-links
version: 1.0.0
description: |
  Formatting rule for links in your own reader-facing output: whenever you
  point at a source (an article, post, notes page, meeting note, document, or
  paper), put the link on readable anchor text—the title, @handle, or a short
  description—and never print a bare URL, raw file path, internal slug, or
  unlinked source mention. Cuts Slack preview cards with labelled links.
  Formats link syntax only; not destination auditing (report-quality-gate),
  source capture during research (citation-gate), or action commands that take
  a target URL (web-screenshot).
triggers:
  - "link the sources"
  - "no bare urls"
  - "stop slack link previews"
  - "labelled links"
  - "labeled links"
  - "put links on the titles"
  - "use clickable titles instead of urls"
tools:
  - read
  - exec
mutating: false
proactive: event
---

# Link the words, not the address

Whenever reader-facing output points at an underlying source (an article, post,
notes page, meeting note, document, or paper), put the link on human-readable
anchor text. The reader should never see a raw URL, file path, or internal slug.

**Exception for machine-readable output:** When the user explicitly requests
unformatted addresses for a CSV or config file, or invokes an action tool
such as `web-screenshot` on a target address, preserve the literal address
unchanged.

**Prerequisites:** Standalone (`brain_mode: none`, no GBrain or external repo
libraries required). Both bundled helper scripts under `<skill-dir>/scripts/`
are self-contained and require only `Node.js 20.11+` (plus `git` for
`file-links.mjs`). On a read-only harness without `exec`, apply the link
grammar and manual check directly using URLs already in context. Under
`proactive: event`, harnesses with GBrain's event resolver load this rule
automatically; on other harnesses, load it when drafting briefings or digests.

**Pipeline order:** `citation-gate` captures real sources during research;
`reference-links` formats readable link labels for Slack or Markdown;
`report-quality-gate` verifies that every destination is direct and reachable.

## The rules

- **No bare URLs in prose.** Every reader-facing address sits inside a labelled
  link—not standalone, not `www.` bare hosts, not in parentheses `(url)`, and
  not as an unlabelled angle-bracket autolink. Markdown reference definitions
  (`[id]: <url>`) used by labelled links are fine.
- **Readable labels.** Use the article title, `@handle`, or a short
  description—never "link", "here", "source", "click here", "read more", or the
  raw URL itself.
- **No slugs or file paths on show.** Link "the March offsite pricing notes",
  not `pricing-offsite-notes` or a path on disk.
- **No unlinked sources.** "According to the meeting notes" with no link is a
  dangling reference. Link it, or state that the source cannot be linked.
- **Never invent a URL.** If you lack a real address, state the claim without a
  link. A fabricated link is worse than none.
- **Keep private links scoped to the reader.** Link local or private notes only
  in output that stays on a surface the intended reader can open.

## Link grammar by surface

### Markdown (docs, notes, email, chat)

- Article: `[Quarterly launch review](<article-url>)` — _Publication_
- Post: `[@author](<post-url>)`
- Notes repository page: `[March offsite pricing notes](<repo-blob-url>)`
- Product page: `[Acme Co. — product overview](<product-url>)` (link a specific page when available; if the company homepage itself is the subject, pass `--allow-home` to `report-quality-gate`)

### Slack (single angle brackets, plain `|`, never `\|`)

```text
Article: <ARTICLE_URL|Quarterly launch review> — _Publication_
Post: <POST_URL|@author>
Notes page: <REPO_BLOB_URL|March offsite pricing notes>
Product page: <PRODUCT_URL|Acme Co. — product overview>
```

## Links to files in a git repository

Derive web links to workspace or notes files from the checkout that holds them
rather than guessing from memory. Invoke the self-contained helper relative to
this skill directory (`<skill-dir>`):

```bash
node <skill-dir>/scripts/file-links.mjs <checkout> <path-inside-repo>
node <skill-dir>/scripts/file-links.mjs --web-url https://code.host/org/notes <checkout> <path-inside-repo>
```

The helper works from any working directory, strips credentials from `origin`
remotes, **rejects** any `--web-url` carrying `user:token@`, non-`http(s)`
schemes, or query/fragment parameters, verifies that `HEAD` is pushed to a
remote-tracking ref on the **target** remote (`refs/remotes/origin/*` by
default, or the matching remote for `--web-url`; run `git fetch` first if
tracking refs are stale, and if `--web-url` matches no configured remote,
the helper refuses rather than trusting an unrelated remote), refuses files
missing from `HEAD` or with uncommitted local edits, and builds GitHub,
GitLab, or Bitbucket blob URLs (matching hostnames containing `gitlab` or
`bitbucket`).

- If `HEAD` has unpushed commits, the file is missing from `HEAD`, or the
  local file has uncommitted edits differing from `HEAD`, the web blob would
  404 or show stale content: write the reference without a link (or link the
  local file only in a private draft the user reads locally).
- Never commit or push a file just to create a link unless the user asks.
- When the user has multiple checkouts (notes in one, code in another), pass the
  checkout that holds the file.

## Why this also fixes Slack previews

Slack expands bare URLs and unlabelled autolinks into large preview cards, and
expands labelled `<url|label>` links far less often. One bare URL brings the
preview card back. When the user has asked you to send a Slack message via API,
also set `unfurl_links: false` and `unfurl_media: false`; this skill never
sends messages itself.

## Check before anything goes out

Run the local format check on the draft file (or pipe via `-`). It outputs
only 1-based line numbers—never the URLs themselves—so credentials never reach
your output:

```bash
node <skill-dir>/scripts/check-format.mjs draft.md
```

1. `bare_url_lines`: open each listed line and wrap bare URLs, `www.` hosts,
   parenthesized URLs, unlabelled autolinks, escaped Slack pipes (`\|`), blank
   labels, or raw-URL labels (in Markdown, Slack, or HTML `<a>` tags) in
   readable anchor text.
2. `weak_label_lines`: replace generic labels (`here`, `link`, `source`,
   `click here`, `read more`) across Markdown inline, Markdown reference-style
   (`[link][id]`), Slack, and HTML `<a>` links with descriptive anchor text.
3. `credential_lines`: scans **every** line (including fenced code blocks and
   inline code) for `user:password@` or token/key/bearer/signature/session
   query or fragment parameters. Remove any flagged credential link, say "a
   link was removed because it contained credentials", and print nothing from
   the address.
4. **Manual sweep (not checked by the script):** read the draft to confirm no
   raw file paths, internal slugs, or unlinked prose source mentions
   ("according to the notes") remain visible and every label reads naturally.
   Then run `report-quality-gate` to check destinations.

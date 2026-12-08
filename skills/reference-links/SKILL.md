---
name: reference-links
version: 1.0.0
description: |
  Whenever your output points at a source (an article, a post, a notes page,
  a meeting note, a document, a paper), put the link on readable words: the
  title, the handle or a short description. Never a bare URL, a file path or
  an internal slug, and never a source named in prose with no link. In Slack,
  labelled links also cut down big preview cards.
triggers:
  - "link the sources"
  - "no bare urls"
  - "stop slack link previews"
  - "labelled links"
  - "put links on the titles"
tools:
  - read
  - exec
mutating: false
proactive: event
---

# Link the words, not the address

Every time your output points at something underneath it (a news article, a
post, a page in the user's notes, a meeting note, a document, a paper), the
reference is a link on human-readable text. The reader should never see the
URL.

Apply this without being asked to briefings, digests, reports, summaries and
chat posts. It is a formatting rule for your own output.

## The rules

- **No bare URLs.** Every address sits inside a link.
- **Readable labels.** The label is what a person would read: the article
  title, the @handle, a short description. Never "link", "here", "source" or
  the URL itself.
- **No slugs or file paths on show.** Link the words "the pricing notes from
  the March offsite", not `pricing-offsite-notes` or a path on disk.
- **No unlinked sources.** "According to the meeting notes" with no link is
  a dangling reference. Link it, or say the source can't be linked.
- **Never invent a URL.** If you don't have a real address, write the claim
  without a link. A made-up link is worse than none.

## Link grammar by surface

| Reference | Slack | Markdown (most other places) |
|---|---|---|
| Article | `<https://www.example.com/post\|Article title>` — _Publication_ | `[Article title](https://www.example.com/post)` — _Publication_ |
| Post on X | `<https://x.example/example/status/1\|@example>` | `[@example](https://x.example/example/status/1)` |
| Page in your notes repository | `<web link to the file\|plain description>` | `[plain description](web link to the file)` |
| Product page | `<https://www.example.com\|Example Co. — what it does>` | `[Example Co. — what it does](https://www.example.com)` |

## Links to files in a git repository

Notes and workspace files are linked through their web address on the code
host, not a local path. Derive the address from the checkout that actually
holds the file, every time, instead of remembering it. Run this from the
gskills folder; it uses the shared link helper, which drops any login in
the remote, pins the link to the latest commit and handles GitHub, GitLab
and Bitbucket paths:

```bash
node --input-type=module -e 'const { fileLinks } = await import(process.cwd() + "/lib/note-links.mjs"); const [repo, ...files] = process.argv.slice(1); const r = await fileLinks({ repo, files }); console.log(r.ok ? r.links.map((l) => l.path + "  " + l.url).join("\n") : r.error)' <checkout> <path inside the repository>
```

If it says the file is not in the latest commit, the file has no web
address yet: write the reference without a link. Never commit or push a
file just to make a link work unless the user asks. A link only helps a
reader who can open that repository, so link private notes only in output
that stays with the user. When the user has more than one repository
(notes in one, agent files in another), pass the checkout the file is in.

## Why this also fixes Slack previews

Slack expands a bare URL into a large preview card with an image and a
summary, and expands a labelled link (`<url|label>`) far less often. So
linking the words also cuts preview clutter, and one bare URL in a post
brings the card back. The reliable control is the `unfurl_links` and
`unfurl_media` flags set to false, for a message the user has already
asked you to send; this skill never sends anything itself.

## Check before anything goes out

1. Search the draft for `http`. Every hit must sit inside `<...|...>`
   (Slack) or `[...](...)` (Markdown).
2. No file paths or slugs are visible.
3. Every label reads like a human wrote it.

This prints the line numbers of addresses that are not the target of a
Markdown or Slack link, without printing the addresses, so a login inside
one never reaches your output; open those lines and fix them:

```bash
grep -noE '(^|[^(<])https?://[^ )>|]+' draft.md | cut -d: -f1 | uniq
```

A link whose address carries a login (`user:password@`, or a token or key
in its query string) comes out of the draft entirely. Say "a link was
removed because it contained a login" and nothing more about it.

## Hardening notes

- **Offline verification scripts:** Run `node <this skill's folder>/scripts/check-format.mjs <draft.md | ->` to catch weak link labels (including HTML anchors and reference-style links) and credential-bearing URLs (including inside fenced code blocks and fence headers), and `node <this skill's folder>/scripts/file-links.mjs [--web-url <https://host/owner/repo>] [--remote <name>] [--host-style github|gitlab|bitbucket] <checkout> <file> [...]` to mint remote-verified repository blob links while refusing dirty worktree files or mismatched `--web-url` hosts.
- **Credential scrubbing:** Strip embedded userinfo, secret query parameters, and tokens before printing any link, reporting only that credentials were removed.

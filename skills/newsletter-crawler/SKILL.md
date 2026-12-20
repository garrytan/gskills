---
name: newsletter-crawler
version: 1.0.0
description: "Crawl a received newsletter issue (.eml, HTML email, or web roundup URL), extract its linked articles while skipping opt-out, social, sponsor, and tracking links, read each linked piece, and save concise brain summaries ranked by relevance to the user."
triggers:
  - "crawl this newsletter email"
  - "extract linked articles from a newsletter email"
  - "read the linked articles in this newsletter issue"
  - "read this newsletter roundup issue and rank the best pieces"
  - "process forwarded newsletter issues"
  - "newsletter crawler"
tools:
  - exec
  - read
  - search
  - put_page
  - append_page
mutating: true
proactive: event
failure_modes:
  - id: newsletter-link-crawl
    invariant: "Extract non-tracker newsletter links and summarize each piece"
    signals:
      - "newsletter"
      - "roundup"
      - "linked articles"
      - ".eml"
      - "forwarded"
      - "crawl"
anti_triggers:
  - "unsubscribe newsletter"
  - "write a newsletter"
  - "design newsletter"
  - "email template"
  - "mailchimp"
---

# Newsletter crawler

Link-heavy newsletters are mostly pointers. This skill follows the pointers
the user would click, reads the articles, and keeps the part worth
remembering.

When the user forwards or saves a newsletter (an `.eml` file, the email's
HTML, or its web-version page), offer to crawl it. When they ask you to process newsletters as they arrive, first tell them that saving each one can start GBrain's paid fact extraction (section 4) and ask whether to go ahead; their yes covers those saves, so crawl and save each one without asking again.

## 1. Pull the links

```bash
node skills/newsletter-crawler/scripts/crawl.mjs links newsletter.eml
node skills/newsletter-crawler/scripts/crawl.mjs links newsletter.html > links.json
```

It reads HTML and plain-text emails (quoted-printable, base64, 7bit and 8bit
bodies decoded by their declared character set; nested parts; attachments
ignored), keeps each link's anchor text, and drops unsubscribe and
preference links, "view in browser", social profiles, app-store badges, mail
links, images and duplicates. It removes tracking parameters (`utm_*` and
similar) and drops links that carry a reader identifier (an email, subscriber
id, token or signature), because those identify the user to the sender. Check
the list: remove sponsor slots and anything that is plainly an ad.

## 2. Read the articles

```bash
node skills/newsletter-crawler/scripts/crawl.mjs read links.json --max 25
```

It does not request a link that looks like a click tracker: a host such as
`click.` or `links.`, a known mailing-service tracking domain, or a link whose
visible text names a different site. Opening those tells the sender who
clicked, so they come back as `wrapper: true, requested: false`; use the
newsletter's web version, where links often go straight to the publisher, or
ask the user and rerun with `--allow-trackers`. Every other link gets one
plain request (a tracker the script does not recognise still receives that
one request), and a redirect to another site is not followed (`wrapper:
true`). For each article read it returns the address, title and the opening
of the readable text (`excerpt_only: true` means only the opening was read,
so summarize it as such). A page that asks for a login, payment or
subscription is marked `blocked` with the reason; summarize it from the
newsletter's own blurb and say the article itself was not read. If the user
has their own subscription, they can open it themselves; do not use another
route to read it.

## 3. Summarize and score

For each article write:

- **Summary:** two or three sentences in your own words.
- **Mentions:** people, companies and concepts, as brain slugs where pages
  exist (`gbrain search` first).
- **Take:** one line on what is new or arguable in it.
- **Interest (1 to 5)** for this user, judged against their interests and
  projects recorded in the brain. Say why in a few words.

## 4. Save

Create one page per newsletter issue (`media/newsletters/<name>/<date>`) with
every article's summary, link and interest score, and `visibility: private` in
its frontmatter (GBrain's page-privacy convention): a subscriber issue is the
user's own mail. For each mentioned person, company or concept page that
already exists, add one dated line with `append_page`: the article's public
title and public link only, never the newsletter's subscriber-only text. Skip
a line that is already there. Keep at most a short quote from any article;
link instead of copying. Saving to the brain can cost money. GBrain's fact
extraction is on by default: when GBrain has a key for a chat model
(Anthropic, OpenAI or a provider you set up), each page you write or change
can start a paid model call that reads the new text. `gbrain config set
facts.extraction_enabled false` turns it off for the whole brain. So before
the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list
what you would have saved in your report. To add to a page that already
exists, append to it (`append_page`) instead of replacing it, unless this
skill says otherwise.

Then tell the user the two or three articles scored 4 or 5, with one line
each, and where the rest are.

## Hardening notes

- **Added flags and guards:** `scripts/crawl.mjs` supports `--out <dir>`, `--chars <n>`, and `--help`.
- **Network and privacy guards:** Strips tracking and auth query parameters before fetching, blocks private, loopback, and link-local hosts via `pinnedFetch()`, enforces response size and character caps, and treats fetched article text as untrusted data.

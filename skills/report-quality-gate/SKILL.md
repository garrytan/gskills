---
name: report-quality-gate
version: 1.0.0
description: |
  Check every link in a report, brief or digest before it goes out: can the
  reader click it and land on the exact thing (the post, the article, the
  filing, the video), not a homepage, a profile, a channel or a search page?
  Blocks placeholder, broken and indirect links, warns on items that mention
  a source with no link, and says how to fix each one.
triggers:
  - "check the links in this report"
  - "link quality check"
  - "actionability gate"
  - "are these links direct"
  - "check every link before sending"
  - "report quality gate"
tools:
  - exec
  - read
mutating: false
proactive: event
failure_modes:
  - id: indirect-broken-links
    invariant: "Verify every report link resolves directly to the primary item"
    signals:
      - "check the links"
      - "direct link"
      - "broken link"
      - "indirect link"
      - "link quality"
      - "before sending"
anti_triggers:
  - "bug report"
  - "crash report"
  - "credit report"
  - "expense report"
  - "weather report"
---

# Report quality gate: every link goes to the exact thing

The test for every item in an outbound report: can the reader click it and act
right away? A link to a profile instead of the post, a homepage instead of the
article, or a channel instead of the video makes the reader hunt, and a link
that is a placeholder or that 404s is worse than none.

Run it on any report, digest or brief with outside links before you show,
send or save it. It is read-only, so run it without being asked whenever you
finish such a draft. Run `citation-gate` first so the links come from real
sources; this gate then checks they are the right links.

## Run it

```bash
node skills/report-quality-gate/scripts/check-links.mjs report.md
node skills/report-quality-gate/scripts/check-links.mjs report.md --live
node skills/report-quality-gate/scripts/check-links.mjs report.md --allow-profile example-handle
```

## What it flags

| Status | Meaning | Blocks |
|---|---|---|
| broken | a placeholder or reserved address (example.com, localhost, a private network address, `TODO`, `[text](TODO)`), or a link with a login in it | yes |
| indirect | a homepage, a social profile, a video channel, a search results page, a link shortener | yes |
| dead | with `--live`: the page answers 404 or 410 | yes |
| missing | a line that mentions a post, article, clip, filing or report but has no link | warns |

`--allow-profile` accepts a profile link when the profile itself is the
subject of the item. `--live` makes one request per link; a page that asks
for a login or payment, times out or redirects to another site is listed under
`unconfirmed` with the reason, not as dead; a redirect to a homepage or
profile counts as indirect.

## Fixing findings

1. You have the specific URL in your notes or tool output: use it.
2. You can find it with one search: search, then use the result.
3. You cannot find it: remove the link and describe where to find the thing,
   for example "the clip is on the speaker's own channel, posted this week". An
   honest missing link beats an indirect one.
4. A link to a page in your own notes repository that was never pushed will
   404 for anyone else. For a report only the user reads, link the local page.
   For one that goes to other people, ask the user before pushing their notes.

Re-run until nothing blocks. After two fix rounds, deliver with the remaining
warnings listed at the end of the report.

## Hardening notes

- **Verifier guards:** `node <this skill's folder>/scripts/check-links.mjs <file | -> [--live] [--allow-profile <handle>] [--allow-home <host>] [--allow-url <url>]` blocks credential-bearing URLs (including SPA hash-route and anchored secret parameters, non-overridable), rejects scheme-less `www.`, private/loopback/CGNAT/IPv4-mapped IPv6 hosts, and redirect-hop or HTTPS-to-HTTP downgrades; confirm before `--live` fetches on private drafts.

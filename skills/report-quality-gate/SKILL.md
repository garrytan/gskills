---
name: report-quality-gate
version: 1.0.0
description: |
  Audit report links before sending: verify outbound link directness and
  reachability to catch broken or indirect links, 404s, homepages, social
  profiles, channels, search pages, placeholders, shorteners, or
  credential-bearing URLs. Checks link destinations only; not anchor-label
  formatting (reference-links), source capture (citation-gate), claim
  verification (fact-check), or visual page layout (visual-design-eval).
triggers:
  - "audit report links"
  - "audit report links in this briefing"
  - "audit outbound links in this briefing"
  - "broken or indirect links"
  - "check links for 404s"
  - "outbound link check"
  - "check outbound links in this digest"
  - "verify report links"
  - "check links before sending"
  - "check links in this draft"
  - "are these links direct"
tools:
  - exec
  - read
mutating: false
proactive: event
---

# Report quality gate: every link goes to the exact thing

Every outbound link in a report, digest, or brief should take the reader straight
to the exact post, article, filing, or video—never a homepage, profile, channel,
search page, link shortener, placeholder, or credential-bearing address.

**Prerequisites:** Standalone (`brain_mode: none`, no GBrain required). Offline
checks run with `Node.js 20.11+` alone (no external repository libraries are
loaded until `--live` is passed, which uses the shared page fetcher in a full
`gskills` install). On a read-only harness without `exec`, apply the "What it
flags" table manually across the draft and state explicitly that the check was
manual. Invoke the script relative to this skill directory (`<skill-dir>`).

**Pipeline order:** If the draft was built with `citation-gate`, run its check
first. Use `reference-links` for readable Markdown/Slack anchor formatting, then
run `report-quality-gate` to check destinations.

## Run it

**Offline check (automatic, no network):** safe to run unasked on any outbound
draft before showing or saving it. Pass a file path or `-` to read stdin:

```bash
node <skill-dir>/scripts/check-links.mjs report.md
node <skill-dir>/scripts/check-links.mjs report.md --allow-profile @example-handle --allow-home example-co.io
```

**Live check (`--live`, contacts external hosts):** makes HTTP requests for
passing links. Do NOT run `--live` automatically on private drafts or
non-public URLs—run `--live` only when the user asks, or after asking consent
when the draft contains non-public URLs. Remove one-click action links
(unsubscribe, confirm, verify) before running `--live`; the script also checks
every initial URL and **every redirect hop** before following it, skipping
action links and blocking credentialed/indirect redirect targets without
fetching them.

```bash
node <skill-dir>/scripts/check-links.mjs report.md --live
```

**Output & exit codes:** Prints JSON `{ pass, checked, blocking, unconfirmed, warnings }`
(with 1-based `line` numbers on `blocking`, `unconfirmed`, and `warnings`).
Exits `0` when `pass: true` (zero blocking findings), `1` when blocked, and
`2` on usage or file-read error.

## What it flags

| Status | Meaning | Blocks |
|---|---|---|
| `broken` | placeholder segment (`TODO`, `placeholder`, `[text](TODO)`), reserved/private address (`example.com`, `localhost`, `[::1]`, `.local`, `.internal`, `.corp`), invalid URL, or a link carrying `user:password@` or a secret/token/bearer/session query or fragment parameter (redacted in output; query/fragment fully discarded on malformed URLs) | yes |
| `indirect` | homepage (including tracking-only `?utm_*` queries, unless `--allow-home <host>`), social/community profile (X, Bluesky `/profile/<handle>`, Medium `/@user`, Reddit `/user/`, LinkedIn `/in/` or `/company/`, unless `--allow-profile <handle>`), video channel, search results page, or link shortener (including protocol-relative `//bit.ly/...`) | yes |
| `dead` | with `--live`: page returns HTTP 404 or 410 | yes |
| `missing` | a bulleted or numbered list item mentioning a post, article, clip, filing, or report with no inline link, footnote link, or reference link | warns |

`--allow-profile <handle>` (accepts `@handle` or `handle`) permits a profile
link when that account is the subject. `--allow-home <host>` permits a company
or product homepage when the company itself is the subject. `--allow-url <url>`
provides an escape hatch for a verified legitimate URL flagged by heuristic
indirect/path rules, and **never** overrides credential-bearing, private, or
invalid URLs. Fenced code blocks (``` and `~~~`) and inline code spans are
ignored for normal link checks but still scanned for credential-bearing URLs
(`broken`); hash-routed SPAs (including secret-param checks inside hash
routes), Slack `<url|label>` links, balanced-parenthesis Markdown URLs, and
relative local file links are handled cleanly. Offline shortener and
private-host lists are heuristic; under `--live`, cross-site redirects, login/
paywall blocks, timeouts, and skipped one-click action links appear under
`unconfirmed` with a reason.

## Fixing findings

1. If you already have the exact URL in notes or tool output, substitute it.
2. If your harness provides web search and a lookup is needed to find the
   direct URL: for a non-public draft, ask before sending private draft terms
   to a search engine; otherwise run one targeted lookup and use the direct
   result. If your harness has no web search tool, ask the user for the direct
   URL or fall back to step 3.
3. If no direct link exists, remove the indirect or broken link and tell the
   reader where to find it (e.g., "posted on the speaker's channel this week").
   An honest unlinked note beats a broken or indirect link.
4. A git link to an unpushed notes file will 404 for external readers. For a
   private report only the user reads on their own machine, link the local file;
   for a shared report, omit the link or ask before pushing.

**Stop rule:** Blocking findings MUST reach zero before the report ships (remove
any unfixable link per step 3). After two fix rounds: if `blocking` is empty,
deliver the draft and list any remaining `warnings` and `unconfirmed` links at
the end; if blocking links remain, return the draft marked blocked with the
unresolved findings.

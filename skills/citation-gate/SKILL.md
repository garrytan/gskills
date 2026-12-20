---
name: citation-gate
version: 1.0.0
description: |
  Citation registry for research write-ups: record each source URL the moment
  a search or fetch returns it, cite with short placeholders like
  {{cite:pricing-page}}, and render footnotes at the end. Refuses to finish
  while a placeholder is unresolved or a URL appears that was never recorded
  from a source, so citations are never typed from memory.
triggers:
  - "citation gate"
  - "citation registry"
  - "cite every source"
  - "track citations while you research"
  - "footnote every source"
  - "register sources as you research"
tools:
  - exec
  - read
  - write
mutating: false
proactive: event
failure_modes:
  - id: unverified-source-urls
    invariant: "Register every fetched URL before citing; never cite from memory"
    signals:
      - "citation"
      - "footnote"
      - "source url"
      - "cite every"
      - "research write-up"
      - "placeholder"
anti_triggers:
  - "traffic citation"
  - "parking ticket"
  - "legal summons"
  - "court citation"
---

# Citation gate: capture links while researching, fill them in at the end

By the time a model writes up research, the URLs it found are many turns back.
It then forgets them, reformats them, or rebuilds them from memory and gets
them wrong. The fix is structural: record each URL when a tool returns it,
write prose with placeholders, and substitute the recorded URLs at render
time.

Use it for any report, brief or brain page that will carry three or more
outside links. When you start such a task, start a registry without being
asked; it costs nothing and is reversible.

## 1. Capture while researching

Every time a search, fetch or API call gives you a source you might cite,
record it right away, from the tool's output, not from memory:

```bash
node skills/citation-gate/scripts/cite.mjs add pricing https://example.com/pricing --title "Example pricing" --registry report.cites.json
node skills/citation-gate/scripts/cite.mjs add launch-post https://example.org/blog/launch --registry report.cites.json
node skills/citation-gate/scripts/cite.mjs list --registry report.cites.json
```

Keys are short and readable (letters, digits, dashes). Adding the same URL
again keeps the first key; adding a different URL under a used key is refused.
An address that carries a login (a name or password before the @) or a token
(a parameter such as `token`, `key`, `signature` or `X-Amz-Signature`, as in
a signed download link) is refused, because citations get published: cite
the plain public address of that page instead.

## 2. Write with placeholders

```text
Plans start at $10 a month {{cite:pricing}}, up from $8 at launch {{cite:launch-post}}.
```

`{{cite:key}}` renders as a numbered footnote by default, or as an inline link
with `--inline`. Never paste a raw URL into the draft; if you need a source you
did not capture, go back and capture it from the tool output.

## 3. Render and check before anything is shown or saved

```bash
node skills/citation-gate/scripts/cite.mjs render draft.md --registry report.cites.json --out report.md
node skills/citation-gate/scripts/cite.mjs check report.md --registry report.cites.json
```

`render` fills placeholders and appends footnotes. `check` fails (exit 1) on:

- a placeholder whose key is not in the registry;
- a URL in the text that was never captured (it may be made up);
- a URL that carries a login or a token, even one already in the registry
  (`render` refuses to fill those placeholders too);

Fix each finding and run it again. Only a clean check goes out. Then run
`report-quality-gate` on the result, which checks that each link points at
the specific thing, not a homepage or a profile.

## Where it stops

The gate checks that links come from your sources. It does not check that a
source says what you claim; for that use `fact-check`.

## Hardening notes

- **Added flags:** `scripts/cite.mjs` supports `--help` and enforces fail-closed checks on every placeholder and raw URL in the draft before rendering or passing the gate.
- **Secret and credential URL stripping:** Rejects any URL containing embedded credentials, auth tokens, or signed query parameters even if already present in the registry, and refuses path traversal or symlink escapes on registry and draft files.
- **Recovery:** When a source cannot be fetched, mark the claim unverified or drop it rather than inserting an unregistered URL.

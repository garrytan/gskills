---
name: citation-gate
version: 1.0.0
description: |
  Enforce grounded citations in reports, memos, and articles via a local
  registry of captured source URLs: draft with `{{cite:key}}` placeholders,
  render footnotes or inline links from the registry, and gate the finished
  draft so no unregistered or guessed URL ships. Does not check live link
  availability, verify academic bibliography metadata (use academic-verify),
  or perform claim-level fact-checking (use fact-check).
triggers:
  - "citation gate"
  - "check draft URLs against my citation registry"
  - "render citation placeholders from registry"
  - "no hallucinated URLs in this draft"
  - "enforce captured citations on this memo"
tools:
  - exec
  - read
mutating: true
writes_pages: false
proactive: on-request
---

# Citation gate

Do not type a URL into a draft from memory. Capture every source you actually open into a local registry, write `{{cite:key}}` placeholders in the draft, render footnotes or inline links from the registry, and run `check` before sharing. `check` verifies registry membership and unresolved placeholders locally (it does **not** test whether remote URLs are still live or whether prose matches the source; use `fact-check` for claim verification and `academic-verify` for DOI/paper verification).

## What it needs

- Node.js 20.11+ (`<this skill's folder>/scripts/cite.mjs` uses Node built-ins only; no network access or GBrain installation is required).
- Per-project registry path: pass `--registry <path>` (defaults to `cites.json` in the current working directory). Keep `cites.json` out of public git commits or pass a private scratch path when sources are private.

## Workflow

```bash
C="<this skill's folder>/scripts/cite.mjs"
REG="cites.json"   # or a private scratch file

# 1. Register each source as soon as you open it
node "$C" add rfc9110 https://httpwg.org/specs/rfc9110.html --title "RFC 9110: HTTP Semantics" --registry "$REG"

# 2. Write the draft using {{cite:rfc9110}} instead of raw URLs, then render
node "$C" render draft.md --out final.md --registry "$REG"             # footnotes (default)
node "$C" render draft.md --inline --out final.md --registry "$REG"    # inline [Title](url)

# 3. Gate the rendered file before sharing
node "$C" check final.md --registry "$REG"
node "$C" list --registry "$REG"
```

- **`add <key> <url> [--title t]`** saves the entry atomically (`0600`). Keys match `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. Only `http://` and `https://` URLs are accepted; URLs with userinfo (`user:pass@`) or secret-like query/fragment/SPA-route parameters (`api_key`, `*_token`, `*_secret`, `sig`, `code`, `jwt`, `x-amz-*`, `#/route?code=...`) are refused without echoing the secret. Re-adding the same normalized URL reuses the existing key.
- **`render <file> [--inline] [--out f]`** replaces every `{{cite:key}}` with `[^n]` footnotes (default, deduplicated by exact normalized URL including `#anchor` and host) or `[Title](url)` (`--inline`, escaping brackets and URL parens). Refuses (exit `1`) if any key is unknown or carries a secret; writes `--out` atomically (`0600`) and refuses `--out` equal to the input file or registry file (exit `2`).
- **`check <file>`** scans bare `http(s)://` URLs (case-insensitive) and Markdown link destinations (`[text](dest)` and `[id]: dest`), flagging any unregistered URL, protocol-relative `//` URL, unsafe scheme (`ftp:`, `javascript:`, `file:`, `data:`), secret-bearing URL, or leftover `{{cite:...}}`. Exact host (`www.` vs apex) and `#anchor` differences are preserved so anchors and subdomains must match a captured entry.
- **Exit codes:** `0` success (or `--help`); `1` check failed, unknown/refused placeholder, or invalid/secret-bearing registry file; `2` usage error, invalid flag, missing file, bad key, `--out` matching input, or refused secret URL on `add`.

## What it does on its own, and what it asks

- **On its own:** registers URLs opened during the current task, lists entries, renders to stdout or a new output path, and runs `check`.
- **Asks first:** overwriting an existing non-draft output file via `--out`, or committing a `cites.json` registry file into a shared repository.
- **Never:** registers a URL from memory without opening it, stores a secret/signed URL in the registry, strips a `check` failure by inventing a registry entry, or skips `check` before declaring a gated draft clean.

## When a source cannot be fetched

Say what could not be opened instead of inventing a link. Leave out the citation or flag the claim as unverified.

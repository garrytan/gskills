---
name: landing-page-cro
version: 1.0.0
description: "Audit a landing page HTML file offline for conversion rate optimization (CRO) friction. Checks hero-viewport H1 value-proposition and call-to-action clarity, signup/demo checkout field friction and ARIA input binding, social proof and risk-reversal trust cues, mobile viewport and render-blocking hygiene, and copy readability."
triggers:
  - "landing page CRO audit"
  - "conversion friction audit on this HTML"
  - "audit signup friction and CTA clarity"
  - "hero-viewport landing page CRO review"
  - "check landing page conversion blockers"
  - "score landing page copy and social proof"
  - "audit hero H1 viewport and signup fields"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Landing Page Conversion (CRO) Audit

Run a deterministic offline conversion-friction audit on local landing-page HTML
before launch or redesign. Operates purely on saved HTML with zero network
requests and scores five concrete conversion dimensions.

## Quick Start

```bash
node skills/landing-page-cro/scripts/cro-audit.mjs --selftest --json
node skills/landing-page-cro/scripts/cro-audit.mjs skills/landing-page-cro/examples/hello-landing.html --json
```

## CLI Flags and Output

Pass a local HTML path (or `-` for stdin):

- `--json`: emit structured JSON (`score` 0-100, 5 `dimensions`, `metrics`, `findings`, `effective_config`).
- `--fail-on <critical|high|medium|low|none>`: exit `5` when findings meet or exceed threshold (default `high`).
- `--disable <rule-id>` / `--config <json|file>`: override headline, form-field, reading-grade, or buzzword thresholds.
- `--out <path> [--force]`: write report atomically; refuses existing files unless `--force` is passed.

## Audit Dimensions

- **Hero and CTA clarity:** single concise `<h1>`, presence of an initial-viewport primary CTA, concrete action copy (flags vague `Submit`/`Click here`/`Learn more`), and CTA count ceiling.
- **Signup friction:** visible field counts, accessible HTML/ARIA input association, `autocomplete` attributes, and high-friction fields (phone, address, company size) requested upfront.
- **Social proof and trust:** testimonials, customer metrics, logo strips, star ratings, and risk-reversal cues (free trial, cancel anytime, no credit card, security badges).
- **Mobile and meta hygiene:** responsive viewport tag, zoom lockout (`user-scalable=no`), render-blocking `<head>` scripts, fixed wide inline widths, and hero image `alt` text.
- **Readability:** Flesch-Kincaid grade level, wall-of-text paragraphs, and marketing buzzword density.

## Errors

Exit codes follow the uniform skill CLI contract (`0` clean, `1` runtime/IO,
`2` usage/schema/no-clobber, `3` warnings only, `4` unavailable, `5` findings
at threshold). Structured error envelopes go to `stderr` only; see
[ERRORS.md](ERRORS.md) for every `GSKILLS_CRO_*` code.

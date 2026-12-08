# Hardening notes: quote-card

- **Render provenance and safety:** `node <this skill's folder>/scripts/card.mjs <card.json> <out.png> [--no-sandbox] [--overwrite]` refuses to overwrite an existing output without `--overwrite`, verifies companion HTML PNG SHA-256 provenance and fit state, and fails closed on unknown flags.
- **Quote verification:** Copy quotes verbatim from a verified primary source, preserve attribution accurately, and confirm before rendering or posting private remarks.

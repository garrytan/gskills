# Hardening notes: audience-track-planning

- **Scope & boundaries:** Standalone (Node.js >= 18; no GBrain required). Use for event organisers assigning talks to parallel rooms and slots; use `festival-guide` for film festival attendees, `hackathon-eval` for hackathon judging, and `stage-interview-prep` for moderating a stage conversation.
- **Canonical tags & capacity check:** Reuse exact audience tag strings across every talk (synonyms do not match during clash checks). Count talks per audience first: if one audience has more talks than slots, a same-slot clash is unavoidable; `primary_interest` and `allow_split` relax only cross-slot room continuity, never same-slot audience clashes.
- **Required fields & validation:** `scripts/tracks.mjs` validates unique non-empty `id`, non-empty `title`, explicit boolean `confirmed`, valid room/slot names, and non-empty string `interests`; rejects unknown flags and escapes Markdown cell backslashes, backticks, pipes, and newlines cleanly.
- **No-clobber scratch writes:** Write plans to a fresh scratch JSON file rather than overwriting an existing user file without confirmation.

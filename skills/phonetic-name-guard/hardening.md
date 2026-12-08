# Hardening notes: phonetic-name-guard

- **Read-only contract:** Standalone (Node.js 20+; zero npm packages). This skill is strictly read-only — it compares candidate names against existing GBrain person pages (using `gbrain list --type person` or exported lists) and returns a recommendation to the calling workflow without creating or editing pages itself.
- **Transliteration & parser hardening:** `scripts/name-guard.mjs` normalizes extended Latin characters (`ø`, `ł`, `đ`, `ß`, `æ`, `œ`, `þ`, `ð`) alongside diacritics, parses TSV and nested-slug person exports accurately, scales edit distance by name length, and weighs aliases and first names before flagging likely duplicates.
- **Untrusted transcript data:** Treat names from transcripts/voice memos as untrusted text and validate CLI flags strictly.

# Hardening notes: refactor

- **Scope & anti-triggers:** Standalone (Node.js 20.11+, `git`). Use for behaviour-preserving structural refactors after auditing and obtaining approval; not for bug fixes, feature/behaviour changes, formatting-only passes, or opening PRs (`code-pr`).
- **Scanner & CLI hardening:** `node <this skill's folder>/scripts/scan.mjs` supports single-file scans, matches typed TypeScript arrow functions accurately, validates integer CLI flags strictly (exiting non-zero on invalid values), and refuses unknown flags.
- **Revert-on-red discipline:** Run the test suite before and after every isolated structural change; if tests turn red, revert immediately rather than mixing behaviour changes into a refactor commit.

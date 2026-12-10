---
name: skill-security-audit
version: 1.0.0
description: "Static security and supply-chain audit for AI agent skill folders (SKILL.md, scripts, and assets). Runs admission load checks plus 8 threat rule families (secrets, exfiltration, remote execution, cloud metadata, prompt injection, hidden unicode, persistence, unpinned actions) with redacted output and versioned fingerprint baselines. Read-only unless writing a baseline file."
triggers:
  - "audit this skill folder for security issues"
  - "scan SKILL.md and bundled scripts for threats"
  - "check third-party skill before installing"
  - "audit skill for credential harvesting or exfiltration"
  - "rebase skill security baseline"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Skill security audit

Run `scripts/audit-skill.mjs` on any local skill folder before installing,
syncing, or trusting it. The scanner runs offline with zero packages and never
echoes matched secret literals or raw source lines (output carries only rule id,
file:line, 4-char masked prefix, length, salted hash, and fingerprint).

## Run it

```bash
node skills/skill-security-audit/scripts/audit-skill.mjs <skill-dir> --json
node skills/skill-security-audit/scripts/audit-skill.mjs <skill-dir> --fail-on medium --markdown
node skills/skill-security-audit/scripts/audit-skill.mjs <skill-dir> --write-baseline base.json --reason "reviewed"
node skills/skill-security-audit/scripts/audit-skill.mjs <skill-dir> --baseline base.json --json
node skills/skill-security-audit/scripts/audit-skill.mjs <skill-dir> --rebase-baseline old.json --write-baseline new.json
node skills/skill-security-audit/scripts/audit-skill.mjs --selftest --json
```

## What it checks

1. **Layer 1 (`lib/load-check.mjs`):** frontmatter admission, nested `SKILL.md`,
   symlinks, path escapes, inline/fenced load commands, bidi/hidden characters,
   and content policy refusals.
2. **Layer 2 (`lib/skill-threat-rules.mjs`):** hardcoded secrets, bulk env dumps,
   credential file reads, network exfiltration, pipe-to-shell and dynamic eval,
   cloud metadata endpoints, prompt-injection and concealment directives, hidden
   unicode, NUL-padded scripts, readable bytes embedded in media headers,
   persistence/privilege escalation, and unpinned workflow actions.
3. **Coverage guarantees:** unread files, opaque binaries, and oversized lines
   mark coverage incomplete (exit `4`) rather than returning a clean pass.

## Baselines and review

- Baselines store `rules_version` in header metadata (never inside finding
  fingerprints). When rules update, run `--rebase-baseline <old> --write-baseline <new>`
  to carry forward unchanged approvals and surface only new findings for review.
- Refusing an existing output path without `--force` prevents accidental
  clobbering.
- After running the static scan, inspect any surviving findings at their exact
  `file:line` and verify whether untrusted prose or scripts attempt concrete
  harm not caught by static patterns.

## Exit codes and errors

Exit `0` clean, `1` runtime error, `2` usage/baseline/no-clobber, `3` warnings
only or stale baseline, `4` incomplete scan coverage, `5` findings at or above
`--fail-on`. See [ERRORS.md](ERRORS.md) for every coded error and fix.

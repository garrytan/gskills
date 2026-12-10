---
name: code-security-audit
version: 1.0.0
description: "Deterministic-first defensive security audit for a software repository or application codebase. Probes installed host scanners first, runs a fast zero-dependency static inventory (entry points, trust boundaries, redacted hardcoded secrets, dangerous sinks such as SQLi, SSRF, command injection, and unpinned CI actions), and applies a concrete-harm evidence bar. Read-only unless --out is passed."
triggers:
  - "security audit this repo"
  - "scan codebase for vulnerabilities"
  - "check backend for SSRF and injection sinks"
  - "inventory sinks and secrets in repository"
  - "audit app code for security issues"
  - "check repository for unpinned actions and secrets"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Code security audit

Use `scripts/repo-sec-scan.mjs` to build a fast, redacted static security
inventory of a codebase before manual review. It runs offline with zero
packages, probes PATH for established host scanners (`semgrep`, `gitleaks`,
`osv-scanner`, `trivy`, `bandit`, `trufflehog`) before falling back to
built-in rules, and never echoes matched secret literals or raw source lines.

## Run it

```bash
node skills/code-security-audit/scripts/repo-sec-scan.mjs <repo-dir> --json
node skills/code-security-audit/scripts/repo-sec-scan.mjs <repo-dir> --fail-on medium --markdown
node skills/code-security-audit/scripts/repo-sec-scan.mjs <repo-dir> --out report.json --json
node skills/code-security-audit/scripts/repo-sec-scan.mjs --selftest --json
```

## Workflow

1. Run `repo-sec-scan.mjs <repo-dir> --json`. If `host_scanners.found` lists
   an installed scanner, run its offline command too so deeper AST/lockfile
   checks complement the built-in inventory.
2. Review `entry_points`, `findings`, and `ignored_secret_files` (git-ignored
   local secret filenames reported path-only).
3. Inspect the actual source around high-value entry points and trust boundaries
   (auth, authorization, tenant isolation, SSRF, injection, deserialization, CI).

## Concrete-harm evidence bar

Report a vulnerability only when you can state all three from inspected code:
- **Exact location:** `file:line` and the reachable entry point.
- **Concrete harm:** specific exploit path (data leak, auth bypass, RCE, SSRF,
  or supply-chain takeover) under a realistic attacker model.
- **Verified fix:** minimal change that closes the path without breaking callers.

Skip speculative hardening advice, style nits, or hypothetical issues with no
reachable input path. Never print raw secret values in findings or logs.

## Exit codes and errors

Exit `0` clean, `1` runtime error, `2` usage/no-clobber, `3` findings below
`--fail-on`, `4` incomplete coverage (file/byte cap hit), `5` findings at or
above `--fail-on`. See [ERRORS.md](ERRORS.md) for every coded error and fix.

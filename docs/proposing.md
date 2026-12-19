# Proposing local skill improvements upstream

When you or your agent improve an installed `garrytan/gskills` skill locally, `gskills reconcile status` shows what changed and `gskills propose` screens the diff offline and stages a clean GitHub Issue handoff—with zero network calls and zero external API spend.

> Your configured AI provider may process private skill content to draft this proposal. Nothing is published until you approve the exact text.

## Agent-assisted drafting vs. publishing

Authorized inference and public publishing are strictly separate:

- **Agent-assisted drafting (authorized inference):** When you ask your agent to help draft a proposal—extracting the reusable lesson and stripping context-specific details—your existing authorized agent uses its already-configured AI provider for that judgment. `gskills` does not configure a new provider or send private files anywhere.
- **Offline screening and publishing (zero-network CLI):** `gskills propose` itself makes zero network calls, runs mechanical offline checks (`lib/outbound-firewall.mjs`) for concrete secrets, private host/PII leaks, and structure, and stages an exact local preview bound to its SHA-256 content digest. If the local skill is edited afterward, `gskills propose --list` flags `local edit changed` so you re-screen and re-approve the updated text. Nothing is published until you review and approve the exact text on GitHub.

## 2-step quickstart

```bash
# 1. Inspect local drift across installed and harness skill copies (pure read-only)
gskills reconcile status
gskills reconcile status qr-code --diff

# 2. Screen the diff offline, stage a local bundle, and print a prefilled GitHub Issue link
gskills propose qr-code --summary "Clarify SVG quiet-zone guidance for terminal exports"
```

Nothing is sent over the network by `gskills propose`. On a verified public `garrytan/gskills` release install, it stages a scrubbed bundle under `~/.gskills/proposals/<slug>-<digest>/` and prints a clickable prefilled link to the [Skill proposal issue form](../.github/ISSUE_TEMPLATE/skill-proposal.yml) when the URL fits under 7,500 characters (`url_prepared`, exit `0`). When the encoded URL exceeds 7,500 characters or the install came from a local checkout or fork, `gskills propose` still exits `0` (`paste_prepared`, `url: null`) with a metadata-prefilled form URL and exact paste instructions.

## Copy-paste examples

```bash
# Preview the exact outbound payload with zero disk writes
gskills propose qr-code --summary "Add quiet-zone note" --dry-run

# Propose from an explicit external skill folder (required when >1 differing copy exists)
gskills propose qr-code --from ~/.agents/skills/qr-code --summary "Fix quiet-zone note"

# Include an invented reproduction example (never real messages, notes, or private data)
gskills propose qr-code \
  --summary "Handle empty input gracefully" \
  --repro "Ask the agent to generate a QR code for an empty string"

# Propose a diverged copy after reviewing the diff (emits a visible may-revert-upstream banner)
gskills reconcile status qr-code --diff
gskills propose qr-code --allow-diverged --summary "Keep timeout guardrail while preserving upstream updates"

# Acknowledge reviewed Layer-1 safety-diff findings (records rule IDs only, never raw snippets)
gskills propose qr-code --summary "Add deterministic fallback helper" --ack-safety-review

# List staged local proposals and see whether upstream has moved ahead
gskills propose --list
gskills propose --list --json
```

In non-interactive, `--json`, or agent harness shells, `--summary` is required so `gskills propose` never blocks waiting on stdin.

## Private redaction denylist (`0600`)

You can maintain an optional line-delimited list of organization, project, or personal terms that `gskills propose` must always block before staging or printing:

```bash
mkdir -p ~/.gskills/private && chmod 700 ~/.gskills/private
cat <<'EOF' > ~/.gskills/private/redaction-terms.txt
# Lines starting with # and blank lines are ignored (case-insensitive match)
acme-internal-codename
example-private-team
EOF
chmod 600 ~/.gskills/private/redaction-terms.txt
```

`gskills propose` verifies that `~/.gskills/private/redaction-terms.txt` is a regular non-symlink file with owner-only permissions (`(mode & 0o077) === 0`). If the file is symlinked, unreadable, or looser than `0600`, `gskills propose` fails closed with `GSKILLS_PROPOSE_PRIVACY_BLOCKED` (exit `5`) and prints the exact `chmod 600` fix. Matched denylist terms are never echoed in errors or output.

## Privacy boundary and what the outbound firewall checks

`gskills propose` runs deterministic offline checks from `lib/outbound-firewall.mjs` and `lib/gate/safety-diff.mjs`:

- **Verified public release installs** (`manifest_origin === "release"` from public `garrytan/gskills` with verified `app/skills/`): scans added `+` lines in unified diff hunks, full bytes of newly added files, relative filenames, and contributor `--summary`/`--repro`/title text.
- **Local checkout, fork, or `derived` installs:** scans **every outbound line** (added, context, removed, prose, and filenames) and emits `paste_prepared` (`url: null`, exit `0`) with an explicit non-release warning.
- **Hard-blocked leak classes (`GSKILLS_PROPOSE_PRIVACY_BLOCKED`, exit `5`):** composed directly from the repository's existing offline scanners (`lib/privacy-check.mjs`, hoisted `tools/research/hygiene.mjs` URL/SSRF hygiene, and `lib/gate/safety-diff.mjs` `exfiltration/secret_added` + hidden-instruction rules) plus 5 grammar-free deterministic checks: API tokens/keys, private key blocks, quoted credential assignments, emails, formatted phone numbers, personal home-folder paths, RFC1918/CGNAT IPv4 literals, sealed custody markers, Bearer tokens, non-HTTP credential URIs (`scheme://user:pass@`), bare `.ts.net`/`.internal` hostnames, HTTP(S) and WebSocket (`ws://`/`wss://`) URLs targeting private/loopback/local/`.internal`/`.ts.net` hosts or carrying embedded credentials / signed query or fragment parameters / nested percent-encoding, opaque high-entropy capability URLs (in paths, queries, or fragments), hidden/bidi/control Unicode characters, spoofed `gskills-proposal-digest` markers, and user `redaction-terms.txt` matches. Secret-bearing filenames are masked as `[redacted-file-#N]`.
- **Advisory Layer-1 safety-diff checks (`GSKILLS_PROPOSE_SAFETY_BLOCKED`, exit `5`):** catches new script capabilities, new outbound hosts, removed safety guards, or frontmatter escalations in memory (never walking `.git/` or upstream repo `evals/` and never echoing raw snippets). Re-run with `--ack-safety-review` only after reviewing the flagged rule IDs.
- **Local privacy opt-outs honored:** skills kept local or excluded via `mine` (`keep-local`, `sync exclude`, `follow_overrides`, `disabled_skills`, `host-keep-local.json`) are refused with `GSKILLS_PROPOSE_KEPT_LOCAL` (exit `5`).
- **Honest limit:** the offline firewall is a heuristic defense-in-depth scanner ahead of explicit human exact-text preview—not a full HTTP, JavaScript, or MIME grammar parser—and cannot guarantee that every domain-specific identifier or proprietary phrase was caught. Review every line before clicking **Create** on the public GitHub issue.

## Flags

| Flag | Behavior |
| --- | --- |
| `--from <skill-dir>` | Target one explicit skill directory containing `SKILL.md` (required when `>1` differing copy exists). |
| `--summary "<text>"` | Concise description of what changed and why (required in non-TTY, `--json`, and agent shells). |
| `--repro "<text>"` | Optional invented reproduction or verification example. |
| `--dry-run` | Run all checks and print exact payload/URL without writing to `~/.gskills/proposals/` (`proposal_path: null`). |
| `--allow-diverged` | Allow drafting a `diverged` copy (`upstream_also_changed` or `base_unknown`) with a visible `may-revert-upstream` warning banner. |
| `--ack-safety-review` | Proceed past advisory Layer-1 `auditLayer1` findings and record the scrubbed rule IDs in `proposal.md`. |
| `--security` | Stop without staging (`GSKILLS_PROPOSE_SECURITY_REDIRECT`, exit `5`) and print the private GitHub Security Advisory link. |
| `--not-a-security-report` | Confirm that security-related terms in `--summary`/`--repro` are not a vulnerability report (clears `GSKILLS_PROPOSE_SECURITY_CONFIRM`, exit `6`). |
| `--list` | Read-only listing of staged bundles under `~/.gskills/proposals/` (cannot be combined with drafting flags). |
| `--json` | Emit structured machine-readable JSON output. |

## Locked upstream GBrain skills and security reports

- **Locked upstream GBrain skills:** skills maintained in [garrytan/gbrain](https://github.com/garrytan/gbrain) (`locked_upstream: true`) are refused with `GSKILLS_PROPOSE_LOCKED_UPSTREAM` (exit `5`) and routed to `https://github.com/garrytan/gbrain/issues/new`.
- **Security vulnerabilities:** never open a public skill proposal for a security bug. Pass `--security` or follow [SECURITY.md](../SECURITY.md) to file a private GitHub Security Advisory at `https://github.com/garrytan/gskills/security/advisories/new`.
- **Clean-room review pipeline:** maintainers evaluate community proposals and rebuild accepted improvements internally with full credit, as described in [CONTRIBUTING.md](../CONTRIBUTING.md).

## Steady-state return loop and uninstall preservation

- `gskills status` and `gskills sync` read `~/.gskills/proposals/*/bundle.json` directly and print a 1-line summary when staged proposals exist, flagging when upstream has updated a proposed skill while your local copy still differs. That hint clears automatically once your local copy matches upstream.
- `gskills uninstall` leaves `~/.gskills/proposals/` (and `~/.gskills/private/`) untouched on disk.

## Error codes

See [ERRORS.md](../lib/install/ERRORS.md) for every `GSKILLS_PROPOSE_*` code, exit status, fix, and recovery step.

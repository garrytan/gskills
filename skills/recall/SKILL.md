---
name: recall
version: 1.0.0
description: |
  Search and verify past local coding-agent JSONL sessions (Claude Code, Codex,
  or a user-named `--dir` JSONL root) and optionally cross-check GBrain notes
  to recover decisions, commits, flags, or exact snippets with file:line
  receipts. Read-only. Not for recalling facts from GBrain notes or meetings
  alone, daily catch-up briefings (use catch-up), pre-job checkpoints (use
  precap), archiving transcripts (use conversation-archive), or open-web
  search (use exa).
triggers:
  - "recall what we did in that coding session"
  - "search my past claude code or codex sessions"
  - "what commit or flag did we use last session"
  - "find the earlier session where we fixed"
  - "coding session recall"
tools:
  - exec
  - read
  - search
  - get_page
mutating: false
writes_pages: false
env:
  - CLAUDE_CONFIG_DIR
  - CODEX_HOME
proactive: on-request
---

# Recall: verify past coding sessions with receipts

Do not guess from memory when the user asks what happened in an earlier coding session. Stream and search the local JSONL logs directly (using streaming UTF-8 decoding so multibyte text stays intact), inspect the surrounding context, and answer with `session-file:line` receipts.

## What it needs

- Node.js 20.11+ (`<this skill's folder>/scripts/sessions.mjs` uses Node built-ins only; reads JSONL session transcripts from Claude Code `~/.claude/projects` / `$CLAUDE_CONFIG_DIR`, Codex `~/.codex/sessions` / `$CODEX_HOME`, or an approved `--dir <path>` JSONL folder).
- **Standalone vs GBrain:** `sessions.mjs` works completely standalone without GBrain (note that `brain-modes.json` currently lists GBrain as required in the pack; if GBrain is linked via MCP `search`/`get_page` or `gbrain search` / `gbrain query`, you may also run read-only note lookups to corroborate coding decisions).

## 1. List & search local sessions

```bash
S="<this skill's folder>/scripts/sessions.mjs"
node "$S" list --since 14d --limit 20
node "$S" search ERR_LOAN_OVERDUE --since 30d --limit 20
node "$S" search "migration" --role user --since 2026-11-01 --dir /path/to/custom-logs
node "$S" show /path/to/session.jsonl --line 42 --before 3 --after 3 --max-chars 4000
node "$S" prompts /path/to/session.jsonl --since 7d --limit 100
```

Sample `search` output:

```json
{
  "hits": [{ "harness": "claude-code", "session": "/.../a1.jsonl", "line": 2, "time": "2026-11-20T10:01:00Z", "role": "assistant", "snippet": "Fixed in commit 4f2c9ab..." }],
  "scanned": 2
}
```

- **`--dir <path>` (alias `--root`):** searches **only** the named directory by default (pass `--include-default` to also include default Claude/Codex roots). Refuses `/` or `$HOME` (or ancestors of `$HOME`, exit `2`). Ask before passing any `--dir` the user did not explicitly name.
- **`--role`:** `user`, `assistant`, or `tool` (invalid roles exit `2`).
- **`--since`:** `<N>h`, `<N>d`, `<N>w`, or `YYYY-MM-DD` (UTC midnight `00:00:00Z`). `list --since` filters by file mtime; `search` and `prompts` exclude entries with missing or unparseable timestamps (reported as `undated_skipped` in `search` JSON and on `stderr` in `prompts`).
- **Limits & truncation:** `search` defaults to `--limit 20` (reports `limit_reached: true` when clipped); `prompts` defaults to `--limit 200` (logs truncation on `stderr`); `show` defaults to `--max-chars 4000`.
- **`show`:** requires `--line <N>` and restricts reads to `.jsonl` files inside active session roots (paths outside fail with exit `1`).
- **Exit codes:** `0` success (or `--help`), `1` path outside session roots or read error, `2` usage error, missing `--line`, forbidden `--dir`, or invalid `--role`/`--since`/`--limit`.

## 2. Redaction & privacy

`sessions.mjs` automatically masks private keys, URL credentials, `Bearer`/`Basic`/`Token` headers, space-separated CLI credential flags, nested JSON tool-argument secrets, credential key/value assignments (`api_key`, `secret_key`, `private_key`, `access_key`, `signing_key`, `token`, `secret`, `password`, etc. — while preserving ordinary identifiers like `author`, `max_tokens`, `cache_key`, `row_key`, `s3_key`, `pwd`), and known provider token formats. If a `[hidden]` placeholder appears to mask a benign value, say it was redacted and give the `file:line` for the user to inspect locally; never echo raw secrets.

## 3. Answer with receipts

Give the verified answer first, followed by exact citations (`<session-path>:<line>`, date, and commit/command if relevant). If the user wants the recovered decision saved permanently into GBrain, hand off to a GBrain writing workflow (`put_page` / `edit_page` after the standard save/cost confirmation) — `recall` itself is strictly read-only.

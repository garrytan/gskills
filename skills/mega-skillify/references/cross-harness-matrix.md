# Cross-Harness Execution Matrix & Portable Placeholders

Resolve every placeholder in Phase 0 from the active agent harness configuration so the workflow runs cleanly across OpenClaw / GBrain, Claude Code, Codex / CLI, or a sequential single-agent fallback without assuming private host paths or scripts.

## 1. Portable Placeholder Definitions

- **`$BRAIN_DIR`:** Knowledge-base or documentation repository root holding `compendiums/` and deliverable folders (`reports/`, `briefs/`, `memos/`, `rfcs/`, `whitepapers/`).
- **`$SKILLS_DIR`:** Installed skills directory holding `<domain-skill>/SKILL.md` (and optional `references/*.md`).
- **`<eval-root>`:** Durable evaluation receipt root (default `logs/evals`, never including the artifact slug — the run appends `/<run-id>/`).
- **`$TMPDIR`:** Durable workspace scratch directory outside volatile OS `/tmp` (e.g., `.tmp/` or configured scratch root).
- **`<eval-runner>`:** Configured multi-lab runner writing immutable raw receipts for local normalization to `c{N}.json` per [schemas-and-templates.md](schemas-and-templates.md). In `REDACTED`, private working paths under `<private>` override repository and scratch defaults; only leak-checked redacted inputs with opaque public-safe runner paths go to judges.
- **`<alt-fetch-helper>`:** Configured open-access fetch/browser helper for transient `403`/`429` rate limits, JS-rendered open pages, or primary open mirrors (strictly honoring `Retry-After` and respecting all publisher access controls).
- **`<link-verifier>` / `<landing-verifier>`:** Configured link-checking CLI and remote git SHA verifier (`git ls-remote` / commit verification).
- **`<spawn-worker>` / `<await-workers>`:** Harness subagent or background-job fan-out and synchronization primitives.
- **`<progress-update>`:** Non-final user progress message primitive for solo Phase 0 ack and Phase 1–4 milestone pings.

## 2. Cross-Harness Execution Matrix

| Capability | OpenClaw / GBrain | Claude Code | Codex / CLI | Sequential Fallback |
| :--- | :--- | :--- | :--- | :--- |
| `<spawn-worker>` & `<await-workers>` | Isolated subagent session spawn + yield | `Agent` / `Task` subagents | Parallel subagents or background jobs | Run Workers 1A, 1B, and 2..N sequentially |
| `<progress-update>` | Solo non-final progress message | Standalone progress turn | Stdout status line | Standalone status log |
| `$BRAIN_DIR` & `$SKILLS_DIR` | Configured `$BRAIN_DIR` & `$SKILLS_DIR` | `docs/` & `.claude/skills/` | `docs/` & `skills/` | Single local workspace directory |
| `<eval-root>` & `$TMPDIR` | `logs/evals` & configured `$TMPDIR` | `logs/evals` & `.tmp/` | `logs/evals` & `.tmp/` | `logs/evals` & `.tmp/` |
| `<eval-runner>` | Configured cross-model eval CLI | `cross-modal-eval` or compatible MCP | `cross-modal-eval` or compatible CLI | Same raw receipt and quorum rules; manual review is research-only |
| `<alt-fetch-helper>` | Configured open-access fetch helper + official open mirror | Browser/fetch tool + official open mirror | Browser/fetch CLI + official open mirror | Official open mirror or mark `UNAVAILABLE` |
| `<link-verifier>` & `<landing-verifier>` | Configured link-check CLI & landing SHA verifier | Link-check CLI & `git ls-remote` | Link-check CLI & `git ls-remote` | HTTP HEAD check & `git rev-parse` (`LOCAL_VERIFIED`) |
| **Lints & Landing** | Configured skill/repo linters + sanctioned explicit-path commit/push (msg file in `$TMPDIR`) | Configured linters + `git commit -F` + `git push` (explicit paths) | Configured linters + `git commit -F` + `git push` (explicit paths) | `git commit -F <msg>` (explicit paths, `LOCAL_VERIFIED`) |

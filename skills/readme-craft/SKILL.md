---
name: readme-craft
version: 1.0.0
description: "Lint and overhaul a repository README.md via scripts/readme-lint.mjs and the README.md gate."
triggers:
  - "lint README"
  - "readme-lint"
  - "overhaul README.md"
  - "rewrite README.md"
  - "write a README.md"
  - "audit README.md for broken links and filler"
  - "README.md quickstart"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
---

# README.md Overhaul & Lint

Overhaul a repository `README.md` so a newcomer grasps what the repository unlocks in ten seconds, verifies one real Quickstart invocation in under five minutes, and never hits dead relative paths, stale fork badges, exposed machine paths, or bloated filler prose.

## Four-step README.md pipeline (`register: "readme"`)

Execute `SEED -> SHARPEN -> PLAIN PROSE -> GATE` sequentially on `README.md`:

### 1. SEED (verify live repository facts)

Inspect the checked-out repository before editing `README.md`. Verify every CLI invocation, option, prerequisite, environment variable, path, count, badge target, and relative target against live repository contents rather than assumptions or stale snapshots. Never fabricate counts, benchmark results, or unsupported options.

### 2. SHARPEN (opening clarity and the Rent Rule)

- **Opening lead:** Directly beneath `# <Repo>`, lead `README.md` with one or two direct factual sentences (under 80 tokens total, never an interrogative hook) stating what the tool does, who it serves, and the concrete unlock. Cut buzzword labels and parenthetical counting math.
- **The Rent Rule:** Every badge, diagram, table, and subsection in `README.md` must earn its vertical space. Remove decorative shields and repeated explanations.
- **Keep root `README.md` lean:** Target roughly 120 to 220 lines (default budget 3,000 whitespace tokens). Relocate deep reference manuals, full catalogs, per-harness install manuals, and changelogs to linked pages under `docs/`, reusing existing filenames instead of duplicating them.

### 3. PLAIN PROSE (direct technical README.md style)

- **State facts directly:** State what the software does and what observed outputs show. Cut meta-TOC narration (*"This page has N parts..."*, *"Below we walk through..."*) and chronological process narration (*"Since the last..."*, *"We set out to..."*).
- **Concrete proof over adjectives:** Replace hype adjectives and effort slogans (*ultimate*, *robust*, *seamless*, *comprehensive*, *game-changing*, *revolutionary*) with measured numbers, verified commands, or diffs.
- **First win in under five minutes:** Provide a copy-pasteable Quickstart naming explicit prerequisites and required environment variables, followed by one concrete worked input-to-output specimen with exact observed output.
- **Honest limitations:** State real constraints, unsupported setups, and non-goals plainly without spin.
- **Register discipline:** Keep developer `README.md` prose plain, scannable, and factual. Never apply personal commentary voice, style-disguise passes, distant-association metaphors, or social engagement frames to a repository `README.md`.

### 4. GATE (zero-LLM lint plus cross-model README.md verification)

Run deterministic linting locally on every `README.md` edit. Run cross-model verification across two independent frontier families on major `README.md` overhauls or public launches.

## Zero-LLM deterministic pre-check (`scripts/readme-lint.mjs`)

Run the zero-dependency `README.md` linter locally (under one second, zero API spend, CI-friendly):

```bash
node <this skill's folder>/scripts/readme-lint.mjs README.md --repo-root . [--origin owner/repo] [--json] [--max-words 3000] [--strict]
```

CLI exit codes: `0` when clean (no hard fails; and with `--strict`, no warnings), `1` on hard fails (or warnings under `--strict`), and `2` on invalid CLI arguments or unreadable input.

- **Hard fails (exit `1`):**
  - `broken-relative-link`: missing local file, doc, or image target resolved against `--repo-root`, or any relative target escaping the repository root.
  - `stale-fork-badge`: GitHub badge image URL, badge wrapper link, or `git clone` URL whose `owner/repo` disagrees with the repository's `origin` remote.
  - `secret-leak`: provider API key/token shapes, PEM private-key headers, or hard-coded credential assignments (scanned on every line, including fenced specimens).
  - `private-path-leak`: absolute machine or workspace locations (`/data/...`, `/home/...`, `/Users/...`, `/root/...`, Windows user directories, internal workspace paths).
- **Warnings (exit `0` unless `--strict`):**
  - Prose-only `ai-slop-word`, `adjective-slogan-spam`, `throat-clearing`, `diary-meta-narration`, and `em-dash-overuse` (strictly skipping fenced backtick/tilde blocks, inline backtick spans, and URLs).
  - Structure checks: `missing-quickstart`, `missing-example`, `dense-opener` (`>80` tokens in opening paragraph), `rhetorical-question-opener`, and `word-count-budget` (default `>3000`).

Fix every hard fail before finishing. Resolve warnings so `--strict` exits `0` unless a frozen verification constraint requires a documented exception.

## Stage 2 — Cross-model cold-developer gate (`register: "readme"`)

For major `README.md` overhauls or public launches, run a blind cold-developer review across **two independent model families** (for example Gemini 4 Carbon paired with Claude Opus 5.5 or GPT-6.2 Astra). Each reviewer reads `README.md` cold alongside the checked-out repository.

### Four-axis cold-developer rubric (1 to 10 each)

1. **Above-the-Fold Clarity (1-10):** Can a cold developer tell what the software does, why it exists, and whether they need it within ten seconds?
2. **Setup & First Win (1-10):** Are install commands copy-pasteable, prerequisites and environment variables explicit, and is there one concrete worked input-to-output example achievable in under five minutes?
3. **Verified Accuracy & Honest Limits (1-10):** Does every command, flag, path, count, and link match the checked-out repository, and are real limits and non-goals stated plainly?
4. **Zero Slop & Scannability (1-10):** Is the prose plain English with short paragraphs, concrete proof over adjectives, the Rent Rule enforced, and heavy reference tables moved to `docs/`?

### Gate policy

- **Hard-block ONLY on:**
  1. Leaked secrets, private machine paths, or restricted-material strings.
  2. Broken relative links or nonexistent commands, flags, or paths.
  3. Unverified or fabricated numbers and counts.
- **Advisory target (never a stall gate):**
  - Target `>= 7/10` on all four axes from both model families.
  - Cap each reviewer at **3 surgical rewrite recommendations** per pass.
  - Run fix passes until nothing serious is open; never silently alter verified counts, CLI flags, or command outputs while polishing prose.
  - Stop earlier only when the user says so, when something only they can decide or provide is missing, or when the next pass has nothing left to change. Then hand over the best version and list what is left. Take out any leaked secret or private path first.

### Reusable Stage 2 cold-developer prompt

```text
You are a senior developer seeing this repository for the first time.
Read README.md and verify every command, flag, path, count, and relative link
against the checked-out repository files.

Grade README.md on the four readme-craft axes (1-10 each):
1. Above-the-Fold Clarity (10-second comprehension, no buzzword filler)
2. Setup & First Win (copy-pasteable install, real prereqs/env vars, worked example)
3. Verified Accuracy & Honest Limits (matches live repo; explicit non-goals/limits)
4. Zero Slop & Scannability (plain prose, concrete proof, Rent Rule, right length)

Return:
- HARD_BLOCKS: list ONLY leaks (secrets/private paths), broken relative links,
  nonexistent commands/flags, or unverified/fabricated counts (or "none").
- SCORES: Axis 1 / Axis 2 / Axis 3 / Axis 4 (1-10 integers with 1-line rationale each).
- SURGICAL_FIXES: at most 3 concrete, high-leverage rewrite suggestions. Do not
  invent numbers or change verified flags.
```

### PR body reporting format

Include both Stage 1 and Stage 2 receipts in the pull request description:

- **Stage 1 (`readme-lint.mjs`):** exact invocation, before/after line and word counts, `0 errors / 0 warnings`.
- **Stage 2 (Cold-developer 4-axis gate):** both reviewer model names, per-axis scores (`1-10`), `HARD_BLOCKS` (`none`, or what is left), and a one-line summary of any surgical edits applied between passes.

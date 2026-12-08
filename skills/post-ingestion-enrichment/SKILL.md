---
name: post-ingestion-enrichment
version: 1.0.0
description: |
  After ingesting new articles into a local GBrain repo, extract mentioned
  concepts, people, and companies with a cheap model and weave backlinks into
  existing concept, person, and company pages (never inventing new pages on its
  own). Not for ingesting raw files (use file-archive-ingestion), structuring
  raw scraped article text dumps (use article-enrichment), whole-blog backfill
  (use blog-ingest), full enrichment pipelines (use brain-enrichment-pipeline),
  or verifying brain repo/index integrity (use brain-librarian).
triggers:
  - "post ingestion enrichment"
  - "weave newly ingested articles into my brain"
  - "cross-link recent articles to concept and people pages"
  - "backfill concept backlinks across my articles"
tools:
  - exec
  - read
mutating: true
writes_pages: true
writes_to:
  - concepts/
  - people/
  - companies/
env:
  - ANTHROPIC_API_KEY
  - BRAIN_DIR
  - GEMINI_API_KEY
  - GSKILLS_HOME
  - GSKILLS_MODELS_FILE
  - OPENAI_API_KEY
  - XAI_API_KEY
proactive: on-request
credentials:
  - provider: anthropic
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: OPENAI_API_KEY
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: GEMINI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: XAI_API_KEY
---

# Post-ingestion enrichment

Newly ingested articles sit isolated under `sources/articles/` until they are linked back into your `concepts/`, `people/`, and `companies/` pages. This skill runs a bounded extraction pass on new articles and appends idempotent `## Sources` and `## Timeline` backlinks to existing pages.

## What it needs

- Node.js 20.11+, `git`, the intact skill layout (`<this skill's folder>/scripts/extract-signals.mjs` imports `lib/env.mjs`, `lib/models.mjs`, and `config/models.json`), and a **local** GBrain repository (`BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"`). **MCP-only brain:** not supported (this script reads/writes local Markdown files); say so and stop.
- One model API key matching the `--role` model in `config/models.json` (default `fast`; only that provider's key is needed, not all four). Optional `GSKILLS_HOME` overrides the default state base (`~/.gskills`) and `GSKILLS_MODELS_FILE` overrides the model roster file.

## 1. Dry-run preview first (required, zero API calls or edits)

Set `BRAIN_DIR` and `WORK` explicitly, then run `--dry-run --skip-private` first so you can inspect the exact article count, rough token estimate (`chars / 4`), concept title count, and `privateRewrites` before asking for approval:

```bash
E="<this skill's folder>/scripts/extract-signals.mjs"
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR missing" >&2; exit 1; }
# Uses persistent per-brain work dir (~/.gskills/post-ingestion-enrichment/<hash>) by default so dedup state persists across days:
node "$E" --brain "$BRAIN_DIR" --since-hours 24 --skip-private --dry-run
```

## 2. Consent, privacy & live run

- **What leaves the machine:** for each eligible article, up to 8,000 characters of article text plus up to 12,000 characters of concept titles — with the entire prompt masked for API keys/tokens/private keys — are sent to the configured model provider. With `--skip-private` (recommended default), **both** articles and concept titles use the same fail-closed `visibility: world` (and no `readable_by`) allowlist.
- **Ask before running:** show the `--dry-run` `articles` count, `approxInputTokens` (rough `chars/4` estimate), `conceptTitlesSent`, `privateRewrites`, model role/provider, whether `--skip-private` is on, and note that modifying pages + syncing can also trigger GBrain's paid fact extraction (`gbrain config set facts.extraction_enabled false` disables it). Wait for explicit approval (and require explicit confirmation + `--confirm-large` above 100 articles) before running the live pass:

```bash
node "$E" --brain "$BRAIN_DIR" --since-hours 24 --skip-private --limit 50
```

### Options & exit codes

| Flag | Default | Notes |
|---|---|---|
| `--brain <dir>` | `$BRAIN_DIR` | Local notes repository root |
| `--since-hours <n>` / `--all` | required | Articles modified in last `n` hours, or full backfill |
| `--articles <rel>` | `sources/articles` | Relative subfolder inside `$BRAIN_DIR` (symlinks outside root refused) |
| `--limit <n>` | `50` | Positive integer max articles per run (`>100` requires `--confirm-large`) |
| `--role <tier>` | `fast` | Model role from `config/models.json` |
| `--skip-private` | off in CLI | Recommended default: sends only `visibility: world` articles and concept titles |
| `--confirm-large` | off | Required when a batch exceeds 100 articles |
| `--dry-run` | off | Reports rough `chars/4` token estimate and `privateRewrites` with zero calls/edits |
| `--work <dir>` | `~/.gskills/post-ingestion-enrichment/<hash>` | Holds `state.json`, `new-concepts-pending.json`, `last-run.json`, and `run.lock` (refreshed per article) |

**Exit codes:** `0` success (or `--help`), `1` lock held or model/JSON error (inspect `firstError` and `last-run.json`), `2` usage error, non-integer `--limit`, invalid path, missing `BRAIN_DIR`, or `>100` articles without `--confirm-large`.

### Matching & privacy rules

- **Concepts:** match by slug, title, and `aliases`/`also_known_as` (inline or block YAML).
- **People & companies:** match exact top-level `people/<slug>.md` and `companies/<slug>.md` files; review matched person/company pages before committing in case two entities share a name.
- **Containment & dates:** all reads/writes verify canonical containment inside `$BRAIN_DIR` (refusing symlinks) and write atomically; `## Timeline` entries use frontmatter `date`/`published`/`created`/`saved_at` (falling back to run date).
- **Private backlinks:** articles without `visibility: world` (or with `readable_by:`) receive opaque `From a private note` backlinks, and any previously public article turned private is scrubbed automatically.

## 3. Review, commit only changed paths, and sync

1. Inspect `changed[]` in stdout / `$WORK/last-run.json` (using the exact `workDir` returned by the run) and review `new-concepts-pending.json` and `missing[]` entities with the user (never auto-create new pages without approval).
2. Commit **only** the non-empty paths in `changed[]` using portable Node (no `jq` or GNU-only `xargs -d`, and stops cleanly without committing if `changed[]` is empty so unrelated staged work is never touched), then sync without embeddings:

```bash
node -e '
const fs = require("fs");
const { execFileSync } = require("child_process");
const [summaryPath, brain] = process.argv.slice(1);
const s = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
const changed = Array.isArray(s.changed) ? s.changed.filter(Boolean) : [];
if (!changed.length) { console.log("No files changed; skipping commit."); process.exit(0); }
execFileSync("git", ["-C", brain, "add", "--", ...changed], { stdio: "inherit" });
execFileSync("git", ["-C", brain, "commit", "-m", "Weave ingested article backlinks", "--", ...changed], { stdio: "inherit" });
' "$WORK/last-run.json" "$BRAIN_DIR"
gbrain sync --no-pull --no-embed
```

## Never

- Auto-create new concept, person, or company pages without approval.
- Copy article text anywhere except the one disclosed model extraction call.
- Commit unrelated staged changes (or run `git commit` on an empty `changed[]`) or push to a remote automatically.

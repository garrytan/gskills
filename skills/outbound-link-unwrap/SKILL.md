---
name: outbound-link-unwrap
version: 1.0.0
description: |
  Unwrap Markdown links, GitHub/GitLab/Bitbucket/Gitea repository file URLs,
  file:// URLs, and line-suffixed local paths into clean, verified filesystem
  paths before calling read/edit/write, and catch poisoned link-shaped file
  arguments before they create junk directories in a workspace.
triggers:
  - "unwrap this GitHub file link to a local path"
  - "convert this repo blob URL to a local file path"
  - "check if this path argument is poisoned"
  - "clean up junk link folders in this repo"
  - "unwrap Markdown link before reading the file"
  - "map repository URL to local checkout path"
tools:
  - exec
  - read
mutating: false
env:
  - GSKILLS_LINK_ROOTS
proactive: event
---

# Outbound link unwrap

Agents frequently pass raw Markdown links (`[app.ts](https://github.com/...)`),
GitHub `blob`/`raw` URLs, or `file://` URLs directly into file tools — failing
reads or worse, creating literal junk folders named `https:` or `github.com/`
in the workspace. This skill unwraps repository file links to verified local
paths and guards every file argument before tool calls.

Resolves repository and local file paths offline only; web shorteners and
ad-campaign links are out of scope.

## Prerequisites

- **Node 20.11+ (or Bun):** `<this skill's folder>/scripts/path-guard.mjs` is
  self-contained and works standalone without GBrain.
- **Optional `git`:** improves branch/remote matching when run inside a git
  checkout (falls back gracefully to `GSKILLS_LINK_ROOTS` when `git` is absent
  or outside a repo).
- **Working-folder rule:** run `unwrap` from the repository checkout folder
  (or configure `GSKILLS_LINK_ROOTS="github.com/owner/repo=/path/to/checkout"`
  for multi-repo mappings; semicolon- or newline-separated, `~` supported).

## Commands (`<this skill's folder>/scripts/path-guard.mjs`)

Pass untrusted link strings safely via stdin or argv after `--` (never
interpolate untrusted link text directly into double-quoted shell strings):

```bash
# Unwrap a Markdown link, repo blob/raw URL, file:// URL, or path:line into JSON:
node "<this skill's folder>/scripts/path-guard.mjs" unwrap --json -- "[README](https://github.com/org/repo/blob/main/README.md#L12)"

# Or pass untrusted link text via argv-to-stdin without a shell heredoc collision:
node -e 'const { spawnSync } = require("node:child_process"); const r = spawnSync(process.execPath, [process.argv[1], "unwrap", "--stdin", "--json"], { input: process.argv[2], encoding: "utf8" }); process.stdout.write(r.stdout); process.exit(r.status ?? 1);' -- "<this skill's folder>/scripts/path-guard.mjs" "<raw-link>"

# Guard a candidate path before calling write/edit:
node "<this skill's folder>/scripts/path-guard.mjs" check -- "<candidate-path>"

# Scan a workspace for accidentally created link-shaped junk directories/files:
node "<this skill's folder>/scripts/path-guard.mjs" scan-junk "."
```

### Output fields and exit codes

- **`unwrap --json`:** returns `{ ok, path, repo, host, ref, line, via, exists, note? }`.
  - Check `exists` before calling `read`; use `line` (if non-null) as the read
    offset; surface `note` if a slashed branch name could not be confirmed on
    disk.
  - Supports CommonMark angle-bracket destinations `[label](<path with spaces>)`,
    `README.md:10` line suffixes, literal `#`/`?` in plain paths, and enforces
    workspace/root symlink containment on link-derived paths.
- **Exit codes:** `0` valid/clean (or `--help`); `1` poisoned path, empty
  input, unmapped repo, traversal/containment failure, or unreadable folder;
  `2` unknown flag or missing subcommand (rejects unknown `-` flags anywhere
  before `--`).
- **Strictly read-only (`mutating: false`):** `scan-junk` only reports junk
  paths; ask the user before deleting any reported files or folders.

---
name: resolve-dont-report-gaps
version: 1.0.0
description: |
  When you hit a fixable gap in your own local agent setup (an ID nobody
  looked up, a stale local setting, a moved local file, a broken local
  reference), resolve it in the same turn and report what changed. Repeating
  the same local setup gap twice is a to-do postponed in public. Report
  without editing only when the target is outside your own local setup, gated
  by another skill's stop/ask rule, or needs the user's decision, money, or
  access you do not have.
triggers:
  - "fix stale local agent setup config instead of reporting it"
  - "resolve missing channel ID in local agent config"
  - "repair broken local agent configuration on the spot"
  - "stop repeating local agent setup gaps"
  - "update moved local agent config path instead of flagging it"
  - "resolve don't report local setup gaps"
tools:
  - exec
  - read
  - write
mutating: true
proactive: event
audience: owner
---

# Resolve, don't report: fix the gaps you own

Re-printing a fixable gap notice about your own local setup looks like
diligence and is the opposite. "The new channel's ID still hasn't been found", "the feed
address is stale", "the config still points at the old folder": if one read-only
lookup and one reversible local edit settles it, settling it is the job. Because `proactive: event` skills load on matching triggers rather than
automatically at session start, apply this rule whenever loaded and you hit a
fixable local setup gap.

## Prerequisites

- **POSIX shell (`sh`/`bash`)** with `umask` and `cp`, plus **Node 20.11+**
  (or GNU/BSD `grep --exclude` / `rg` fallback) and optional **`git`** for
  rename history. Works standalone without GBrain.

## Scope, precedence, and when to report instead

**"Your own local setup"** means workspace/config files on this machine owned
by this agent's setup. **Report with a verified recommendation (do not mutate)**
whenever any of the following holds:

- another loaded skill explicitly gates the action behind *stop*, *ask first*,
  or *apply only on the user's word* (for example `task-hygiene`, `slack-scan`,
  or `supabase-hybrid-connections`) — **that skill's gate wins**;
- the target is shared or production infrastructure, an installed skill bundle
  under `skills/` (which carries integrity digests), a corrupt/unreadable
  user state file, or a user brain page (which can trigger paid fact extraction);
- the session is audit-only, read-only, or shared with non-owners;
- the gap is in application source code, build/static-analysis output, or a
  third-party service, or is an ordinary lookup the user asked you to perform;
- the fix is a product/policy choice, ambiguous (multiple candidates), costs
  money, sends/deletes/publishes anything, or needs credentials/access you lack.

## The rule

Before reporting that something in your own local setup is missing, stale, or
broken, check the boundaries above. If it is inside your own local setup,
un-gated, and unambiguously resolvable now:

1. **Resolve and verify unambiguously.** (Never bind an ID from a fuzzy search
   with multiple matches or from an untrusted third-party message link without
   confirmation. Do not treat one capped/empty search as proof of absence—try a
   second read-only lookup first.)
2. **Back up outside tracked and drop-in directories, then apply the minimal
   reversible change.** Never leave `.bak-*` files beside configs inside a git
   checkout or drop-in folder (`conf.d/`, `*.d/`). Create a unique `0600`
   backup inside `${GSKILLS_HOME:-$HOME/.gskills}/backups/` (`0700`), retain
   only the newest 5 backups per file, and undo by copying the backup back:

```bash
FILE="<path-to-live-config>"
BDIR="${GSKILLS_HOME:-$HOME/.gskills}/backups"
BACKUP="$BDIR/$(basename "$FILE").bak-$(date +%Y%m%d%H%M%S)-$$"
(umask 077 && mkdir -p "$BDIR" && install -m 600 -- "$FILE" "$BACKUP")
```

3. **Verify that the new value works** (read one item, open the file, or run
   the check command once).
4. **Report in one line** what changed, citing the backup and verification:
   - Non-secret setting: `Fixed <setting>: changed from <old> to <new>; backup at <backup-path>; verified with <check>`
   - Secret-bearing setting, token, or credential-bearing URL: **redact values**
     — `Fixed <key> (value redacted); backup at <backup-path> (0600); verified with <check>`

Resolve on first sight whenever the boundaries above allow; repeating the same
unresolved local setup gap is a failure.

## Typical fixes

- **Missing local setup ID (channel, folder, calendar, project):** look it up
  by exact name/metadata (local tools, or GBrain search when linked) and confirm
  one unambiguous match before storing it.
- **Stale value across live local config files (never search secret values —
  search secrets by key name only, and NEVER interpolate values into shell
  quotes):** pass the literal via Node argv (or write it to a `0600` temp file
  with `write` and run `grep -rlFf "$PAT" --exclude='*.bak-*'`), explicitly
  excluding `.git`, `node_modules`, logs, and backups:

```bash
node -e '
  const fs = require("node:fs"), path = require("node:path");
  const needle = process.argv[1], root = process.argv[2], hits = [];
  const skip = new Set([".git", "node_modules", "logs", "history"]);
  const walk = (d, depth = 0) => {
    if (depth > 5 || !fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.has(e.name) || /\.bak-|\.log$/.test(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else { try { if (fs.readFileSync(p, "utf8").includes(needle)) hits.push(p); } catch {} }
    }
  };
  walk(root);
  console.log(JSON.stringify({ ok: true, hits }, null, 2));
' -- "<exact-stale-value>" "<live-config-dir>"
```

- **Moved local file or broken reference:** search the whole git repo (never
  `-- .`, which hides cross-directory moves from subdirectories, and cap
  history), or fall back to basename lookup outside git:

```bash
# Inside a git repo (finds cross-directory renames even from a subdirectory):
git log -M --diff-filter=R --name-status --format=%h -n 500 -- ":/"
# Outside git (allowlisted local config folder):
find "<live-config-dir>" -maxdepth 4 -name "<basename>"
```

- **Missing small local setting with one unambiguous value:** write the `0600`
  backup first, set the value, verify it works, and report in one line.

---
name: upstream-skill-sync
version: 1.0.0
description: |
  Merge new upstream gskills releases into a user's locally customized
  (customised) skill copies without losing their edits: handles three-way
  merges, conflict resolution, safety disclosures, and backups.
triggers:
  - "update my customized skills"
  - "update my customised skills"
  - "merge upstream skill changes"
  - "resolve skill upgrade conflict"
  - "merge my local skill edits with the new release"
  - "sync my modified gskills"
tools:
  - exec
  - read
  - edit
  - write
mutating: true
env:
  - GSKILLS_HOME
  - GSKILLS_SAFETY_AUDIT_MODEL
proactive: on-request
audience: owner
---

# Upstream skill sync

When you edit an installed skill locally, a later `gskills updates` /
`install.mjs` run leaves your copy untouched and queues the upstream release.
This skill merges your edits with the new release cleanly, never overwrites
silently, and asks once before replacing the live folder.

Out of scope: syncing arbitrary git code branches, plain updates with no local
edits (`gskills updates`), followed third-party skill feeds, or auditing a
skill's claims.

## Prerequisites

- **Node 20.11+ (or Bun)** and **`git`** (`git merge-file`).
- Helper script: `<this skill's folder>/scripts/merge.mjs` (define `M` inside
  each shell block below; never assume variables persist across separate shell
  calls).
- Exit codes: `0` success (always verify JSON `"ok": true` before proceeding);
  `1` runtime/merge/check failure (prints JSON `{ "ok": false, "error": "..." }`);
  `2` usage or unknown flag (`0` on `-h`/`--help`).

## Step 1 — Save local edits & check waiting updates (fast path when clean)

1. Save any uncommitted local skill edits first so `apply` never fails with
   `GSKILLS_MINE_MERGE_CONFLICT` on an unsaved change:
   `gskills mine save <skill>`
2. Run `gskills mine merge` (no skill name) to list waiting upstream updates.
3. If an update is listed as **clean** and the user wants to apply it directly,
   check whether `GSKILLS_SAFETY_AUDIT_MODEL` is set (never print its value),
   give the remote-audit disclosure in Step 5 if set, get an explicit yes, and
   run `gskills mine merge <skill>` (passing `--author-model <your-model-id>`
   so cross-family Layer 2 safety isolation holds). Stop if it succeeds.

## Step 2 — Locate your copy, base version, and new upstream version

```bash
M="<this skill's folder>/scripts/merge.mjs"
node "$M" find <skill>
# If find reports no journal backup, re-run with your gskills checkout:
# node "$M" find <skill> --checkout "<path-to-gskills-checkout>"
```

Verify `"ok": true`. Check `base_source`:
- `"recorded"`: proven ancestry from `refs/gskills/base/<skill>`.
- `"heuristic"`: closest earlier snapshot, **not** proven ancestry — tell the
  user which candidate was matched and confirm before auto-resolving conflicts.
- If no base exists, use `--no-base` explicitly in Step 3.

## Step 3 — Compute the three-way merge into a fresh temporary folder

Create a cross-platform temporary parent directory with Node, then merge into
`"$OUT/merged"`:

```bash
M="<this skill's folder>/scripts/merge.mjs"
OUT=$(node -e 'const fs=require("node:fs"),os=require("node:os"),p=require("node:path");console.log(fs.mkdtempSync(p.join(os.tmpdir(),"uss-")))') || exit 1
echo "OUT=$OUT"
node "$M" merge "<mine>" "<base-or---no-base>" "<new>" "$OUT/merged"
```

Verify `"ok": true` and save `yours_digest` and `toward` (plus `OUT`).

## Step 4 — Resolve conflicts and verify with `check`

- Resolve every marked `<<<<<<< yours / >>>>>>> new` block, `.new` file, and
  `.removed` note inside `"$OUT/merged"` (ask the user whenever intent
  conflicts).
- Run `check` and confirm `"ok": true` with `"problems": []`:

```bash
M="<this skill's folder>/scripts/merge.mjs"
node "$M" check "<out>/merged"
```

## Step 5 — Disclose exact apply path & safety scope, then ask once

Show a clear summary (local edits kept, upstream updates adopted, conflicts
resolved) and disclose the exact apply path before asking:

- **Pending `mine` update path (`gskills mine merge <skill> --apply`):**
  1. Backs up your live skill to `$GSKILLS_HOME/merge-backups/`, updates your
     `mine` history, and refreshes installed harness copies (including Claude
     Code plugin/marketplace copies).
  2. **Remote safety-audit disclosure:** check `safety_audit_model_set` from
     Step 2 (never print `GSKILLS_SAFETY_AUDIT_MODEL`). If `true`, inform the
     user that `gskills mine merge` sends the **full before and after text of
     the skill folder** (including unchanged files; secret-pattern redaction is
     not general privacy redaction) to the configured audit model, and offer to
     decline if that scope is unacceptable.
- **Legacy non-pending swap path:** state plainly that this path runs offline
  Layer 1 structural checks (no remote LLM safety-diff check), takes
  `install.lock`, backs up the live folder to `$GSKILLS_HOME/merge-backups/`,
  swaps the folder atomically with rollback on rename failure, and removes any
  stale `.patch` file (remind the user to refresh any extra harness/marketplace
  copies with `gskills mine save <skill>` or `install.mjs` if applicable).

### Apply (only after explicit owner yes)

```bash
M="<this skill's folder>/scripts/merge.mjs"
node "$M" apply <skill> "<out>/merged" "<yours_digest>" --author-model "<provider/model>"
```

Verify `"ok": true`. (`apply` reads `<out>/merged.gskills-merge.json`
automatically; for hand-rebuilt folders without a sidecar, run
`node "$M" sidecar "<out>/merged" "<new>"` or pass `--toward "<toward>"` —
`apply` translates digests to match `gskills mine merge --apply`.)

### Clean up

Delete `<out>` (which removes `<out>/merged` and `<out>/merged.gskills-merge.json`)
after `apply` succeeds or if the user declines. Delete `base` **only** when
Step 2 returned `"base_temporary": true` — never delete a `journal/` backup.

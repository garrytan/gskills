# Hardening notes: scratch-space

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use for managing ephemeral download/temp/scratch folders cleanly; not for persistent git worktrees (`repo-dev`) or cold-storage archiving (`archive-data`).
- **Accurate accounting & safe extraction:** `node <this skill's folder>/scripts/scratch-space.mjs` computes live `actualRemoved` and `leftBytes` byte accounting, requires explicit user consent before `--adopt` takes ownership of pre-existing folders, and extracts archives with `unzip -DD` so stale archive timestamps never trigger premature expiry.
- **Data safety:** Preview files slated for deletion before pruning and never follow symlinks outside the managed scratch root.

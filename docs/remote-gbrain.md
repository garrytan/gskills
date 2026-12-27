# Remote GBrain MCP (`install_profile: "remote"`)

Use `install_profile: "remote"` when an AI agent runs in a stateless or hosted Linux container without a local Postgres/PGLite database or `~/.gbrain` folder. Instead of running a local GBrain engine, `gskills` binds to GBrain's `gbrain connect` thin-client launcher (for example `/workspace/gbrain/bin/gbrain`), probes its grant in 1 RTT via `whoami --json` (falling back to `capabilities --ops` on older hosts), uses `@gskills/core` locally under `$GSKILLS_HOME`, and skips host-only maintenance skills by default.

## Step 0 — Prerequisites

1. **Issue a scoped grant on the GBrain host** (run by the host admin; `memory-writer` already sets the full MCP surface):
   ```bash
   gbrain mcp grant "<AGENT_NAME>" \
     --harness "<GBRAIN_HARNESS_ID>" \
     --profile memory-writer \
     --source "<SOURCE_ID>" \
     --url "https://<BRAIN_HOST>/mcp" \
     --credentials-out "<HANDOFF_FILE>"
   ```
2. **Keep the GBrain CLI runtime outside `--root`:** install Node.js 20.11+, Bun 1.4.4, and the GBrain CLI runtime in the container image or a separate directory (such as `/workspace/gbrain-runtime`) so `--root /workspace/gbrain` holds only GBrain-managed thin-client state (`bin/gbrain`, `.gbrain/config.json`, `.gbrain/harness-connection.json`, `remote-tokens/`, `recall-cursors/`).
3. **Clone `gskills`:**
   ```bash
   git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills
   git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/'
   ```
4. **Distinguish harness IDs:** `<GBRAIN_HARNESS_ID>` is GBrain's thin-client adapter passed to `gbrain connect`, whereas `<GSKILLS_HARNESS_ID>` is the `gskills` installer target (`claude-code`, `codex`, `hermes`, `grok`, `muse`, or `openclaw`).

## Stages 1–3 — Fail-Fast Connect, Verify, and Install

Stop immediately on any error so a failed connect never installs skills against a stale prior principal:

```bash
set -euo pipefail

# Stage 1: Connect thin client (use --replace when switching principal or URL on an existing root)
gbrain connect "https://<BRAIN_HOST>/mcp" \
  --harness "<GBRAIN_HARNESS_ID>" \
  --credentials-file "<HANDOFF_FILE>" \
  --root "/workspace/gbrain" \
  --install

# Stage 2: Verify intended identity, transport, and grant (1-RTT, zero local DB)
WHOAMI_JSON="$(/workspace/gbrain/bin/gbrain whoami --json)"
node -e '
  const doc = JSON.parse(process.argv[1]);
  if (doc.transport !== "oauth" && doc.transport !== "legacy") {
    console.error("Unexpected transport:", doc.transport);
    process.exit(1);
  }
' "$WHOAMI_JSON"

# Stage 3: Install gskills in remote profile (Bun shebang via direct ./install.mjs)
GBRAIN_BIN=/workspace/gbrain/bin/gbrain \
  ~/gskills/install.mjs --yes --release stable \
  --harness "<GSKILLS_HARNESS_ID>" \
  --install-profile remote \
  --expected-url "https://<BRAIN_HOST>/mcp"
```

### Skill eligibility and opt-in overrides

- By default under `install_profile: "remote"`, `gskills` installs every remote-eligible skill permitted by the active grant (`available_operations`, `scopes`, `write_source`, and `direct_write.prefixes`) and skips host-only skills (10 across the full catalog; 8 in `sets.default`).
- Pass `--include-host-only` on install (or `gskills link-brain --include-host-only`) to include host-only skills, or opt into a single skill with `gskills add <skill>`.
- Check status at any time with `gskills status` (or `gskills status --json`), which prints `Profile: remote (<transport>, <bin>; N installed, M host-only skipped; probe verified|unverified)`.

## Principal or Endpoint Rotation Recovery

When switching an existing managed root to a new `client_id` or `mcp_url`:

1. Rotate the thin-client root with `gbrain connect ... --root /workspace/gbrain --replace` (available once GBrain's thin-client `--replace` support is installed; otherwise provision a fresh `--root` and never overwrite unknown or locally modified files).
2. Confirm `/workspace/gbrain/bin/gbrain whoami --json` reports the intended endpoint and principal.
3. Re-bind `gskills` to the launcher (explicit `--gbrain-bin` takes precedence over recorded `state.json.gbrain_bin`):
   ```bash
   gskills link-brain \
     --gbrain-bin /workspace/gbrain/bin/gbrain \
     --expected-url "https://<BRAIN_HOST>/mcp" \
     --yes
   ```

## Remote Write-Safety Notes

- Prefer revision-aware edits (`edit_page` or `gbrain edit --expected-revision` when supported by the connected GBrain release) over blind whole-page `put_page` overwrites.
- Read the full page before replacing sections, and pass absolute paths (`path.resolve(...)`) to `--file` arguments when invoking the thin-client launcher so its internal `cd <root>` never resolves a relative path inside the launcher root.
- Attach a stable UUID `request_id` to write mutations and reconcile uncertain or `pending` write responses via `get_write_request` before retrying or reporting completion.

## Error Codes

Remote probe and binding failures use structured error codes documented in [ERRORS.md](../lib/install/ERRORS.md):

- `GSKILLS_REMOTE_AUTH_FAILED` — expired/revoked credentials or `--expected-url`/`--expected-principal` mismatch.
- `GSKILLS_REMOTE_UNREACHABLE` — network timeout or unreachable endpoint (safe to retry; scheduled `gskills sync` preserves the recorded remote snapshot).
- `GSKILLS_REMOTE_UNSUPPORTED` — unsupported transport (such as `stdio`) or CLI lacking `whoami --json`.
- `GSKILLS_REMOTE_NOT_CONFIGURED` — missing executable thin-client launcher at `<root>/bin/gbrain`.
- `GSKILLS_REMOTE_LAUNCHER_BROKEN` — vanished bound launcher, missing GBrain runtime, or malformed `whoami` JSON (writes a redacted trace under `~/.gskills/traces/`).
- `GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY` — a selected skill requires a host-only skill in `composes:`.

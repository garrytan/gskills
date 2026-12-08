---
name: codex-gbrain-access
version: 1.0.0
description: |
  Connect Codex to a remote GBrain running on another machine (a home server,
  cloud box, or private tailnet host) with its own least-privilege OAuth
  client, short token lifetime, scoped launcher, and end-to-end grant
  verification. Covers read-only and read-write access, opt-in background
  agent delegation, and renewing, narrowing, or revoking the client later.
  Only for remote Codex-over-HTTPS provisioning; not for querying notes.
triggers:
  - "connect codex to my remote gbrain"
  - "give codex access to my brain"
  - "codex gbrain oauth client"
  - "let codex read my gbrain over mcp"
  - "renew codex's gbrain token"
  - "revoke codex's gbrain access"
tools:
  - exec
  - read
mutating: true
writes_pages: false
proactive: on-request
credentials:
  - provider: gbrain_remote
    kind: bearer
    scopes:
      - mcp:scoped
    mutating: true
    offline_capable: false
    via: direct
    env_fallback: GBRAIN_REMOTE_TOKEN
---

# Connect Codex to a remote GBrain

For a brain on the same machine as Codex, stop here and run `gbrain setup codex`; it needs no remote token. This skill is for a brain that runs on another machine and serves MCP over HTTPS.

The access you give is the access a leaked token gives. Start from the smallest grant the user asked for, keep the token short-lived and out of git and global shell profiles, and prove every grant works before calling setup done.

## What it needs

- On the **brain host**: `gbrain` CLI with owner access to the brain (and HTTPS exposure of `gbrain serve`, e.g. `gbrain mcp expose`, `tailscale serve`, or a TLS reverse proxy), plus `jq`.
- On the **Codex machine**: `codex` CLI, `gbrain` CLI (for `gbrain connect` and `gbrain setup codex --instructions-only`), `jq`, and `curl`.
- Before registering a client, confirm the remote MCP endpoint is reachable over HTTPS from the Codex machine (a `401` or `405` confirms TLS and routing without sending credentials):

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' https://<brain-host>/mcp || true
```

## 1. Agree the grant

Ask what Codex should do with the brain, then map it:

| The user wants Codex to… | Scopes | Notes |
|---|---|---|
| Look things up | `read` | Default here; pass `--scopes read` explicitly because GBrain's own default is `read write`. |
| Also save notes and pages | `read write` | Writes land in one agreed write source; confirm fact-extraction cost before live write tests. |
| Start GBrain background agents | `read agent` plus bindings | Separate owner-grade client registered via `gbrain auth register-client` (Step 3), only on explicit yes. |

An agent client registered with `gbrain agent register` cannot hold `admin` or `agent`; GBrain refuses them. Brain settings and client management stay with the owner on the brain host, never with Codex.

Also agree:
- **Readable sources**: explicit list of source IDs (GBrain has no "all sources" grant; without `--federated-read`, a client reads only its write source).
- **Write source**: one source ID when `write` is granted.
- **Token TTL**: seconds up to GBrain's 90-day ceiling (prefer 7 days = `604800`, or 30 days = `2592000`).

## 2. Register the client on the brain host

Run this on the **brain host**, not inside the Codex session. Create a `0700` directory first, write the full registration output to a temporary `0600` file, extract a **bearer-only handoff file** (leaving `client_secret` off the Codex machine so a stolen handoff file cannot outlast the token TTL), and remove the full output file immediately. Do **not** attach an `EXIT` trap to the handoff file before Step 3 transfers it — an agent shell exits between steps and would delete the one-time token before `scp` runs.

**Postgres brain (or stopped PGLite brain):**

```bash
mkdir -p -m 0700 "$HOME/.gbrain"
RAW="$HOME/.gbrain/codex-<machine>-full.json"
HANDOFF="$HOME/.gbrain/codex-<machine>-handoff.json"
rm -f "$RAW" "$HANDOFF"
(umask 077; gbrain agent register codex-<machine> --harness codex \
  --url https://<brain-host>/mcp \
  --scopes read \
  --source <write-source> \
  --federated-read <source-id-1>,<source-id-2> \
  --token-ttl 604800 \
  --json --show-token > "$RAW" && \
  jq '{client_id, access_token, scopes: (.preset_resolved.scopes // .scopes), expires_at: (.token_expires_at // .expires_at)}' "$RAW" > "$HANDOFF")
rm -f "$RAW"
jq '{client_id, scopes, expires_at}' "$HANDOFF"
```

Remove any old file first (`umask` only sets mode on a newly created file). Without `--show-token` output is redacted; with it, redirect directly to `0600`. Use `--scopes "read write"` only for the write case. For a write-isolated workspace source, pass `--preset coding-agent` plus `--federated-read <sources>` (and pass `--scopes read` if it should only read, since the preset defaults to `read write`).

**Live PGLite brain served by `gbrain serve`:** a second process must not open the live PGLite database directly. Provision through the running server with the owner's admin token file; preview with `--dry-run` first, then re-run without `--dry-run` and extract the bearer-only `$HANDOFF`:

```bash
mkdir -p -m 0700 "$HOME/.gbrain"
RAW="$HOME/.gbrain/codex-<machine>-full.json"
HANDOFF="$HOME/.gbrain/codex-<machine>-handoff.json"
rm -f "$RAW" "$HANDOFF"
gbrain mcp grant codex-<machine> --harness codex --profile memory-reader \
  --source <source-id> --url https://<brain-host>/mcp \
  --token-ttl 604800 \
  --admin-token-file ~/.gbrain/serve/admin-token \
  --credentials-out "$RAW" --dry-run
# After verifying the dry-run, re-run without --dry-run, then write bearer-only handoff:
(umask 077; jq '{client_id, access_token, scopes: (.preset_resolved.scopes // .scopes), expires_at: (.token_expires_at // .expires_at)}' "$RAW" > "$HANDOFF")
rm -f "$RAW"
jq '{client_id, scopes, expires_at}' "$HANDOFF"
```

Use `--profile memory-writer` for the write case. Verify `expires_at` matches roughly `now + token-ttl`; if anything is wider or longer than agreed, revoke the client immediately and re-grant.

Give each Codex machine its own client name (`codex-<machine>`) so one machine can be revoked without disrupting others.

## 3. Transfer credentials & wire Codex (scoped launcher)

Copy the bearer-only `0600` handoff file to the Codex machine over an encrypted channel (`scp` into a `0700` directory outside any git repo), verify the copied file with `jq -e`, and then **explicitly delete the handoff copy on the brain host**:

```bash
# On the Codex machine:
mkdir -p -m 0700 ~/.config/gbrain
scp <brain-host>:~/.gbrain/codex-<machine>-handoff.json ~/.config/gbrain/codex-<machine>.json
chmod 0600 ~/.config/gbrain/codex-<machine>.json
jq -e '.access_token | type == "string" and length > 0' ~/.config/gbrain/codex-<machine>.json >/dev/null
ssh <brain-host> rm -f ~/.gbrain/codex-<machine>-handoff.json
```

Wire Codex using GBrain's own CLI inside a subshell so `GBRAIN_REMOTE_TOKEN` is never placed on a command line and never exported globally to unrelated processes in `~/.zshrc` / `~/.bashrc`:

```bash
(
  set -euo pipefail
  export GBRAIN_REMOTE_TOKEN="$(jq -er .access_token ~/.config/gbrain/codex-<machine>.json)"
  gbrain connect https://<brain-host>/mcp --agent codex --install --yes
)
gbrain setup codex --instructions-only
```

`--install` registers the MCP server with Codex by env-var name (`GBRAIN_REMOTE_TOKEN`) and makes one live handshake call so a bad token fails immediately. Create a scoped launcher so only Codex inherits the token at runtime:

```bash
mkdir -p ~/.local/bin
(umask 077; cat <<'EOF' > ~/.local/bin/codex-gbrain
#!/usr/bin/env bash
set -euo pipefail
GBRAIN_REMOTE_TOKEN="$(jq -er .access_token "$HOME/.config/gbrain/codex-<machine>.json")" exec codex "$@"
EOF
chmod 0700 ~/.local/bin/codex-gbrain)
```

For a second MCP entry on the same Codex machine (such as Step 4's separate background-agent client), register it under its own name and env variable:
`codex mcp add <name> --url https://<brain-host>/mcp --bearer-token-env-var <OTHER_TOKEN_VAR>`. Record each entry name for removal later.

## 4. Background agents (explicit owner yes only)

Starting background agents is an owner-grade grant and uses a separate client registered on the brain host with `gbrain auth register-client` (not `agent register`). GBrain permits job starts only when all of these are set:

- `--scopes "read agent"`
- `--source <id>` and `--bound-source <same-id>`, with that ID also in `--federated-read`
- `--bound-tools <tool1,tool2>` naming only the tools the delegated agents need
- `--delegated-slug-prefixes <prefix>/` fencing where agents may write (each prefix ends in `/`)
- `--bound-max-concurrent 1` to start
- `--budget-usd-per-day <amount>` set to the user's explicit daily cap
- `--token-ttl <seconds>` as short as the job allows

State the maximum daily spend at that budget and get an explicit yes before registering. Register on the brain host into a `0600` file, exchange the client credentials on the brain host for a short-lived bearer token (or mint a bearer-only `0600` JSON handoff `{ client_id, access_token }` leaving `client_secret` on the brain host), transfer it to `~/.config/gbrain/codex-<machine>-agent.json` (`0600`), delete the brain-host handoff copy, wire the second MCP entry with `codex mcp add gbrain-agent --url https://<brain-host>/mcp --bearer-token-env-var GBRAIN_AGENT_TOKEN`, launch with a separate `~/.local/bin/codex-gbrain-agent` wrapper, and verify the delegation fields in `whoami` without submitting a paid job.

## 5. Verify every grant before saying it works

Launch Codex via `codex-gbrain`, then verify inside Codex:

1. **`whoami`** shows OAuth transport, the new client ID, the exact agreed scopes, the chosen expiry, and exact read/write source lists. Anything wider is a failure: revoke the client immediately and return to Step 2.
2. **`get_brain_identity`** names the right brain, and **`search`** on a subject known to be in a granted source returns hits from that source.
3. **If `write` was granted** (only after explicit user confirmation of the write source and noting that saving a page can trigger GBrain's paid fact extraction unless `gbrain config set facts.extraction_enabled false` is set): save a unique scratch page (`scratch/codex-check-<date>-<random>`), read it back with `get_page` to verify source, then delete it and confirm it is gone.
4. **If `agent` was granted**: inspect the delegation section of `whoami` for any missing binding (scope, tools, source, path fence, concurrency, budget). Do not submit a paid test job unless the user explicitly approves its cost.
5. **Negative check**: verify a grant you did not give fails (a write attempt with a read-only token is refused).

Keep Codex's approval prompts enabled for write-capable MCP tools unless the user explicitly asks to disable them.

## 6. Renew, narrow, and revoke

- **List clients & usage** (brain host): `gbrain auth clients --usage`
- **Narrow scopes later** (brain host): `gbrain auth rescope --client <client-id> --scopes read`
- **Renew after expiry** (brain host, rotates client secret and mints a fresh token; note previously issued tokens stay valid until their own expiry):

```bash
mkdir -p -m 0700 "$HOME/.gbrain"
RAW="$HOME/.gbrain/codex-<machine>-full.json"
HANDOFF="$HOME/.gbrain/codex-<machine>-handoff.json"
rm -f "$RAW" "$HANDOFF"
(umask 077; gbrain agent register --reissue <client-id> --harness codex \
  --url https://<brain-host>/mcp --json --show-token > "$RAW" && \
  jq '{client_id, access_token, scopes: (.preset_resolved.scopes // .scopes), expires_at: (.token_expires_at // .expires_at)}' "$RAW" > "$HANDOFF")
rm -f "$RAW"
```

  Then `scp` `$HANDOFF` to `~/.config/gbrain/codex-<machine>.json` (`0600`), verify `jq -e`, delete `$HANDOFF` on the brain host (`ssh <brain-host> rm -f ~/.gbrain/codex-<machine>-handoff.json`), and re-verify `whoami` in Codex.
- **Revoke** (brain host + Codex machine):

```bash
gbrain auth revoke-client <client-id>     # brain host: revokes client and deletes its tokens
codex mcp remove <name>                   # Codex machine: removes MCP registration
rm -f ~/.config/gbrain/codex-<machine>.json
```

If a token was exposed (pasted, committed, logged), **revoke the client** (`gbrain auth revoke-client <client-id>`) and register a new one — `--reissue` does not invalidate tokens already issued.

## What it does on its own, and what it asks

- **On its own:** checks HTTPS reachability, runs read-only verification (`whoami`, `get_brain_identity`, `search`), and lists active clients (`gbrain auth clients --usage`).
- **Asks first:** exact grant scope/sources/TTL before registering, any `read write` client or live write probe, any `read agent` client and its daily USD cap, and any revocation or MCP config change.
- **Never:** prints or pastes bearer tokens into chat/logs/git, passes tokens on a command line, exports `GBRAIN_REMOTE_TOKEN` globally in a shared shell profile, grants `admin` to Codex, or leaves unverified setup marked done.

## Report

```
Client: <name> (<client-id>)   Brain: https://<brain-host>/mcp
Scopes: <read | read write | ...>   Sources: read <ids>, write <id>   Expires: <date>
Checks: whoami PASS | identity PASS | search PASS | write probe PASS / not granted | negative check PASS | agent delegation PASS / not granted
Credentials stored: ~/.config/gbrain/codex-<machine>.json (0600) via ~/.local/bin/codex-gbrain; token never shown
```

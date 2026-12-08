---
name: codex-gbrain-access
version: 1.0.0
description: |
  Connect Codex to a GBrain that runs on another machine (a home server, a
  cloud box, a tailnet host) with its own OAuth client: the least scope the
  user asked for, a short token life, and a check of every grant before
  saying it works. Covers read-only and read-write access, the rare case of
  letting Codex start GBrain background agents, and renewing or revoking
  the client later.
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

For a brain on the same machine as Codex, stop here and run
`gbrain setup codex`; it needs no token. This skill is for a brain that runs
somewhere else and serves MCP over HTTPS.

The access you give is the access a leaked token gives. So start from the
smallest grant the user asked for, keep the token short-lived and out of git,
and prove each grant works before you call it done.

## 1. Agree the grant

Ask what Codex should do with the brain, then map it:

| The user wants Codex to… | Scopes | Notes |
|---|---|---|
| look things up | `read` | the default here; pass it explicitly, because GBrain's own default is `read write` |
| also save notes and pages | `read write` | writes land in one source |
| start GBrain background agents | `read agent` plus bindings | a separate client, only on an explicit yes (step 3) |

An agent client registered with `gbrain agent register` can't hold
`admin` or `agent`; GBrain refuses them. Brain settings and client
management stay with the owner on the brain host, not with Codex.

Also agree which sources it may read (a list of source ids; GBrain has no
"all sources" grant, and without a list a client reads only its write
source), which source its writes go to, and how long the token lives (30
days by default, shorter is better; GBrain's ceiling is 90 days).

## 2. Register the client on the brain host

Run this on the machine that holds the brain, not in the Codex session. The
credentials go straight into a private file, so they never appear in a
terminal, a chat or a log.

**A brain on Postgres** (or a PGLite brain whose server is stopped):

```bash
rm -f ~/.gbrain/codex-<machine>.json
(umask 077; gbrain agent register codex-<machine> --harness codex \
  --url https://<brain host>/mcp \
  --scopes read \
  --source <write source> \
  --federated-read <source id>,<source id> \
  --token-ttl <seconds, e.g. 604800 for 7 days> \
  --json --show-token > ~/.gbrain/codex-<machine>.json)
```

Remove any old file first: `umask` only sets the mode of a new file, and
an existing one keeps whatever mode it had. Without `--show-token` the
output is redacted, which is right for anything
that is printed; with it, the token is only safe because it goes into a
0600 file. Use `--scopes "read write"` only for step 1's write case. For a
write-isolated setup where Codex keeps its own scratch source, use
`--preset coding-agent` with `--federated-read` naming what it may read;
it defaults to `read write` and adds its own workspace source to the read
list, so pass `--scopes` if it should only read.

**A PGLite brain that `gbrain serve` is running** (for example published
with `gbrain mcp expose`): a second process must not open the live
database, so provision through the running server instead, with the
owner's admin token file. Preview first, then create:

```bash
gbrain mcp grant codex-<machine> --harness codex --profile memory-reader \
  --source <source id> --url https://<brain host>/mcp \
  --token-ttl <seconds, e.g. 604800 for 7 days> \
  --admin-token-file ~/.gbrain/serve/admin-token \
  --credentials-out ~/.gbrain/codex-<machine>.json --dry-run
```

Use `--profile memory-writer` for the write case, and drop `--dry-run` once
the preview shows the grant you agreed. Then check the token's life:
`jq .expires_at <file>` is a Unix time, and it should be about now plus the
agreed seconds; if it is later, revoke the client and grant it again.

Give each Codex machine its own client name, so one can be revoked without
the others. Move the credentials file to the Codex machine over a private
channel (`scp` to a 0600 file outside any git working tree), never through
chat, a commit, an issue or a log.

On the Codex machine, export the token from that file in the shell profile
(`export GBRAIN_REMOTE_TOKEN="$(jq -r .access_token <file>)"`; both commands
above keep the token under `access_token`; if the key is missing, stop
rather than print the file), then wire Codex with
GBrain's own command. It reads the token from `GBRAIN_REMOTE_TOKEN`, so the
token never goes on a command line:

```bash
gbrain connect https://<brain host>/mcp --agent codex --install
```

`--install` registers the server with Codex by the variable's name (Codex
reads the value at launch) and makes one real call, so a wrong token fails
at once. Then `gbrain setup codex --instructions-only` adds the short
"search the brain first" note Codex needs to actually use it. A second
entry on the same Codex machine (such as step 3's client) needs its own name
and variable: `codex mcp add <name> --url https://<brain host>/mcp
--bearer-token-env-var <OTHER_VARIABLE>`. Write down each entry's name for
removal later.

## 3. Background agents, only on an explicit yes

Starting background agents is an owner-grade grant, so it uses a separate
client registered with `gbrain auth register-client` on the brain host, not
`agent register`. GBrain only lets it start jobs when all of these are set:

- `--scopes "read agent"`,
- `--source <id>` and `--bound-source <the same id>`, with that id also in
  `--federated-read`,
- `--bound-tools` naming only the tools the agents need,
- `--delegated-slug-prefixes <prefix>/` fencing where the agents may write
  (each prefix ends in `/`),
- `--bound-max-concurrent 1` to start,
- `--budget-usd-per-day` set to the figure the user names, and
- `--token-ttl` as short as the job allows.

Say what a day at that budget can cost before you register it, and send the
credentials to a private file the same way as in step 2.

## 4. Check every grant before you say it works

Restart Codex, then from inside it:

1. `whoami` shows OAuth transport, the new client's id, exactly the scopes
   you agreed, the expiry you chose, and read and write sources that match
   the agreed lists one for one. Anything wider is a failure: revoke it and
   go back to step 2.
2. `get_brain_identity` names the right brain, and a `search` on a subject
   the user knows is in a granted source returns hits from it.
3. With `write`: save a test page under a unique name (for example
   `scratch/codex-check-<date>-<random>`) in the agreed write source, read
   it back with `get_page`, check its source, then delete it and confirm
   it's gone.
4. With `agent`: read the delegation part of `whoami`'s report; it lists
   anything missing (scope, bound tools, source, path fence, concurrency).
   Don't submit a test job unless the user agrees to its cost.
5. A grant you did not give fails: a write with a read-only token is
   refused.

Leave Codex's approval prompts on for tools that write, unless the user
asks for them off.

## 5. Renew and revoke

- **List**: `gbrain auth clients --usage` on the brain host.
- **Narrow later**: `gbrain auth rescope --client <client id> --scopes read`.
- **New token** after expiry: `rm -f <file>; (umask 077; gbrain agent
  register --reissue <client id> --harness codex --url <url> --json
  --show-token > <file>)`.
  This rotates the client secret and mints a fresh token; tokens issued
  before it keep working until they expire.
- **Revoke**: `gbrain auth revoke-client <client id>` (this also deletes
  its tokens), then `codex mcp remove <name>` on the Codex machine.

If a token was exposed (pasted, committed, logged), revoke the client and
register a new one; reissuing does not cancel tokens already issued.

## Report

```
Client: <name> (<client id>)   Brain: <url>
Scopes: <read | read write | ...>   Sources: read <ids>, write <id>   Expires: <date>
Checks: whoami PASS | identity PASS | search PASS | write test PASS / not granted | agent job PASS / not granted
Token stored: <env var name or file path>; never shown here
```

## Hardening notes

- **Scoped provisioning and safety:** Use `--yes` only after the owner confirms the exact grant scope, source, and TTL; keep `umask 077` when capturing `--show-token` output into `~/.gbrain/codex-<machine>.json` and transfer credentials via a scoped launcher rather than shell history or git.
- **End-to-end verification:** Test both an allowed read or write call and a denied out-of-scope call before declaring the client ready, and document the exact revoke or narrow command in the final handoff.

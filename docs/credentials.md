# Credentials and skill frontmatter

Most skills in gskills need no credentials at all. Skills that call an external API, an authenticated CLI, or a host connector declare their requirements in `SKILL.md` frontmatter under `credentials:` so tools can check readiness before a turn without touching or exposing secret values.

## Readiness-first design

gskills never stores, prints, or logs secret values:

- **Presence and readiness only.** `gskills status` and `@gskills/core/credentials` report whether a credential is `ready`, `missing`, `expired`, `not_checked`, `backend_unavailable`, or `not_required`, along with its `location` (`local_env`, `gateway`, `device`, or `none`).
- **Standalone by default.** On a standalone install (no linked GBrain), `gskills status` evaluates installed skills against process environment variables via `EnvCredentialProvider` and names the required environment variable(s) and active backend without printing shell-history secret traps.
- **Pluggable backends.** Linked or embedded hosts can supply their own `CredentialProvider` (or compose `EnvCredentialProvider` with `GBrainCliCredentialProvider` via `CompositeCredentialProvider`) without changing any `SKILL.md`.
- **Non-failing doctor pointer.** `gskills doctor` checks install integrity; when installed skills are missing required credentials, it adds an informational note pointing to `gskills status` without failing exit code `0`.

## Frontmatter schema

Every unlocked (gskills-maintained) skill in `skills/*/SKILL.md` must declare a boolean `mutating:` field (whether running the skill modifies local files, brain pages, or external state; byte-identical locked GBrain-origin skills are exempt until updated upstream). Skills that require or optionally use credentials also declare `credentials:` as a YAML list of objects:

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `provider` | string | yes | Provider slug matching `/^[a-z][a-z0-9_-]{0,47}$/` (for example `exa`, `x`, `openai`, `github`, `google`). |
| `kind` | string | yes | One of `api_key`, `bearer`, or `oauth2`. |
| `scopes` | string[] | yes (non-empty) | Non-empty list of logical permission or OAuth scopes (for example `[search:read]`, `[repo]`, `[chat:read]`). |
| `mutating` | boolean | yes | Whether calls authenticated by **this credential** mutate external state. This is distinct from the skill-level `mutating:` flag (for example, a skill that performs a read-only web lookup and saves notes locally has skill `mutating: true` and credential `mutating: false`). |
| `offline_capable` | boolean | yes (strict) | Whether the credential authenticates a pure direct-HTTPS read-only lookup that does not require a host connector or shell tool. |
| `optional` | boolean | no (default `false`) | When `true`, the skill still works in degraded or fallback mode without this credential. |
| `via` | string | no (default `direct`) | How the credential is supplied: `direct` (or `env`) for an environment variable or host vault, `cli_auth` for CLI sign-in such as `gh auth`, or `gbrain_connector` for a linked GBrain connector. |
| `any_of_group` | string | no | Group name for alternative providers. Readiness is satisfied when at least `any_of_min` (default `1`) members of the group are `ready` (for example, `transcribe` accepts `assemblyai`, `deepgram`, or `groq`). |
| `any_of_min` | integer | no (default `1`) | Optional minimum number of distinct `ready` providers required within an `any_of_group` (for example, `2` on cross-lab panels such as `hackathon-eval` and `cross-modal-eval`). Requires `any_of_group`. |
| `env_fallback` | string \| string[] \| null | conditional | Environment variable name checked by `EnvCredentialProvider`, or `null` when no env var applies (required for `via: gbrain_connector`). May be omitted **only** when the skill has a single provider and a single entry in `env:`; skills with multiple providers or multiple `env:` entries must declare `env_fallback` explicitly on every entry. |

### Copy-paste examples

**Single direct API key (implicit `env_fallback` from `env:`):**

```yaml
---
name: exa
description: Web and neural search through Exa.
env: [EXA_API_KEY]
mutating: true
credentials:
  - provider: exa
    kind: api_key
    scopes: [search:read]
    mutating: false
    offline_capable: true
    via: direct
---
```

**Multi-provider alternative group (`any_of_group`) with explicit `env_fallback`:**

```yaml
---
name: transcribe
description: Transcribe audio with AssemblyAI, Deepgram, or Groq.
env: [ASSEMBLYAI_API_KEY, DEEPGRAM_API_KEY, GROQ_API_KEY]
mutating: true
credentials:
  - provider: assemblyai
    kind: api_key
    scopes: [audio:transcribe]
    mutating: false
    offline_capable: true
    via: direct
    any_of_group: stt
    env_fallback: ASSEMBLYAI_API_KEY
  - provider: deepgram
    kind: api_key
    scopes: [audio:transcribe]
    mutating: false
    offline_capable: true
    via: direct
    any_of_group: stt
    env_fallback: DEEPGRAM_API_KEY
  - provider: groq
    kind: api_key
    scopes: [audio:transcribe]
    mutating: false
    offline_capable: true
    via: direct
    any_of_group: stt
    env_fallback: GROQ_API_KEY
---
```

**Authenticated CLI tool (`via: cli_auth`):**

```yaml
---
name: code-pr
description: Create and review GitHub pull requests with gh.
mutating: true
credentials:
  - provider: github
    kind: oauth2
    scopes: [repo]
    mutating: true
    offline_capable: false
    via: cli_auth
    env_fallback: [GH_TOKEN, GITHUB_TOKEN]
---
```

**Linked GBrain connector (`via: gbrain_connector`):**

```yaml
---
name: slack-scan
description: Scan Slack channels through GBrain's Slack connector.
mutating: true
credentials:
  - provider: slack
    kind: oauth2
    scopes: [channels:history]
    mutating: false
    offline_capable: false
    via: gbrain_connector
    env_fallback: null
---
```

## Standalone eligibility and `brain-modes.json`

Whether a skill installs without a linked GBrain lives solely in [`brain-modes.json`](../brain-modes.json) (never in `SKILL.md`):

- `"none"` (130 skills): never calls GBrain; installs standalone.
- `"optional"` (19 skills): runs standalone without GBrain and automatically enriches or files results when a linked GBrain is present; installs standalone.
- `"required"` (45 skills): depends on a linked GBrain database or connector; unlocks when you run `gskills link-brain`.

Together, **150 of 195 skills** work without GBrain: 27 of them are in the default list, and `gskills add` adds any of the other 123.

## Static validation and load checks

Run `node tools/check/run.mjs` to verify:

- Every unlocked (gskills-maintained) skill has a boolean `mutating:` field.
- Every `credentials:` entry matches the schema above and contains no secret-looking literal tokens (such as vendor-prefixed API keys, personal access tokens, private key headers, or high-entropy bearer strings).
- Every secret-class environment variable listed in `env:` (names matching `API_KEY`, `KEY`, `KEY_ID`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, or `CREDENTIALS`) maps to a matching `credentials:` entry; non-secret config/path variables such as `BRAIN_DIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `RESTIC_REPOSITORY`, `RESTIC_REPOSITORY_FILE`, `RESTIC_CACHE_DIR`, and non-secret `GSKILLS_*` settings are excluded.
- `brain-modes.json` covers every skill and stays consistent with skill-body GBrain usage.
- `lib/load-check.mjs` accepts `credentials` as a `gskills` inert frontmatter key (`KEYS_VERSION: 2026-12-07`) so `gskills check`, `gskills follow`, and `gskills mine lint` load credential-annotated skills cleanly.

## Checking readiness from the CLI

```bash
gskills status          # prints installed credential summary alongside harnesses and sets
gskills status --json   # emits structured readiness under the top-level "credentials" key
gskills doctor          # checks install integrity and points to gskills status if credentials are missing
```

For library integration and implementing a custom `CredentialProvider`, see [`packages/core/README.md`](../packages/core/README.md#credentials-and-bounded-yaml).

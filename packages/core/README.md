# Skill resolver

`@gskills/core/resolver` builds a local skill catalog and ranks its entries for a turn. The host supplies a runtime identity, a state directory and resolved configuration paths. The library needs no database. A copy installation uses the same entrypoints from `lib/core/` without installing dependencies.

Use `buildSkillIndex(input, { runtime })` for a directory or JSON catalog, then `resolveSkills({ message }, { runtime, catalogs: [input.catalog], offline: true })` for local ranking. The result includes scored suggestions and a block to show the user. When using session deduplication, commit the result only after delivering its block.

### Loader-less embedding (`suggestions[].path` + `composed_for`)

Omit `harness` (an unlisted `harness` value is rejected) to resolve offline and pass `suggestions[].path` pointers — including any required composed helpers (`composed_for`) — to the agent without writing a custom host adapter. Treat pre-turn suggestions as advisory pointers: read a `SKILL.md` lazily only when the agent actually chooses that skill, then record confirmed skill use with `confirmSessionTaskRead`:

```js
import { readFile } from 'node:fs/promises';
import {
  buildSkillIndex,
  confirmSessionTaskRead,
  resolveSkills,
  sessionKey,
} from '@gskills/core/resolver';

await buildSkillIndex({ catalog: 'my-skills', dirs: ['./skills'] }, { runtime });
const sessionId = 'session-1';
const { output, commit } = await resolveSkills(
  { message: 'Make a spreadsheet', session_id: sessionId },
  { runtime, catalogs: ['my-skills'], offline: true },
);
// Deliver output.block as advisory pointers (do NOT eagerly read every suggested SKILL.md).
await commit();

// Later, when the agent confirms/opens a specific skill on demand:
async function openSkill(selected) {
  if (!selected.path) return null;
  const skillText = await readFile(selected.path, 'utf8');
  await confirmSessionTaskRead(
    runtime.paths.stateRoot,
    sessionKey('on', undefined, sessionId),
    selected.id,
    { catalog: selected.catalog },
  );
  return skillText;
}
```

Hosts that supply bundled skills pass a source callback to the builder. For an off-thread build, pass a host worker entry URL and register the callback **inside that entry** with `startBuildWorker(adapters)`. Likewise a hook worker entry calls `startHookWorker(adapters)` from `@gskills/core/hook-worker`. Neither callback nor executable code is sent in worker data. The hook runner accepts the entry URL through `@gskills/core/hook-lane`, while lightweight CLI pre-warm and state-root callers can import `startLaneWorker` from `@gskills/core/lane-worker` and `gbrainStateRoot` / `gskillsStateRoot` / path helpers from `@gskills/core/paths` (or `@gskills/core/resolver/paths`) without loading the full resolver or builder. Standalone hosts can omit the background refresh callback.

Staleness reason codes reported by `catalogStatus` and recorded in `stale.stamp` are: `publishing`, `tokenizer_changed`, `picker_prompt_changed`, `gbrain_version_changed` (same-host GBrain version skew on non-bundled catalogs or legacy bundled receipts lacking `bundled_content_hash`; dual-host reads never thrash), `bundled_content_changed` (bundled catalog whose `bundled_content_hash` changed), `source_changed`, `snapshot_changed`, `vectors_changed`, `audiences_missing`, `applicability_missing`, `ranker_changed`, and `index_hash_mismatch`.

### Offline applicability sidecar and active-task continuity

`buildSkillIndex` writes an additive, SHA-256-bound `skills-applicability.json` sidecar verified fd-pinned (`O_NOFOLLOW`) against `receipt.json`, keeping `index.bin` v4 byte-identical. Pass `runtime.bundledSkillsTrust` (`{ roots, skillSha256? }`) when building bundled directory catalogs so trusted bundled `check_profile: { class: 'mandatory_check' }` skills can render in `<mandatory_checks>` once skill use is confirmed (via `confirmSessionTaskRead` or explicit `confirmedRead` / `confirmedSkills` options); unconfirmed pre-turn suggestions remain in advisory `<relevant_skills>`, and untrusted, project, JSON, followed, and plugin skills are hard-stripped at build time and rejected at render time. Set `applicabilityLayer: 'off'` (or `GSKILLS_APPLICABILITY_LAYER=off` / `skills.resolver.applicability_layer: "off"`) for byte-identical v4 rollback; `inproc-worker` forwards only the allowlisted toggle via `pickApplicabilityEnv`.

Per-session active-task continuity (`getSessionActiveTask`, `setSessionActiveTaskStatus`, `confirmSessionTaskRead`, `actorDigest`) defers `active_task` persistence until confirmed skill read/activation (staging non-active candidates on pre-turn suggestion and keeping explicit user safety constraints decoupled in `session_constraints`), scoped by session key and opaque `actor_hash` / `audience` (never persisting raw prompt text or raw actor IDs). Continuity emits strictly advisory `<active_task_context advisory_only="true" grants_execution_authority="false">` blocks only for confirmed active skills (`read_confirmed: true`), clears immediately on topic switches or explicit cancellation, and fails closed on `paused` tasks against scheduled resumes. Host runtimes own actual tool pacing, worker-brief limits, and hard stop/pause enforcement.

The model picker reserves an estimated charge against its daily limit before dispatch. It settles reported usage when available. For a dispatched timeout it estimates the system block, uncached user input and 32 output tokens; it uses the cache-read rate only with a recent session receipt for that model and prompt. This is a local budget estimate, not an invoice limit. Older clients still see holds in the v1 spend file.

The [timeout replay](https://github.com/garrytan/gskills/blob/main/packages/core/test/timeout-replay.test.mjs) uses only a histogram of user bytes, estimated user tokens and counts. It covers the 135 timeout holds across **all 1,564 attempts** in the December 3 Claude Code run (an internal development run; this replay consumes only its binned size histogram, without raw prompts); the 633 skill and 456 no-skill turns are its held-out scoring subset. The reconstructed 110-skill system block reproduces every old hold. Keeping other ledger entries unchanged, the total falls from $0.823448 to $0.369274. That runner supplied no session ID. With a recent matching session receipt on each timeout the same inputs yield $0.234297 instead. The provider did not return usage on those timeouts.

`/packs` reads skill sources and both gstack pack manifests without installing anything. `/hooks` edits individual installed hook items and records a successful Claude Code Skill invocation by name. New or changed Codex commands need approval in Codex; moving a foreign command preserves its existing decision. `/dormancy` combines v1 suggestion history with a separate activation file. Codex cannot observe activations, so zero recorded days does not mean a skill went unused.

`/safety` compares skill edits offline and validates v1 optimization-memory records. Safety findings depend on the scanner supplied: hosts can pass their own `scanSecrets` and `redactText`. `serializeOptMemoryRecord` emits canonical schema-v1 key order with no trailing newline (callers append `\n` when writing JSONL); it is a codec, not a privacy filter, so apply the host's privacy checks before persisting records.

Host packages that import resolver internals directly can use the explicit `@gskills/core/resolver/*` production subpaths (`config`, `paths`, `limits`, `catalog-files`, `daily-log`, `frontmatter`, `pinned-block`, `router`, `sources`, `build`, `index-format`, `tokenize`, `fsutil`). Stateful test seams (`__setPickerTransportForTests`, `__setEmbedTransportForTests`, `__setVectorFloorForTests`, `__setBudgetLedgerStageHookForTests`, `sessionGcSettled`) live exclusively on `@gskills/core/testing`.

Both hosts use the same carrier order for prompt routing. During migration, an active legacy GBrain entry takes priority for prompts only; standalone session-start pins still run. New GBrain carriers set `GSKILLS_CORE_ROUTER=1` to participate in ordinary first-active election. Linked standalone hook writers pass their canonical `stateRoot` to the hook editor.

For Codex, hosts can register `effectiveCodexHooks(event, cwd)` to return enabled, trusted or managed command entries in order: managed entries, user entries, then trusted project entries from the project root down to the working directory. Without it the library reads the managed and user hook files and trusted ancestor project hook files. Project entries need explicit project trust and an existing approval matching the current command. The fallback never writes approval state; use the host callback for other effective configuration layers.

## Credentials and bounded YAML

`@gskills/core/credentials` provides a readiness-first `CredentialProvider` abstraction with zero secret strings in its types or runtime results. Built-in implementations cover standalone environments (`EnvCredentialProvider`), linked GBrain vaults via redacted `gbrain creds status --json` (`GBrainCliCredentialProvider`), and layered resolution (`CompositeCredentialProvider`), alongside `parseCredentialRequirements`, `aggregateReadiness`, `looksLikeSecret`, and typed `CredentialError`.

A custom host provider implements `name` and `checkReadiness(requirements, ctx)` and can verify conformance with `runCredentialProviderContractTests` from `@gskills/core/testing`:

```js
import { CREDENTIALS_CONTRACT_VERSION, aggregateReadiness } from '@gskills/core/credentials';
import { runCredentialProviderContractTests } from '@gskills/core/testing';

export class MemoryReadinessProvider {
  name = 'memory-vault';
  constructor(readyProviders = new Set()) { this.ready = readyProviders; }
  async checkReadiness(requirements, ctx = {}) {
    const checked_at = new Date().toISOString();
    const items = requirements.map((req) => {
      const account = ctx.accountByProvider?.[req.provider] ?? 'default';
      const isReady = this.ready.has(req.provider);
      return {
        grant_id: `${req.provider}:${account}`,
        provider: req.provider,
        account,
        kind: req.kind,
        scopes: [...req.scopes],
        mutating: Boolean(req.mutating),
        offline_capable: Boolean(req.offline_capable),
        optional: Boolean(req.optional),
        via: req.via ?? 'direct',
        ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
        ...(req.any_of_min !== undefined ? { any_of_min: req.any_of_min } : {}),
        readiness: isReady ? 'ready' : 'missing',
        location: isReady ? 'gateway' : 'none',
        checked_at,
        ...(isReady ? {} : { fix: `Configure ${req.provider} credentials in your host.` }),
      };
    });
    return {
      contract_version: CREDENTIALS_CONTRACT_VERSION,
      provider_name: this.name,
      authoritative: true,
      readiness: aggregateReadiness(items),
      checked_at,
      items,
    };
  }
}

await runCredentialProviderContractTests(({ configured }) =>
  new MemoryReadinessProvider(new Set(Object.keys(configured).filter((k) => configured[k]?.trim()))));
```

`@gskills/core/yaml` exposes the bounded YAML frontmatter parser (`loadBoundedYaml`, `extractFrontmatter`, `YamlLimitError`, `YamlAliasBoundError`). It enforces a 64 KiB frontmatter cap, maximum nesting depth 8, and rejects YAML anchors and aliases before returning parsed objects.

Supported library consumer runtimes are Node.js 22+ (`engines.node: ">=22"`; CI tests Node 22 and Node 24) and Bun (CI tests Bun 1.4.2 and 1.4.4). This runtime requirement applies to `@gskills/core` library consumers; individual skills in the `gskills` catalog may declare their own script or tool runtimes.

Build from the workspace root with `npm ci` and `npm run build -w packages/core`. Packing the package from a clean checkout (`npm pack -w packages/core`) runs `prepack` to build `dist/` automatically. Run `node packages/core/scripts/build.mjs --check` to compare the checked-in copy distribution against a fresh build.

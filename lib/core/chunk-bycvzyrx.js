import {
  APPLICABILITY_SIDECAR_FILE2,
  serializeApplicabilitySidecar2,
  isValidApplicabilityReceipt2,
  openAndVerifyApplicabilitySidecar2
} from "./chunk-v5taz6f3.js";
import {
  ResolverError2,
  formatCliPrefix
} from "./chunk-zhmy5kbk.js";
import {
  skillIndexRoot2,
  assertCatalogName2,
  catalogDir2
} from "./chunk-0sj8zxyt.js";
import {
  ensureDir,
  writeFileDurable,
  readBounded
} from "./chunk-6pp31jxd.js";
import {
  BLOCK_TOKEN_CAP2,
  HARNESSES2,
  BLOCK_TOKENIZER,
  tryAcquireLease,
  acquireLease,
  holdsLease,
  releaseLease,
  readResolverSettings,
  PICKER_PROMPT_VERSION2,
  PICKER_DESCRIPTION_CHARS,
  readReceipt,
  bundledContentHash2,
  canHostRebuild,
  hostVersionStale,
  bundledStaleness,
  pickerVersionMatches,
  JSON_INPUT_CAP_BYTES,
  readDirSources2,
  readJsonSource2,
  mergeSkillFolders,
  normalizeBundledSource,
  readClaudePluginSources,
  applyRouting
} from "./chunk-v2mqgjr7.js";
import {
  TOKENIZER_ID,
  RANKER_ID2,
  RANKER_VERSION2,
  SUPPORTED_READ_RANKER_VERSIONS2,
  VARIANT_PARAMS,
  CALIBRATION_SPLIT_SHA256,
  HINT_CHARS,
  encodeIndex,
  sessionKey2,
  loadSession,
  gcSessions
} from "./chunk-rs8yss58.js";
import {
  VECTOR_RETRY_CODES,
  vectorsIneligible,
  embedCatalog,
  turnEmbedder
} from "./chunk-hgwqm0k5.js";

// packages/core/src/resolver/build.ts
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
var RECEIPT_SCHEMA_VERSION = 1;
var T_SHARE_ON = 0.25;
var T_SHARE_KEEP = 0.2;
var BUILD_LEASE_MS = 120000;
var sha = (s) => createHash("sha256").update(s).digest("hex");
var pickerDescription = (d) => d.split(/\s+/).filter(Boolean).join(" ").slice(0, PICKER_DESCRIPTION_CHARS);
var bodyHash = (s) => sha(s.body);
function catalogHash(skills, skipped, routingRows, scope) {
  const hasComposes = skills.some((s) => Boolean(s.composes?.length));
  const rows = skills.map((s) => [
    s.id,
    s.name,
    s.description,
    s.whenToUse ?? "",
    s.triggers,
    s.routing,
    bodyHash(s),
    s.path ?? "",
    s.namespace ?? "",
    ...s.refs?.length ? [{ refDocs: s.refs.map((r) => [r.triggers, r.description, r.body ? sha(r.body) : ""]) }] : s.refTriggers || s.refDescription || s.refBody ? [{ refs: [s.refTriggers ?? [], s.refDescription ?? "", s.refBody ? sha(s.refBody) : ""] }] : [],
    ...s.deprecated ? [{ deprecated: s.replacedBy ?? true }] : [],
    ...s.audience ? [{ audience: s.audience }] : [],
    ...s.jobs ? [{ jobs: s.jobs }] : [],
    ...s.composes?.length ? [{ composes: s.composes }] : [],
    ...hasComposes && s.tok !== undefined ? [{ tok: s.tok, ...s.tokTrunc ? { tokTrunc: true } : {} }] : [],
    ...hasComposes && s.mutating !== undefined || s.mutating === true ? [{ mutating: s.mutating }] : [],
    ...s.hardeningDocs?.length ? [{ hardeningDocs: s.hardeningDocs }] : [],
    ...s.provider ? [{ provider: s.provider }] : [],
    ...s.lesson ? [{ lesson: s.lesson }] : [],
    ...s.failureModes?.length ? [{ failureModes: s.failureModes }] : [],
    ...s.antiTriggers?.length ? [{ antiTriggers: s.antiTriggers }] : [],
    ...s.checkProfile ? [{ checkProfile: s.checkProfile }] : []
  ]);
  const skips = skipped.map((k) => k.detail !== undefined ? [k.reason, k.id ?? "", k.path ?? "", k.kept ?? "", k.detail] : [k.reason, k.id ?? "", k.path ?? "", k.kept ?? ""]).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
  return sha(JSON.stringify({ v: 1, skills: rows, skipped: skips, routing_rows: routingRows, scope }));
}
function chooseVariant(skills, previous) {
  const share = skills.length ? skills.filter((s) => s.triggers.length || s.routing.length).length / skills.length : 0;
  return { variant: share >= T_SHARE_ON || previous === "T" && share >= T_SHARE_KEEP ? "T" : "D", share: Math.round(share * 1e4) / 1e4 };
}
function buildArgs(input, prefix) {
  const args = [...prefix, "skills", "index", "build", "--catalog", input.catalog];
  for (const d of input.dirs ?? [])
    args.push("--dir", resolve(d));
  if (input.bundled)
    args.push("--bundled");
  if (input.fromJson !== undefined)
    args.push("--from-json", input.fromJsonStdin ? "-" : resolve(input.fromJson));
  if (input.claudePlugins !== undefined)
    args.push("--claude-plugins", resolve(input.claudePlugins));
  if (input.routing)
    args.push("--routing", resolve(input.routing));
  if (input.harness)
    args.push("--harness", input.harness);
  if (input.scope === "project")
    args.push("--scope", "project");
  return { args, fix: input.fromJsonStdin ? null : args };
}
function validateBuild(input, prefix) {
  assertCatalogName2(input.catalog);
  const json = input.fromJson !== undefined;
  const kinds = [input.dirs?.length && !json ? 1 : 0, input.bundled ? 1 : 0, json ? 1 : 0, input.claudePlugins !== undefined ? 1 : 0].reduce((a, b) => a + b, 0);
  if (kinds !== 1)
    throw new ResolverError2("skill_resolve_invalid_input", "Pass exactly one source: --dir <d> (repeatable), --bundled, --from-json <file|-> (optionally with --dir folders to take bodies from) or --claude-plugins <dir>.", { suggestion: `Example: ${formatCliPrefix(prefix)}skills index build --catalog claude-user --dir ~/.claude/skills` });
  if (input.harness !== undefined && !HARNESSES2.includes(input.harness)) {
    throw new ResolverError2("skill_resolve_invalid_input", `Unknown harness "${input.harness}".`, { suggestion: `Use one of: ${HARNESSES2.join(", ")}.` });
  }
  if (input.scope !== undefined && input.scope !== "user" && input.scope !== "project")
    throw new ResolverError2("skill_resolve_invalid_input", "The scope is user or project.", { suggestion: "Pass --scope user (the default) or --scope project." });
}
async function readSource(input, adapters) {
  if (input.claudePlugins !== undefined)
    return readClaudePluginSources(input.claudePlugins);
  if (input.fromJson === undefined && input.dirs?.length)
    return readDirSources2(input.dirs, [], input.harness);
  if (input.bundled) {
    if (!adapters?.bundledSource)
      throw new ResolverError2("skill_source_invalid", "No bundled source is registered.", { suggestion: "Register a bundled source or pass a catalog directory." });
    return normalizeBundledSource(await adapters.bundledSource());
  }
  const text = input.fromJsonStdin ? input.fromJson : (() => {
    const b = readBounded(input.fromJson, JSON_INPUT_CAP_BYTES);
    if (b === "too_large")
      throw new ResolverError2("skill_source_invalid", "The JSON catalog is over 64 MB.", { suggestion: "Pass at most 10,000 skills in at most 64 MB; bodies past 4 KB are trimmed." });
    return b.toString("utf8");
  })();
  const json = readJsonSource2(text);
  return input.dirs?.length ? mergeSkillFolders(json, readDirSources2(input.dirs)) : json;
}
function isVerifiedBundledCheckProfile(s, sourceKind, scope, trust) {
  if (scope === "project" || sourceKind === "json")
    return false;
  if (s.provider?.startsWith("followed:") || s.provider?.startsWith("plugin:"))
    return false;
  if (s.path) {
    const norm = s.path.replace(/\\/g, "/");
    if (/(?:^|\/)((?:hermes-)?followed\/skills\/|follow\/claude-marketplace\/)/.test(norm))
      return false;
  }
  if (sourceKind === "bundled" || s.provider === "bundled:gsk")
    return true;
  if (sourceKind !== "dir" || !s.path || !trust?.roots?.length)
    return false;
  let realPath;
  try {
    realPath = realpathSync(s.path);
  } catch {
    return false;
  }
  let inRoot = false;
  for (const r of trust.roots) {
    try {
      const rr = realpathSync(r);
      if (realPath === rr || realPath.startsWith(rr + sep)) {
        inRoot = true;
        break;
      }
    } catch {}
  }
  if (!inRoot)
    return false;
  if (trust.skillSha256) {
    const bare = s.id.includes(":") ? s.id.slice(s.id.indexOf(":") + 1) : s.id;
    const want = trust.skillSha256[s.name] ?? trust.skillSha256[bare] ?? trust.skillSha256[s.id];
    if (!want || !s.skillSha256 || want.toLowerCase() !== s.skillSha256.toLowerCase())
      return false;
  }
  return true;
}
function sanitizeAndCollectApplicability(records, sourceKind, scope, trust) {
  const applicabilityMap = new Map;
  const sanitized = records.map((s) => {
    const trustedCheck = Boolean(s.checkProfile && isVerifiedBundledCheckProfile(s, sourceKind, scope, trust));
    const entry = {};
    if (s.failureModes?.length)
      entry.failure_modes = s.failureModes;
    if (s.antiTriggers?.length)
      entry.anti_triggers = s.antiTriggers;
    if (s.guardrails?.length)
      entry.guardrails = s.guardrails;
    if (trustedCheck && s.checkProfile) {
      entry.check_profile = s.checkProfile;
      entry.trusted_bundled = true;
      if (s.skillSha256)
        entry.skill_sha256 = s.skillSha256;
    }
    if (entry.failure_modes || entry.anti_triggers || entry.guardrails || entry.check_profile) {
      applicabilityMap.set(s.id, entry);
    }
    if (s.checkProfile && !trustedCheck) {
      const copy = { ...s };
      delete copy.checkProfile;
      return copy;
    }
    return s;
  });
  return { sanitized, applicabilityMap };
}
var RACY_MTIME_MS = 25;
var RACY_REREADS = 2;
function newestStat(source, routing, nowMs) {
  let newest = routing && routing[2] <= nowMs ? routing[2] : -Infinity;
  for (const [, m] of source.fingerprint?.dirs ?? [])
    if (m > newest && m <= nowMs)
      newest = m;
  for (const [, , m] of source.fingerprint?.files ?? [])
    if (m > newest && m <= nowMs)
      newest = m;
  return newest;
}
async function prepare(input, adapters, trust) {
  let source = await readSource(input, adapters);
  const bundledHash = source.kind === "bundled" ? bundledContentHash2(source.skills) : undefined;
  let routingInfo = input.routing ? applyRouting(source.skills, input.routing) : null;
  for (let reread = 0;source.fingerprint && reread < RACY_REREADS; reread++) {
    const nowMs = Date.now();
    const wait = newestStat(source, routingInfo?.stat, nowMs) + RACY_MTIME_MS - nowMs;
    if (wait <= 0)
      break;
    await new Promise((r) => setTimeout(r, Math.min(wait, RACY_MTIME_MS)));
    source = await readSource(input, adapters);
    routingInfo = input.routing ? applyRouting(source.skills, input.routing) : null;
  }
  const scope = input.scope ?? "user";
  const sorted = [...source.skills].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const { sanitized: records, applicabilityMap } = sanitizeAndCollectApplicability(sorted, source.kind, scope, trust);
  return {
    bundledHash,
    records,
    skipped: source.skipped,
    source,
    applicabilityMap,
    routing: routingInfo ? { file: routingInfo.stat[0], rows: routingInfo.rows, unmatched: routingInfo.unmatched, stat: routingInfo.stat } : null,
    catalog_hash: catalogHash(records, source.skipped, routingInfo?.rows ?? 0, scope)
  };
}
var removedError = () => new ResolverError2("skill_index_removed", "The catalog was removed while this build ran, so nothing was published.", { suggestion: "Run the build again if the catalog should exist." });
async function buildSkillIndex2(input, opts) {
  const started = performance.now();
  validateBuild(input, opts.runtime.rebuildCommandPrefix);
  const home = opts.runtime.paths.stateRoot;
  const dir = catalogDir2(home, input.catalog);
  ensureDir(dir);
  const dirId = () => {
    try {
      const s = statSync(dir, { bigint: true });
      return `${s.dev}:${s.ino}`;
    } catch {
      return null;
    }
  };
  let pin = null;
  try {
    pin = openSync(dir, "r");
  } catch {}
  const unpin = () => {
    if (pin !== null) {
      try {
        closeSync(pin);
      } catch {}
      pin = null;
    }
  };
  const born = dirId();
  const previous = readReceipt(home, input.catalog);
  const scope = input.scope ?? "user";
  const env = opts.env ?? process.env;
  const ineligible = vectorsIneligible(input.harness, scope);
  let early = null;
  let earlyVectors = null;
  let lease;
  try {
    early = ineligible === null && !("skip" in turnEmbedder(opts.runtime.paths.configFile, env)) ? await prepare(input, opts.adapters, opts.runtime.bundledSkillsTrust).catch(() => null) : null;
    earlyVectors = early ? await embedCatalog(early.records, early.catalog_hash, ineligible, opts.runtime.paths.configFile, env) : null;
    lease = await acquireLease(join(dir, "lock"), { purpose: "build", leaseMs: BUILD_LEASE_MS, generation: (previous?.build.generation ?? 0) + 1, retries: 3, waitMs: 250, now: opts.now });
  } catch (e) {
    unpin();
    throw e?.code === "ENOENT" ? removedError() : e;
  }
  if (dirId() !== born) {
    releaseLease(lease);
    unpin();
    throw removedError();
  }
  const { args, fix } = buildArgs(input, opts.runtime.rebuildCommandPrefix);
  try {
    const p = await prepare(input, opts.adapters, opts.runtime.bundledSkillsTrust);
    const { variant, share } = chooseVariant(p.records, previous?.ranker.variant);
    const { bytes, truncatedSkills } = encodeIndex(p.records, variant);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(44, 44 + new DataView(bytes.buffer).getUint32(8, true))));
    const vectors = earlyVectors && early.catalog_hash === p.catalog_hash ? earlyVectors : await embedCatalog(p.records, p.catalog_hash, ineligible, opts.runtime.paths.configFile, env);
    const appSidecar = serializeApplicabilitySidecar2(p.catalog_hash, p.applicabilityMap);
    const receipt = {
      ...p.bundledHash ? { bundled_content_hash: p.bundledHash, picker_prompt_version: PICKER_PROMPT_VERSION2 } : {},
      schema_version: RECEIPT_SCHEMA_VERSION,
      gbrain_version: opts.runtime.hostVersion,
      gbrain_commit: opts.runtime.hostCommit ?? null,
      catalog: {
        name: input.catalog,
        catalog_hash: p.catalog_hash,
        source: p.source.kind === "dir" ? { kind: "dir", dirs: input.dirs.map((d) => resolve(d)) } : p.source.kind === "bundled" ? { kind: "bundled", bundled_skills: p.records.length } : p.source.kind === "claude_plugins" ? { kind: "claude_plugins", claude_dir: resolve(input.claudePlugins) } : { kind: "json", snapshot: "source.json", ...input.fromJsonStdin ? { stdin: true } : { file: resolve(input.fromJson) }, ...input.dirs?.length ? { dirs: input.dirs.map((d) => resolve(d)) } : {} },
        fingerprint_sha256: p.source.fingerprint ? sha(JSON.stringify(p.source.fingerprint)) : null,
        skill_count: p.records.length,
        skipped: p.skipped,
        scope,
        hints: scope === "project" ? "names_only" : "shown",
        harness: input.harness ?? null,
        routing: p.routing,
        audiences: 1,
        lesson_policy: 1,
        ...p.records.some((s) => s.jobs) ? { declared_jobs: p.records.filter((s) => s.jobs).length } : {},
        ...p.records.some((s) => Boolean(s.composes?.length)) ? { composes: 1 } : {},
        applicability: appSidecar.receipt
      },
      ranker: { id: RANKER_ID2, version: RANKER_VERSION2, variant, params: VARIANT_PARAMS[variant], calibration_split_sha256: CALIBRATION_SPLIT_SHA256, tokenizer: TOKENIZER_ID, k: 5, hint_chars: HINT_CHARS, trigger_share: share },
      index: { file: "index.bin", index_hash: sha(bytes), size: bytes.length, n_terms: header.n_terms, n_postings: header.n_postings, truncated_skills: truncatedSkills },
      block: { token_cap: BLOCK_TOKEN_CAP2, tokenizer: BLOCK_TOKENIZER },
      vectors: "bytes" in vectors ? vectors.receipt : VECTOR_RETRY_CODES.includes(vectors.skipped) ? { ...vectors, attempts: (previous?.vectors && "skipped" in previous.vectors && VECTOR_RETRY_CODES.includes(previous.vectors.skipped) ? previous.vectors.attempts ?? 1 : 0) + 1 } : vectors,
      build: { args, rebuild_argv: fix, ms: 0, built_at: new Date((opts.now ?? Date.now)()).toISOString(), generation: lease.record.generation }
    };
    if (!holdsLease(lease) || dirId() !== born)
      throw removedError();
    try {
      if (p.source.kind === "json")
        writeFileDurable(join(dir, "source.json"), p.source.snapshot);
      if (p.source.fingerprint)
        writeFileDurable(join(dir, "fingerprint.json"), JSON.stringify({ fingerprint: p.source.fingerprint, routing: p.routing?.stat ?? null }));
      writeFileDurable(join(dir, "index.bin"), bytes);
      if ("bytes" in vectors)
        writeFileDurable(join(dir, "vectors.bin"), vectors.bytes);
      else
        rmSync(join(dir, "vectors.bin"), { force: true });
      writeFileDurable(join(dir, "picker.json"), `${JSON.stringify({ v: 1, catalog_hash: p.catalog_hash, prompt_version: PICKER_PROMPT_VERSION2, skills: p.records.map((s) => [s.id, pickerDescription(s.description)]) })}
`);
      writeFileDurable(join(dir, APPLICABILITY_SIDECAR_FILE2), appSidecar.bytes);
      receipt.build.ms = Math.round(performance.now() - started);
      writeFileDurable(join(dir, "receipt.json"), `${JSON.stringify(receipt, null, 2)}
`);
    } catch (e) {
      if (e.code === "ENOENT")
        throw removedError();
      throw e;
    }
    for (const f of ["stale.stamp", "stat-check", "build.log"]) {
      try {
        rmSync(join(dir, f), { force: true });
      } catch {}
    }
    gcSessions(home, (opts.now ?? Date.now)());
    return receipt;
  } catch (e) {
    try {
      if (dirId() === born)
        writeFileDurable(join(dir, "build.log"), `${JSON.stringify({ at: new Date().toISOString(), code: e instanceof ResolverError2 ? e.code : "skill_resolver_internal", message: e instanceof ResolverError2 ? e.message : e.name })}
`);
    } catch {}
    throw e;
  } finally {
    releaseLease(lease);
    unpin();
  }
}
async function removeSkillIndex2(name, opts) {
  const home = opts.runtime.paths.stateRoot;
  const dir = catalogDir2(home, name);
  if (!existsSync(dir))
    return { catalog: name, removed: false };
  const trash = join(skillIndexRoot2(home), `.removed-${name}-${randomBytes(6).toString("hex")}`);
  renameSync(dir, trash);
  rmSync(trash, { recursive: true, force: true });
  return { catalog: name, removed: true };
}
async function catalogStatus2(name, opts) {
  const home = opts.runtime.paths.stateRoot;
  const dir = catalogDir2(home, name);
  const r = readReceipt(home, name);
  const logPath = join(dir, "build.log");
  let lastError = null;
  try {
    lastError = JSON.parse(readFileSync(logPath, "utf8"));
  } catch {}
  const probe = existsSync(dir) ? tryAcquireLease(join(dir, "lock"), { purpose: "status-probe", leaseMs: 1 }) : null;
  let running = false;
  let holder = null;
  if (probe && "token" in probe)
    releaseLease(probe);
  else if (probe && "held" in probe) {
    running = true;
    holder = probe.held === "unparsable" ? "unknown" : `${probe.held.purpose} on ${probe.held.host} (pid ${probe.held.pid})`;
  }
  const rebuild = { running, holder, stale_stamp: existsSync(join(dir, "stale.stamp")), last_error: lastError, log_path: lastError ? logPath : null };
  if (!r)
    return { catalog: name, present: false, fresh: null, stale_reason: existsSync(join(dir, "index.bin")) ? "receipt_missing" : "index_missing", index_verified: false, receipt: null, rebuild };
  let indexVerified = false;
  try {
    indexVerified = sha(readFileSync(join(dir, "index.bin"))) === r.index.index_hash;
  } catch {}
  let staleReason = indexVerified ? null : "index_hash_mismatch";
  const supportedRankerVersion = SUPPORTED_READ_RANKER_VERSIONS2.includes(r.ranker?.version);
  const hostOwnsCatalog = r.build?.rebuild_argv ? canHostRebuild(r, opts.runtime) : Boolean(r.build?.args?.length && opts.runtime.rebuildCommandPrefix.length && opts.runtime.rebuildCommandPrefix.every((part, i) => r.build.args[i] === part));
  if (!staleReason && (r.schema_version !== RECEIPT_SCHEMA_VERSION || r.ranker?.id !== RANKER_ID2 || !supportedRankerVersion || r.ranker.version < RANKER_VERSION2 && hostOwnsCatalog || r.ranker?.tokenizer !== TOKENIZER_ID))
    staleReason = "ranker_changed";
  if (!staleReason && r.catalog.applicability !== undefined) {
    if (!isValidApplicabilityReceipt2(r.catalog.applicability)) {
      staleReason = "applicability_corrupt";
      indexVerified = false;
    } else {
      try {
        openAndVerifyApplicabilitySidecar2(join(dir, APPLICABILITY_SIDECAR_FILE2), r.catalog.applicability, r.catalog.catalog_hash, { catalog: name, fixArgv: r.build?.rebuild_argv ?? undefined, prefix: opts.runtime.rebuildCommandPrefix });
      } catch {
        staleReason = "applicability_corrupt";
        indexVerified = false;
      }
    }
  } else if (!staleReason && hostOwnsCatalog && r.catalog.applicability === undefined) {
    staleReason = "applicability_missing";
  }
  if (!staleReason && !pickerVersionMatches(home, name, r))
    staleReason = "picker_prompt_changed";
  if (!staleReason && hostVersionStale(r, opts.runtime))
    staleReason = "gbrain_version_changed";
  if (!staleReason) {
    try {
      const src = r.catalog.source;
      const input = { catalog: name, ...src.kind === "dir" ? { dirs: src.dirs } : src.kind === "bundled" ? { bundled: true } : src.kind === "claude_plugins" ? { claudePlugins: src.claude_dir } : { fromJson: join(dir, "source.json"), ...src.dirs?.length ? { dirs: src.dirs } : {} }, ...r.catalog.routing ? { routing: r.catalog.routing.file } : {}, ...r.catalog.harness ? { harness: r.catalog.harness } : {}, scope: r.catalog.scope };
      const p = await prepare(input, opts.adapters, opts.runtime.bundledSkillsTrust);
      staleReason = bundledStaleness(home, name, r, opts.runtime.hostVersion, p.bundledHash);
      if (!staleReason && p.catalog_hash !== r.catalog.catalog_hash)
        staleReason = src.kind === "json" ? "snapshot_changed" : "source_changed";
    } catch (e) {
      staleReason = e instanceof ResolverError2 ? e.code : "source_unreadable";
    }
  }
  gcSessions(home);
  return {
    catalog: name,
    present: true,
    fresh: staleReason === null,
    stale_reason: staleReason,
    index_verified: indexVerified,
    receipt: { gbrain_version: r.gbrain_version, catalog_hash: r.catalog.catalog_hash, index_hash: r.index.index_hash, skill_count: r.catalog.skill_count, skipped: r.catalog.skipped.length, variant: r.ranker.variant, source: r.catalog.source, built_at: r.build.built_at, generation: r.build.generation, rebuild_argv: r.build.rebuild_argv },
    rebuild
  };
}
function sessionStatus2(sessionId, opts) {
  const home = opts.runtime.paths.stateRoot;
  const s = loadSession(home, sessionKey2(opts.shadow ? "shadow" : "on", opts.harness, sessionId));
  const budget = readResolverSettings(opts.runtime.paths.configFile).sessionTokenBudget;
  return { session_id: sessionId, harness: opts.harness ?? null, shadow: Boolean(opts.shadow), turn: s.turn, spent: s.spent, budget, remaining: Math.max(0, budget - s.spent), suggested: Object.keys(s.last).length, reset: "Only a compaction (or reset_session / --reset-session on the next turn) resets a session." };
}

export { buildSkillIndex2, removeSkillIndex2, catalogStatus2, sessionStatus2 };

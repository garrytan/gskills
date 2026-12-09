// Cross-worker durable control-arm session cache, full execution-input closure keys,
// separate grading provenance keys, and diff-triggered closure hashing.
//
// Invariants:
// - Honors durable shared store GSKILLS_CONTROL_CACHE_DIR (for CI cache / shared buckets across
//   cold workers), falling back to <baseDir>/cache/control locally.
// - UNCONDITIONALLY DISABLED in custody mode (--custody <root>) so sealed task text never touches
//   shared cache storage or CI artifacts.
// - Splits session replay key from grading provenance key so judge/precheck updates never discard
//   valid cached control-arm transcripts.
// - Checks payload SHA-256 on every replay to detect accidental corruption or torn writes on a trusted cache store
//   (not cryptographic authenticity against an untrusted shared directory), logging explicit hit/miss/corrupt/bypassed status.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { replaceFile } from "./custody.ts";
import { baseDir, REPO } from "./runner.ts";

type Env = Record<string, string | undefined>;

export interface ControlSessionKeyInput {
  task_sha: string;
  model_id: string;
  max_output_tokens: number | null;
  session_output_cap: number | null;
  reasoning_effort: string | null;
  harness_ver: string;
  gbrain_ver: string;
  arm: string;
  loadout_sets_sha: string;
  catalog_minus_target_sha: string;
  shared_files_sha: string;
  policy_sha: string;
  usersim_config_sha: string;
  seed: string;
  prompt_template_sha: string;
  runner_pin_sha: string;
  resolver_mode: string;
}

export interface GradingProvenanceInput {
  judge_model: string | null;
  judge_prompt_sha: string | null;
  precheck_sha: string | null;
}

export type ControlCacheModeKind = "enabled" | "refresh" | "disabled" | "disabled_custody";

export interface ControlCacheMode {
  mode: ControlCacheModeKind;
  read: boolean;
  write: boolean;
  reason: string;
}

export interface ControlCacheEntry<T = Record<string, unknown>> {
  schema_version: 1;
  session_key: string;
  grading_key: string;
  content_sha256: string;
  created_at: string;
  payload: T;
}

export interface ControlCacheReadResult<T = Record<string, unknown>> {
  status: "hit" | "miss" | "corrupt" | "bypassed";
  session_key: string;
  reason: string;
  entry: ControlCacheEntry<T> | null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableJson((value as Record<string, unknown>)[k])).join(",") + "}";
}

const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Resolves the durable shared control cache directory (GSKILLS_CONTROL_CACHE_DIR else <baseDir>/cache/control). */
export function controlCacheDir(env: Env = process.env): string {
  if (env.GSKILLS_CONTROL_CACHE_DIR && env.GSKILLS_CONTROL_CACHE_DIR.trim()) {
    return resolve(env.GSKILLS_CONTROL_CACHE_DIR.trim());
  }
  return join(baseDir(env), "cache", "control");
}

/** Resolves cache behavior; custody mode ALWAYS disables reading and writing regardless of other flags. */
export function resolveControlCacheMode(options: {
  custody: boolean;
  noControlCache?: boolean;
  refreshControl?: boolean;
}): ControlCacheMode {
  if (options.custody) {
    return {
      mode: "disabled_custody",
      read: false,
      write: false,
      reason: "control cache is unconditionally disabled in custody mode",
    };
  }
  if (options.noControlCache) {
    return {
      mode: "disabled",
      read: false,
      write: false,
      reason: "disabled via --no-control-cache",
    };
  }
  if (options.refreshControl) {
    return {
      mode: "refresh",
      read: false,
      write: true,
      reason: "bypassing cache read and overwriting entry via --refresh-control",
    };
  }
  return {
    mode: "enabled",
    read: true,
    write: true,
    reason: "durable cross-worker control cache enabled",
  };
}

/** Computes the full execution-input closure session key (SHA-256 hex). */
export function controlSessionCacheKey(input: ControlSessionKeyInput): string {
  return sha256Hex(stableJson({
    schema_version: 1,
    task_sha: input.task_sha,
    model_id: input.model_id,
    max_output_tokens: input.max_output_tokens,
    session_output_cap: input.session_output_cap,
    reasoning_effort: input.reasoning_effort,
    harness_ver: input.harness_ver,
    gbrain_ver: input.gbrain_ver,
    arm: input.arm,
    loadout_sets_sha: input.loadout_sets_sha,
    catalog_minus_target_sha: input.catalog_minus_target_sha,
    shared_files_sha: input.shared_files_sha,
    policy_sha: input.policy_sha,
    usersim_config_sha: input.usersim_config_sha,
    seed: input.seed,
    prompt_template_sha: input.prompt_template_sha,
    runner_pin_sha: input.runner_pin_sha,
    resolver_mode: input.resolver_mode,
  }));
}

/** Computes the separate grading provenance key (judge + prompt + precheck). */
export function gradingProvenanceKey(input: GradingProvenanceInput): string {
  return sha256Hex(stableJson({
    schema_version: 1,
    judge_model: input.judge_model,
    judge_prompt_sha: input.judge_prompt_sha,
    precheck_sha: input.precheck_sha,
  }));
}

function hashDirectoryInto(h: ReturnType<typeof createHash>, root: string, dir: string, skip?: (rel: string) => boolean): void {
  if (!existsSync(dir)) return;
  const walk = (abs: string) => {
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    const rel = relative(root, abs).split(sep).join("/");
    if (skip && rel && skip(rel)) return;
    if (st.isSymbolicLink()) {
      h.update("l " + rel + " " + readlinkSync(abs) + "\n");
    } else if (st.isDirectory()) {
      for (const name of readdirSync(abs).sort()) walk(join(abs, name));
    } else if (st.isFile()) {
      h.update("f " + rel + " " + sha256Hex(readFileSync(abs)) + "\n");
    }
  };
  walk(dir);
}

/** Hashes all skills in the catalog except targetSlug (and excluding non-distributed evals/) for control-arm closure. */
export function computeCatalogMinusTargetSha(repoDir: string, targetSlug: string): string {
  const root = resolve(repoDir);
  const h = createHash("sha256");
  const skillsDir = join(root, "skills");
  if (!existsSync(skillsDir)) return h.digest("hex");
  for (const name of readdirSync(skillsDir).sort()) {
    if (name === targetSlug) continue;
    hashDirectoryInto(h, root, join(skillsDir, name), (rel) => /^skills\/[^/]+\/evals(?:\/|$)/.test(rel));
  }
  return h.digest("hex");
}

const SHARED_CLOSURE_PATHS = [
  "skills/conventions",
  "skills/_brain-filing-rules.md",
  "lib",
  "config",
  "gskills.json",
  "sets.json",
  "runner/pin.json",
  "runner/policy.json",
] as const;

/** Hashes repo-wide shared inputs that affect skill execution and diff-triggered invalidation. */
export function computeSharedInputsSha(repoDir = REPO): string {
  const root = resolve(repoDir);
  const h = createHash("sha256");
  for (const rel of SHARED_CLOSURE_PATHS) {
    hashDirectoryInto(h, root, join(root, rel));
  }
  return h.digest("hex");
}

/**
 * Computes diff-trigger closure digests for one skill:
 * - behavioral_closure_sha: target skill tree (excluding RESEARCH.md) + evals/ + shared inputs.
 * - research_sha: RESEARCH.md bytes alone (so RESEARCH.md-only edits trigger Layer 1 without full paid sweeps).
 */
export function skillDiffClosure(repoDir: string, slug: string): {
  skill: string;
  behavioral_closure_sha: string;
  research_sha: string | null;
  shared_inputs_sha: string;
} {
  const root = resolve(repoDir);
  const shared = computeSharedInputsSha(root);
  const h = createHash("sha256");
  h.update("shared " + shared + "\n");
  const skillDir = join(root, "skills", slug);
  hashDirectoryInto(h, root, skillDir, (rel) => rel === "skills/" + slug + "/RESEARCH.md");
  const researchFile = join(skillDir, "RESEARCH.md");
  const researchSha = existsSync(researchFile) ? sha256Hex(readFileSync(researchFile)) : null;
  return {
    skill: slug,
    behavioral_closure_sha: h.digest("hex"),
    research_sha: researchSha,
    shared_inputs_sha: shared,
  };
}

function entryPath(cacheDir: string, sessionKey: string): string {
  return join(cacheDir, sessionKey.slice(0, 2), sessionKey + ".json");
}

/** Reads and verifies a control-cache entry against its SHA-256 content receipt. */
export function readControlCache<T = Record<string, unknown>>(
  cacheDir: string,
  sessionKey: string,
  mode: ControlCacheMode,
): ControlCacheReadResult<T> {
  if (!mode.read) {
    return { status: "bypassed", session_key: sessionKey, reason: mode.reason, entry: null };
  }
  const file = entryPath(cacheDir, sessionKey);
  if (!existsSync(file)) {
    return { status: "miss", session_key: sessionKey, reason: "no cached control receipt at " + file, entry: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as ControlCacheEntry<T>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema_version !== 1 ||
      parsed.session_key !== sessionKey ||
      typeof parsed.content_sha256 !== "string" ||
      !parsed.payload ||
      typeof parsed.payload !== "object"
    ) {
      return { status: "corrupt", session_key: sessionKey, reason: "E_CONTROL_CACHE_CORRUPT: invalid receipt structure at " + file, entry: null };
    }
    const actualSha = sha256Hex(stableJson(parsed.payload));
    if (actualSha !== parsed.content_sha256) {
      return {
        status: "corrupt",
        session_key: sessionKey,
        reason: "E_CONTROL_CACHE_CORRUPT: payload digest mismatch at " + file,
        entry: null,
      };
    }
    return { status: "hit", session_key: sessionKey, reason: "verified control cache hit at " + file, entry: parsed };
  } catch (err) {
    return {
      status: "corrupt",
      session_key: sessionKey,
      reason: "E_CONTROL_CACHE_CORRUPT: unreadable JSON at " + file + ": " + String((err as Error)?.message ?? err),
      entry: null,
    };
  }
}

export const CONTROL_CACHE_MARKER_FILE = ".gskills-control-cache.json";
const CONTROL_CACHE_MARKER_FORMAT = "gskills-control-cache-v1";

function hasValidControlCacheMarker(dir: string): boolean {
  const markerPath = join(dir, CONTROL_CACHE_MARKER_FILE);
  const st = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { format?: unknown; schema_version?: unknown };
    return parsed?.format === CONTROL_CACHE_MARKER_FORMAT && parsed?.schema_version === 1;
  } catch {
    return false;
  }
}

const HEX64_RE = /^[0-9a-f]{64}$/;

function parseControlCacheReceiptShape(
  filePath: string,
  expectedSessionKey: string,
): ControlCacheEntry<Record<string, unknown>> | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ControlCacheEntry<Record<string, unknown>>>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema_version !== 1 ||
      parsed.session_key !== expectedSessionKey ||
      typeof parsed.grading_key !== "string" ||
      parsed.grading_key.length === 0 ||
      typeof parsed.created_at !== "string" ||
      parsed.created_at.length === 0 ||
      typeof parsed.content_sha256 !== "string" ||
      !HEX64_RE.test(parsed.content_sha256) ||
      !parsed.payload ||
      typeof parsed.payload !== "object"
    ) {
      return null;
    }
    return parsed as ControlCacheEntry<Record<string, unknown>>;
  } catch {
    return null;
  }
}

function isVerifiedControlCacheReceiptFile(filePath: string, expectedSessionKey: string): boolean {
  const parsed = parseControlCacheReceiptShape(filePath, expectedSessionKey);
  if (!parsed) return false;
  return sha256Hex(stableJson(parsed.payload)) === parsed.content_sha256;
}

function assertAdoptableUnmarkedCacheDir(dir: string): void {
  const rootStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!rootStat) return;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("E_CONTROL_CACHE_UNSAFE: refusing to initialize non-directory cache path " + dir);
  }
  const topEntries = readdirSync(dir, { withFileTypes: true });
  if (topEntries.length === 0) return;

  let verifiedReceipts = 0;
  for (const shard of topEntries) {
    const shardPath = join(dir, shard.name);
    if (shard.isSymbolicLink() || !shard.isDirectory() || !SHARD_DIR_RE.test(shard.name)) {
      throw new Error(
        "E_CONTROL_CACHE_UNSAFE: refusing to adopt unmarked non-empty directory " +
          dir +
          "; unexpected entry " +
          shardPath,
      );
    }
    for (const item of readdirSync(shardPath, { withFileTypes: true })) {
      const itemPath = join(shardPath, item.name);
      const isEntry = ENTRY_FILE_RE.test(item.name) && item.name.startsWith(shard.name);
      if (item.isSymbolicLink() || !item.isFile() || !isEntry) {
        throw new Error(
          "E_CONTROL_CACHE_UNSAFE: refusing to adopt unmarked non-empty directory " +
            dir +
            "; unexpected entry " +
            itemPath,
        );
      }
      const sessionKey = item.name.slice(0, 64);
      if (!isVerifiedControlCacheReceiptFile(itemPath, sessionKey)) {
        throw new Error(
          "E_CONTROL_CACHE_UNSAFE: refusing to adopt unmarked directory " +
            dir +
            "; file is not a verified gskills control-cache receipt: " +
            itemPath,
        );
      }
      verifiedReceipts++;
    }
  }
  if (verifiedReceipts === 0) {
    throw new Error(
      "E_CONTROL_CACHE_UNSAFE: refusing to adopt unmarked non-empty directory " +
        dir +
        "; contains no verified gskills control-cache receipts",
    );
  }
}

function ensureControlCacheMarker(dir: string): void {
  const markerPath = join(dir, CONTROL_CACHE_MARKER_FILE);
  const st = lstatSync(markerPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile() || !hasValidControlCacheMarker(dir)) {
      throw new Error("E_CONTROL_CACHE_UNSAFE: refusing to write into directory with invalid cache marker " + markerPath);
    }
    return;
  }
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    assertAdoptableUnmarkedCacheDir(dir);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  replaceFile(
    markerPath,
    JSON.stringify({ format: CONTROL_CACHE_MARKER_FORMAT, schema_version: 1 }, null, 2) + "\n",
  );
}

/** Atomically writes a verified control-cache entry; no-op when mode.write is false (including custody mode). */
export function writeControlCache<T = Record<string, unknown>>(
  cacheDir: string,
  input: { session_key: string; grading_key: string; payload: T; created_at?: string },
  mode: ControlCacheMode,
): { written: boolean; path: string | null; reason: string; entry: ControlCacheEntry<T> | null } {
  if (!mode.write) {
    return { written: false, path: null, reason: mode.reason, entry: null };
  }
  const entry: ControlCacheEntry<T> = {
    schema_version: 1,
    session_key: input.session_key,
    grading_key: input.grading_key,
    content_sha256: sha256Hex(stableJson(input.payload)),
    created_at: input.created_at ?? new Date().toISOString(),
    payload: input.payload,
  };
  const dir = resolve(cacheDir);
  const file = entryPath(dir, input.session_key);
  ensureControlCacheMarker(dir);
  mkdirSync(join(dir, input.session_key.slice(0, 2)), { recursive: true });
  replaceFile(file, JSON.stringify(entry, null, 2) + "\n");
  return { written: true, path: file, reason: "wrote verified control cache entry", entry };
}

const SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const ENTRY_FILE_RE = /^[0-9a-f]{64}\.json$/;
const TEMP_ENTRY_RE = /^\.([0-9a-f]{64})\.json\.[0-9a-f]{12}$/;

/**
 * Purges verified control-cache entries (<2-hex>/<64-hex>.json) and empty 2-hex shard dirs under cacheDir.
 * Requires a valid root format marker file (.gskills-control-cache.json) and refuses without deleting anything
 * if cacheDir is not a directory, lacks a valid marker, or contains any unrelated file or directory.
 */
export function purgeControlCache(cacheDir: string): { purged_files: number; cache_dir: string } {
  const dir = resolve(cacheDir);
  if (!existsSync(dir)) return { purged_files: 0, cache_dir: dir };
  const rootStat = lstatSync(dir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("E_CONTROL_CACHE_UNSAFE: refusing to purge non-directory cache path " + dir);
  }
  if (!hasValidControlCacheMarker(dir)) {
    throw new Error(
      "E_CONTROL_CACHE_UNSAFE: refusing to purge " +
        dir +
        "; missing or invalid control-cache marker " +
        CONTROL_CACHE_MARKER_FILE,
    );
  }
  const filesToDelete: string[] = [];
  const shardDirs: string[] = [];
  for (const shard of readdirSync(dir, { withFileTypes: true })) {
    if (shard.name === CONTROL_CACHE_MARKER_FILE) continue;
    const shardPath = join(dir, shard.name);
    if (shard.isSymbolicLink() || !shard.isDirectory() || !SHARD_DIR_RE.test(shard.name)) {
      throw new Error("E_CONTROL_CACHE_UNSAFE: refusing to purge " + dir + "; unexpected non-cache entry " + shardPath);
    }
    shardDirs.push(shardPath);
    for (const item of readdirSync(shardPath, { withFileTypes: true })) {
      const itemPath = join(shardPath, item.name);
      const isEntry = ENTRY_FILE_RE.test(item.name) && item.name.startsWith(shard.name);
      const tempMatch = TEMP_ENTRY_RE.exec(item.name);
      const isOrphanTemp = Boolean(tempMatch && tempMatch[1]!.startsWith(shard.name));
      if (item.isSymbolicLink() || !item.isFile() || (!isEntry && !isOrphanTemp)) {
        throw new Error("E_CONTROL_CACHE_UNSAFE: refusing to purge " + dir + "; unexpected non-cache entry " + itemPath);
      }
      if (isEntry) {
        const expectedSessionKey = item.name.slice(0, 64);
        if (!parseControlCacheReceiptShape(itemPath, expectedSessionKey)) {
          throw new Error(
            "E_CONTROL_CACHE_UNSAFE: refusing to purge " +
              dir +
              "; candidate file is not a gskills control-cache receipt: " +
              itemPath,
          );
        }
      }
      filesToDelete.push(itemPath);
    }
  }
  for (const file of filesToDelete) rmSync(file, { force: true });
  for (const shardPath of shardDirs) {
    if (readdirSync(shardPath).length === 0) rmdirSync(shardPath);
  }
  return { purged_files: filesToDelete.length, cache_dir: dir };
}

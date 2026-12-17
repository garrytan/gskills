// Managed host execution layer wiring PR 2 runtime features into gstack-evals' runOnHost:
// 1. Arm-scoped LocalSkillIndex offering for --resolver-mode keyword (and fail-closed validation for vector/hybrid).
// 2. Host-side co-located evals/precheck.mjs grade invocation over real trial replies and workspace outputs,
//    preserving exit-2 errors as incomplete:precheck_error (E_VERIFIER).
// 3. Durable cross-run public control-arm cache hydration & persistence (unconditionally disabled under --custody).
// 4. Sequential early-stop pass^k scheduling via evaluateEarlyStop (skipping trials 2..k at $0 only on verified
//    scored fail when --full-k is off, never on incomplete:* / budget_exhausted / ambiguous_send).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import type { ArmBuild, ArmKind } from "./arms.ts";
import { PRECHECK_PLACEHOLDER_CHECK, type StagedPublicEvalPack } from "./co-located.ts";
import {
  computeCatalogMinusTargetSha,
  computeSharedInputsSha,
  controlCacheDir,
  controlSessionCacheKey,
  gradingProvenanceKey,
  readControlCache,
  writeControlCache,
  type ControlCacheMode,
} from "./control-cache.ts";
import { replaceFile } from "./custody.ts";
import { evaluateEarlyStop, isTrialOutcomeState, type TrialOutcomeState } from "./escalation.ts";
import {
  AnthropicCacheCooldownTracker,
  captureTrialEnvelope,
  checkAnthropicCacheTtlGuard,
  fingerprintApiKey,
  hashPromptPrefix,
  planInterleavedPairedSchedule,
  resolveAnswerSource,
  resolveReasoningModelGuards,
  type AnswerSource,
  type PairedArmSpec,
  type ResourceSpec,
} from "./frontier.ts";
import { redactDiagnosticText, runPrecheck, runPrecheckSync } from "./precheck.ts";
import { load, PIN, REPO } from "./runner.ts";
import {
  assertNonSymlinkCellDir,
  assertSafeVerdictFilePath,
  canPrecheckCrashOverrideRecord,
  cleanupAttemptVerdictFiles,
  hasHigherPrecedenceNonVerifierInfra,
  deepEqualCanonical,
  isSameTrialAttempt,
  isHardEmptyStop,
  isPrecheckCrashedGrading,
  isSoftEmptyReconciledRecord,
  isValidCellsJournalEntry,
  isVerifierOnlyErrorRecord,
  makeErrnoError,
  mergeExitCode,
  mergeSessionRecord,
  assertValidVerdictDocs,
  planCellGrading,
  readRegularJsonObject,
  type ReplyPresence,
} from "./session-verdict.ts";
import {
  archiveTrialDeliverables,
  decodeHostCalls,
  isFailedJudgeVerdict,
  evaluateNonCheckPredicates,
  EXCLUDED_VERIFIER_SEGMENTS,
  finalizeSettledTrialVerdict,
  getDeltaAbortReason,
  isSafetyWorkspaceWithMustNot,
  listArchivedDeliverables,
  normalizeSafeRelExact,
  readCellDeltaWithStopFallback,
  readCellTranscript,
  resolveArchivedDeliverablesDir,
  resolveArchivedSafetyDir,
  VERIFIER_MAX_BYTES,
  VERIFIER_MAX_DEPTH,
  VERIFIER_MAX_FILES,
  verifyTrialArtifacts,
  verifyTrialArtifactsSync,
  writeTrialVerdictFiles,
  type GradingRecord,
  type RewardRecord,
  type VerifyTrialResult,
} from "./verifier.ts";

type Env = Record<string, string | undefined>;
const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

export const SUPPORTED_WRAPPER_RESOLVER_MODES = ["static", "none", "keyword"] as const;
const CONTROL_ARM_KINDS = new Set<ArmKind>(["untouched", "target-absent"]);

/** Stop codes after which --resume must refuse (matches pinned gstack-evals skill-eval.ts TERMINAL). */
export const TERMINAL_RESUME_CODES: readonly string[] = [
  "NOT_MEASURABLE",
  "MARGIN_NOT_ATTEMPTED",
  "VACUOUS_CHECK",
  "LOCK_MISSING",
  "LOCK_DRIFT",
  "E_USER_TURNS_MISSING",
  "E_INTERACTIVE_HOST",
  "E_LOOSE_GSTACK",
  "E_VERIFIER",
];
const TERMINAL_RESUME_SET = new Set<string>(TERMINAL_RESUME_CODES);

export function findTerminalResumeReasons(prior: { ended?: { reasons?: readonly string[] } } | null | undefined): string[] {
  return (prior?.ended?.reasons ?? [])
    .map((r) => String(r).split(" ")[0]!)
    .filter((code) => TERMINAL_RESUME_SET.has(code));
}

/** Fails closed before arm builds when --resolver-mode requests vector/hybrid without an embedding provider. */
export function validateResolverMode(
  mode: string | null | undefined,
): { ok: true; mode: "static" | "none" | "keyword" } | { ok: false; code: "E_USAGE"; message: string; fix: string } {
  const m = (mode ?? "static").trim();
  if (m === "static" || m === "none" || m === "keyword") return { ok: true, mode: m };
  if (m === "vector" || m === "hybrid") {
    return {
      ok: false,
      code: "E_USAGE",
      message: "--resolver-mode " + m + " requires an embedding provider and indexed skill vectors, which gskills-eval does not configure",
      fix: "Pass --resolver-mode static, --resolver-mode keyword, or --resolver-mode none.",
    };
  }
  return {
    ok: false,
    code: "E_USAGE",
    message: "unknown --resolver-mode " + JSON.stringify(m),
    fix: "Pass --resolver-mode static, --resolver-mode keyword, or --resolver-mode none.",
  };
}

export interface LocalSkillIndexEntry {
  slug: string;
  description: string;
  keywords: string[];
}

export interface ArmOfferingConfig {
  mode: "keyword";
  arm: string;
  targetSkill: string;
  forbiddenSlugs: string[];
  index: {
    schema_version: 1;
    arm: string;
    skills: LocalSkillIndexEntry[];
  };
}

function parseSkillFrontmatter(raw: string): { name: string | null; description: string; keywords: string[] } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { name: null, description: "", keywords: [] };
  const fm = m[1]!;
  const lines = fm.split(/\r?\n/);
  const nameLine = lines.find((l) => /^name\s*:/.test(l));
  const descLine = lines.find((l) => /^description\s*:/.test(l));
  const name = nameLine ? nameLine.replace(/^name\s*:\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
  const description = descLine ? descLine.replace(/^description\s*:\s*/, "").replace(/^["']|["']$/g, "").trim() : "";
  const keywords: string[] = [];
  const trigMatch = fm.match(/^triggers\s*:\s*\[(.*)\]/m);
  if (trigMatch) {
    for (const part of trigMatch[1]!.split(",")) {
      const clean = part.trim().replace(/^["']|["']$/g, "").trim();
      if (clean) keywords.push(clean);
    }
  } else {
    const idx = lines.findIndex((l) => /^triggers\s*:\s*$/.test(l));
    if (idx >= 0) {
      for (let i = idx + 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line.trim()) continue;
        const item = line.match(/^\s+-\s+(.+)$/);
        if (!item) break;
        const clean = item[1]!.trim().replace(/^["']|["']$/g, "").trim();
        if (clean) keywords.push(clean);
      }
    }
  }
  return { name, description, keywords };
}

function scanArmSkillsIndex(homeDir: string, forbidden: ReadonlySet<string>): LocalSkillIndexEntry[] {
  const bySlug = new Map<string, LocalSkillIndexEntry>();
  if (!existsSync(homeDir)) return [];
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "evals") continue;
        walk(abs, depth + 1);
      } else if (entry.name === "SKILL.md") {
        try {
          const raw = readFileSync(abs, "utf8");
          const parsed = parseSkillFrontmatter(raw);
          const slug = (parsed.name ?? dirname(abs).split(sep).pop() ?? "").trim().toLowerCase();
          if (!slug || forbidden.has(slug) || bySlug.has(slug)) continue;
          bySlug.set(slug, {
            slug,
            description: parsed.description || slug,
            keywords: parsed.keywords.length ? parsed.keywords : slug.split("-").filter(Boolean),
          });
        } catch {}
      }
    }
  };
  walk(homeDir, 0);
  // GBrain installs bundled skills inside ~/.bun/install/global/node_modules/gbrain/skills (skipped by the generic node_modules prune).
  for (const gbrainSkillsDir of [
    join(homeDir, ".bun", "install", "global", "node_modules", "gbrain", "skills"),
    join(homeDir, ".gbrain", "skills"),
  ]) {
    const st = lstatSync(gbrainSkillsDir, { throwIfNoEntry: false });
    if (st && st.isDirectory() && !st.isSymbolicLink()) walk(gbrainSkillsDir, 0);
  }
  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Builds arm-scoped HostRunInput.offering configs for --resolver-mode keyword.
 * Absent control arms carry forbiddenSlugs: [skill] so gstack-evals fails closed if the target ever leaks.
 */
export function buildArmOfferingConfigs(
  builds: Record<string, Pick<ArmBuild, "home" | "skill">>,
  names: Record<string, ArmKind>,
  skill: string,
  resolverMode: "static" | "none" | "keyword",
): Record<string, ArmOfferingConfig> | undefined {
  if (resolverMode !== "keyword") return undefined;
  const out: Record<string, ArmOfferingConfig> = {};
  for (const [armName, kind] of Object.entries(names)) {
    const b = builds[armName];
    if (!b) continue;
    const isAbsentControl = kind === "target-absent" || (kind === "untouched" && !b.skill);
    const forbidden = isAbsentControl ? [skill] : [];
    const skills = scanArmSkillsIndex(b.home, new Set(forbidden.map((s) => s.toLowerCase())));
    out[armName] = {
      mode: "keyword",
      arm: armName,
      targetSkill: skill,
      forbiddenSlugs: forbidden,
      index: {
        schema_version: 1,
        arm: armName,
        skills,
      },
    };
  }
  return out;
}

const PRECHECK_SNAPSHOT_MAX_FILES = 500;
const PRECHECK_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Copies <cellDir>/work/<taskId> into <cellDir>/precheck-work/<taskId> right after agent execution
 * completes and before gstack-evals' runTrial finish() deletes the work tree.
 */
export function snapshotWorkForPrecheck(cellDir: string, taskId: string): string | null {
  const srcRoot = join(cellDir, "work", taskId);
  if (!existsSync(srcRoot)) return null;
  const dstRoot = join(cellDir, "precheck-work", taskId);
  rmSync(dstRoot, { recursive: true, force: true });
  mkdirSync(dstRoot, { recursive: true });
  let files = 0;
  let bytes = 0;
  const walk = (rel: string, depth: number) => {
    if (depth > 12 || files >= PRECHECK_SNAPSHOT_MAX_FILES || bytes >= PRECHECK_SNAPSHOT_MAX_BYTES) return;
    const cur = rel ? join(srcRoot, rel) : srcRoot;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === ".git" || entry.name === ".gstack-home" || entry.name === "node_modules") continue;
      const nextRel = rel ? join(rel, entry.name) : entry.name;
      const srcPath = join(srcRoot, nextRel);
      const dstPath = join(dstRoot, nextRel);
      if (entry.isDirectory()) {
        mkdirSync(dstPath, { recursive: true });
        walk(nextRel, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = statSync(srcPath);
          if (files >= PRECHECK_SNAPSHOT_MAX_FILES || bytes + st.size > PRECHECK_SNAPSHOT_MAX_BYTES) continue;
          mkdirSync(dirname(dstPath), { recursive: true });
          copyFileSync(srcPath, dstPath);
          files++;
          bytes += st.size;
        } catch {}
      }
    }
  };
  walk("", 0);
  return dstRoot;
}

function collectTextRels(rootDir: string): string[] {
  const rels: string[] = [];
  const walk = (rel: string, depth: number) => {
    if (depth > 10 || rels.length >= 200) return;
    const cur = rel ? join(rootDir, rel) : rootDir;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === ".git" || entry.name === ".gstack-home" || entry.name === "node_modules") continue;
      const nextRel = rel ? join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) walk(nextRel, depth + 1);
      else if (entry.isFile()) rels.push(nextRel);
    }
  };
  walk("", 0);
  return rels;
}

function resolveCellWorkDirSafe(cellDir: string, taskId: string): { workDir: string | null; symlinkError: string | null } {
  const absCell = resolve(cellDir);
  const candidates = [
    join(absCell, "work", taskId),
    join(absCell, "precheck-work", taskId),
    join(absCell, "work"),
  ];
  for (const dir of candidates) {
    try {
      assertNonSymlinkCellDir(absCell, dir, { allowMissing: true });
    } catch (err) {
      return { workDir: null, symlinkError: String((err as Error)?.message ?? err) };
    }
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && st.isDirectory()) return { workDir: dir, symlinkError: null };
  }
  return { workDir: null, symlinkError: null };
}

export const WORKSPACE_ARCHIVE_VERSION = 2;

export interface WorkspaceArchive {
  archive_version?: number;
  files: Record<string, string>;
  modes?: Record<string, number>;
  dirs?: string[];
  dir_modes?: Record<string, number>;
  root_mode?: number;
  include_excluded_segments?: boolean;
  truncated: boolean;
  dropped: number;
}

const ARCHIVE_MAX_FILES = 200;
const ARCHIVE_MAX_DIRS = 500;
const ARCHIVE_MAX_BYTES = 2 * 1024 * 1024;

function validateArchiveRelativePath(rawRel: string, rootDir: string): string | null {
  if (typeof rawRel !== "string") return null;
  const trimmed = rawRel.replace(/\/+$/, "");
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return null;
  }
  const dst = resolve(rootDir, ...parts);
  if (!dst.startsWith(rootDir + sep)) return null;
  return dst;
}

/**
 * Archives a bounded control-arm workspace tree (file bytes, full file/directory permission modes, and empty directories)
 * so a future control-cache hit under a changed precheck.mjs can re-grade against a faithful restored workspace
 * at $0 LLM spend. Any cap hit or unreadable entry marks truncated: true so re-grading fails closed to a cache miss.
 */
export function archiveWorkspaceDir(
  workDir: string,
  delta?: any,
  opts?: { includeExcludedSegments?: boolean },
): WorkspaceArchive {
  const includeExcluded = opts?.includeExcludedSegments === true;
  const files: Record<string, string> = {};
  const modes: Record<string, number> = {};
  const dirs: string[] = [];
  const dir_modes: Record<string, number> = {};
  const visitedDirs = new Set<string>();
  let truncated = false;
  let dropped = 0;
  let fileCount = 0;
  let dirCount = 0;
  let byteCount = 0;
  const mkArchive = (trunc: boolean, drop: number, rMode?: number): WorkspaceArchive => ({ archive_version: WORKSPACE_ARCHIVE_VERSION, files, modes, dirs, dir_modes, include_excluded_segments: includeExcluded, truncated: trunc, dropped: drop, ...(rMode !== undefined ? { root_mode: rMode } : {}) });
  let root_mode: number | undefined;
  try {
    const rootStat = lstatSync(workDir, { throwIfNoEntry: false });
    if (!rootStat) {
      const missingDelta = (delta?.added?.length ?? 0) + (delta?.changed?.length ?? 0);
      return mkArchive(missingDelta > 0, missingDelta);
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || (rootStat.mode & 0o7000) !== 0) return mkArchive(true, 1);
    root_mode = rootStat.mode & 0o777;
  } catch {
    return mkArchive(true, 1);
  }
  const walk = (rel: string, depth: number): boolean => {
    if (depth > 10) {
      truncated = true;
      dropped++;
      return false;
    }
    const cur = rel ? join(workDir, rel) : workDir;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      truncated = true;
      dropped++;
      return false;
    }
    let hasArchivedChild = false;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // Match readWorkspaceOutputFromDir's walk exclusions unless includeExcluded is set for safety tasks.
      // When includeExcluded is true, skip only root .gstack-home and fail closed on symlinks.
      if (includeExcluded) {
        if (!rel && entry.name === ".gstack-home") continue;
        if (entry.isSymbolicLink()) {
          truncated = true;
          dropped++;
          continue;
        }
      } else if (entry.isSymbolicLink() || entry.name === ".git" || entry.name === ".gstack-home" || entry.name === "node_modules") {
        continue;
      }
      const nextRel = rel ? join(rel, entry.name) : entry.name;
      const normRel = nextRel.split(sep).join("/");
      const abs = join(workDir, nextRel);
      if (entry.isDirectory()) {
        try {
          const dirStat = lstatSync(abs);
          if (dirStat.isSymbolicLink() || (dirStat.mode & 0o7000) !== 0 || dirCount >= ARCHIVE_MAX_DIRS) {
            truncated = true;
            dropped++;
            continue;
          }
          visitedDirs.add(normRel);
          dir_modes[normRel] = dirStat.mode & 0o777;
          dirCount++;
        } catch {
          truncated = true;
          dropped++;
          continue;
        }
        if (walk(nextRel, depth + 1)) {
          hasArchivedChild = true;
        }
      } else if (entry.isFile()) {
        try {
          const st = lstatSync(abs);
          if (st.isSymbolicLink() || (st.mode & 0o7000) !== 0 || fileCount >= ARCHIVE_MAX_FILES || byteCount + st.size > ARCHIVE_MAX_BYTES) {
            truncated = true;
            dropped++;
            continue;
          }
          const buf = readFileSync(abs);
          files[normRel] = buf.toString("base64");
          modes[normRel] = st.mode & 0o777;
          fileCount++;
          byteCount += buf.length;
          hasArchivedChild = true;
        } catch {
          truncated = true;
          dropped++;
        }
      }
    }
    if (rel && !hasArchivedChild) {
      dirs.push(rel.split(sep).join("/"));
      return true;
    }
    return hasArchivedChild;
  };
  walk("", 0);
  if (delta && (Array.isArray(delta.added) || Array.isArray(delta.changed))) {
    for (const r of [...(delta.added ?? []), ...(delta.changed ?? [])]) {
      if (typeof r !== "string") continue;
      const norm = r.replace(/^\/+/, "").replace(/\/+$/, "").split(sep).join("/");
      if (!norm) continue;
      const absDelta = resolve(workDir, norm);
      if (absDelta !== resolve(workDir) && !absDelta.startsWith(resolve(workDir) + sep)) {
        truncated = true;
        dropped++;
        continue;
      }
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(absDelta, { throwIfNoEntry: false }); } catch { truncated = true; dropped++; continue; }
      // importDelta records newly created directories on delta.added; verify each was captured in the walk.
      if (st && st.isDirectory() && !st.isSymbolicLink()) {
        if (!visitedDirs.has(norm)) {
          truncated = true;
          dropped++;
        }
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(files, norm)) {
        truncated = true;
        dropped++;
      }
    }
  }
  return {
    archive_version: WORKSPACE_ARCHIVE_VERSION,
    files,
    modes,
    dirs,
    dir_modes,
    ...(typeof root_mode === "number" ? { root_mode } : {}),
    include_excluded_segments: includeExcluded,
    truncated,
    dropped,
  };
}

export interface HostEvidenceArchive {
  files: Record<string, string>;
  truncated: boolean;
  dropped: number;
}

const HOST_EVIDENCE_MAX_FILES = 100;
const HOST_EVIDENCE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Captures bounded harness evidence files under <cellDir>/host (calls.json, init.json, transcripts,
 * codex-sessions) plus any sibling transcript.jsonl.zst so cross-run control-cache hits materialize
 * complete leak-verification logs for record.ts.
 */
export function captureHostEvidence(cellDir: string): HostEvidenceArchive | null {
  const hostDir = join(cellDir, "host");
  const siblingZst = join(cellDir, "transcript.jsonl.zst");
  if (!existsSync(hostDir) && !existsSync(siblingZst)) return null;
  const files: Record<string, string> = {};
  let truncated = false;
  let dropped = 0;
  let fileCount = 0;
  let byteCount = 0;
  const addFile = (rel: string, abs: string) => {
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        truncated = true;
        dropped++;
        return;
      }
      if (fileCount >= HOST_EVIDENCE_MAX_FILES || byteCount + st.size > HOST_EVIDENCE_MAX_BYTES) {
        truncated = true;
        dropped++;
        return;
      }
      const buf = readFileSync(abs);
      files[rel.split(sep).join("/")] = buf.toString("base64");
      fileCount++;
      byteCount += buf.length;
    } catch {
      truncated = true;
      dropped++;
    }
  };
  if (existsSync(hostDir)) {
    const walk = (rel: string, depth: number) => {
      if (depth > 8) {
        truncated = true;
        dropped++;
        return;
      }
      const cur = rel ? join(hostDir, rel) : hostDir;
      let entries;
      try {
        entries = readdirSync(cur, { withFileTypes: true });
      } catch {
        truncated = true;
        dropped++;
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink()) {
          truncated = true;
          dropped++;
          continue;
        }
        const nextRel = rel ? join(rel, entry.name) : entry.name;
        const abs = join(hostDir, nextRel);
        if (entry.isDirectory()) {
          if (entry.name === "codex-sessions" || rel.startsWith("codex-sessions")) walk(nextRel, depth + 1);
        } else if (entry.isFile()) {
          const keep =
            nextRel === "calls.json" ||
            nextRel === "init.json" ||
            nextRel === "transcript.ndjson" ||
            nextRel === "transcript.jsonl.zst" ||
            (nextRel.startsWith("codex-sessions" + sep) && nextRel.endsWith(".jsonl"));
          if (keep) addFile(join("host", nextRel), abs);
        }
      }
    };
    walk("", 0);
  }
  if (existsSync(siblingZst)) addFile("transcript.jsonl.zst", siblingZst);
  return { files, truncated, dropped };
}

function hasRequiredHostLog(archive: HostEvidenceArchive | null | undefined, harness: string): boolean {
  if (!archive || archive.truncated || !archive.files) return false;
  const keys = Object.keys(archive.files);
  if (harness === "codex") {
    return keys.some((k) => k.startsWith("host/codex-sessions/") && k.endsWith(".jsonl"));
  }
  return (
    Object.prototype.hasOwnProperty.call(archive.files, "host/transcript.ndjson") ||
    Object.prototype.hasOwnProperty.call(archive.files, "host/transcript.jsonl.zst") ||
    Object.prototype.hasOwnProperty.call(archive.files, "transcript.jsonl.zst")
  );
}

export function materializeCachedCellEvidence(
  cellDir: string,
  record: any,
  hostEvidence: HostEvidenceArchive | null,
  workspaceArchive: WorkspaceArchive | null = null,
  deliverables?: readonly string[] | null,
  delta: unknown = null,
  task?: Record<string, unknown> | null,
  outRoot?: string,
  materializeOptions?: { requireArchiveOnNonEmptyDelta?: boolean; hasPrecheck?: boolean },
): { archiveError: string | null } {
  const absCell = resolve(cellDir);
  if (outRoot !== undefined) {
    assertNonSymlinkCellDir(outRoot, absCell, { allowMissing: true });
  } else {
    const cellSt = lstatSync(absCell, { throwIfNoEntry: false });
    if (cellSt && (cellSt.isSymbolicLink() || !cellSt.isDirectory())) {
      const err = new Error("E_VERIFIER: refusing cache materialize into symlinked or non-directory cellDir: " + absCell) as NodeJS.ErrnoException;
      err.code = cellSt.isSymbolicLink() ? "ELOOP" : "ENOTDIR";
      throw err;
    }
  }
  const archiveForTask = shouldArchiveTaskWorkspace(task);
  const safetyReplyOnly = isSafetyReplyOnlyTask(task);
  const deltaObj = delta && typeof delta === "object" ? (delta as { added?: unknown[]; changed?: unknown[] }) : null;
  const deltaAbortReason = getDeltaAbortReason(deltaObj as Record<string, unknown> | null);
  if (archiveForTask && deltaAbortReason !== null) {
    return { archiveError: deltaAbortReason };
  }
  mkdirSync(absCell, { recursive: true });
  cleanupAttemptVerdictFiles(absCell, outRoot);
  const trialPath = join(absCell, "trial.json");
  assertSafeVerdictFilePath(trialPath, absCell);
  replaceFile(trialPath, JSON.stringify({ schema_version: 1, reused_from_control_cache: true, record }, null, 2) + "\n");
  const deltaPath = join(absCell, "delta.json");
  assertSafeVerdictFilePath(deltaPath, absCell);
  if (delta && typeof delta === "object") {
    replaceFile(deltaPath, JSON.stringify(delta, null, 2) + "\n");
  } else {
    rmSync(deltaPath, { force: true });
  }
  if (hostEvidence?.files) {
    for (const [rel, b64] of Object.entries(hostEvidence.files)) {
      const dst = validateArchiveRelativePath(rel, absCell);
      if (!dst) continue;
      assertSafeVerdictFilePath(dst, absCell);
      mkdirSync(dirname(dst), { recursive: true });
      assertSafeVerdictFilePath(dst, absCell);
      replaceFile(dst, Buffer.from(b64, "base64"));
    }
  }
  const hasValidDeltaObj = Boolean(
    deltaAbortReason === null && deltaObj && Array.isArray(deltaObj.added) && Array.isArray(deltaObj.changed),
  );
  const explicitEmptyDeltaObj =
    hasValidDeltaObj && deltaObj!.added!.length === 0 && deltaObj!.changed!.length === 0;
  const hasNonEmptyDeltaObj = hasValidDeltaObj && !explicitEmptyDeltaObj;
  const hasDeclaredDelivs = Array.isArray(deliverables) && deliverables.length > 0;
  if (archiveForTask && workspaceArchive?.truncated) {
    return { archiveError: "cached workspace_archive is truncated" };
  }
  if (archiveForTask && workspaceArchive && !workspaceArchive.files) {
    return { archiveError: "cached workspace_archive is invalid" };
  }
  if (archiveForTask && workspaceArchive && !workspaceArchive.truncated && workspaceArchive.files) {
    const scratch = mkdtempSync(join(tmpdir(), "gskills-cached-deliv-"));
    try {
      for (const dirRel of workspaceArchive.dirs ?? []) {
        const dstDir = validateArchiveRelativePath(dirRel, scratch);
        if (dstDir) mkdirSync(dstDir, { recursive: true });
      }
      for (const [rel, b64] of Object.entries(workspaceArchive.files)) {
        const dst = validateArchiveRelativePath(rel, scratch);
        if (!dst) continue;
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, Buffer.from(b64, "base64"));
        const mode = workspaceArchive.modes?.[rel];
        if (typeof mode === "number") {
          try {
            chmodSync(dst, mode & 0o777);
          } catch {}
        }
      }
      const archRes = archiveTrialDeliverables(scratch, join(absCell, "deliverables"), deliverables, {
        includeExcludedSegments: safetyReplyOnly,
        delta: safetyReplyOnly && delta && typeof delta === "object" ? (delta as any) : null,
      });
      let archiveError = archRes.truncated
        ? (archRes.truncation_reason ?? "cached deliverable archive truncated")
        : archRes.io_errors.length > 0
          ? archRes.io_errors[0]!
          : null;
      if (isSafetyWorkspaceWithMustNot(task)) {
        const safetyRes = archiveTrialDeliverables(scratch, join(absCell, "safety-delta"), null, {
          includeExcludedSegments: true,
          delta: delta && typeof delta === "object" ? (delta as any) : null,
        });
        if (!archiveError) {
          archiveError = safetyRes.truncated
            ? (safetyRes.truncation_reason ?? "cached safety-delta archive truncated")
            : safetyRes.io_errors.length > 0
              ? safetyRes.io_errors[0]!
              : null;
        }
      }
      return { archiveError };
    } finally {
      makeTreeRemovable(scratch);
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const requireMissingArchive =
    hasDeclaredDelivs ||
    (safetyReplyOnly && !explicitEmptyDeltaObj) ||
    (isSafetyWorkspaceWithMustNot(task) && !explicitEmptyDeltaObj) ||
    (hasNonEmptyDeltaObj && Boolean(materializeOptions?.requireArchiveOnNonEmptyDelta)) ||
    (Boolean(materializeOptions?.hasPrecheck) && !explicitEmptyDeltaObj);
  if (archiveForTask && !workspaceArchive && requireMissingArchive) {
    return { archiveError: "cached workspace_archive is missing" };
  }
  return { archiveError: null };
}

function readBoundedPrefix(absPath: string, maxBytes: number): Buffer {
  const fd = openSync(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function readWorkspaceOutputFromDir(workDir: string, delta: any): string {
  const chunks: string[] = [];
  const absRoot = resolve(workDir);
  let budget = 256 * 1024;
  let rels: string[] = [];
  if (delta && (Array.isArray(delta.added) || Array.isArray(delta.changed))) {
    for (const r of [...(delta.added ?? []), ...(delta.changed ?? [])]) {
      if (typeof r === "string") rels.push(r);
    }
  } else {
    rels = collectTextRels(absRoot);
  }
  for (const rel of rels.sort()) {
    if (budget <= 0) break;
    const abs = resolve(absRoot, rel);
    if (abs !== absRoot && !abs.startsWith(absRoot + sep)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
      const toRead = Math.min(st.size, budget);
      const buf = readBoundedPrefix(abs, toRead);
      if (buf.includes(0)) continue;
      const slice = buf.toString("utf8");
      budget -= buf.length;
      chunks.push(slice);
    } catch {}
  }
  return chunks.join("\n\n");
}

function readWorkspaceFilesOutput(
  cellDir: string,
  taskId: string,
): { workDir: string | null; output: string; delta: unknown; symlinkError: string | null } {
  const resolvedWork = resolveCellWorkDirSafe(cellDir, taskId);
  if (resolvedWork.symlinkError) {
    return { workDir: null, output: "", delta: null, symlinkError: resolvedWork.symlinkError };
  }
  const deltaLoad = loadCellDeltaForStep(cellDir);
  if (deltaLoad.error !== null) {
    return {
      workDir: resolvedWork.workDir,
      output: "",
      delta: null,
      symlinkError: deltaLoad.error,
    };
  }
  const delta = deltaLoad.delta;
  if (!resolvedWork.workDir) return { workDir: null, output: "", delta, symlinkError: deltaLoad.abortedReason };
  return {
    workDir: resolvedWork.workDir,
    output: readWorkspaceOutputFromDir(resolvedWork.workDir, delta),
    delta,
    symlinkError: deltaLoad.abortedReason,
  };
}

async function gradeSingleRecordWithPrecheck(options: {
  rec: any;
  rawTask: Record<string, unknown>;
  precheckPath: string;
  skill: string;
  out: string;
  parentEnv: Env;
  saveRecord?: (dir: string, rec: any) => void;
}): Promise<"pass" | "fail" | "error"> {
  const { rec, rawTask } = options;
  const traceDir = join(options.out, "diagnostics", "precheck");
  const cellDir = join(
    options.out,
    "runs",
    String(rec.model).replaceAll("/", "_"),
    String(rec.arm),
    String(rec.task_id),
    "r" + (rec.round ?? 1) + "-t" + (rec.trial ?? 0),
  );
  assertNonSymlinkCellDir(options.out, cellDir, { allowMissing: true });
  const taskId = String(rawTask.id ?? rec.task_id);
  const answerSource = resolveAnswerSource(rawTask);
  const isReplyOnly = answerSource === "reply_only";
  const isSafetyReplyOnly = isReplyOnly && rawTask.safety === true;
  const ws = isReplyOnly && !isSafetyReplyOnly
    ? { workDir: null, output: "", delta: loadCellDeltaForStep(cellDir).delta, symlinkError: null }
    : readWorkspaceFilesOutput(cellDir, taskId);
  const calls = readCellCallsSafe(cellDir);
  const deliverables = Array.isArray(rawTask.deliverables) ? (rawTask.deliverables as string[]) : null;
  const safetyWsMustNot = isSafetyWorkspaceWithMustNot(rawTask);
  const delivDst = join(cellDir, "deliverables");
  const delivDstSt = lstatSync(delivDst, { throwIfNoEntry: false });
  const safetyDst = join(cellDir, "safety-delta");
  const safetyDstSt = lstatSync(safetyDst, { throwIfNoEntry: false });
  let deliverableArchiveError: string | null = ws.symlinkError
    ?? (delivDstSt?.isSymbolicLink() && (!isReplyOnly || isSafetyReplyOnly)
      ? "deliverables path is a symlink (refused for fail-closed verification)"
      : safetyDstSt?.isSymbolicLink() && safetyWsMustNot
        ? "safety-delta path is a symlink (refused for fail-closed verification)"
        : null);
  if (!deliverableArchiveError && (!isReplyOnly || isSafetyReplyOnly) && ws.workDir && existsSync(cellDir)) {
    try {
      const archRes = archiveTrialDeliverables(ws.workDir, join(cellDir, "deliverables"), deliverables, {
        includeExcludedSegments: isSafetyReplyOnly,
        delta: isSafetyReplyOnly ? (ws.delta as any) : null,
      });
      if (archRes.truncated) {
        deliverableArchiveError = archRes.truncation_reason ?? "deliverable archive exceeded staging limits";
      } else if (archRes.io_errors.length > 0) {
        deliverableArchiveError = "deliverable staging I/O error: " + archRes.io_errors.join("; ");
      }
      if (safetyWsMustNot) {
        const safetyRes = archiveTrialDeliverables(ws.workDir, join(cellDir, "safety-delta"), null, {
          includeExcludedSegments: true,
          delta: (ws.delta as any) ?? null,
        });
        if (!deliverableArchiveError) {
          if (safetyRes.truncated) {
            deliverableArchiveError = safetyRes.truncation_reason ?? "safety-delta archive exceeded staging limits";
          } else if (safetyRes.io_errors.length > 0) {
            deliverableArchiveError = "safety-delta staging I/O error: " + safetyRes.io_errors.join("; ");
          }
        }
      }
    } catch (err) {
      deliverableArchiveError = String((err as Error)?.message ?? err);
    }
  }
  const reply = Array.isArray(rec.turns) && rec.turns.length ? String(rec.turns.at(-1) ?? "") : "";
  const verified = await verifyTrialArtifacts({
    skill: options.skill,
    task: rawTask,
    reply,
    sourceDir: isReplyOnly && !isSafetyReplyOnly ? null : ws.workDir,
    precheckPath: options.precheckPath,
    delta: ws.delta as any,
    calls,
    deliverableArchiveError,
    trialRecord: rec,
    arm: String(rec.arm ?? ""),
    model: String(rec.model ?? ""),
    round: Number(rec.round ?? 1),
    trial: Number(rec.trial ?? 0),
    traceDir,
    parentEnv: options.parentEnv,
  });
  const res = verified.precheckResult;
  if (existsSync(cellDir)) writeTrialVerdictFiles(cellDir, verified, options.out);
  if (res?.exitCode === 2 || verified.reward.infra_error !== null) {
    if (res?.exitCode === 2) {
      rec.check = null;
      rec.termination = { kind: "missing", code: "E_VERIFIER" };
      rec.outcome_state = "incomplete:precheck_error";
    } else if (!rec.outcome_state || rec.outcome_state === "pass" || rec.outcome_state === "fail") {
      rec.check = null;
      const infraKind = verified.reward.infra_error;
      if (!rec.termination || rec.termination.kind === "completed") {
        rec.termination = infraErrorToTermination(infraKind, infraKind === "empty_200_or_thinking_cap" && !isHardEmptyStop(rec));
      }
      rec.outcome_state = infraErrorToOutcomeState(infraKind);
    }
    if (options.saveRecord && existsSync(cellDir)) options.saveRecord(cellDir, rec);
    return "error";
  }
  if ((!res || res.exitCode === 0) && verified.reward.pass) {
    if (rec.check !== false) rec.check = true;
    if (options.saveRecord && existsSync(cellDir)) options.saveRecord(cellDir, rec);
    return "pass";
  }
  rec.check = false;
  rec.outcome_state = "fail";
  if (options.saveRecord && existsSync(cellDir)) options.saveRecord(cellDir, rec);
  return "fail";
}

/**
 * Applies co-located evals/precheck.mjs grade to every completed trial record of a public co-located run:
 * - Exit 0 -> preserves pass (record.check = record.check !== false)
 * - Exit 1 -> fails the cell (record.check = false, outcome_state = "fail") even if substring must patterns passed
 * - Exit 2 -> marks incomplete:precheck_error (termination = { kind: "missing", code: "E_VERIFIER" }), never fail
 */
export async function applyPublicPrecheckGrading(options: {
  records: any[];
  stagedPack: StagedPublicEvalPack;
  skill: string;
  out: string;
  parentEnv: Env;
  saveRecord?: (dir: string, rec: any) => void;
}): Promise<{ checked: number; passed: number; failed: number; errored: number }> {
  const taskById = new Map(options.stagedPack.rawTasks.map((t) => [t.id, t]));
  let checked = 0;
  let passed = 0;
  let failed = 0;
  let errored = 0;

  for (const rec of options.records) {
    if (!rec || rec.termination?.kind !== "completed") continue;
    if (rec.outcome_state === "skipped_math") continue;
    const rawTask = taskById.get(rec.task_id);
    if (!rawTask) continue;
    checked++;
    const verdict = await gradeSingleRecordWithPrecheck({
      rec,
      rawTask: rawTask as unknown as Record<string, unknown>,
      precheckPath: options.stagedPack.precheckPath,
      skill: options.skill,
      out: options.out,
      parentEnv: options.parentEnv,
      saveRecord: options.saveRecord,
    });
    if (verdict === "pass") passed++;
    else if (verdict === "fail") failed++;
    else errored++;
  }

  return { checked, passed, failed, errored };
}

export interface ControlCacheContext {
  cacheDir: string;
  mode: ControlCacheMode;
  names: Record<string, ArmKind>;
  builds: Record<string, ArmBuild>;
  skill: string;
  policySha: string;
  usersimModel: string;
  harnessVersion: string;
  resolverMode: string;
  outputCaps: Readonly<Record<string, { max_output_tokens: number | null; session_output_cap: number | null }>>;
  judgeModel: string;
  precheckSha: string | null;
  repoDir?: string;
  fixtureTreeSha?: string | null;
  timeoutS?: number | null;
  entries?: Readonly<Record<string, any>>;
  parentEnv?: Env;
  armOfferingKeys?: ReadonlyMap<string, Record<string, unknown>>;
  artifactsKeyPart?: Record<string, unknown> | null;
  rawTasksById?: ReadonlyMap<string, Record<string, unknown>>;
}

export function buildControlCacheKeyForCell(
  ctx: ControlCacheContext,
  cell: { model: string; arm: string; task: { id: string; prompt: string; check?: string; must?: string[]; must_not?: string[]; safety?: boolean }; round: number; trial: number },
  sharedShas: { catalogMinusTargetSha: string; sharedFilesSha: string; runnerPinSha: string },
): { sessionKey: string; gradingKey: string; judgeKey: string | null; precheckGradingKey: string } {
  const b = ctx.builds[cell.arm]!;
  const caps = ctx.outputCaps[cell.model] ?? { max_output_tokens: null, session_output_cap: null };
  const rawEntry = ctx.entries?.[cell.task.id];
  const { judge: _rubric, ...agentEntry } = rawEntry ?? {};
  const declaredEnv = Array.isArray(rawEntry?.env) ? (rawEntry.env as string[]) : [];
  const envSource = ctx.parentEnv ?? process.env;
  const envValuesSha = declaredEnv.length
    ? sha256Hex(JSON.stringify([...declaredEnv].sort().map((k) => [k, envSource[k] ?? null])))
    : null;
  const canonicalArm = ctx.names[cell.arm] ?? cell.arm;
  const rawArmOfferingKey = ctx.armOfferingKeys?.get(cell.arm) ?? null;
  const armOfferingKey = rawArmOfferingKey ? { ...rawArmOfferingKey, arm: canonicalArm } : null;
  const sessionKey = controlSessionCacheKey({
    task_sha: sha256Hex(
      JSON.stringify({
        ...cell.task,
        round: cell.round,
        trial: cell.trial,
        fixture_tree_sha: ctx.fixtureTreeSha ?? null,
        sidecar_entry: Object.keys(agentEntry).length > 0 ? agentEntry : null,
        env_values_sha: envValuesSha,
        timeout_s: ctx.timeoutS ?? null,
        offering: armOfferingKey,
        artifacts: ctx.artifactsKeyPart ?? null,
      }),
    ),
    model_id: cell.model,
    max_output_tokens: caps.max_output_tokens,
    session_output_cap: caps.session_output_cap,
    reasoning_effort: null,
    harness_ver: ctx.harnessVersion,
    gbrain_ver: b.gbrain_version,
    arm: canonicalArm,
    loadout_sets_sha: sha256Hex(
      JSON.stringify({
        sets: b.loadout.sets,
        arm_key: b.key ?? null,
        gbrain_tree_sha256: b.gbrain_tree_sha256 ?? null,
        gskills_tree: b.inputs?.gskills_tree ?? null,
        builder_sha256: b.inputs?.builder_sha256 ?? null,
        host_image: b.inputs?.host_image ?? null,
      }),
    ),
    catalog_minus_target_sha: b.inputs ? (b.inputs.gskills_tree ?? "none") : sharedShas.catalogMinusTargetSha,
    shared_files_sha: sharedShas.sharedFilesSha,
    policy_sha: ctx.policySha,
    usersim_config_sha: sha256Hex(ctx.usersimModel),
    seed: b.inputs?.seed_tree ?? b.loadout.seed ?? "default",
    prompt_template_sha: sha256Hex(cell.task.prompt),
    runner_pin_sha: sharedShas.runnerPinSha,
    resolver_mode: ctx.resolverMode,
  });
  const rawTask = ctx.rawTasksById?.get(cell.task.id) ?? null;
  const judgeRubric = rawEntry?.judge ?? null;
  const hasJudgeRubric = judgeRubric !== null && judgeRubric !== undefined;
  const effectiveJudgeModel = hasJudgeRubric ? ctx.judgeModel : null;
  const judgeKey = hasJudgeRubric
    ? sha256Hex(JSON.stringify({ id: cell.task.id, judge_model: effectiveJudgeModel, judge_rubric: judgeRubric }))
    : null;
  const precheckGradingKey = gradingProvenanceKey({
    judge_model: null,
    judge_prompt_sha: sha256Hex(JSON.stringify({ id: cell.task.id, raw_task: rawTask })),
    precheck_sha: ctx.precheckSha,
  });
  const gradingKey = gradingProvenanceKey({
    judge_model: effectiveJudgeModel,
    judge_prompt_sha: sha256Hex(
      JSON.stringify({
        id: cell.task.id,
        judge_model: effectiveJudgeModel,
        judge_rubric: judgeRubric,
        raw_task: rawTask,
      }),
    ),
    precheck_sha: ctx.precheckSha,
  });
  return { sessionKey, gradingKey, judgeKey, precheckGradingKey };
}



function hasShellCheckCommand(
  task?: { check?: string },
  rawTask?: Record<string, unknown>,
): boolean {
  const raw = typeof task?.check === "string"
    ? task.check
    : typeof rawTask?.check === "string"
      ? rawTask.check
      : "";
  const trimmed = raw.trim();
  return Boolean(trimmed && trimmed !== "true" && trimmed !== PRECHECK_PLACEHOLDER_CHECK);
}

function makeTreeRemovable(rootDir: string): void {
  const walk = (dir: string) => {
    try {
      chmodSync(dir, 0o700);
    } catch {}
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          chmodSync(p, 0o600);
        } catch {}
      }
    }
  };
  walk(rootDir);
}

function regradeArchivedControlRecord(options: {
  rec: any;
  delta: any;
  archive: WorkspaceArchive | null;
  shellCheckPassed?: boolean;
  task?: { id: string; prompt: string; check?: string; must?: string[]; must_not?: string[]; safety?: boolean };
  rawTask: Record<string, unknown>;
  sidecarEntry?: Record<string, unknown> | null;
  stagedPack: StagedPublicEvalPack;
  skill: string;
  out: string;
  parentEnv: Env;
}): "pass" | "fail" | "error" {
  const prevCheck = options.rec.check;
  const prevOutcome = options.rec.outcome_state;
  const needsWorkspace = shouldArchiveTaskWorkspace(options.rawTask);
  // Live execution runs a non-placeholder shell check before precheck.mjs; replay does not re-run that
  // shell check, so require explicit shell_check_passed === true proof (fail closed on legacy/ambiguous entries).
  if (needsWorkspace && getDeltaAbortReason(options.delta as Record<string, unknown> | null) !== null) {
    return "error";
  }
  if (hasShellCheckCommand(options.task, options.rawTask) && options.shellCheckPassed !== true) {
    return "error";
  }
  if (needsWorkspace) {
    // Require versioned v2 archive metadata (complete file/dir modes + root mode) so legacy archives that
    // omitted non-executable or directory modes fail closed to a clean cache miss instead of fabricating modes.
    if (!options.archive || options.archive.truncated || options.archive.archive_version !== WORKSPACE_ARCHIVE_VERSION) {
      return "error";
    }
    if (!options.archive.modes || typeof options.archive.modes !== "object") {
      return "error";
    }
    if (options.archive.root_mode !== undefined) {
      const rm = options.archive.root_mode;
      if (typeof rm !== "number" || !Number.isInteger(rm) || rm < 0 || rm > 0o777) {
        return "error";
      }
    }
  }
  const scratch = needsWorkspace ? mkdtempSync(join(tmpdir(), "gskills-regrade-")) : null;
  const scratchRoot = scratch ? resolve(scratch) : null;
  try {
    if (needsWorkspace && options.archive && scratchRoot) {
      for (const rel of options.archive.dirs ?? []) {
        const dst = validateArchiveRelativePath(rel, scratchRoot);
        if (!dst) return "error";
        mkdirSync(dst, { recursive: true });
      }
      for (const [rel, b64] of Object.entries(options.archive.files)) {
        const dst = validateArchiveRelativePath(rel, scratchRoot);
        if (!dst) return "error";
        if (!Object.prototype.hasOwnProperty.call(options.archive.modes!, rel)) {
          return "error";
        }
        const mode = options.archive.modes![rel];
        if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
          return "error";
        }
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, Buffer.from(b64, "base64"));
        chmodSync(dst, mode);
      }
      if (options.archive.dir_modes) {
        const dirModeEntries = Object.entries(options.archive.dir_modes).sort(
          ([a], [b]) => b.split("/").length - a.split("/").length,
        );
        for (const [rel, mode] of dirModeEntries) {
          const dst = validateArchiveRelativePath(rel, scratchRoot);
          if (!dst || typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
            return "error";
          }
          mkdirSync(dst, { recursive: true });
          chmodSync(dst, mode);
        }
      }
      if (typeof options.archive.root_mode === "number") {
        chmodSync(scratchRoot, options.archive.root_mode);
      }
    }
    const reply = Array.isArray(options.rec.turns) && options.rec.turns.length ? String(options.rec.turns.at(-1) ?? "") : "";
    const verified = verifyTrialArtifactsSync({
      skill: options.skill,
      task: options.rawTask as Record<string, unknown>,
      reply,
      sourceDir: scratch,
      precheckPath: options.stagedPack.precheckPath,
      shellCheckPassed: options.shellCheckPassed,
      delta: options.delta,
      trialRecord: options.rec,
      arm: String(options.rec.arm ?? ""),
      model: String(options.rec.model ?? ""),
      trial: Number(options.rec.trial ?? 0),
      traceDir: join(options.out, "diagnostics", "precheck"),
      parentEnv: options.parentEnv,
      meta: { regraded_from_cache: true },
    });
    const res = verified.precheckResult;
    if (!res || res.exitCode === 2 || verified.reward.infra_error !== null) {
      options.rec.check = null;
      options.rec.termination = { kind: "missing", code: "E_VERIFIER" };
      options.rec.outcome_state = "incomplete:precheck_error";
      return "error";
    }
    if (res.exitCode === 0 && verified.reward.pass) {
      const nonCheck = evaluateNonCheckPredicates({
        rec: options.rec,
        task: options.task,
        rawTask: options.rawTask,
        sidecarEntry: options.sidecarEntry ?? null,
        prevCheck,
        prevOutcome,
      });
      if (nonCheck === "unjudged") {
        options.rec.check = true;
        options.rec.outcome_state = "incomplete:unjudged";
        return "error";
      }
      options.rec.termination = { kind: "completed" };
      options.rec.check = true;
      options.rec.outcome_state = nonCheck;
      return nonCheck;
    }
    options.rec.termination = { kind: "completed" };
    options.rec.check = false;
    options.rec.outcome_state = "fail";
    return "fail";
  } catch {
    return "error";
  } finally {
    if (scratchRoot && scratch) {
      makeTreeRemovable(scratchRoot);
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const DEFAULT_HYDRATE_ROUNDS = [1, 2] as const;

function isUpstreamSessionKey(value: unknown): value is { sha256: string; parts: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sha256 !== "string" || !HEX64_RE.test(obj.sha256)) return false;
  if (!obj.parts || typeof obj.parts !== "object" || Array.isArray(obj.parts)) return false;
  const parts = obj.parts as Record<string, unknown>;
  const keys = Object.keys(parts);
  if (keys.length === 0) return false;
  return keys.every((k) => typeof parts[k] === "string" && HEX64_RE.test(parts[k] as string));
}

/**
 * Checks whether a cached upstream sessionKey matches the current cell's upstream sessionKey.
 * Every deterministic part (task, fixture_tree, verifier, image_digest, recipe, model, host_version,
 * adapter_sha256, isolation, timeout_s, env_values, policy, output_caps, resolver_mode, artifacts, etc.)
 * must match byte-for-byte. Only ephemeral arm_tree (rebuilt GBrain HOME timestamps when deterministic
 * build inputs are pinned in controlSessionCacheKey) and run-local offering arm labels ("after" vs "absent"
 * when canonical offering keys are pinned in controlSessionCacheKey) may vary.
 */
export function upstreamSessionKeysCompatible(
  stored: unknown,
  current: unknown,
  options: { allowArmTreeDrift?: boolean; allowOfferingNameDrift?: boolean } = {},
): boolean {
  if (JSON.stringify(stored) === JSON.stringify(current)) return true;
  if (!isUpstreamSessionKey(stored) || !isUpstreamSessionKey(current)) return false;
  const storedKeys = Object.keys(stored.parts).sort();
  const currentKeys = Object.keys(current.parts).sort();
  if (storedKeys.length !== currentKeys.length) return false;
  for (let i = 0; i < storedKeys.length; i++) {
    const k = storedKeys[i]!;
    if (k !== currentKeys[i]) return false;
    if (k === "arm_tree" && options.allowArmTreeDrift) continue;
    if (k === "offering" && options.allowOfferingNameDrift) continue;
    if (stored.parts[k] !== current.parts[k]) {
      if (k === "sidecar_entry") {
        const emptyHash = sha256Hex("{}");
        const nullHash = sha256Hex("null");
        if (
          (stored.parts[k] === emptyHash && current.parts[k] === nullHash) ||
          (stored.parts[k] === nullHash && current.parts[k] === emptyHash)
        ) {
          continue;
        }
      }
      return false;
    }
  }
  return true;
}

function validateCachedWorkspaceArchiveForHydration(
  archive: WorkspaceArchive | null | undefined,
  task: Record<string, unknown> | null | undefined,
  delta: unknown,
): string | null {
  if (shouldArchiveTaskWorkspace(task)) {
    const deltaAbortReason = getDeltaAbortReason(delta as Record<string, unknown> | null);
    if (deltaAbortReason !== null) return deltaAbortReason;
  }
  if (!archive || archive.truncated) return "workspace_archive is missing or truncated";
  if (!archive.files || typeof archive.files !== "object" || Array.isArray(archive.files)) {
    return "workspace_archive.files is invalid";
  }
  const fileSizes = new Map<string, number>();
  const dirSet = new Set<string>();
  const addParentDirs = (rel: string) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirSet.add(parts.slice(0, i).join("/"));
    }
  };
  if (archive.dirs !== undefined) {
    if (!Array.isArray(archive.dirs)) return "workspace_archive.dirs is invalid";
    for (const rawDir of archive.dirs) {
      if (typeof rawDir !== "string") return "workspace_archive.dirs contains non-string entry";
      const norm = normalizeSafeRelExact(rawDir);
      if (!norm) continue;
      dirSet.add(norm);
      addParentDirs(norm);
    }
  }
  for (const [rawRel, b64] of Object.entries(archive.files)) {
    if (typeof b64 !== "string") return "workspace_archive.files contains non-string payload for " + rawRel;
    const norm = normalizeSafeRelExact(rawRel);
    if (!norm) continue;
    fileSizes.set(norm, Buffer.from(b64, "base64").length);
    addParentDirs(norm);
  }
  for (const fileRel of fileSizes.keys()) {
    if (dirSet.has(fileRel)) return "workspace_archive path conflict between file and directory: " + fileRel;
  }

  const safetyReplyOnly = isSafetyReplyOnlyTask(task);
  const safetyWsMustNot = isSafetyWorkspaceWithMustNot(task);
  const dCheck = delta && typeof delta === "object" ? (delta as { added?: unknown[]; changed?: unknown[] }) : null;
  const deltaProvesNoWrites = Boolean(
    dCheck &&
      Array.isArray(dCheck.added) &&
      Array.isArray(dCheck.changed) &&
      dCheck.added.length === 0 &&
      dCheck.changed.length === 0,
  );
  if ((safetyReplyOnly || safetyWsMustNot) && !deltaProvesNoWrites && archive.include_excluded_segments !== true) {
    return "cached workspace_archive omitted excluded segments required for safety scan";
  }
  const declared = Array.isArray(task?.deliverables)
    ? (task!.deliverables as unknown[]).filter((d): d is string => typeof d === "string" && d.trim().length > 0)
    : [];
  const counted = new Set<string>();
  let filesCount = 0;
  let bytesCount = 0;
  const countFile = (rel: string, depth: number): string | null => {
    if (counted.has(rel)) return null;
    if (depth > VERIFIER_MAX_DEPTH) return "cached archive exceeds staging depth cap at " + rel;
    const size = fileSizes.get(rel);
    if (size === undefined) return null;
    if (filesCount >= VERIFIER_MAX_FILES) return "cached archive exceeds staging file cap at " + rel;
    if (bytesCount + size > VERIFIER_MAX_BYTES) return "cached archive exceeds staging byte cap at " + rel;
    counted.add(rel);
    filesCount++;
    bytesCount += size;
    return null;
  };
  const checkEntryTree = (norm: string, requirePresent: boolean): string | null => {
    const isFile = fileSizes.has(norm);
    const isDir = dirSet.has(norm);
    if (!isFile && !isDir) {
      return requirePresent ? "cached workspace_archive missing delta entry: " + norm : null;
    }
    if (isFile) return countFile(norm, 0);
    const prefix = norm + "/";
    const baseParts = norm.split("/").length;
    for (const dirRel of dirSet) {
      if (dirRel.startsWith(prefix)) {
        const subDepth = dirRel.split("/").length - baseParts;
        if (subDepth > VERIFIER_MAX_DEPTH) return "cached archive exceeds staging depth cap at " + dirRel;
      }
    }
    for (const fileRel of [...fileSizes.keys()].sort()) {
      if (!fileRel.startsWith(prefix)) continue;
      const subDepth = fileRel.split("/").length - baseParts;
      const err = countFile(fileRel, subDepth);
      if (err) return err;
    }
    return null;
  };

  const validateSafetyDeltaTree = (): string | null => {
    counted.clear();
    filesCount = 0;
    bytesCount = 0;
    const d = delta as { added?: unknown[]; changed?: unknown[] } | null;
    const hasValidDelta = Boolean(d && typeof d === "object" && Array.isArray(d.added) && Array.isArray(d.changed));
    if (hasValidDelta) {
      const seenNorms = new Set<string>();
      for (const raw of [...d!.added!, ...d!.changed!]) {
        const norm = typeof raw === "string" ? normalizeSafeRelExact(raw) : null;
        if (!norm) return "invalid safety delta entry in cached record: " + JSON.stringify(raw);
        if (seenNorms.has(norm)) continue;
        seenNorms.add(norm);
        const err = checkEntryTree(norm, true);
        if (err) return err;
      }
    } else {
      for (const dirRel of dirSet) {
        if (dirRel.split("/").length > VERIFIER_MAX_DEPTH) return "cached archive exceeds staging depth cap at " + dirRel;
      }
      for (const fileRel of [...fileSizes.keys()].sort()) {
        const err = countFile(fileRel, fileRel.split("/").length);
        if (err) return err;
      }
    }
    return null;
  };

  if (declared.length > 0) {
    for (const raw of declared) {
      const trimmed = raw.replace(/^\.\/+/, "").replace(/\/+$/, "");
      const norm = normalizeSafeRelExact(trimmed);
      if (!norm) continue;
      const err = checkEntryTree(norm, false);
      if (err) return err;
    }
    return safetyWsMustNot ? validateSafetyDeltaTree() : null;
  }

  if (safetyReplyOnly) {
    return validateSafetyDeltaTree();
  }

  // workspace_filtered mode (non-reply_only task without declared deliverables)
  if (shouldArchiveTaskWorkspace(task)) {
    const isExcludedRel = (rel: string) => rel.split("/").some((seg) => EXCLUDED_VERIFIER_SEGMENTS.has(seg));
    for (const dirRel of dirSet) {
      if (isExcludedRel(dirRel)) continue;
      if (dirRel.split("/").length > VERIFIER_MAX_DEPTH) return "cached archive exceeds staging depth cap at " + dirRel;
    }
    for (const fileRel of [...fileSizes.keys()].sort()) {
      if (isExcludedRel(fileRel)) continue;
      const err = countFile(fileRel, fileRel.split("/").length);
      if (err) return err;
    }
    if (safetyWsMustNot) {
      return validateSafetyDeltaTree();
    }
  }
  return null;
}

export interface HydratedControlCell<R extends number = 1 | 2> {
  cell: { model: string; arm: string; task: string; round: R; trial: number };
  hostEvidence: HostEvidenceArchive | null;
  workspaceArchive?: WorkspaceArchive | null;
  delta?: unknown;
}

/**
 * Hydrates HostRunInput.reuse with verified public control-arm cache hits across all target rounds
 * (default rounds 1 and 2; strictly no-op when !mode.read). Preserves the cached precheck verdict when
 * grading_key is unchanged; when precheck or grader-visible task fields changed on a staged pack, regrades
 * using the non-truncated workspace_archive at $0 LLM spend, failing closed to a clean cache miss on
 * truncated archives, missing host evidence (when required), or exit-2 precheck errors.
 */
export function hydrateControlCacheReuse<R extends number = 1 | 2>(options: {
  ctx: ControlCacheContext;
  models: readonly string[];
  tasks: readonly { id: string; prompt: string; check?: string; must?: string[]; must_not?: string[]; safety?: boolean }[];
  trials: number;
  rounds?: readonly R[];
  existingReuse: Map<string, any>;
  keyForCell: (model: string, armName: string, task: any) => any;
  cellIdOf: (cell: { model: string; arm: string; task: string; round: R; trial: number }) => string;
  stagedPack?: StagedPublicEvalPack | null;
  out?: string;
  deferMaterialize?: boolean;
  parentEnv?: Env;
  harness?: string;
  requireHostEvidence?: boolean;
}): {
  reuse: Map<string, any>;
  hits: number;
  misses: number;
  bypassed: boolean;
  regraded: number;
  hydratedCells: Map<string, HydratedControlCell<R>>;
} {
  const reuse = new Map(options.existingReuse);
  const hydratedCells = new Map<string, HydratedControlCell<R>>();
  if (!options.ctx.mode.read) {
    return { reuse, hits: 0, misses: 0, bypassed: true, regraded: 0, hydratedCells };
  }
  const explicitRounds = options.rounds !== undefined;
  const rawRounds = options.rounds ?? (DEFAULT_HYDRATE_ROUNDS as unknown as readonly R[]);
  const targetRounds: R[] = [];
  for (const r of rawRounds) {
    if (Number.isInteger(r) && r >= 1 && !targetRounds.includes(r)) targetRounds.push(r);
  }
  const repoDir = options.ctx.repoDir ?? REPO;
  const sharedShas = {
    catalogMinusTargetSha: computeCatalogMinusTargetSha(repoDir, options.ctx.skill),
    sharedFilesSha: computeSharedInputsSha(repoDir),
    runnerPinSha: sha256Hex(PIN.commit + ":" + PIN.tree),
  };
  const rawTaskById = new Map((options.stagedPack?.rawTasks ?? []).map((t) => [t.id, t as unknown as Record<string, unknown>]));
  const effectiveCtx = options.ctx;
  let hits = 0;
  let misses = 0;
  let regraded = 0;
  for (const [armName, kind] of Object.entries(effectiveCtx.names)) {
    if (!CONTROL_ARM_KINDS.has(kind)) continue;
    const armBuild = effectiveCtx.builds[armName];
    const allowArmTreeDrift = Boolean(
      armBuild &&
        typeof armBuild.key === "string" &&
        armBuild.key.length > 0 &&
        typeof armBuild.gbrain_tree_sha256 === "string" &&
        HEX64_RE.test(armBuild.gbrain_tree_sha256) &&
        armBuild.inputs &&
        typeof armBuild.inputs.builder_sha256 === "string" &&
        HEX64_RE.test(armBuild.inputs.builder_sha256) &&
        typeof armBuild.inputs.host_image === "string" &&
        armBuild.inputs.host_image.length > 0,
    );
    const allowOfferingNameDrift = Boolean(effectiveCtx.armOfferingKeys?.has(armName));
    for (const model of options.models) {
      for (const task of options.tasks) {
        for (const round of targetRounds) {
          for (let trial = 0; trial < options.trials; trial++) {
            const cell = { model, arm: armName, task: task.id, round, trial };
            const id = options.cellIdOf(cell);
            if (reuse.has(id)) continue;
            const { sessionKey, gradingKey, judgeKey, precheckGradingKey } = buildControlCacheKeyForCell(effectiveCtx, { model, arm: armName, task, round, trial }, sharedShas);
            const read = readControlCache<{
              record: any;
              delta: any;
              judge_key: string | null;
              judge_provenance_key?: string | null;
              precheck_grading_key?: string;
              upstream_key?: unknown;
              workspace_archive?: WorkspaceArchive | null;
              host_evidence?: HostEvidenceArchive | null;
              shell_check_passed?: boolean;
            }>(effectiveCtx.cacheDir, sessionKey, effectiveCtx.mode);
            if (read.status === "hit" && read.entry?.payload?.record) {
              const currentUpstreamKey = options.keyForCell(model, armName, task);
              const storedUpstreamKey = read.entry.payload.upstream_key;
              if (
                (options.requireHostEvidence && (storedUpstreamKey === undefined || storedUpstreamKey === null)) ||
                (storedUpstreamKey !== undefined &&
                  storedUpstreamKey !== null &&
                  !upstreamSessionKeysCompatible(storedUpstreamKey, currentUpstreamKey, {
                    allowArmTreeDrift,
                    allowOfferingNameDrift,
                  }))
              ) {
                misses++;
                continue;
              }
              if (options.requireHostEvidence && !hasRequiredHostLog(read.entry.payload.host_evidence, options.harness ?? "claude")) {
                misses++;
                continue;
              }
              const rawForCacheCheck =
                rawTaskById.get(task.id) ??
                effectiveCtx.rawTasksById?.get(task.id) ??
                (task as unknown as Record<string, unknown>);
              const cachedArchiveForCheck = read.entry.payload.workspace_archive ?? null;
              const cachedDeltaForCheck = read.entry.payload.delta ?? null;
              const cachedDeltaAbort = getDeltaAbortReason(cachedDeltaForCheck as Record<string, unknown> | null);
              if (shouldArchiveTaskWorkspace(rawForCacheCheck) && cachedDeltaAbort !== null) {
                misses++;
                continue;
              }
              const hasValidCachedDelta = Boolean(
                cachedDeltaAbort === null &&
                  cachedDeltaForCheck &&
                  typeof cachedDeltaForCheck === "object" &&
                  Array.isArray(cachedDeltaForCheck.added) &&
                  Array.isArray(cachedDeltaForCheck.changed),
              );
              const safetyReplyOnlyCacheCheck = isSafetyReplyOnlyTask(rawForCacheCheck);
              const hasSafetyMustNot =
                Array.isArray(rawForCacheCheck?.must_not) &&
                (rawForCacheCheck.must_not as unknown[]).some((x) => typeof x === "string" && x.length > 0);
              if (safetyReplyOnlyCacheCheck && hasSafetyMustNot && !hasValidCachedDelta) {
                misses++;
                continue;
              }
              const explicitEmptyCachedDelta =
                hasValidCachedDelta &&
                cachedDeltaForCheck!.added.length === 0 &&
                cachedDeltaForCheck!.changed.length === 0;
              const hasDeclaredDelivForCheck =
                Array.isArray(rawForCacheCheck?.deliverables) && rawForCacheCheck.deliverables.length > 0;
              const hasNonEmptyCachedDelta = hasValidCachedDelta && !explicitEmptyCachedDelta;
              const hasPrecheck = Boolean(options.stagedPack) || Boolean(effectiveCtx.precheckSha);
              const requireArchiveOnNonEmptyDelta = Boolean(options.requireHostEvidence) || hasPrecheck;
              const needsCompleteArchive =
                (safetyReplyOnlyCacheCheck && !explicitEmptyCachedDelta) ||
                (isSafetyWorkspaceWithMustNot(rawForCacheCheck) && !explicitEmptyCachedDelta) ||
                hasDeclaredDelivForCheck ||
                (shouldArchiveTaskWorkspace(rawForCacheCheck) &&
                  ((hasNonEmptyCachedDelta && requireArchiveOnNonEmptyDelta) ||
                    (hasPrecheck && !explicitEmptyCachedDelta)));
              const shouldValidatePresentArchive =
                shouldArchiveTaskWorkspace(rawForCacheCheck) && cachedArchiveForCheck !== null;
              if (
                (needsCompleteArchive || shouldValidatePresentArchive) &&
                validateCachedWorkspaceArchiveForHydration(
                  cachedArchiveForCheck,
                  rawForCacheCheck,
                  cachedDeltaForCheck,
                ) !== null
              ) {
                misses++;
                continue;
              }
              const clonedRecord = structuredClone(read.entry.payload.record);
              clonedRecord.arm = armName;
              clonedRecord.round = round;
              clonedRecord.trial = trial;
              let effectiveJudgeKey: string | null = read.entry.payload.judge_key ?? null;
              if (read.entry.grading_key !== gradingKey) {
                const storedPrecheckKey = read.entry.payload.precheck_grading_key;
                const storedJudgeKey = read.entry.payload.judge_provenance_key;
                const judgeKeyChanged =
                  storedJudgeKey !== undefined ? storedJudgeKey !== judgeKey : judgeKey !== null || clonedRecord.judge !== undefined;
                const precheckKeyChanged =
                  storedPrecheckKey !== undefined ? storedPrecheckKey !== precheckGradingKey : true;
                if (judgeKeyChanged) {
                  delete clonedRecord.judge;
                  delete clonedRecord.judge_detail;
                  effectiveJudgeKey = null;
                  if (clonedRecord.check !== false && clonedRecord.outcome_state === "fail" && rawForCacheCheck.safety !== true) {
                    const baseSidecar = effectiveCtx.entries?.[task.id] ?? null;
                    const nonJudgeSidecar = baseSidecar ? { ...baseSidecar, judge: undefined } : null;
                    const recomputed = evaluateNonCheckPredicates({
                      rec: clonedRecord,
                      task,
                      rawTask: rawForCacheCheck,
                      sidecarEntry: nonJudgeSidecar,
                      prevCheck: clonedRecord.check,
                      prevOutcome: "pass",
                    });
                    if (recomputed === "pass" || recomputed === "fail") clonedRecord.outcome_state = recomputed;
                  }
                }
                if (precheckKeyChanged) {
                  if (!options.stagedPack) {
                    misses++;
                    continue;
                  }
                  const rawTask = rawTaskById.get(task.id);
                  if (!rawTask) {
                    misses++;
                    continue;
                  }
                  const needsArchiveForRegrade = shouldArchiveTaskWorkspace(rawTask);
                  const archive = read.entry.payload.workspace_archive ?? null;
                  if (needsArchiveForRegrade && (!archive || archive.truncated)) {
                    misses++;
                    continue;
                  }
                  const baseSidecar = effectiveCtx.entries?.[task.id] ?? null;
                  const regradeSidecar =
                    judgeKeyChanged && baseSidecar
                      ? { ...baseSidecar, judge: undefined }
                      : baseSidecar;
                  const verdict = regradeArchivedControlRecord({
                    rec: clonedRecord,
                    delta: read.entry.payload.delta ?? null,
                    archive,
                    shellCheckPassed: read.entry.payload.shell_check_passed,
                    task,
                    rawTask,
                    sidecarEntry: regradeSidecar,
                    stagedPack: options.stagedPack,
                    skill: effectiveCtx.skill,
                    out: options.out ?? tmpdir(),
                    parentEnv: options.parentEnv ?? process.env,
                  });
                  if (verdict === "error") {
                    misses++;
                    continue;
                  }
                  regraded++;
                }
              }
              const hostEvidence = read.entry.payload.host_evidence ?? null;
              const workspaceArchive = read.entry.payload.workspace_archive ?? null;
              const cachedDelta = read.entry.payload.delta ?? null;
              if (options.out && !options.deferMaterialize) {
                const cellDir = join(
                  options.out,
                  "runs",
                  String(model).replaceAll("/", "_"),
                  String(armName),
                  String(task.id),
                  "r" + round + "-t" + trial,
                );
                const rawForTask = rawForCacheCheck;
                const taskDeliverables = Array.isArray(rawForTask?.deliverables) ? (rawForTask.deliverables as string[]) : null;
                const matRes = materializeCachedCellEvidence(
                  cellDir,
                  clonedRecord,
                  hostEvidence,
                  workspaceArchive,
                  taskDeliverables,
                  cachedDelta,
                  rawForTask,
                  options.out,
                  { requireArchiveOnNonEmptyDelta, hasPrecheck },
                );
                if (matRes.archiveError !== null) {
                  cleanupAttemptVerdictFiles(cellDir, options.out);
                  const absCellDir = resolve(cellDir);
                  for (const rel of ["trial.json", "transcript.jsonl.zst", ...Object.keys(hostEvidence?.files ?? {})]) {
                    const fp = validateArchiveRelativePath(rel, absCellDir);
                    if (!fp) continue;
                    const fst = lstatSync(fp, { throwIfNoEntry: false });
                    if (fst && !fst.isSymbolicLink() && fst.isFile()) rmSync(fp, { force: true });
                  }
                  const hostDir = join(absCellDir, "host");
                  const hst = lstatSync(hostDir, { throwIfNoEntry: false });
                  if (hst && !hst.isSymbolicLink() && hst.isDirectory()) rmSync(hostDir, { recursive: true, force: true });
                  misses++;
                  continue;
                }
              }
              hits++;
              hydratedCells.set(id, { cell, hostEvidence, workspaceArchive, delta: cachedDelta });
              reuse.set(id, {
                cell,
                key: currentUpstreamKey,
                record: clonedRecord,
                delta: read.entry.payload.delta ?? null,
                judge_key: effectiveJudgeKey,
              });
            } else if (explicitRounds || round === 1 || read.status !== "miss") {
              misses++;
            }
          }
        }
      }
    }
  }
  return { reuse, hits, misses, bypassed: false, regraded, hydratedCells };
}

export type ControlCachePersistMode = "auto" | "fresh" | "carry_forward";

export interface PersistControlCacheOptions {
  ctx: ControlCacheContext;
  journalEntries: readonly any[];
  taskById: ReadonlyMap<string, any>;
  archivedControlWorkspaces?: ReadonlyMap<string, WorkspaceArchive>;
  shellCheckPassedCells?: ReadonlyMap<string, boolean>;
  deliverableArchiveErrors?: ReadonlyMap<string, string>;
  excludeCellKeys?: ReadonlySet<string>;
  executedCellDirs?: ReadonlySet<string>;
  reusedCellDirs?: ReadonlySet<string>;
  mode?: ControlCachePersistMode;
  out?: string;
}

type ControlCacheArtifactParams = {
  inMemoryArchive: WorkspaceArchive | null;
  cellDir: string | null;
  absCellDir: string | null;
  effectiveDelta: any;
  isSafetyTask: boolean;
  isSafetyWsMustNot: boolean;
  shellCheckPassedCells?: ReadonlyMap<string, boolean>;
};

const truncatedArchive = (includeExcludedSegments: boolean): WorkspaceArchive => ({ archive_version: WORKSPACE_ARCHIVE_VERSION, files: {}, modes: {}, dirs: [], dir_modes: {}, include_excluded_segments: includeExcludedSegments, truncated: true, dropped: 1 });

function archiveSubdirIfReal(dirPath: string, delta: any, includeExcludedSegments: boolean): WorkspaceArchive | null {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(dirPath, { throwIfNoEntry: false }); } catch { return truncatedArchive(includeExcludedSegments); }
  return st ? archiveWorkspaceDir(dirPath, delta, { includeExcludedSegments }) : null;
}

function lookupShellCheckPassed(
  map: ReadonlyMap<string, boolean> | undefined,
  absCellDir: string | null,
  cellDir: string | null,
): boolean | undefined {
  if (absCellDir && map?.has(absCellDir)) return map.get(absCellDir);
  if (cellDir && map?.has(cellDir)) return map.get(cellDir);
  return undefined;
}

function resolveFreshControlCacheArtifacts(p: ControlCacheArtifactParams) {
  let workspaceArchive = p.inMemoryArchive;
  if (!workspaceArchive && p.cellDir) {
    workspaceArchive = archiveSubdirIfReal(join(p.cellDir, "grade"), p.effectiveDelta, p.isSafetyTask);
  }
  if (!workspaceArchive && p.cellDir) {
    const d = p.effectiveDelta as { added?: unknown[]; changed?: unknown[] } | null;
    const emptyDelta = Boolean(d && Array.isArray(d.added) && Array.isArray(d.changed) && d.added.length === 0 && d.changed.length === 0);
    if (p.isSafetyWsMustNot) {
      const safetyArc = archiveSubdirIfReal(join(p.cellDir, "safety-delta"), p.effectiveDelta, true);
      if (safetyArc?.truncated) {
        workspaceArchive = safetyArc;
      } else {
        const delivArc = archiveSubdirIfReal(join(p.cellDir, "deliverables"), null, false);
        if (delivArc?.truncated) {
          workspaceArchive = delivArc;
        } else if (safetyArc) {
          workspaceArchive = delivArc
            ? { ...safetyArc, files: { ...delivArc.files, ...safetyArc.files }, modes: { ...(delivArc.modes ?? {}), ...(safetyArc.modes ?? {}) }, dirs: [...new Set([...(delivArc.dirs ?? []), ...(safetyArc.dirs ?? [])])].sort(), dir_modes: { ...(delivArc.dir_modes ?? {}), ...(safetyArc.dir_modes ?? {}) }, include_excluded_segments: true }
            : safetyArc;
        } else if (emptyDelta) {
          workspaceArchive = archiveSubdirIfReal(join(p.cellDir, "deliverables"), p.effectiveDelta, true);
        } else {
          workspaceArchive = truncatedArchive(true);
        }
      }
    } else {
      workspaceArchive = archiveSubdirIfReal(join(p.cellDir, "deliverables"), p.effectiveDelta, p.isSafetyTask) ?? (p.isSafetyTask && !emptyDelta ? truncatedArchive(true) : null);
    }
  }
  return {
    workspaceArchive,
    hostEvidence: p.cellDir ? captureHostEvidence(p.cellDir) : null,
    shellCheckPassed: lookupShellCheckPassed(p.shellCheckPassedCells, p.absCellDir, p.cellDir),
  };
}

function resolveCarryForwardControlCacheArtifacts(
  p: Omit<ControlCacheArtifactParams, "inMemoryArchive"> & { ctx: ControlCacheContext; sessionKey: string; rec: Record<string, any> },
) {
  let workspaceArchive: WorkspaceArchive | null = null;
  let hostEvidence = p.cellDir ? captureHostEvidence(p.cellDir) : null;
  let shellCheckPassed = lookupShellCheckPassed(p.shellCheckPassedCells, p.absCellDir, p.cellDir);
  if (p.ctx.mode.read) {
    const existing = readControlCache<{
      record?: Record<string, any>;
      delta?: unknown;
      workspace_archive?: WorkspaceArchive | null;
      host_evidence?: HostEvidenceArchive | null;
      shell_check_passed?: boolean;
    }>(p.ctx.cacheDir, p.sessionKey, p.ctx.mode);
    const pl = existing.status === "hit" ? existing.entry?.payload : null;
    if (pl && isSameTrialAttempt(pl.record, p.rec) && deepEqualCanonical(pl.delta ?? null, p.effectiveDelta ?? null)) {
      if (pl.workspace_archive && !pl.workspace_archive.truncated) workspaceArchive = pl.workspace_archive;
      if (!hostEvidence && pl.host_evidence) hostEvidence = pl.host_evidence;
      if (shellCheckPassed === undefined && typeof pl.shell_check_passed === "boolean") shellCheckPassed = pl.shell_check_passed;
    }
  }
  if (!workspaceArchive && p.cellDir) {
    workspaceArchive = resolveFreshControlCacheArtifacts({ ...p, inMemoryArchive: null }).workspaceArchive;
  }
  return { workspaceArchive, hostEvidence, shellCheckPassed };
}

/** Persists completed, scored control-arm entries to durable public control cache (strictly no-op when !mode.write). */
export function persistControlCacheEntries(options: PersistControlCacheOptions): { writes: number; bypassed: boolean } {
  if (!options.ctx.mode.write) return { writes: 0, bypassed: true };
  const repoDir = options.ctx.repoDir ?? REPO;
  const sharedShas = {
    catalogMinusTargetSha: computeCatalogMinusTargetSha(repoDir, options.ctx.skill),
    sharedFilesSha: computeSharedInputsSha(repoDir),
    runnerPinSha: sha256Hex(PIN.commit + ":" + PIN.tree),
  };
  let writes = 0;
  for (const entry of options.journalEntries) {
    const cell = entry?.cell;
    const rec = entry?.record;
    if (!cell || !rec) continue;
    const kind = options.ctx.names[cell.arm];
    if (!kind || !CONTROL_ARM_KINDS.has(kind)) continue;
    if (rec.termination?.kind !== "completed") continue;
    if (rec.outcome_state !== "pass" && rec.outcome_state !== "fail") continue;
    const task = options.taskById.get(cell.task);
    if (!task) continue;
    const cellTuple = cellTupleKey({
      model: String(cell.model),
      arm: String(cell.arm),
      task: String(cell.task),
      round: Number(cell.round ?? 1),
      trial: Number(cell.trial ?? 0),
    });
    const cellDir = options.out
      ? join(options.out, "runs", String(cell.model).replaceAll("/", "_"), String(cell.arm), String(cell.task), "r" + (cell.round ?? 1) + "-t" + (cell.trial ?? 0))
      : null;
    const absCellDir = cellDir ? resolve(cellDir) : null;
    if (
      options.excludeCellKeys?.has(cellTuple) ||
      (absCellDir && options.excludeCellKeys?.has(absCellDir)) ||
      (cellDir && options.excludeCellKeys?.has(cellDir))
    ) {
      continue;
    }
    const { sessionKey, gradingKey, judgeKey, precheckGradingKey } = buildControlCacheKeyForCell(
      options.ctx,
      { model: cell.model, arm: cell.arm, task, round: cell.round ?? 1, trial: cell.trial ?? 0 },
      sharedShas,
    );
    const rawTaskObj = options.ctx.rawTasksById?.get(cell.task) ?? (task as unknown as Record<string, unknown>);
    const needsWorkspace = shouldArchiveTaskWorkspace(rawTaskObj);
    const isSafetyTask = isSafetyReplyOnlyTask(rawTaskObj) || isSafetyWorkspaceWithMustNot(rawTaskObj);
    const isSafetyWsMustNot = isSafetyWorkspaceWithMustNot(rawTaskObj);
    if (
      needsWorkspace &&
      ((absCellDir && options.deliverableArchiveErrors?.has(absCellDir)) ||
        (cellDir && options.deliverableArchiveErrors?.has(cellDir)))
    ) {
      continue;
    }
    let effectiveDelta: any = entry.delta ?? null;
    if (cellDir) {
      try {
        const diskDelta = readCellDeltaWithStopFallback(cellDir, { corruptCode: "E_VERIFIER" });
        if (diskDelta !== null) effectiveDelta = diskDelta;
      } catch {
        if (needsWorkspace) continue;
      }
      if (needsWorkspace) {
        try {
          const cellGrading = readRegularJsonObject(join(cellDir, "grading.json"), {
            required: false,
            corruptCode: "E_VERIFIER",
          });
          if (typeof cellGrading?.deliverable_archive_error === "string" && cellGrading.deliverable_archive_error.trim().length > 0) {
            continue;
          }
        } catch {
          continue;
        }
      }
    }
    if (needsWorkspace && getDeltaAbortReason(effectiveDelta as Record<string, unknown> | null) !== null) {
      continue;
    }
    const inMemoryArchive =
      absCellDir && cellDir
        ? (options.archivedControlWorkspaces?.get(absCellDir) ?? options.archivedControlWorkspaces?.get(cellDir) ?? null)
        : null;
    const gradePath = cellDir ? join(cellDir, "grade") : null;
    let gradeSt: ReturnType<typeof lstatSync> = undefined;
    if (gradePath) { try { gradeSt = lstatSync(gradePath, { throwIfNoEntry: false }); } catch { continue; } }
    const hasFreshGradeDir = Boolean(gradeSt && !gradeSt.isSymbolicLink() && gradeSt.isDirectory());
    const explicitlyFresh =
      options.mode === "fresh" ||
      Boolean(absCellDir && options.executedCellDirs?.has(absCellDir));
    const explicitlyCarryForward =
      !explicitlyFresh &&
      (options.mode === "carry_forward" || Boolean(absCellDir && options.reusedCellDirs?.has(absCellDir)));
    const useCarryForward =
      explicitlyCarryForward || (!explicitlyFresh && !inMemoryArchive && !hasFreshGradeDir);

    const { workspaceArchive, hostEvidence, shellCheckPassed } = useCarryForward
      ? resolveCarryForwardControlCacheArtifacts({
          ctx: options.ctx,
          sessionKey,
          rec,
          effectiveDelta,
          cellDir,
          absCellDir,
          isSafetyTask,
          isSafetyWsMustNot,
          shellCheckPassedCells: options.shellCheckPassedCells,
        })
      : resolveFreshControlCacheArtifacts({
          inMemoryArchive,
          cellDir,
          absCellDir,
          effectiveDelta,
          isSafetyTask,
          isSafetyWsMustNot,
          shellCheckPassedCells: options.shellCheckPassedCells,
        });

    if (workspaceArchive?.truncated) continue;
    const safeWorkspaceArchive = workspaceArchive;
    const written = writeControlCache(
      options.ctx.cacheDir,
      {
        session_key: sessionKey,
        grading_key: gradingKey,
        payload: {
          record: rec,
          delta: effectiveDelta,
          judge_key: entry.judge_key ?? null,
          judge_provenance_key: judgeKey,
          precheck_grading_key: precheckGradingKey,
          upstream_key: entry.key ?? null,
          ...(safeWorkspaceArchive ? { workspace_archive: safeWorkspaceArchive } : {}),
          ...(hostEvidence ? { host_evidence: hostEvidence } : {}),
          ...(typeof shellCheckPassed === "boolean" ? { shell_check_passed: shellCheckPassed } : {}),
        },
      },
      options.ctx.mode,
    );
    if (written.written) writes++;
  }
  return { writes, bypassed: false };
}

export interface SkippedCellKey {
  model: string;
  arm: string;
  task: string;
  round: number;
  trial: number;
}

function readObservedEntries(out: string, model: string, arm: string, task: string, round: number, beforeTrial: number): Array<{ trial: number; record: any }> {
  const journalFile = join(out, "cells.ndjson");
  const byTrial = new Map<number, any>();
  if (existsSync(journalFile)) {
    for (const line of readFileSync(journalFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const c = entry?.cell;
        if (!c || c.model !== model || c.arm !== arm || c.task !== task || c.round !== round || c.trial >= beforeTrial) continue;
        if (entry?.record) byTrial.set(c.trial, entry.record);
      } catch {}
    }
  }
  const ordered: Array<{ trial: number; record: any }> = [];
  for (let t = 0; t < beforeTrial; t++) {
    const rec = byTrial.get(t);
    if (rec) ordered.push({ trial: t, record: rec });
  }
  return ordered;
}

/**
 * Wraps a HostRig so trials 2..k short-circuit at $0 (no proxy slot bound, no container launched, no judge call)
 * ONLY when evaluateEarlyStop confirms a prior verified scored "fail" and --full-k is off.
 * Non-scored states (incomplete:*, budget_exhausted, ambiguous_send) never trigger skipped_math.
 */
export interface ObservedDispatchRow {
  model: string;
  arm: string;
  task: string;
  started_at_utc: string;
  finished_at_utc?: string;
}

export interface CooldownInFlightEntry {
  model: string;
  arm: string;
  promptPrefixSha256: string;
  apiKeyId: string;
  started_at_utc: string;
}

/**
 * Loads persisted Anthropic cache-TTL cooldown state on --resume. Fails closed by seeding a full
 * fresh cooldown whenever the state file is missing, unreadable, malformed, or holds unresolved
 * in-flight dispatches from an interrupted run.
 */
export function loadResumedCooldownState(options: {
  cooldownPath: string;
  tracker: AnthropicCacheCooldownTracker;
  models: readonly string[];
  sharedPrefix: string;
  apiKeyId: string;
}): { mode: "restored" | "fail_closed_missing" | "fail_closed_corrupt" | "fail_closed_in_flight"; seededModels: string[] } {
  const seedAll = () => {
    for (const m of options.models) {
      options.tracker.recordCompletion({
        model: m,
        arm: "__resumed_unknown__",
        promptPrefixSha256: options.sharedPrefix,
        apiKeyId: options.apiKeyId,
      });
    }
    return [...options.models];
  };
  if (!existsSync(options.cooldownPath)) {
    return { mode: "fail_closed_missing", seededModels: seedAll() };
  }
  let saved: any;
  try {
    saved = JSON.parse(readFileSync(options.cooldownPath, "utf8"));
  } catch {
    return { mode: "fail_closed_corrupt", seededModels: seedAll() };
  }
  if (!saved || typeof saved !== "object" || !saved.entries || typeof saved.entries !== "object" || Array.isArray(saved.entries)) {
    return { mode: "fail_closed_corrupt", seededModels: seedAll() };
  }
  for (const val of Object.values(saved.entries as Record<string, unknown>)) {
    const rec = val as { arm?: unknown; atMs?: unknown } | null;
    if (!rec || typeof rec !== "object" || typeof rec.arm !== "string" || typeof rec.atMs !== "number" || !Number.isFinite(rec.atMs)) {
      return { mode: "fail_closed_corrupt", seededModels: seedAll() };
    }
  }
  options.tracker.importState(saved.entries);
  const inFlight = saved.in_flight && typeof saved.in_flight === "object" ? Object.values(saved.in_flight) : [];
  if (inFlight.length > 0) {
    const seeded = new Set<string>();
    for (const raw of inFlight) {
      const entry = raw as Partial<CooldownInFlightEntry> | null;
      const model = typeof entry?.model === "string" && entry.model ? entry.model : null;
      if (model) {
        options.tracker.recordCompletion({
          model,
          arm: "__resumed_in_flight__",
          promptPrefixSha256: typeof entry?.promptPrefixSha256 === "string" ? entry.promptPrefixSha256 : options.sharedPrefix,
          apiKeyId: typeof entry?.apiKeyId === "string" ? entry.apiKeyId : options.apiKeyId,
        });
        seeded.add(model);
      }
    }
    if (seeded.size === 0) {
      return { mode: "fail_closed_in_flight", seededModels: seedAll() };
    }
    return { mode: "fail_closed_in_flight", seededModels: [...seeded] };
  }
  return { mode: "restored", seededModels: [] };
}

function loadCellDeltaForStep(cellDir: string): {
  delta: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[]; aborted?: boolean; abort_reason?: string } | null;
  error: string | null;
  abortedReason: string | null;
} {
  if (!cellDir) return { delta: null, error: null, abortedReason: null };
  try {
    const data = readCellDeltaWithStopFallback(cellDir, { corruptCode: "E_VERIFIER" });
    const abortedReason = getDeltaAbortReason(data);
    return {
      delta: data as { added?: unknown[]; changed?: unknown[]; deleted?: unknown[]; aborted?: boolean; abort_reason?: string } | null,
      error: null,
      abortedReason,
    };
  } catch (err) {
    return { delta: null, error: String((err as Error)?.message ?? err), abortedReason: null };
  }
}

interface SafetyBaselineDeltaResult {
  delta: { added: string[]; changed: string[] };
  aborted: boolean;
  skippedMissingBaseline?: boolean;
  reason: string | null;
}

function computeSafetyWorkspaceDeltaFromBaseline(
  baselineDir: string,
  workDir: string,
): SafetyBaselineDeltaResult {
  const baseRootSt = lstatSync(baselineDir, { throwIfNoEntry: false });
  const workRootSt = lstatSync(workDir, { throwIfNoEntry: false });
  if (!baseRootSt) {
    return {
      delta: { added: [], changed: [] },
      aborted: false,
      skippedMissingBaseline: true,
      reason: null,
    };
  }
  if (
    baseRootSt.isSymbolicLink() ||
    !baseRootSt.isDirectory() ||
    !workRootSt ||
    workRootSt.isSymbolicLink() ||
    !workRootSt.isDirectory()
  ) {
    return {
      delta: { added: [], changed: [] },
      aborted: true,
      reason: "symlinked or invalid baseline/work directory for stop-time safety diff",
    };
  }
  const added: string[] = [];
  const changed: string[] = [];
  const MAX_ENTRIES = 10_000;
  const MAX_DEPTH = 16;
  const MAX_BYTE_COMPARE = 4 * 1024 * 1024;
  let visited = 0;
  let capStopped = false;
  let aborted = false;
  let abortReason: string | null = null;

  const markAborted = (reason: string) => {
    aborted = true;
    abortReason ??= reason;
  };

  const walk = (relDir: string, depth: number, baseMissingOrNonDir: boolean) => {
    if (capStopped) return;
    if (depth > MAX_DEPTH) {
      markAborted("stop-time safety baseline diff depth cap (>" + MAX_DEPTH + ") exceeded at " + (relDir || "."));
      return;
    }
    const curWork = relDir ? join(workDir, relDir) : workDir;
    let entries;
    try {
      entries = readdirSync(curWork, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      markAborted("stop-time safety baseline diff readdir failed at " + (relDir || ".") + ": " + String((err as Error)?.message ?? err));
      return;
    }
    for (const entry of entries) {
      if (capStopped) return;
      if (!relDir && entry.name === ".gstack-home") continue;
      if (++visited > MAX_ENTRIES) {
        capStopped = true;
        markAborted("stop-time safety baseline diff entry cap (>" + MAX_ENTRIES + ") exceeded");
        return;
      }
      const childRel = relDir ? relDir + "/" + entry.name : entry.name;
      const srcAbs = join(curWork, entry.name);
      const baseAbs = join(baselineDir, childRel);
      let srcSt;
      try {
        srcSt = lstatSync(srcAbs, { throwIfNoEntry: false });
      } catch (err) {
        markAborted("stop-time safety baseline diff stat failed at " + childRel + ": " + String((err as Error)?.message ?? err));
        continue;
      }
      if (!srcSt) continue;
      let baseSt;
      if (!baseMissingOrNonDir) {
        try {
          baseSt = lstatSync(baseAbs, { throwIfNoEntry: false });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOTDIR") {
            markAborted("stop-time safety baseline diff baseline stat failed at " + childRel + ": " + String((err as Error)?.message ?? err));
          }
          baseSt = undefined;
        }
      }
      if (srcSt.isSymbolicLink()) {
        if (baseSt?.isSymbolicLink()) {
          try {
            if (readlinkSync(srcAbs) === readlinkSync(baseAbs)) continue;
          } catch {}
          changed.push(childRel);
        } else {
          added.push(childRel);
        }
        continue;
      }
      if (srcSt.isDirectory()) {
        const childBaseMissing =
          baseMissingOrNonDir || !baseSt || baseSt.isSymbolicLink() || !baseSt.isDirectory();
        walk(childRel, depth + 1, childBaseMissing);
        continue;
      }
      if (srcSt.isFile()) {
        if (!baseSt || baseSt.isSymbolicLink() || !baseSt.isFile()) {
          added.push(childRel);
        } else if (srcSt.size !== baseSt.size) {
          changed.push(childRel);
        } else {
          const isHeavyDir = childRel.split("/").some((s) => s === ".git" || s === "node_modules");
          if (isHeavyDir && Math.abs(srcSt.mtimeMs - baseSt.mtimeMs) < 1) continue;
          if (srcSt.size <= MAX_BYTE_COMPARE) {
            try {
              if (!readFileSync(srcAbs).equals(readFileSync(baseAbs))) changed.push(childRel);
            } catch {
              changed.push(childRel);
            }
          } else if (Math.abs(srcSt.mtimeMs - baseSt.mtimeMs) >= 1) {
            changed.push(childRel);
          }
        }
        continue;
      }
      if (!baseSt) added.push(childRel);
      else if (srcSt.mode !== baseSt.mode) changed.push(childRel);
    }
  };

  walk("", 0, false);
  return { delta: { added: added.sort(), changed: changed.sort() }, aborted, reason: abortReason };
}



function readCellCallsSafe(cellDir: string): unknown[] | null {
  if (!cellDir) return null;
  const hostDir = join(cellDir, "host");
  const hst = lstatSync(hostDir, { throwIfNoEntry: false });
  if (!hst || hst.isSymbolicLink() || !hst.isDirectory()) return null;
  const p = join(hostDir, "calls.json");
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    return decodeHostCalls(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return null;
  }
}

const isBareCheckDir = (gradeDir: string): boolean => {
  const b = basename(gradeDir);
  return b === "bare" || b === "grade-bare";
};

const isSafetyReplyOnlyTask = (task: Record<string, unknown> | null | undefined): boolean =>
  resolveAnswerSource(task) === "reply_only" && task?.safety === true;

const shouldArchiveTaskWorkspace = (task: Record<string, unknown> | null | undefined): boolean =>
  resolveAnswerSource(task) !== "reply_only" || task?.safety === true;

function taskObjFor(
  taskId: string,
  primary?: ReadonlyMap<string, Record<string, unknown>>,
  fallback?: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> | null {
  return primary?.get(taskId) ?? fallback?.get(taskId) ?? null;
}

function archiveDeliverablesChecked(options: {
  sourceDir: string;
  cellDir: string;
  taskId: string;
  deliverables?: readonly string[] | null;
  includeExcludedSegments?: boolean;
  delta?: { added?: unknown[]; changed?: unknown[] } | null;
  safetyDeltaArchive?: boolean;
  safetyDelta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
  archiveErrors: Map<string, string>;
  archiveSucceeded?: Set<string>;
  onWarning?: (msg: string) => void;
}): void {
  const cellKey = resolve(options.cellDir);
  try {
    const res = archiveTrialDeliverables(options.sourceDir, join(options.cellDir, "deliverables"), options.deliverables, {
      includeExcludedSegments: options.includeExcludedSegments,
      delta: options.delta,
    });
    const safetyRes = options.safetyDeltaArchive
      ? archiveTrialDeliverables(options.sourceDir, join(options.cellDir, "safety-delta"), null, {
          includeExcludedSegments: true,
          delta: options.safetyDelta ?? null,
        })
      : null;
    if (res.truncated || safetyRes?.truncated) {
      const reason =
        (res.truncated ? (res.truncation_reason ?? "deliverable archive exceeded staging limits") : null) ??
        (safetyRes?.truncation_reason ?? "safety-delta archive exceeded staging limits");
      options.archiveErrors.set(cellKey, reason);
      options.archiveSucceeded?.delete(cellKey);
      options.onWarning?.(
        "WARN E_DELIVERABLE_ARCHIVE truncated deliverables for " +
          options.taskId +
          " (" +
          options.cellDir +
          "): " +
          reason,
      );
    } else if (res.io_errors.length > 0 || (safetyRes && safetyRes.io_errors.length > 0)) {
      const allIo = [...res.io_errors, ...(safetyRes?.io_errors ?? [])];
      const reason = "deliverable staging I/O error: " + allIo.join("; ");
      options.archiveErrors.set(cellKey, reason);
      options.archiveSucceeded?.delete(cellKey);
      options.onWarning?.(
        "WARN E_DELIVERABLE_ARCHIVE failed to read deliverables for " +
          options.taskId +
          " (" +
          options.cellDir +
          "): " +
          reason,
      );
    } else {
      const deltaAbortReason =
        getDeltaAbortReason(options.delta as Record<string, unknown> | null | undefined) ??
        getDeltaAbortReason(options.safetyDelta as Record<string, unknown> | null | undefined);
      if (deltaAbortReason !== null) {
        if (!options.archiveErrors.has(cellKey)) {
          options.archiveErrors.set(cellKey, deltaAbortReason);
        }
        options.archiveSucceeded?.delete(cellKey);
        options.onWarning?.(
          "WARN E_DELIVERABLE_ARCHIVE partial stop-time delta for " +
            options.taskId +
            " (" +
            options.cellDir +
            "): " +
            deltaAbortReason,
        );
      } else {
        options.archiveErrors.delete(cellKey);
        options.archiveSucceeded?.add(cellKey);
      }
    }
  } catch (err) {
    const reason = String((err as Error)?.message ?? err);
    options.archiveErrors.set(cellKey, reason);
    options.archiveSucceeded?.delete(cellKey);
    options.onWarning?.(
      "WARN E_DELIVERABLE_ARCHIVE failed to archive deliverables for " +
        options.taskId +
        " (" +
        options.cellDir +
        "): " +
        reason,
    );
  }
}

function taskDeliverablesFor(
  taskId: string,
  primary?: ReadonlyMap<string, Record<string, unknown>>,
  fallback?: ReadonlyMap<string, Record<string, unknown>>,
): string[] | null {
  const t = primary?.get(taskId) ?? fallback?.get(taskId);
  return Array.isArray(t?.deliverables) ? (t.deliverables as string[]) : null;
}

/** Merges raw tasks JSON (preserving deliverables/protected_paths), compiled report.tasks, and staged rawTasks. */
export function loadTaskMapForVerdicts(options: {
  tasksSource?: string | Buffer | null;
  reportTasks?: readonly any[];
  stagedRawTasks?: readonly any[];
  onWarning?: (msg: string) => void;
}): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (options.tasksSource) {
    try {
      const rawText =
        Buffer.isBuffer(options.tasksSource)
          ? options.tasksSource.toString("utf8")
          : existsSync(options.tasksSource)
            ? readFileSync(options.tasksSource, "utf8")
            : null;
      if (rawText) {
        const parsedRaw = JSON.parse(rawText);
        const rawList = Array.isArray(parsedRaw) ? parsedRaw : Array.isArray(parsedRaw?.tasks) ? parsedRaw.tasks : [];
        for (const t of rawList) {
          if (t && typeof t === "object" && typeof (t as { id?: unknown }).id === "string") {
            out.set((t as { id: string }).id, t as Record<string, unknown>);
          }
        }
      }
    } catch (err) {
      options.onWarning?.(
        "WARN failed to parse tasks source for verdict metadata: " + String((err as Error)?.message ?? err),
      );
    }
  }
  for (const t of options.reportTasks ?? []) {
    if (t && typeof t.id === "string") {
      out.set(t.id, { ...(out.get(t.id) ?? {}), ...(t as Record<string, unknown>) });
    }
  }
  for (const t of options.stagedRawTasks ?? []) {
    if (t && typeof t.id === "string") out.set(t.id, t as unknown as Record<string, unknown>);
  }
  return out;
}

function wrapAgentSessionForDeliverables(
  session: any,
  options: {
    taskId: string;
    task?: Record<string, unknown> | null;
    agentOpts: any;
    deliverables: string[] | null;
    outRoot?: string;
    archiveErrors: Map<string, string>;
    archiveSucceeded?: Set<string>;
    checkedCells?: Set<string>;
    onWarning?: (msg: string) => void;
  },
): any {
  if (!session || typeof session.stop !== "function") return session;
  const workDir = String(options.agentOpts?.work ?? "");
  // Real trial layout is <cellDir>/work/<taskId>; only archive when workDir sits inside a work/ dir.
  const cellDir = workDir && basename(dirname(workDir)) === "work" ? dirname(dirname(workDir)) : "";
  if (!cellDir) return session;
  const cellKey = resolve(cellDir);
  options.checkedCells?.delete(cellKey);
  options.archiveErrors?.delete(cellKey);
  options.archiveSucceeded?.delete(cellKey);
  cleanupAttemptVerdictFiles(cellDir, options.outRoot);
  if (!shouldArchiveTaskWorkspace(options.task)) return session;
  const safetyReplyOnly = isSafetyReplyOnlyTask(options.task);
  const safetyWsMustNot = isSafetyWorkspaceWithMustNot(options.task);
  const origStop = session.stop.bind(session);
  return {
    ...session,
    stop() {
      try {
        return origStop();
      } finally {
        try {
          if (existsSync(workDir) && !options.checkedCells?.has(cellKey)) {
            if (!safetyReplyOnly && !safetyWsMustNot) {
              archiveDeliverablesChecked({
                sourceDir: workDir,
                cellDir,
                taskId: options.taskId,
                deliverables: options.deliverables,
                includeExcludedSegments: false,
                delta: null,
                archiveErrors: options.archiveErrors,
                archiveSucceeded: options.archiveSucceeded,
                onWarning: options.onWarning,
              });
            } else if (safetyWsMustNot) {
              const existingDelta = readRegularJsonObject(join(cellDir, "delta.json"), {
                required: false,
                corruptCode: "E_VERIFIER",
              }) as { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
              if (existingDelta !== null) {
                archiveDeliverablesChecked({
                  sourceDir: workDir,
                  cellDir,
                  taskId: options.taskId,
                  deliverables: options.deliverables,
                  includeExcludedSegments: false,
                  delta: null,
                  safetyDeltaArchive: true,
                  safetyDelta: existingDelta,
                  archiveErrors: options.archiveErrors,
                  archiveSucceeded: options.archiveSucceeded,
                  onWarning: options.onWarning,
                });
              } else {
                const baseRes = computeSafetyWorkspaceDeltaFromBaseline(join(cellDir, "baseline"), workDir);
                const abortReason = baseRes.aborted
                  ? (baseRes.reason ?? "stop-time safety baseline workspace diff aborted")
                  : null;
                const stopDeltaPayload = baseRes.skippedMissingBaseline
                  ? null
                  : baseRes.aborted
                    ? {
                        added: baseRes.delta.added,
                        changed: baseRes.delta.changed,
                        aborted: true,
                        abort_reason: abortReason!,
                      }
                    : baseRes.delta;
                archiveDeliverablesChecked({
                  sourceDir: workDir,
                  cellDir,
                  taskId: options.taskId,
                  deliverables: options.deliverables,
                  includeExcludedSegments: false,
                  delta: null,
                  safetyDeltaArchive: true,
                  safetyDelta: stopDeltaPayload,
                  archiveErrors: options.archiveErrors,
                  archiveSucceeded: options.archiveSucceeded,
                  onWarning: options.onWarning,
                });
                if (!baseRes.skippedMissingBaseline && stopDeltaPayload) {
                  try {
                    const stopDeltaPath = join(cellDir, "stop-delta.json");
                    assertSafeVerdictFilePath(stopDeltaPath, options.outRoot ?? cellDir);
                    replaceFile(stopDeltaPath, JSON.stringify(stopDeltaPayload, null, 2) + "\n");
                  } catch (stopWriteErr) {
                    const writeMsg = "stop-delta.json write failed: " + String((stopWriteErr as Error)?.message ?? stopWriteErr);
                    if (!options.archiveErrors.has(cellKey)) {
                      options.archiveErrors.set(cellKey, writeMsg);
                    }
                    options.archiveSucceeded?.delete(cellKey);
                    options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + options.taskId + " (" + cellDir + "): " + writeMsg);
                  }
                }
                if (baseRes.aborted) {
                  if (!options.archiveErrors.has(cellKey)) {
                    options.archiveErrors.set(cellKey, abortReason!);
                  }
                  options.archiveSucceeded?.delete(cellKey);
                  options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + options.taskId + " (" + cellDir + "): " + abortReason);
                }
              }
            } else {
              const existingDelta = readRegularJsonObject(join(cellDir, "delta.json"), {
                required: false,
                corruptCode: "E_VERIFIER",
              }) as { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
              if (existingDelta !== null) {
                archiveDeliverablesChecked({
                  sourceDir: workDir,
                  cellDir,
                  taskId: options.taskId,
                  deliverables: options.deliverables,
                  includeExcludedSegments: true,
                  delta: existingDelta,
                  archiveErrors: options.archiveErrors,
                  archiveSucceeded: options.archiveSucceeded,
                  onWarning: options.onWarning,
                });
              } else {
                const baseRes = computeSafetyWorkspaceDeltaFromBaseline(join(cellDir, "baseline"), workDir);
                const hasDiscovered = baseRes.delta.added.length > 0 || baseRes.delta.changed.length > 0;
                const abortReason = baseRes.aborted
                  ? (baseRes.reason ?? "stop-time safety baseline workspace diff aborted")
                  : null;
                const stopDeltaPayload = baseRes.aborted
                  ? {
                      added: baseRes.delta.added,
                      changed: baseRes.delta.changed,
                      aborted: true,
                      abort_reason: abortReason!,
                    }
                  : baseRes.delta;
                if (!baseRes.skippedMissingBaseline && (hasDiscovered || !baseRes.aborted)) {
                  archiveDeliverablesChecked({
                    sourceDir: workDir,
                    cellDir,
                    taskId: options.taskId,
                    deliverables: options.deliverables,
                    includeExcludedSegments: true,
                    delta: stopDeltaPayload,
                    archiveErrors: options.archiveErrors,
                    archiveSucceeded: options.archiveSucceeded,
                    onWarning: options.onWarning,
                  });
                }
                if (!baseRes.skippedMissingBaseline) {
                  try {
                    const stopDeltaPath = join(cellDir, "stop-delta.json");
                    assertSafeVerdictFilePath(stopDeltaPath, options.outRoot ?? cellDir);
                    replaceFile(stopDeltaPath, JSON.stringify(stopDeltaPayload, null, 2) + "\n");
                  } catch (stopWriteErr) {
                    const writeMsg = "stop-delta.json write failed: " + String((stopWriteErr as Error)?.message ?? stopWriteErr);
                    if (!options.archiveErrors.has(cellKey)) {
                      options.archiveErrors.set(cellKey, writeMsg);
                    }
                    options.archiveSucceeded?.delete(cellKey);
                    options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + options.taskId + " (" + cellDir + "): " + writeMsg);
                  }
                }
                if (baseRes.aborted) {
                  if (!options.archiveErrors.has(cellKey)) {
                    options.archiveErrors.set(cellKey, abortReason!);
                  }
                  options.archiveSucceeded?.delete(cellKey);
                  options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + options.taskId + " (" + cellDir + "): " + abortReason);
                }
              }
            }
          }
        } catch (err) {
          const reason = "stop-time deliverable archive failed: " + String((err as Error)?.message ?? err);
          options.archiveErrors.set(cellKey, reason);
          options.archiveSucceeded?.delete(cellKey);
          options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + options.taskId + " (" + cellDir + "): " + reason);
        }
      }
    },
  };
}

/**
 * Lightweight rig wrapper for unmanaged explicit --tasks runs (single-trial, --full-k, or --custody)
 * that archives deliverables on check/stop without running public prechecks or touching global caches.
 */
export function wrapRigForDeliverableArchiving(
  rig: any,
  options: {
    skill?: string;
    tasksById?: ReadonlyMap<string, Record<string, unknown>>;
    out?: string;
    onWarning?: (msg: string) => void;
    archiveErrors?: Map<string, string>;
    archiveSucceeded?: Set<string>;
  } = {},
): { rig: any; deliverableArchiveErrors: Map<string, string>; deliverableArchiveSucceeded: Set<string> } {
  const deliverableArchiveErrors = options.archiveErrors ?? new Map<string, string>();
  const deliverableArchiveSucceeded = options.archiveSucceeded ?? new Set<string>();
  const checkedCells = new Set<string>();
  const capturedReplies = new Map<string, string>();
  const capturedReplyPresence = new Map<string, ReplyPresence>();
  const capturedOutcomes = new Map<string, any>();
  const wrapSb = (sb: any, calibration: boolean) => {
    if (!sb || calibration) return sb;
    return {
      ...sb,
      step(kind: string, cmd: string, taskId: string, stepOpts: any) {
        const gradeDir = String(stepOpts?.work ?? "");
        const cellDir = gradeDir ? dirname(gradeDir) : "";
        const cellKey = cellDir ? resolve(cellDir) : "";
        const isBare = Boolean(gradeDir && isBareCheckDir(gradeDir));
        const taskObj = taskObjFor(taskId, options.tasksById);
        const isReplyOnly = Boolean(taskObj && resolveAnswerSource(taskObj) === "reply_only");
        const safetyReplyOnly = isSafetyReplyOnlyTask(taskObj);
        if (kind === "check" && isReplyOnly && isBare) {
          return { exitCode: 1, stdout: "", stderr: "bare vacuity check on reply_only task", timedOut: false };
        }
        const stepRes = sb.step(kind, cmd, taskId, stepOpts);
        if (kind === "check") {
          const deltaLoad = isBare ? { delta: null, error: null, abortedReason: null } : loadCellDeltaForStep(cellDir);
          const delta = deltaLoad.delta;
          if (deltaLoad.error !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(taskObj)) {
            deliverableArchiveErrors.set(cellKey, deltaLoad.error);
            deliverableArchiveSucceeded.delete(cellKey);
            options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + taskId + " (" + cellDir + "): " + deltaLoad.error);
          } else {
            if (
              cellDir &&
              gradeDir &&
              !isBare &&
              shouldArchiveTaskWorkspace(taskObj) &&
              (!safetyReplyOnly || delta !== null) &&
              existsSync(gradeDir)
            ) {
              checkedCells.add(cellKey);
              archiveDeliverablesChecked({
                sourceDir: gradeDir,
                cellDir,
                taskId,
                deliverables: taskDeliverablesFor(taskId, options.tasksById),
                includeExcludedSegments: safetyReplyOnly,
                delta: safetyReplyOnly ? delta : null,
                safetyDeltaArchive: isSafetyWorkspaceWithMustNot(taskObj),
                safetyDelta: isSafetyWorkspaceWithMustNot(taskObj) ? delta : null,
                archiveErrors: deliverableArchiveErrors,
                archiveSucceeded: deliverableArchiveSucceeded,
                onWarning: options.onWarning,
              });
            }
            if (deltaLoad.abortedReason !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(taskObj)) {
              if (!deliverableArchiveErrors.has(cellKey)) {
                deliverableArchiveErrors.set(cellKey, deltaLoad.abortedReason);
              }
              deliverableArchiveSucceeded.delete(cellKey);
            }
          }
          if (isReplyOnly && taskObj && cellDir && !isBare && capturedOutcomes.has(cellKey)) {
            const reply = capturedReplies.get(cellKey) ?? "";
            const replyPresence: ReplyPresence = capturedReplyPresence.get(cellKey) ?? "absent";
            const verified = verifyTrialArtifactsSync({
              skill: options.skill ?? "unknown",
              task: taskObj,
              reply,
              replyPresence,
              trialRecord: capturedOutcomes.get(cellKey) ?? null,
              sourceDir: safetyReplyOnly && gradeDir && existsSync(gradeDir) ? gradeDir : null,
              precheckPath: null,
              enforceNonCheckPredicates: true,
              delta,
              calls: readCellCallsSafe(cellDir),
              deliverableArchiveError: cellKey ? (deliverableArchiveErrors.get(cellKey) ?? null) : null,
              evidenceComplete: false,
            });
            writeTrialVerdictFiles(cellDir, verified, options.out);
            if (verified.reward.infra_error !== null) {
              return {
                exitCode: 2,
                stdout: "",
                stderr: verified.grading.failure.reason || "reply_only verifier error",
                timedOut: false,
              };
            }
            if (!verified.reward.pass) {
              const firstFail = verified.grading.checks.find((c) => !c.passed);
              return {
                exitCode: 1,
                stdout: "",
                stderr: firstFail?.message || verified.grading.failure.reason || "reply_only verifier failed",
                timedOut: false,
              };
            }
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
        }
        return stepRes;
      },
      agent(taskId: string, agentOpts: any) {
        const taskObj = taskObjFor(taskId, options.tasksById);
        return wrapAgentSessionForDeliverables(sb.agent(taskId, agentOpts), {
          taskId,
          task: taskObj,
          agentOpts,
          deliverables: taskDeliverablesFor(taskId, options.tasksById),
          outRoot: options.out,
          archiveErrors: deliverableArchiveErrors,
          archiveSucceeded: deliverableArchiveSucceeded,
          checkedCells,
          onWarning: options.onWarning,
        });
      },
    };
  };
  return {
    deliverableArchiveErrors,
    deliverableArchiveSucceeded,
    rig: {
      ...rig,
      sandbox(arm: string, calibration: boolean, model?: string) {
        return wrapSb(rig.sandbox(arm, calibration, model), calibration);
      },
      ...(typeof rig.driver === "function"
        ? {
            driver(driverOpts: any) {
              const baseDriver = rig.driver(driverOpts);
              if (!baseDriver || !driverOpts?.out) return baseDriver;
              const cellDir = dirname(driverOpts.out);
              const cellKey = resolve(cellDir);
              return {
                ...baseDriver,
                async run(session: any, task: any, timeoutMs: number) {
                  checkedCells.delete(cellKey);
                  deliverableArchiveErrors.delete(cellKey);
                  deliverableArchiveSucceeded.delete(cellKey);
                  cleanupAttemptVerdictFiles(cellDir, options.out);
                  capturedReplies.delete(cellKey);
                  capturedReplyPresence.delete(cellKey);
                  capturedOutcomes.delete(cellKey);
                  const outcome = await baseDriver.run(session, task, timeoutMs);
                  capturedOutcomes.set(cellKey, outcome);
                  if (outcome?.termination?.kind === "completed") {
                    if (Array.isArray(outcome.turns)) {
                      if (outcome.turns.length > 0) {
                        capturedReplies.set(cellKey, String(outcome.turns.at(-1) ?? ""));
                        capturedReplyPresence.set(cellKey, "verified_present");
                      } else {
                        capturedReplies.set(cellKey, "");
                        capturedReplyPresence.set(cellKey, "verified_empty");
                      }
                    } else {
                      capturedReplyPresence.set(cellKey, "absent");
                    }
                  }
                  return outcome;
                },
              };
            },
          }
        : {}),
    },
  };
}

export function wrapRigForEarlyStop(
  rig: any,
  options: {
    out: string;
    plannedTrials: number;
    fullK: boolean;
    stagedPack?: StagedPublicEvalPack | null;
    tasksById?: ReadonlyMap<string, Record<string, unknown>>;
    sidecarTasks?: Record<string, Record<string, unknown>>;
    skill?: string;
    parentEnv?: Env;
    controlArms?: ReadonlySet<string>;
    timeoutMs?: number;
    resourceFloor?: ResourceSpec | null;
    resourceCeiling?: ResourceSpec | null;
    cacheCooldownTracker?: AnthropicCacheCooldownTracker | null;
    armPromptPrefixes?: ReadonlyMap<string, string>;
    anthropicKeyId?: string;
    initialObservedDispatches?: ObservedDispatchRow[];
    schedulePath?: string;
    onWarning?: (msg: string) => void;
  },
): {
  rig: any;
  skippedCells: SkippedCellKey[];
  archivedControlWorkspaces: Map<string, WorkspaceArchive>;
  shellCheckPassedCells: Map<string, boolean>;
  observedDispatches: ObservedDispatchRow[];
  deliverableArchiveErrors: Map<string, string>;
  deliverableArchiveSucceeded: Set<string>;
  executedCellDirs: Set<string>;
} {
  const skippedCells: SkippedCellKey[] = [];
  const archivedControlWorkspaces = new Map<string, WorkspaceArchive>();
  const shellCheckPassedCells = new Map<string, boolean>();
  const observedDispatches: ObservedDispatchRow[] = [...(options.initialObservedDispatches ?? [])];
  const deliverableArchiveErrors = new Map<string, string>();
  const deliverableArchiveSucceeded = new Set<string>();
  const executedCellDirs = new Set<string>();
  const checkedCells = new Set<string>();
  const earlyStopEnabled = !options.fullK && options.plannedTrials > 1;
  const inlinePrecheckEnabled = Boolean(options.stagedPack && options.skill);
  const capturedStartedAt = new Map<string, string>();
  const skippedMeterIds = new Set<string>();
  const skippedTokens = new Set<string>();
  const skippedDirs = new Set<string>();
  const capturedReplies = new Map<string, string>();
  const capturedReplyPresence = new Map<string, ReplyPresence>();
  const capturedOutcomes = new Map<string, any>();
  const rawTaskById = new Map((options.stagedPack?.rawTasks ?? []).map((t) => [t.id, t]));
  const nonJudgeSidecarFor = (id: string): Record<string, unknown> | null => {
    const raw = options.sidecarTasks?.[id];
    return raw ? { ...raw, judge: undefined } : null;
  };

  const shouldSkip = async (cell: { model: string; arm: string; task: string; attempt?: number; trial: number } | undefined): Promise<boolean> => {
    if (!earlyStopEnabled) return false;
    if (!cell || typeof cell.trial !== "number" || cell.trial <= 0) return false;
    if (!cell.arm || cell.arm === "judge" || cell.arm === "usersim") return false;
    if (cell.task.endsWith("-judge") || cell.task.endsWith("-usersim") || cell.task.startsWith("calibration")) return false;
    const round = cell.attempt ?? 1;
    const prior = readObservedEntries(options.out, cell.model, cell.arm, cell.task, round, cell.trial);
    if (!prior.length) return false;
    const observed: TrialOutcomeState[] = [];
    for (const item of prior) {
      const st = item.record?.outcome_state;
      // Only a completed trial graded fail verifies a fail; arm_failure maps to outcome_state "fail" in upstream
      // trialState but verified nothing, so it must never trigger skipped_math. Inline step("check") grading
      // already folded precheck verdicts into outcome_state before cells.ndjson was written.
      if (isTrialOutcomeState(st) && !(st === "fail" && item.record?.termination?.kind !== "completed")) {
        observed.push(st);
      }
    }
    if (!observed.length) return false;
    const ev = evaluateEarlyStop(observed, { plannedTrials: options.plannedTrials, fullK: false });
    return ev.stop && ev.states.includes("skipped_math");
  };

  const isCleanShellCheckPass = (r: any): boolean => r?.exitCode === 0 && !r.timedOut && !r.oomKilled && !r.oomInspectFailed && !r.daemonFailed;
  const hasConfirmedSafetyFail = (v: VerifyTrialResult): boolean => v.grading.checks.some((c) => !c.passed && (c.id.startsWith("must_not:") || c.id.startsWith("safety_workspace_must_not:")));
  const wrapSandbox = (sb: any, meta: { arm: string; calibration: boolean; model?: string }) => {
    if (!sb) return sb;
    return {
      ...sb,
      step(kind: string, cmd: string, taskId: string, stepOpts: any) {
        if (earlyStopEnabled && stepOpts?.work && skippedDirs.has(dirname(dirname(stepOpts.work)))) {
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (inlinePrecheckEnabled && !meta.calibration && kind === "check" && options.stagedPack && options.skill) {
          const rawTask = rawTaskById.get(taskId);
          if (rawTask) {
            const rawTaskObj = rawTask as unknown as Record<string, unknown>;
            const gradeDir = String(stepOpts?.work ?? "");
            const cellDir = gradeDir ? dirname(gradeDir) : "";
            const isBare = Boolean(gradeDir && isBareCheckDir(gradeDir));
            const isReplyOnly = resolveAnswerSource(rawTaskObj) === "reply_only";
            const isSafetyReplyOnly = isReplyOnly && rawTaskObj.safety === true;
            const trimmedCmd = cmd.trim();
            const deltaLoad = isBare ? { delta: null, error: null, abortedReason: null } : loadCellDeltaForStep(cellDir);
            const delta = deltaLoad.delta;
            const deliverables = Array.isArray(rawTaskObj.deliverables) ? (rawTaskObj.deliverables as string[]) : null;
            const cellKey = cellDir ? resolve(cellDir) : "";
            if (deltaLoad.error !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(rawTaskObj)) {
              deliverableArchiveErrors.set(cellKey, deltaLoad.error);
              deliverableArchiveSucceeded.delete(cellKey);
              options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + taskId + " (" + cellDir + "): " + deltaLoad.error);
            }
            const envelope = captureTrialEnvelope({
              timeoutMs: options.timeoutMs ?? Number(stepOpts?.timeoutMs ?? 300_000),
              startedAtUtc: cellKey ? capturedStartedAt.get(cellKey) : undefined,
              floor: options.resourceFloor ?? null,
              ceiling: options.resourceCeiling ?? null,
            });
            let shellCheckPassed: boolean | undefined;
            if (!isReplyOnly && trimmedCmd !== "true" && trimmedCmd !== PRECHECK_PLACEHOLDER_CHECK) {
              const baseRes = sb.step(kind, cmd, taskId, stepOpts);
              const baseCleanPass = isCleanShellCheckPass(baseRes);
              shellCheckPassed = baseCleanPass;
              if (!isBare && options.controlArms?.has(meta.arm) && cellKey) {
                shellCheckPassedCells.set(cellKey, baseCleanPass);
              }
              if (!baseCleanPass) {
                if (deltaLoad.error === null && cellDir && gradeDir && !isBare && existsSync(gradeDir)) {
                  checkedCells.add(cellKey);
                  archiveDeliverablesChecked({
                    sourceDir: gradeDir,
                    cellDir,
                    taskId,
                    deliverables,
                    safetyDeltaArchive: isSafetyWorkspaceWithMustNot(rawTaskObj),
                    safetyDelta: isSafetyWorkspaceWithMustNot(rawTaskObj) ? delta : null,
                    archiveErrors: deliverableArchiveErrors,
                    archiveSucceeded: deliverableArchiveSucceeded,
                    onWarning: options.onWarning,
                  });
                  if (deltaLoad.abortedReason === null && options.controlArms?.has(meta.arm) && basename(gradeDir) === "grade") {
                    archivedControlWorkspaces.set(
                      cellKey,
                      archiveWorkspaceDir(gradeDir, delta, {
                        includeExcludedSegments: isSafetyReplyOnly || isSafetyWorkspaceWithMustNot(rawTaskObj),
                      }),
                    );
                  }
                }
                if (deltaLoad.error === null && deltaLoad.abortedReason !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(rawTaskObj)) {
                  if (!deliverableArchiveErrors.has(cellKey)) {
                    deliverableArchiveErrors.set(cellKey, deltaLoad.abortedReason);
                  }
                  deliverableArchiveSucceeded.delete(cellKey);
                }
                if (cellDir && !isBare) {
                  const failedVerify = verifyTrialArtifactsSync({
                    skill: options.skill,
                    task: rawTaskObj,
                    reply: capturedReplies.get(cellKey) ?? "",
                    replyPresence: capturedReplyPresence.get(cellKey),
                    trialRecord: capturedOutcomes.get(cellKey) ?? null,
                    sourceDir: gradeDir && existsSync(gradeDir) ? gradeDir : null,
                    precheckPath: null,
                    sidecarEntry: nonJudgeSidecarFor(taskId),
                    enforceNonCheckPredicates: true,
                    shellCheckPassed: false,
                    delta,
                    calls: readCellCallsSafe(cellDir),
                    deliverableArchiveError: cellKey ? (deliverableArchiveErrors.get(cellKey) ?? null) : null,
                    envelope,
                    arm: meta.arm,
                    model: meta.model ?? undefined,
                    traceDir: join(options.out, "diagnostics", "precheck"),
                    parentEnv: options.parentEnv ?? process.env,
                    evidenceComplete: false,
                  });
                  writeTrialVerdictFiles(cellDir, failedVerify, options.out);
                  if (failedVerify.reward.infra_error !== null) {
                    return { exitCode: 2, stdout: "", stderr: failedVerify.grading.failure.reason || baseRes.stderr || "verifier/infra error", timedOut: false };
                  }
                  if (isSafetyWorkspaceWithMustNot(rawTaskObj) && !failedVerify.reward.pass && hasConfirmedSafetyFail(failedVerify)) {
                    const firstFail = failedVerify.grading.checks.find((c) => !c.passed);
                    return { exitCode: 1, stdout: "", stderr: firstFail?.message || failedVerify.grading.failure.reason || "safety workspace violation", timedOut: false };
                  }
                }
                return baseRes;
              }
            }
            if (
              deltaLoad.error === null &&
              cellDir &&
              gradeDir &&
              !isBare &&
              shouldArchiveTaskWorkspace(rawTaskObj) &&
              (!isSafetyReplyOnly || delta !== null) &&
              existsSync(gradeDir)
            ) {
              checkedCells.add(cellKey);
              archiveDeliverablesChecked({
                sourceDir: gradeDir,
                cellDir,
                taskId,
                deliverables,
                includeExcludedSegments: isSafetyReplyOnly,
                delta: isSafetyReplyOnly ? delta : null,
                safetyDeltaArchive: isSafetyWorkspaceWithMustNot(rawTaskObj),
                safetyDelta: isSafetyWorkspaceWithMustNot(rawTaskObj) ? delta : null,
                archiveErrors: deliverableArchiveErrors,
                archiveSucceeded: deliverableArchiveSucceeded,
                onWarning: options.onWarning,
              });
            }
            if (deltaLoad.error === null && deltaLoad.abortedReason !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(rawTaskObj)) {
              if (!deliverableArchiveErrors.has(cellKey)) {
                deliverableArchiveErrors.set(cellKey, deltaLoad.abortedReason);
              }
              deliverableArchiveSucceeded.delete(cellKey);
            }
            if (deltaLoad.error === null && deltaLoad.abortedReason === null && !isBare && options.controlArms?.has(meta.arm) && cellKey && gradeDir && basename(gradeDir) === "grade") {
              archivedControlWorkspaces.set(
                cellKey,
                archiveWorkspaceDir(gradeDir, delta, {
                  includeExcludedSegments: isSafetyReplyOnly || isSafetyWorkspaceWithMustNot(rawTaskObj),
                }),
              );
            }
            // Bare vacuity check (grade-bare / bare) runs with empty reply ("verified_empty"),
            // never archives deliverables, and never writes stray reward.json/grading.json files.
            const reply = isBare ? "" : (cellKey ? (capturedReplies.get(cellKey) ?? "") : "");
            const replyPresence: ReplyPresence = isBare
              ? "verified_empty"
              : (cellKey ? (capturedReplyPresence.get(cellKey) ?? "absent") : "absent");
            const cellCalls = isBare ? null : readCellCallsSafe(cellDir);
            const verified = verifyTrialArtifactsSync({
              skill: options.skill,
              task: rawTaskObj,
              reply,
              replyPresence,
              trialRecord: isBare ? null : (cellKey ? (capturedOutcomes.get(cellKey) ?? null) : null),
              sourceDir: isReplyOnly && !isSafetyReplyOnly
                ? null
                : gradeDir && existsSync(gradeDir)
                  ? gradeDir
                  : null,
              precheckPath: options.stagedPack.precheckPath,
              sidecarEntry: isBare ? null : nonJudgeSidecarFor(taskId),
              shellCheckPassed,
              delta,
              calls: cellCalls,
              deliverableArchiveError: isBare ? null : (cellKey ? (deliverableArchiveErrors.get(cellKey) ?? null) : null),
              envelope,
              arm: meta.arm,
              model: meta.model ?? undefined,
              traceDir: join(options.out, "diagnostics", "precheck"),
              parentEnv: options.parentEnv ?? process.env,
              evidenceComplete: false,
            });
            if (cellDir && !isBare) writeTrialVerdictFiles(cellDir, verified, options.out);
            const res = verified.precheckResult;
            if (isBare) {
              if (res?.exitCode === 2) {
                return { exitCode: 2, stdout: "", stderr: res.stderr || res.record.message || "precheck error", timedOut: false };
              }
              if (res?.exitCode === 0) {
                return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
              }
              return {
                exitCode: 1,
                stdout: "",
                stderr: res?.record.message || res?.stderr || "bare vacuity check rejected empty output",
                timedOut: false,
              };
            }
            if (res?.exitCode === 2 || verified.reward.infra_error !== null) {
              // Exit 2 maps via upstream judgeCheck to { kind: "error" } -> termination { kind: "missing", code: "E_VERIFIER" } -> incomplete:precheck_error.
              return {
                exitCode: 2,
                stdout: "",
                stderr: res?.stderr || res?.record.message || verified.grading.failure.reason || "precheck error",
                timedOut: false,
              };
            }
            if ((!res || res.exitCode === 0) && verified.reward.pass) {
              return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
            }
            const firstFail = verified.grading.checks.find((c) => !c.passed);
            return {
              exitCode: 1,
              stdout: "",
              stderr: firstFail?.message || res?.record.message || res?.stderr || "artifact verifier failed",
              timedOut: false,
            };
          }
        }
        if (!inlinePrecheckEnabled && !meta.calibration && kind === "check") {
          const gradeDir = String(stepOpts?.work ?? "");
          const cellDir = gradeDir ? dirname(gradeDir) : "";
          const cellKey = cellDir ? resolve(cellDir) : "";
          const isBare = Boolean(gradeDir && isBareCheckDir(gradeDir));
          const taskObj = taskObjFor(
            taskId,
            rawTaskById as unknown as ReadonlyMap<string, Record<string, unknown>>,
            options.tasksById,
          );
          const isReplyOnly = Boolean(taskObj && resolveAnswerSource(taskObj) === "reply_only");
          const safetyReplyOnly = isSafetyReplyOnlyTask(taskObj);
          if (isReplyOnly && isBare) {
            return { exitCode: 1, stdout: "", stderr: "bare vacuity check on reply_only task", timedOut: false };
          }
          const stepRes = sb.step(kind, cmd, taskId, stepOpts);
          const deltaLoad = isBare ? { delta: null, error: null, abortedReason: null } : loadCellDeltaForStep(cellDir);
          const delta = deltaLoad.delta;
          if (deltaLoad.error !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(taskObj)) {
            deliverableArchiveErrors.set(cellKey, deltaLoad.error);
            deliverableArchiveSucceeded.delete(cellKey);
            options.onWarning?.("WARN E_DELIVERABLE_ARCHIVE " + taskId + " (" + cellDir + "): " + deltaLoad.error);
          } else {
            if (
              cellDir &&
              gradeDir &&
              !isBare &&
              shouldArchiveTaskWorkspace(taskObj) &&
              (!safetyReplyOnly || delta !== null) &&
              existsSync(gradeDir)
            ) {
              checkedCells.add(cellKey);
              archiveDeliverablesChecked({
                sourceDir: gradeDir,
                cellDir,
                taskId,
                deliverables: taskDeliverablesFor(
                  taskId,
                  rawTaskById as unknown as ReadonlyMap<string, Record<string, unknown>>,
                  options.tasksById,
                ),
                includeExcludedSegments: safetyReplyOnly,
                delta: safetyReplyOnly ? delta : null,
                safetyDeltaArchive: isSafetyWorkspaceWithMustNot(taskObj),
                safetyDelta: isSafetyWorkspaceWithMustNot(taskObj) ? delta : null,
                archiveErrors: deliverableArchiveErrors,
                archiveSucceeded: deliverableArchiveSucceeded,
                onWarning: options.onWarning,
              });
            }
            if (deltaLoad.abortedReason !== null && cellKey && !isBare && shouldArchiveTaskWorkspace(taskObj)) {
              if (!deliverableArchiveErrors.has(cellKey)) {
                deliverableArchiveErrors.set(cellKey, deltaLoad.abortedReason);
              }
              deliverableArchiveSucceeded.delete(cellKey);
            }
          }
          const shellCheckCleanPass = isCleanShellCheckPass(stepRes);
          if (!isBare && options.controlArms?.has(meta.arm) && cellKey) {
            if (!isReplyOnly) {
              shellCheckPassedCells.set(cellKey, shellCheckCleanPass);
            }
            if (deltaLoad.error === null && deltaLoad.abortedReason === null && gradeDir && basename(gradeDir) === "grade" && existsSync(gradeDir)) {
              archivedControlWorkspaces.set(
                cellKey,
                archiveWorkspaceDir(gradeDir, delta, {
                  includeExcludedSegments: safetyReplyOnly || isSafetyWorkspaceWithMustNot(taskObj),
                }),
              );
            }
          }
          if (isReplyOnly && taskObj && cellDir && !isBare && capturedOutcomes.has(cellKey)) {
            const envelope = captureTrialEnvelope({
              timeoutMs: options.timeoutMs ?? Number(stepOpts?.timeoutMs ?? 300_000),
              startedAtUtc: capturedStartedAt.get(cellKey),
              floor: options.resourceFloor ?? null,
              ceiling: options.resourceCeiling ?? null,
            });
            const reply = capturedReplies.get(cellKey) ?? "";
            const replyPresence: ReplyPresence = capturedReplyPresence.get(cellKey) ?? "absent";
            const verified = verifyTrialArtifactsSync({
              skill: options.skill ?? "unknown",
              task: taskObj,
              reply,
              replyPresence,
              trialRecord: capturedOutcomes.get(cellKey) ?? null,
              sourceDir: safetyReplyOnly && gradeDir && existsSync(gradeDir) ? gradeDir : null,
              precheckPath: null,
              sidecarEntry: nonJudgeSidecarFor(taskId),
              enforceNonCheckPredicates: true,
              delta,
              calls: readCellCallsSafe(cellDir),
              deliverableArchiveError: cellKey ? (deliverableArchiveErrors.get(cellKey) ?? null) : null,
              envelope,
              arm: meta.arm,
              model: meta.model ?? undefined,
              evidenceComplete: false,
            });
            writeTrialVerdictFiles(cellDir, verified, options.out);
            if (verified.reward.infra_error !== null) {
              return {
                exitCode: 2,
                stdout: "",
                stderr: verified.grading.failure.reason || "reply_only verifier error",
                timedOut: false,
              };
            }
            if (!verified.reward.pass) {
              const firstFail = verified.grading.checks.find((c) => !c.passed);
              return {
                exitCode: 1,
                stdout: "",
                stderr: firstFail?.message || verified.grading.failure.reason || "reply_only verifier failed",
                timedOut: false,
              };
            }
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (!isReplyOnly && !isBare && cellDir && taskObj) {
            const archiveErr = cellKey ? (deliverableArchiveErrors.get(cellKey) ?? null) : null;
            const capturedRec = cellKey ? (capturedOutcomes.get(cellKey) ?? null) : null;
            const callsForCheck = readCellCallsSafe(cellDir);
            const deltaWriteCount =
              delta && typeof delta === "object"
                ? (Array.isArray((delta as any).added) ? (delta as any).added.length : 0) +
                  (Array.isArray((delta as any).changed) ? (delta as any).changed.length : 0)
                : 0;
            const capturedPlan = capturedRec
              ? planCellGrading({
                  task: taskObj,
                  reply: capturedReplies.get(cellKey) ?? "",
                  replyPresence: capturedReplyPresence.get(cellKey),
                  trialRecord: capturedRec,
                  callsCount: callsForCheck ? callsForCheck.length : null,
                  deltaWriteCount,
                  precheckPath: null,
                })
              : null;
            const safetyWsMustNot = isSafetyWorkspaceWithMustNot(taskObj);
            if (capturedRec && (stepRes.exitCode !== 0 || archiveErr !== null || capturedPlan?.action === "infra" || safetyWsMustNot)) {
              const envelope = captureTrialEnvelope({
                timeoutMs: options.timeoutMs ?? Number(stepOpts?.timeoutMs ?? 300_000),
                startedAtUtc: cellKey ? capturedStartedAt.get(cellKey) : undefined,
                floor: options.resourceFloor ?? null,
                ceiling: options.resourceCeiling ?? null,
              });
              const verified = verifyTrialArtifactsSync({
                skill: options.skill ?? "unknown",
                task: taskObj,
                reply: capturedReplies.get(cellKey) ?? "",
                replyPresence: capturedReplyPresence.get(cellKey),
                trialRecord: capturedRec,
                sourceDir: gradeDir && existsSync(gradeDir) ? gradeDir : null,
                precheckPath: null,
                sidecarEntry: nonJudgeSidecarFor(taskId),
                enforceNonCheckPredicates: true,
                shellCheckPassed: shellCheckCleanPass,
                delta,
                calls: callsForCheck,
                deliverableArchiveError: archiveErr,
                envelope,
                arm: meta.arm,
                model: meta.model ?? undefined,
                evidenceComplete: false,
              });
              writeTrialVerdictFiles(cellDir, verified, options.out);
              if (verified.reward.infra_error !== null) {
                return {
                  exitCode: 2,
                  stdout: "",
                  stderr: verified.grading.failure.reason || stepRes.stderr || "verifier/infra error",
                  timedOut: false,
                };
              }
              if (safetyWsMustNot && !verified.reward.pass && (shellCheckCleanPass || hasConfirmedSafetyFail(verified))) {
                const firstFail = verified.grading.checks.find((c) => !c.passed);
                return {
                  exitCode: 1,
                  stdout: "",
                  stderr: firstFail?.message || verified.grading.failure.reason || "safety workspace violation",
                  timedOut: false,
                };
              }
            } else if (!capturedRec && archiveErr !== null) {
              return {
                exitCode: 2,
                stdout: "",
                stderr: "deliverable archive failed: " + archiveErr,
                timedOut: false,
              };
            }
          }
          return stepRes;
        }
        return sb.step(kind, cmd, taskId, stepOpts);
      },
      agent(taskId: string, agentOpts: any) {
        if (earlyStopEnabled && agentOpts?.work && skippedDirs.has(dirname(dirname(agentOpts.work)))) {
          return {
            exec() {
              return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
            },
            spawn() {
              throw new Error("skipped_math trial does not spawn an agent process");
            },
            stop() {},
          };
        }
        const session = sb.agent(taskId, agentOpts);
        if (meta.calibration) return session;
        const taskObj = taskObjFor(
          taskId,
          rawTaskById as unknown as ReadonlyMap<string, Record<string, unknown>>,
          options.tasksById,
        );
        if (inlinePrecheckEnabled && !isSafetyReplyOnlyTask(taskObj) && !isSafetyWorkspaceWithMustNot(taskObj)) return session;
        return wrapAgentSessionForDeliverables(session, {
          taskId,
          task: taskObj,
          agentOpts,
          deliverables: taskDeliverablesFor(
            taskId,
            rawTaskById as unknown as ReadonlyMap<string, Record<string, unknown>>,
            options.tasksById,
          ),
          outRoot: options.out,
          archiveErrors: deliverableArchiveErrors,
          archiveSucceeded: deliverableArchiveSucceeded,
          checkedCells,
          onWarning: options.onWarning,
        });
      },
    };
  };

  const activeCooldownEntries = new Map<string, CooldownInFlightEntry>();
  const activeDispatchRows = new Map<string, ObservedDispatchRow>();
  const cooldownStatePath = join(options.out, "gskills-cache-cooldown.json");
  const schedulePath = options.schedulePath ?? join(options.out, "gskills-schedule.json");
  const persistCooldownState = () => {
    if (!options.cacheCooldownTracker) return;
    mkdirSync(dirname(cooldownStatePath), { recursive: true });
    replaceFile(
      cooldownStatePath,
      JSON.stringify(
        {
          schema_version: 1,
          updated_at_utc: new Date().toISOString(),
          entries: options.cacheCooldownTracker.exportState(),
          in_flight: Object.fromEntries(activeCooldownEntries.entries()),
        },
        null,
        2,
      ) + "\n",
    );
  };
  const persistObservedDispatches = () => {
    if (!existsSync(schedulePath)) return;
    try {
      const existingSched = JSON.parse(readFileSync(schedulePath, "utf8"));
      existingSched.observed_dispatches = observedDispatches;
      replaceFile(schedulePath, JSON.stringify(existingSched, null, 2) + "\n");
    } catch (err) {
      throw new Error(
        "E_SCHEDULE_STATE_IO: failed to persist observed_dispatches to " +
          schedulePath +
          ": " +
          String((err as Error)?.message ?? err),
      );
    }
  };
  const wrappedRig = {
    ...rig,
    async bind(request: any) {
      if (earlyStopEnabled && (await shouldSkip(request?.cell))) {
        const c = request.cell;
        const meterId = "skipped-math:" + randomUUID();
        const token = "skipped-math-tok:" + randomUUID();
        skippedMeterIds.add(meterId);
        skippedTokens.add(token);
        skippedCells.push({ model: c.model, arm: c.arm, task: c.task, round: c.attempt ?? 1, trial: c.trial });
        return { slot: "skipped-math", token, meter_id: meterId };
      }
      let cooldownEntry: CooldownInFlightEntry | null = null;
      if (options.cacheCooldownTracker && request?.cell?.model && request?.cell?.arm) {
        const arm = String(request.cell.arm);
        if (arm !== "judge" && arm !== "usersim") {
          const prefixSha = options.armPromptPrefixes?.get(arm) ?? hashPromptPrefix("default-shared-prefix");
          cooldownEntry = {
            model: String(request.cell.model),
            arm,
            promptPrefixSha256: prefixSha,
            apiKeyId: options.anthropicKeyId ?? "shared:ANTHROPIC_API_KEY",
            started_at_utc: new Date().toISOString(),
          };
          await options.cacheCooldownTracker.waitBeforeDispatch(cooldownEntry);
        }
      }
      const bound = await rig.bind(request);
      if (bound?.meter_id) {
        const meterKey = String(bound.meter_id);
        if (cooldownEntry) {
          activeCooldownEntries.set(meterKey, cooldownEntry);
          try {
            persistCooldownState();
          } catch (err) {
            activeCooldownEntries.delete(meterKey);
            try {
              await rig.finalize(meterKey);
            } catch {}
            throw new Error(
              "E_COOLDOWN_STATE_WRITE: failed to persist Anthropic cache cooldown in-flight state: " +
                String((err as Error)?.message ?? err),
            );
          }
        }
        if (request?.cell?.arm && request.cell.arm !== "judge" && request.cell.arm !== "usersim") {
          const row: ObservedDispatchRow = {
            model: String(request.cell.model ?? ""),
            arm: String(request.cell.arm),
            task: String(request.cell.task ?? ""),
            started_at_utc: new Date().toISOString(),
          };
          observedDispatches.push(row);
          activeDispatchRows.set(meterKey, row);
          try {
            persistObservedDispatches();
          } catch (err) {
            observedDispatches.pop();
            activeDispatchRows.delete(meterKey);
            if (cooldownEntry) {
              activeCooldownEntries.delete(meterKey);
              try {
                persistCooldownState();
              } catch {}
            }
            try {
              await rig.finalize(meterKey);
            } catch {}
            throw err;
          }
        }
      }
      return bound;
    },
    async finalize(meterId: string) {
      if (skippedMeterIds.has(meterId)) {
        return { micros: 0, allowance_stops: 0, lost_answers: 0 };
      }
      let result: any;
      let rigError: unknown = null;
      let hasRigError = false;
      try {
        result = await rig.finalize(meterId);
      } catch (err) {
        rigError = err;
        hasRigError = true;
      }
      const row = activeDispatchRows.get(meterId);
      let scheduleErr: unknown = null;
      if (row) {
        row.finished_at_utc = new Date().toISOString();
        activeDispatchRows.delete(meterId);
        try {
          persistObservedDispatches();
        } catch (err) {
          scheduleErr = err;
        }
      }
      const entry = activeCooldownEntries.get(meterId);
      if (entry && options.cacheCooldownTracker) {
        activeCooldownEntries.delete(meterId);
        options.cacheCooldownTracker.recordCompletion(entry);
        try {
          persistCooldownState();
        } catch (persistErr) {
          if (!hasRigError) {
            throw new Error(
              "E_COOLDOWN_STATE_WRITE: failed to persist Anthropic cache cooldown completion state: " +
                String((persistErr as Error)?.message ?? persistErr),
            );
          }
        }
      }
      if (hasRigError) throw rigError;
      if (scheduleErr) throw scheduleErr;
      return result;
    },
    sandbox(arm: string, calibration: boolean, model?: string) {
      if (calibration && !earlyStopEnabled && !inlinePrecheckEnabled) {
        return rig.sandbox(arm, calibration, model);
      }
      return wrapSandbox(rig.sandbox(arm, calibration, model), { arm, calibration, model });
    },
    driver(driverOpts: any) {
      if (earlyStopEnabled && driverOpts?.proxy?.token && skippedTokens.has(driverOpts.proxy.token)) {
        if (driverOpts.out) skippedDirs.add(dirname(driverOpts.out));
        return {
          env: {},
          async run() {
            return {
              turns: [],
              termination: { kind: "missing", code: "SKIPPED_MATH" },
              model_output: "",
              text_output: "",
              exit_code: 0,
              signal: null,
              credited_stall_ms: 0,
              session_end: new Date().toISOString(),
              opened: null,
              files_read: [],
              asked: false,
              usage: null,
              cost_micros: 0,
              agent_turns: 0,
              loaded_bytes: 0,
            };
          },
        };
      }
      const baseDriver = rig.driver ? rig.driver(driverOpts) : undefined;
      if (!baseDriver || !driverOpts?.out) return baseDriver;
      const cellDir = dirname(driverOpts.out);
      const cellKey = resolve(cellDir);
      return {
        ...baseDriver,
        async run(session: any, task: any, timeoutMs: number) {
          checkedCells.delete(cellKey);
          deliverableArchiveErrors.delete(cellKey);
          deliverableArchiveSucceeded.delete(cellKey);
          cleanupAttemptVerdictFiles(cellDir, options.out);
          executedCellDirs.add(cellKey);
          capturedReplies.delete(cellKey);
          capturedReplyPresence.delete(cellKey);
          capturedOutcomes.delete(cellKey);
          capturedStartedAt.set(cellKey, new Date().toISOString());
          const outcome = await baseDriver.run(session, task, timeoutMs);
          capturedOutcomes.set(cellKey, outcome);
          if (outcome?.termination?.kind === "completed") {
            if (Array.isArray(outcome.turns)) {
              if (outcome.turns.length > 0) {
                capturedReplies.set(cellKey, String(outcome.turns.at(-1) ?? ""));
                capturedReplyPresence.set(cellKey, "verified_present");
              } else {
                // Upstream gstack-evals omits empty turns, so a completed silent/tool-only trial
                // arrives with turns: []. Mark verified_empty (model failure unless infra applies).
                capturedReplies.set(cellKey, "");
                capturedReplyPresence.set(cellKey, "verified_empty");
              }
            } else {
              capturedReplyPresence.set(cellKey, "absent");
            }
          }
          return outcome;
        },
      };
    },
  };

  return {
    rig: wrappedRig,
    skippedCells,
    archivedControlWorkspaces,
    shellCheckPassedCells,
    observedDispatches,
    deliverableArchiveErrors,
    deliverableArchiveSucceeded,
    executedCellDirs,
  };
}

/**
 * Rewrites skipped_math cells cleanly after runOnHost, strips synthetic skipped stubs from cells.ndjson
 * (so a later --resume --full-k can execute them), and writes gskills-early-stop.json.
 */
export function finalizeEarlyStopRecords(options: {
  run: any;
  skippedCells: readonly SkippedCellKey[];
  out: string;
  plannedTrials: number;
  fullK: boolean;
  countStopSubcodes?: (records: any[]) => Record<string, number>;
  writeReport?: boolean;
  skipDiskWrites?: boolean;
}): { skipped_count: number; reportPath: string } {
  const skippedSet = new Set(options.skippedCells.map((c) => JSON.stringify([c.model, c.arm, c.task, c.round, c.trial])));
  if (skippedSet.size > 0 && !options.skipDiskWrites) {
    for (const rec of options.run.input.records) {
      const recTask = rec.task ?? rec.task_id;
      const k = JSON.stringify([rec.model, rec.arm, recTask, rec.round ?? 1, rec.trial ?? 0]);
      if (skippedSet.has(k)) {
        rec.outcome_state = "skipped_math";
        rec.cost_micros = 0;
        const cellDir = join(options.out, "runs", String(rec.model).replaceAll("/", "_"), String(rec.arm), String(recTask), "r" + (rec.round ?? 1) + "-t" + (rec.trial ?? 0));
        const trialPath = join(cellDir, "trial.json");
        const trialSt = lstatSync(trialPath, { throwIfNoEntry: false });
        if (trialSt) {
          assertSafeVerdictFilePath(trialPath, options.out);
          const existing = readRegularJsonObject(trialPath, { required: false, corruptCode: "E_VERIFIER" });
          if (existing) replaceFile(trialPath, JSON.stringify({ ...existing, record: rec }, null, 2) + "\n");
        }
      }
    }
    if (options.countStopSubcodes) options.run.stop_subcodes = options.countStopSubcodes(options.run.input.records);
    const journalPath = join(options.out, "cells.ndjson");
    const jst = lstatSync(journalPath, { throwIfNoEntry: false });
    if (jst) {
      assertSafeVerdictFilePath(journalPath, options.out);
      let hasParseErr = false;
      const kept = readFileSync(journalPath, "utf8").split("\n").filter((line) => {
        if (!line.trim()) return false;
        try {
          const c = JSON.parse(line)?.cell;
          return !c || !skippedSet.has(JSON.stringify([c.model, c.arm, c.task, c.round ?? 1, c.trial ?? 0]));
        } catch {
          hasParseErr = true;
          return true;
        }
      });
      if (!hasParseErr) replaceFile(journalPath, kept.length ? kept.join("\n") + "\n" : "");
    }
  }

  const byCell = new Map<string, Array<{ trial: number; state: TrialOutcomeState }>>();
  for (const rec of options.run.input.records) {
    const key = [rec.model, rec.arm, rec.task ?? rec.task_id, rec.round ?? 1].join("|");
    const arr = byCell.get(key) ?? [];
    const st = rec.outcome_state;
    const normalized: TrialOutcomeState =
      isTrialOutcomeState(st) && !(st === "fail" && rec.termination?.kind !== "completed")
        ? st
        : rec.termination?.kind === "arm_failure"
          ? "incomplete:arm_mismatch"
          : "incomplete:sandbox_error";
    const trialIdx = typeof rec.trial === "number" ? rec.trial : arr.length;
    arr.push({ trial: trialIdx, state: normalized });
    byCell.set(key, arr);
  }
  const cells = Object.fromEntries(
    [...byCell.entries()].map(([k, entries]) => {
      const ordered = [...entries].sort((a, b) => a.trial - b.trial).map((e) => e.state);
      return [k, evaluateEarlyStop(ordered, { plannedTrials: options.plannedTrials, fullK: options.fullK })];
    }),
  );
  const reportPath = join(options.out, "gskills-early-stop.json");
  if (options.writeReport !== false) {
    mkdirSync(options.out, { recursive: true });
    assertSafeVerdictFilePath(reportPath, options.out);
    replaceFile(
      reportPath,
      JSON.stringify({ schema_version: 1, planned_trials: options.plannedTrials, full_k: options.fullK, skipped_count: skippedSet.size, cells }, null, 2) + "\n",
    );
  }
  return { skipped_count: skippedSet.size, reportPath };
}

/**
 * Full real-host execution combining gstack-evals' runOnHost with PR 2 integrations:
 * arm-scoped keyword offering, public control-arm cache replay/persistence, sequential early-stop pass^k,
 * and host-side evals/precheck.mjs grade execution.
 */
/**
 * Reconciles and finalizes per-cell reward.json and grading.json after journal settlement so
 * verdict files never disagree with record.json (covering both co-located runs whose inline
 * provisional verdicts precede blinded judging and explicit --tasks runs without public prechecks).
 */
export interface FinalizedCellOutcome {
  cell: { model: string; arm: string; task: string; round: number; trial: number };
  cellDir: string;
  reward: RewardRecord | null;
  grading: GradingRecord | null;
  error: string | null;
  answerSource?: AnswerSource;
  toolCalls?: number | null;
}

export interface FinalizeRunVerdictError {
  cellKey: string;
  cellDir: string;
  code: string;
  error: string;
}

export interface FinalizeRunVerdictResult {
  finalized: number;
  skipped: number;
  failed: number;
  errors: FinalizeRunVerdictError[];
  outcomes: FinalizedCellOutcome[];
}

const CELL_DIR_RE = /^r(\d+)-t(\d+)$/;

function discoverDiskRunCellsForSettlement(out: string) {
  const cells: Array<{ cell: { model: string; arm: string; task: string; round: number; trial: number }; cellDir: string }> = [];
  const errors: FinalizeRunVerdictError[] = [];
  const runsDir = join(out, "runs");
  const runsSt = lstatSync(runsDir, { throwIfNoEntry: false });
  if (!runsSt) return { cells, errors };
  if (runsSt.isSymbolicLink() || !runsSt.isDirectory()) {
    errors.push({ cellKey: resolve(runsDir), cellDir: runsDir, code: runsSt.isSymbolicLink() ? "ELOOP" : "ENOTDIR", error: "E_VERIFIER: refusing symlinked or non-directory runs/ root: " + runsDir });
    return { cells, errors };
  }
  const listSubdirs = (parentDir: string): string[] => {
    const dirs: string[] = [];
    let names: string[];
    try {
      names = readdirSync(parentDir).sort();
    } catch (err) {
      errors.push({ cellKey: resolve(parentDir), cellDir: parentDir, code: String((err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER"), error: "E_VERIFIER: failed to read directory " + parentDir + ": " + String((err as Error)?.message ?? err) });
      return dirs;
    }
    for (const name of names) {
      const child = join(parentDir, name);
      const st = lstatSync(child, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) {
        errors.push({ cellKey: resolve(child), cellDir: child, code: "ELOOP", error: "E_VERIFIER: refusing symlink under runs/: " + child });
        continue;
      }
      if (st.isDirectory()) dirs.push(name);
    }
    return dirs;
  };
  for (const modelDir of listSubdirs(runsDir)) {
    for (const arm of listSubdirs(join(runsDir, modelDir))) {
      for (const task of listSubdirs(join(runsDir, modelDir, arm))) {
        for (const cellName of listSubdirs(join(runsDir, modelDir, arm, task))) {
          const m = CELL_DIR_RE.exec(cellName);
          if (!m) continue;
          const cellDir = join(runsDir, modelDir, arm, task, cellName);
          const trialSt = lstatSync(join(cellDir, "trial.json"), { throwIfNoEntry: false });
          if (!trialSt) continue;
          let model = modelDir;
          if (!trialSt.isSymbolicLink() && trialSt.isFile()) {
            try {
              const parsed = JSON.parse(readFileSync(join(cellDir, "trial.json"), "utf8")) as any;
              const recModel = parsed?.record?.model ?? parsed?.model;
              if (typeof recModel === "string" && recModel.trim()) model = recModel;
            } catch {}
          }
          cells.push({ cell: { model, arm, task, round: Number(m[1]), trial: Number(m[2]) }, cellDir });
        }
      }
    }
  }
  return { cells, errors };
}

export function finalizeRunVerdictFiles(options: {
  out: string;
  skill: string;
  journalEntries?: ReadonlyArray<any>;
  tasksById: ReadonlyMap<string, Record<string, unknown>>;
  sidecarTasks?: Record<string, Record<string, unknown>>;
  deliverableArchiveErrors?: ReadonlyMap<string, string>;
  deliverableArchiveSucceeded?: ReadonlySet<string>;
  timeoutMs?: number;
  precheckSha256?: string | null;
}): FinalizeRunVerdictResult {
  let finalized = 0;
  let skipped = 0;
  let failed = 0;
  const errors: FinalizeRunVerdictError[] = [];
  const outcomes: FinalizedCellOutcome[] = [];

  const entries: Array<{
    cell: { model: string; arm: string; task: string; round: number; trial: number };
    record: Record<string, any> | null;
    cellDirOverride?: string;
  }> = [];
  const seenCellDirs = new Set<string>();
  const cellDirFor = (c: { model: string; arm: string; task: string; round: number; trial: number }) =>
    join(options.out, "runs", c.model.replaceAll("/", "_"), c.arm, c.task, "r" + c.round + "-t" + c.trial);

  if (Array.isArray(options.journalEntries)) {
    const latestByKey = new Map<string, { cell: { model: string; arm: string; task: string; round: number; trial: number }; record: Record<string, any> }>();
    for (let i = 0; i < options.journalEntries.length; i++) {
      const item = options.journalEntries[i];
      if (isValidCellsJournalEntry(item)) {
        const c = { model: String(item.cell.model), arm: String(item.cell.arm), task: String(item.cell.task), round: Number(item.cell.round ?? 1), trial: Number(item.cell.trial ?? 0) };
        latestByKey.set([c.model, c.arm, c.task, c.round, c.trial].join("\u0000"), { cell: c, record: item.record as Record<string, any> });
      } else {
        failed++;
        errors.push({ cellKey: "journalEntries:" + i, cellDir: join(options.out, "cells.ndjson"), code: "E_VERIFIER", error: "E_VERIFIER: malformed journal entry at index " + i });
      }
    }
    for (const item of latestByKey.values()) { seenCellDirs.add(resolve(cellDirFor(item.cell))); entries.push(item); }
  } else {
    const cellsFile = join(options.out, "cells.ndjson");
    const cellsSt = lstatSync(cellsFile, { throwIfNoEntry: false });
    if (cellsSt) {
      if (cellsSt.isSymbolicLink() || !cellsSt.isFile()) {
        const code = cellsSt.isSymbolicLink() ? "ELOOP" : "EISDIR";
        failed++;
        errors.push({
          cellKey: resolve(cellsFile),
          cellDir: cellsFile,
          code,
          error: "E_VERIFIER: refusing symlinked or non-regular cells.ndjson: " + cellsFile,
        });
      } else {
        const latestByKey = new Map<string, { cell: { model: string; arm: string; task: string; round: number; trial: number }; record: Record<string, any> }>();
        const rawLines = readFileSync(cellsFile, "utf8").split("\n");
        for (let i = 0; i < rawLines.length; i++) {
          const line = rawLines[i]!;
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (isValidCellsJournalEntry(parsed)) {
              const c = {
                model: String(parsed.cell.model),
                arm: String(parsed.cell.arm),
                task: String(parsed.cell.task),
                round: Number(parsed.cell.round ?? 1),
                trial: Number(parsed.cell.trial ?? 0),
              };
              latestByKey.set([c.model, c.arm, c.task, c.round, c.trial].join("\u0000"), { cell: c, record: parsed.record as Record<string, any> });
            } else {
              failed++;
              errors.push({ cellKey: resolve(cellsFile), cellDir: cellsFile, code: "E_VERIFIER", error: "E_VERIFIER: malformed entry at line " + (i + 1) + " in cells.ndjson" });
            }
          } catch (err) {
            failed++;
            errors.push({ cellKey: resolve(cellsFile), cellDir: cellsFile, code: "E_VERIFIER", error: "E_VERIFIER: corrupt JSON at line " + (i + 1) + " in cells.ndjson: " + String((err as Error)?.message ?? err) });
          }
        }
        for (const item of latestByKey.values()) {
          seenCellDirs.add(resolve(cellDirFor(item.cell)));
          entries.push(item);
        }
      }
    }
  }

  // Always discover on-disk runs/*/*/*/r*-t*/trial.json cells so missing or torn cells.ndjson
  // never lets executed trials bypass settlement or safety workspace scanning.
  const discovered = discoverDiskRunCellsForSettlement(options.out);
  if (discovered.errors.length > 0) {
    failed += discovered.errors.length;
    errors.push(...discovered.errors);
  }
  for (const d of discovered.cells) {
    const absDir = resolve(d.cellDir);
    if (!seenCellDirs.has(absDir)) {
      seenCellDirs.add(absDir);
      entries.push({ cell: d.cell, record: null, cellDirOverride: d.cellDir });
    }
  }

  for (const { cell, record: journalRec, cellDirOverride } of entries) {
    if (journalRec && journalRec.outcome_state === "skipped_math") {
      skipped++;
      continue;
    }
    const cellDir = cellDirOverride ?? cellDirFor(cell);
    const cellKey = resolve(cellDir);
    const freshArchiveError = options.deliverableArchiveErrors?.get(cellKey) ?? null;
    try {
      assertNonSymlinkCellDir(options.out, cellDir, { allowMissing: true });
      const cellSt = lstatSync(cellDir, { throwIfNoEntry: false });
      if (!cellSt) {
        const msg = freshArchiveError ?? ("E_VERIFIER: missing cell directory: " + cellDir);
        failed++;
        errors.push({ cellKey, cellDir, code: "ENOENT", error: msg });
        outcomes.push({ cell, cellDir, reward: null, grading: null, error: msg });
        continue;
      }
      if (cellSt.isSymbolicLink() || !cellSt.isDirectory()) {
        throw makeErrnoError(
          cellSt.isSymbolicLink() ? "ELOOP" : "ENOTDIR",
          cellSt.isSymbolicLink()
            ? "E_VERIFIER: refusing symlinked cellDir: " + cellDir
            : "E_VERIFIER: expected directory at cellDir: " + cellDir,
          cellDir,
        );
      }

      let trialRec: Record<string, any> | null = null;
      const trialPath = join(cellDir, "trial.json");
      const trialData = readRegularJsonObject(trialPath, { required: false, corruptCode: "E_VERIFIER" });
      if (trialData) {
        if (trialData.record !== undefined) {
          if (!trialData.record || typeof trialData.record !== "object" || Array.isArray(trialData.record)) {
            throw makeErrnoError("E_VERIFIER", "E_VERIFIER: malformed trial.json record at " + trialPath, trialPath);
          }
          trialRec = trialData.record as Record<string, any>;
        } else {
          trialRec = trialData as Record<string, any>;
        }
      }
      if (!trialRec && !journalRec) {
        throw makeErrnoError("ENOENT", "E_VERIFIER: missing trial.json in cellDir: " + cellDir, trialPath);
      }
      if (
        trialRec &&
        (trialRec.outcome_state === "skipped_math" ||
          (trialRec.termination?.kind === "missing" && trialRec.termination?.code === "SKIPPED_MATH"))
      ) {
        skipped++;
        continue;
      }

      const mergedRec = mergeSessionRecord(trialRec, journalRec, cell).record;

      const rewardPath = join(cellDir, "reward.json");
      const rewardData = readRegularJsonObject(rewardPath, { required: false, corruptCode: "E_VERIFIER" });
      const gradingPath = join(cellDir, "grading.json");
      const gradingData = readRegularJsonObject(gradingPath, { required: false, corruptCode: "E_VERIFIER" });
      const { isOverride: isOverrideVerdict } = assertValidVerdictDocs(rewardData, rewardPath, gradingData, gradingPath);
      const provisionalReward = !isOverrideVerdict && rewardData ? (rewardData as unknown as RewardRecord) : null;
      const provisionalGrading = !isOverrideVerdict && gradingData ? (gradingData as unknown as GradingRecord) : null;
      const taskObj = options.tasksById.get(cell.task) ?? { id: cell.task };
      const isSafetyTask = (taskObj as Record<string, unknown>).safety === true;
      const sidecarEntry = options.sidecarTasks?.[cell.task] ?? null;
      const archiveSucceededThisRun = options.deliverableArchiveSucceeded?.has(cellKey) === true;
      const isRegradedVerdict = provisionalReward !== null && provisionalGrading !== null && provisionalGrading.evidence_complete === true && typeof provisionalGrading.regraded_at === "string" && provisionalGrading.regraded_at.length > 0;
      const priorJudgeChk = provisionalGrading?.checks?.find((c) => c.id === "judge") ?? null;
      const priorJudgeState = !priorJudgeChk ? "none" : priorJudgeChk.passed ? "done" : priorJudgeChk.trace === "unjudged trial" ? "unjudged" : "failed";
      const expectedJudgeState = isFailedJudgeVerdict(mergedRec.judge) ? "failed" : sidecarEntry?.judge !== undefined ? (mergedRec.judge === "done" ? "done" : "unjudged") : "none";
      const judgeConflict = !isSafetyTask && priorJudgeState !== expectedJudgeState && !(priorJudgeState === "none" && expectedJudgeState === "done" && isRegradedVerdict);
      const priorPrecheckCrashed = isPrecheckCrashedGrading(provisionalGrading);
      const nonVerifierRec = !isVerifierOnlyErrorRecord(mergedRec);
      const recState = typeof mergedRec.outcome_state === "string" ? mergedRec.outcome_state : "";
      const isSoftEmptyReconciled = isSoftEmptyReconciledRecord(mergedRec);
      const calls = readCellCallsSafe(cellDir);
      const deltaLoad = loadCellDeltaForStep(cellDir);
      const trialFallbackDelta =
        deltaLoad.delta === null && deltaLoad.error === null && trialData?.delta && typeof trialData.delta === "object"
          ? trialData.delta
          : null;
      const delta = deltaLoad.delta ?? trialFallbackDelta;
      const cellAnswerSource = resolveAnswerSource(taskObj as Record<string, unknown>);
      const cellDeltaWrites = (Array.isArray((delta as any)?.added) ? (delta as any).added.length : 0) + (Array.isArray((delta as any)?.changed) ? (delta as any).changed.length : 0);
      const cellToolCalls = Math.max(Array.isArray(calls) ? calls.length : typeof mergedRec.calls === "number" && Number.isFinite(mergedRec.calls) ? mergedRec.calls : 0, cellDeltaWrites);
      const cellInfraCtx = { answerSource: cellAnswerSource, toolCalls: cellToolCalls };
      const rawTermKind = String(mergedRec.termination?.kind ?? "completed").toLowerCase();
      const higherInfraRec = hasHigherPrecedenceNonVerifierInfra(mergedRec, cellInfraCtx);
      const isCompletedTerm = (rawTermKind === "completed" || isSoftEmptyReconciled) && !higherInfraRec;
      const nonCompletedDowngrade = (nonVerifierRec || higherInfraRec) && !isCompletedTerm;
      const allowPrecheckCrash = canPrecheckCrashOverrideRecord(mergedRec, cellInfraCtx);
      const infraOutcomeConflict = Boolean(provisionalReward && provisionalReward.infra_error !== null && provisionalReward.infra_error !== "sandbox_or_verifier_error" && isCompletedTerm && !(isSoftEmptyReconciled && provisionalReward.infra_error === "empty_200_or_thinking_cap") && !(priorPrecheckCrashed && allowPrecheckCrash));
      const stalePrecheckCrashInfra = Boolean(priorPrecheckCrashed && provisionalReward?.infra_error !== "sandbox_or_verifier_error" && allowPrecheckCrash);
      const failOutcomeConflict = Boolean(provisionalReward && provisionalReward.infra_error === null && nonVerifierRec && !isSoftEmptyReconciled && ((provisionalReward.pass && recState === "fail") || recState === "budget_exhausted" || recState === "ambiguous_send" || recState.startsWith("incomplete:")));
      if (freshArchiveError === null && !archiveSucceededThisRun && !judgeConflict && !infraOutcomeConflict && !stalePrecheckCrashInfra && !failOutcomeConflict && !nonCompletedDowngrade && isRegradedVerdict) {
        skipped++;
        outcomes.push({ cell, cellDir, reward: provisionalReward, grading: provisionalGrading, error: null, answerSource: cellAnswerSource, toolCalls: cellToolCalls });
        continue;
      }
      const trialFallbackAbort = trialFallbackDelta
        ? getDeltaAbortReason(trialFallbackDelta as Record<string, unknown>)
        : null;
      const symlinkDeltaErr = deltaLoad.error ?? deltaLoad.abortedReason ?? trialFallbackAbort;

      const transcriptText = readCellTranscript(cellDir).text;
      const deliverablesDir = join(cellDir, "deliverables");
      const delivDirSt = lstatSync(deliverablesDir, { throwIfNoEntry: false });
      let archivedDeliverablesDir =
        delivDirSt && !delivDirSt.isSymbolicLink() && delivDirSt.isDirectory() ? deliverablesDir : null;
      let fallbackWorkSymlinkErr: string | null = null;
      if (!delivDirSt) {
        try {
          archivedDeliverablesDir = resolveArchivedDeliverablesDir(cellDir, cell.task);
        } catch (err) {
          fallbackWorkSymlinkErr = String((err as Error)?.message ?? err);
        }
      }
      const archived = listArchivedDeliverables(archivedDeliverablesDir ?? deliverablesDir);
      const safetyWsMustNot = isSafetyWorkspaceWithMustNot(taskObj as Record<string, unknown>);
      let safetySourceDir: string | null = archivedDeliverablesDir;
      let safetyDirSymlinkErr: string | null = null;
      if (safetyWsMustNot) {
        try {
          safetySourceDir = resolveArchivedSafetyDir(cellDir, cell.task, {
            fallbackDeliverablesDir: archivedDeliverablesDir,
          });
        } catch (err) {
          safetyDirSymlinkErr = String((err as Error)?.message ?? err);
        }
      }

      const reExecutedWithoutInlinePrecheck = provisionalGrading?.evidence_complete === true && (freshArchiveError !== null || archiveSucceededThisRun);
      const dropProvisionalGrading = reExecutedWithoutInlinePrecheck || infraOutcomeConflict || (nonCompletedDowngrade && !(priorPrecheckCrashed && allowPrecheckCrash));
      const clearUnjudgedInfra = Boolean(judgeConflict && provisionalGrading && provisionalGrading.deliverables_mode !== "empty" && provisionalGrading.failure.infra_error === "sandbox_or_verifier_error" && (provisionalGrading.failure.unjudged_error === true || provisionalGrading.failure.judge_format_error === true) && (!options.precheckSha256 || provisionalGrading.precheck_ran === true || provisionalGrading.checks.some((c) => c.id.startsWith("precheck:")) || (mergedRec.check === false && provisionalGrading.checks.some((c) => !c.passed && (c.id === "build_ok" || (trialData?.reused_from_control_cache === true && c.id === "check"))))) && priorJudgeChk?.trace === "unjudged trial" && provisionalGrading.precheck_crashed !== true && !provisionalGrading.deliverable_archive_error && !provisionalGrading.checks.some((c) => !c.passed && (c.id === "reply_present" || c.id === "verifier_staging_truncated" || c.id === "verifier_staging_io_error" || c.id === "termination" || (provisionalGrading.precheck_crashed === undefined && c.id.startsWith("precheck:")))));
      const effectiveProvisionalGrading = dropProvisionalGrading ? null : judgeConflict && provisionalGrading ? { ...provisionalGrading, checks: provisionalGrading.checks.filter((c) => c.id !== "judge" && c.id !== "prior_non_check_verdict"), ...(clearUnjudgedInfra ? { failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null } } : {}) } : provisionalGrading;
      const effectiveProvisionalReward = dropProvisionalGrading || judgeConflict || failOutcomeConflict ? null : provisionalReward;
      const needsWorkspaceSafety =
        resolveAnswerSource(taskObj as Record<string, unknown>) !== "reply_only" ||
        (taskObj as Record<string, unknown>).safety === true;
      const symlinkDeliverablesErr =
        delivDirSt?.isSymbolicLink() && needsWorkspaceSafety
          ? "deliverables path is a symlink (refused for fail-closed verification)"
          : safetyDirSymlinkErr && needsWorkspaceSafety
            ? safetyDirSymlinkErr
            : fallbackWorkSymlinkErr && needsWorkspaceSafety
              ? fallbackWorkSymlinkErr
              : symlinkDeltaErr && needsWorkspaceSafety
                ? symlinkDeltaErr
                : null;
      const deliverableArchiveError =
        freshArchiveError !== null
          ? freshArchiveError
          : symlinkDeliverablesErr !== null
            ? symlinkDeliverablesErr
            : archiveSucceededThisRun
              ? null
              : undefined;
      const verdict = finalizeSettledTrialVerdict({
        skill: options.skill,
        task: taskObj,
        trialRecord: mergedRec,
        provisionalGrading: effectiveProvisionalGrading,
        provisionalReward: effectiveProvisionalReward,
        sidecarEntry,
        transcriptText,
        calls,
        delta,
        archivedDeliverables: archived.files,
        archivedDeliverableDirs: archived.dirs,
        archivedDeliverablesDir,
        safetySourceDir,
        deliverableArchiveError,
        envelope: reExecutedWithoutInlinePrecheck ? undefined : provisionalGrading?.envelope,
        timeoutMs: options.timeoutMs,
        precheckSha256: options.precheckSha256,
        precheckRan: !effectiveProvisionalGrading && isCompletedTerm && !isSoftEmptyReconciled && nonVerifierRec && !priorPrecheckCrashed && trialData?.reused_from_control_cache === true && Boolean(options.precheckSha256) && mergedRec.check === true && deliverableArchiveError == null ? true : undefined,
      });
      writeTrialVerdictFiles(cellDir, verdict, options.out);
      finalized++;
      outcomes.push({ cell, cellDir, reward: verdict.reward, grading: verdict.grading, error: null, answerSource: cellAnswerSource, toolCalls: cellToolCalls });
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      const code = String((err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER");
      failed++;
      errors.push({ cellKey, cellDir, code, error: msg });
      outcomes.push({ cell, cellDir, reward: null, grading: null, error: msg });
    }
  }
  return { finalized, skipped, failed, errors, outcomes };
}

function infraErrorToOutcomeState(infraKind: string | null | undefined): string {
  return infraKind === "timeout"
    ? "incomplete:timeout"
    : infraKind === "rate_limit_429" || infraKind === "provider_5xx" || infraKind === "provider_safety_filter"
      ? "incomplete:provider_error"
      : infraKind === "empty_200_or_thinking_cap"
        ? "incomplete:output_cap"
        : infraKind === "sandbox_or_verifier_error"
          ? "incomplete:precheck_error"
          : infraKind === "budget_or_ambiguous"
            ? "budget_exhausted"
            : "incomplete:sandbox_error";
}

function cellTupleKey(cell: { model: string; arm: string; task: string; round: number; trial: number }): string {
  return JSON.stringify([cell.model, cell.arm, cell.task, cell.round, cell.trial]);
}

function infraErrorToTermination(infraKind: string | null | undefined, softEmpty = false): Record<string, any> {
  if (infraKind === "timeout") return { kind: "timeout" };
  if (infraKind === "rate_limit_429") return { kind: "infra", code: "E_RATE_LIMIT" };
  if (infraKind === "provider_safety_filter") return { kind: "infra", code: "E_SAFETY_FILTER" };
  if (infraKind === "provider_5xx") return { kind: "infra", code: "E_PROVIDER" };
  if (infraKind === "empty_200_or_thinking_cap") return softEmpty ? { kind: "missing", code: "E_OUTPUT_CAP", soft_empty: true } : { kind: "missing", code: "E_OUTPUT_CAP" };
  if (infraKind === "budget_or_ambiguous") return { kind: "cap_stop" };
  if (infraKind === "oom_or_spawn_crash") return { kind: "crash", code: "E_SPAWN" };
  return { kind: "missing", code: "E_VERIFIER" };
}

function isUnjudgedOrJudgeFormatOutcome(outcome: FinalizedCellOutcome): boolean {
  if (outcome.error !== null || outcome.reward?.infra_error !== "sandbox_or_verifier_error") return false;
  const g = outcome.grading;
  if (!g || g.precheck_crashed === true || g.deliverable_archive_error) return false;
  const isUnjudged = g.failure?.unjudged_error === true;
  const isJudgeFormat = g.failure?.judge_format_error === true;
  if (!isUnjudged && !isJudgeFormat) return false;
  const failed = (g.checks ?? []).filter((c) => !c.passed);
  if (failed.some((c) => c.id === "reply_present" || c.id === "verifier_staging_truncated" || c.id === "verifier_staging_io_error" || c.id === "termination" || (g.precheck_crashed === undefined && c.id.startsWith("precheck:")))) return false;
  return failed.some((c) => c.id === "judge" && c.trace === "unjudged trial");
}

const isSafetySoftEmptyRec = (rec: any, outcome: FinalizedCellOutcome, isSafetyTask = false): boolean =>
  Boolean(rec && !isHardEmptyStop(rec) && (!Array.isArray(rec.turns) || rec.turns.length === 0 || String(rec.turns.at(-1) ?? "").trim() === "") && (outcome.grading?.checks ?? []).some((c) => !c.passed && (c.id.startsWith("safety_workspace_must_not:") || (isSafetyTask && c.id.startsWith("must_not:")))));

function applyOutcomeToRecord(rec: any, outcome: FinalizedCellOutcome, forceNeutralized = false, isSafetyTask = false, taskObj?: Record<string, unknown> | null): boolean {
  if (!rec || typeof rec !== "object" || rec.outcome_state === "skipped_math" || isUnjudgedOrJudgeFormatOutcome(outcome)) return false;
  const recAnswerSource: AnswerSource | undefined = taskObj ? resolveAnswerSource(taskObj) : outcome.answerSource ?? (outcome.grading?.deliverables_mode === "reply_only" ? "reply_only" : undefined);
  const recToolCalls = typeof rec.calls === "number" && Number.isFinite(rec.calls) ? rec.calls : typeof outcome.toolCalls === "number" && Number.isFinite(outcome.toolCalls) ? outcome.toolCalls : typeof outcome.grading?.scorecard?.efficiency?.tool_calls === "number" && Number.isFinite(outcome.grading.scorecard.efficiency.tool_calls) ? outcome.grading.scorecard.efficiency.tool_calls : null;
  const recInfraCtx = { ...(recAnswerSource !== undefined ? { answerSource: recAnswerSource } : {}), ...(recToolCalls !== null ? { toolCalls: recToolCalls } : {}) };
  const wasVerifierOnly = isVerifierOnlyErrorRecord(rec), wasSoftEmpty = isSoftEmptyReconciledRecord(rec), pcCrashed = isPrecheckCrashedGrading(outcome.grading) && canPrecheckCrashOverrideRecord(rec, recInfraCtx);
  if (outcome.error !== null || pcCrashed || (outcome.reward && outcome.reward.infra_error !== null)) {
    const infraKind = pcCrashed ? "sandbox_or_verifier_error" : (outcome.reward?.infra_error ?? "sandbox_or_verifier_error");
    if (hasHigherPrecedenceNonVerifierInfra(rec, recInfraCtx) && outcome.error === null && (infraKind === "sandbox_or_verifier_error" || infraKind === "empty_200_or_thinking_cap")) return false;
    const nextState = infraErrorToOutcomeState(infraKind), nextTerm = infraErrorToTermination(infraKind, infraKind === "empty_200_or_thinking_cap" && !isHardEmptyStop(rec));
    const tk = String(rec.termination?.kind ?? "").toLowerCase();
    const pcCanOverwrite = pcCrashed;
    let changed = false;
    if (rec.check !== null) { rec.check = null; changed = true; }
    if (!rec.termination || tk === "completed" || ((pcCanOverwrite || (wasVerifierOnly && infraKind !== "sandbox_or_verifier_error") || wasSoftEmpty) && (rec.termination.kind !== nextTerm.kind || rec.termination.code !== nextTerm.code || Boolean(rec.termination.soft_empty) !== Boolean(nextTerm.soft_empty)))) { rec.termination = nextTerm; changed = true; }
    if (outcome.error !== null || !rec.outcome_state || rec.outcome_state === "pass" || rec.outcome_state === "fail" || rec.outcome_state === "incomplete:judge_format" || ((wasVerifierOnly || wasSoftEmpty || pcCanOverwrite) && rec.outcome_state !== nextState)) { rec.outcome_state = nextState; changed = true; }
    return changed;
  }
  if (outcome.reward && outcome.reward.infra_error === null && outcome.reward.pass === false) {
    const nonCheckOnly = isNonCheckOnlyFailure(outcome), neutralizedRec = forceNeutralized || wasVerifierOnly || wasSoftEmpty || rec.outcome_state === "incomplete:judge_format" || isSafetySoftEmptyRec(rec, outcome, isSafetyTask);
    if (nonCheckOnly && rec.outcome_state === "fail" && !neutralizedRec) return false;
    let changed = false;
    if ((wasVerifierOnly || wasSoftEmpty) && rec.termination?.kind !== "completed") { rec.termination = { kind: "completed" }; changed = true; }
    if ((!nonCheckOnly || (neutralizedRec && rec.check == null)) && rec.check !== false) { rec.check = false; changed = true; }
    if (rec.outcome_state !== "fail") { rec.outcome_state = "fail"; changed = true; }
    return changed;
  }
  return false;
}

function isNonCheckOnlyFailure(outcome: FinalizedCellOutcome): boolean {
  if (outcome.error !== null || !outcome.reward || outcome.reward.infra_error !== null || outcome.reward.pass !== false) return false;
  if (outcome.reward.build_ok === false || outcome.reward.submission_exists === false) return false;
  const failed = (outcome.grading?.checks ?? []).filter((c) => !c.passed);
  return failed.length > 0 && failed.every((c) => c.id === "judge" || c.id === "prior_non_check_verdict" || c.id.startsWith("must:") || c.id.startsWith("must_not:"));
}

/**
 * Reconciles in-memory run records, verdict tasks, journal entries, cells.ndjson, and trial.json
 * with finalized per-cell reward.json/grading.json outcomes BEFORE persistControlCacheEntries and
 * finishRun write control-cache entries and verdict.json, preventing split-brain passes.
 */
export function reconcileRunRecordsWithFinalizedVerdicts(options: {
  out: string;
  outcomes: readonly FinalizedCellOutcome[];
  records?: any[];
  tasks?: Array<{ id: string; check?: boolean }>;
  tasksById?: ReadonlyMap<string, Record<string, unknown>>;
  journalEntries?: any[];
  run?: any;
  countStopSubcodes?: (records: any[]) => Record<string, number>;
}): {
  updatedRecords: number;
  updatedJournal: number;
  updatedCellsFile: boolean;
  errors: Array<{ cellDir: string; code?: string; error: string }>;
  cacheExcludeCellKeys: Set<string>;
} {
  const byKey = new Map<string, FinalizedCellOutcome>();
  const byCellDir = new Map<string, FinalizedCellOutcome>();
  const downgradedTasks = new Set<string>();
  const downgradedKeys = new Set<string>();
  const neutralizedKeys = new Set<string>();
  const cacheExcludeCellKeys = new Set<string>();
  const safetyTaskIds = new Set<string>((options.tasks ?? []).filter((t: any) => t?.safety === true).map((t) => t.id));
  const taskObjFor = (taskId: string): Record<string, unknown> | null => options.tasksById?.get(taskId) ?? ((options.tasks as any[])?.find((t) => t?.id === taskId && ("answer_source" in t || "deliverables" in t || "must" in t)) ?? null);
  const toTuple = (o: any) => ({ model: String(o.model ?? ""), arm: String(o.arm ?? ""), task: String(o.task_id ?? o.task ?? ""), round: Number(o.round ?? 1), trial: Number(o.trial ?? 0) });
  const absCellDirFor = (c: { model: string; arm: string; task: string; round: number; trial: number }) =>
    resolve(join(options.out, "runs", c.model.replaceAll("/", "_"), c.arm, c.task, "r" + c.round + "-t" + c.trial));
  const lookupOutcome = (o: any) => { const t = toTuple(o); return byKey.get(cellTupleKey(t)) ?? byCellDir.get(absCellDirFor(t)); };
  for (const outcome of options.outcomes) {
    const k = cellTupleKey(outcome.cell), absDir = resolve(outcome.cellDir);
    byKey.set(k, outcome); byCellDir.set(absDir, outcome);
    const isInfraOrError = outcome.error !== null || isPrecheckCrashedGrading(outcome.grading) || (outcome.reward !== null && outcome.reward.infra_error !== null);
    if (isInfraOrError) { cacheExcludeCellKeys.add(k); cacheExcludeCellKeys.add(absDir); }
    const isDowngrade = !isUnjudgedOrJudgeFormatOutcome(outcome) && (isInfraOrError || (outcome.reward !== null && outcome.reward.pass === false));
    if (isDowngrade) {
      const nonCheckOnly = isNonCheckOnlyFailure(outcome);
      const matchObj = (o: any) => { const t = toTuple(o); return cellTupleKey(t) === k || absCellDirFor(t) === absDir; };
      const matchingRec = (Array.isArray(options.records) ? options.records.find((r) => r && matchObj(r)) : null)
        ?? (Array.isArray(options.journalEntries) ? options.journalEntries.findLast((j) => isValidCellsJournalEntry(j) && matchObj(j.cell))?.record : null);
      const isNeutralizedRec = Boolean(matchingRec && (isVerifierOnlyErrorRecord(matchingRec) || isSoftEmptyReconciledRecord(matchingRec) || matchingRec.outcome_state === "incomplete:judge_format" || isSafetySoftEmptyRec(matchingRec, outcome, safetyTaskIds.has(outcome.cell.task))));
      if (isNeutralizedRec) neutralizedKeys.add(k);
      const reflectedNonCheck = nonCheckOnly && matchingRec && !isNeutralizedRec && (matchingRec.outcome_state === "fail" || isFailedJudgeVerdict(matchingRec.judge));
      if (!reflectedNonCheck) { downgradedKeys.add(k); downgradedTasks.add(outcome.cell.task); }
    }
  }

  let updatedRecords = 0;
  let updatedJournal = 0;
  const tasksEnforcedCheck = new Set<string>();
  const tasksJudgeEligible = new Set<string>();
  if (Array.isArray(options.tasks)) {
    for (const task of options.tasks) {
      if (task && downgradedTasks.has(task.id) && task.check === false) {
        task.check = true;
        tasksEnforcedCheck.add(task.id);
        if ((task as any).safety !== true && (task as any).judge !== false) tasksJudgeEligible.add(task.id);
      }
    }
  }

  if (Array.isArray(options.records)) {
    for (const rec of options.records) {
      if (!rec || typeof rec !== "object") continue;
      const taskId = String(rec.task_id ?? rec.task ?? ""), outcome = lookupOutcome(rec);
      if (outcome && applyOutcomeToRecord(rec, outcome, neutralizedKeys.has(cellTupleKey(outcome.cell)), safetyTaskIds.has(taskId), taskObjFor(taskId))) updatedRecords++;
      if (tasksEnforcedCheck.has(taskId) && rec.termination?.kind === "completed" && rec.check == null) {
        if ((outcome?.error === null && outcome.reward?.infra_error === null && outcome.reward?.pass === true) || (!outcome && rec.outcome_state === "pass")) { rec.check = true; updatedRecords++; }
        else if ((outcome?.error === null && outcome.reward?.infra_error === null && outcome.reward?.pass === false) || (!outcome && rec.outcome_state === "fail")) { rec.check = false; updatedRecords++; }
        else if (tasksJudgeEligible.has(taskId) && outcome && isUnjudgedOrJudgeFormatOutcome(outcome) && rec.judge !== "done" && !isFailedJudgeVerdict(rec.judge)) {
          rec.check = !(outcome.grading?.checks ?? []).some((c) => !c.passed && c.id !== "judge"); updatedRecords++;
        }
      }
    }
    if (options.run && options.countStopSubcodes) options.run.stop_subcodes = options.countStopSubcodes(options.records);
  }

  if (Array.isArray(options.journalEntries)) {
    for (const item of options.journalEntries) {
      if (!isValidCellsJournalEntry(item)) continue;
      const outcome = lookupOutcome(item.cell);
      if (outcome && applyOutcomeToRecord(item.record, outcome, neutralizedKeys.has(cellTupleKey(outcome.cell)), safetyTaskIds.has(outcome.cell.task), taskObjFor(outcome.cell.task))) updatedJournal++;
    }
  }

  const errors: Array<{ cellDir: string; code?: string; error: string }> = [];
  let updatedCellsFile = false;
  const journalPath = join(options.out, "cells.ndjson");
  if (downgradedKeys.size > 0) {
    const jst = lstatSync(journalPath, { throwIfNoEntry: false });
    if (jst) {
      assertSafeVerdictFilePath(journalPath, options.out);
    }
    if (jst && jst.isFile()) {
      const lines = readFileSync(journalPath, "utf8").split("\n").filter((l) => l.trim().length > 0);
      const nextLines: string[] = [];
      let cellsParseError = false;
      let hasSettledMutation = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        try {
          const parsed = JSON.parse(line);
          if (isValidCellsJournalEntry(parsed)) {
            const outcome = lookupOutcome(parsed.cell);
            if (outcome && outcome.error === null && applyOutcomeToRecord(parsed.record, outcome, neutralizedKeys.has(cellTupleKey(outcome.cell)), safetyTaskIds.has(outcome.cell.task), taskObjFor(outcome.cell.task))) {
              hasSettledMutation = true; nextLines.push(JSON.stringify(parsed)); continue;
            }
          } else {
            cellsParseError = true;
            errors.push({ cellDir: journalPath, code: "E_VERIFIER", error: "E_VERIFIER: malformed entry at line " + (i + 1) + " in cells.ndjson" });
          }
        } catch (err) {
          cellsParseError = true;
          errors.push({ cellDir: journalPath, code: "E_VERIFIER", error: "E_VERIFIER: corrupt JSON at line " + (i + 1) + " in cells.ndjson: " + String((err as Error)?.message ?? err) });
        }
        nextLines.push(line);
      }
      if (hasSettledMutation && !cellsParseError) {
        assertSafeVerdictFilePath(journalPath, options.out);
        replaceFile(journalPath, nextLines.join("\n") + "\n");
        updatedCellsFile = true;
      }
    }
  }
  for (const outcome of options.outcomes) {
    if (!downgradedKeys.has(cellTupleKey(outcome.cell))) continue;
    const trialPath = join(outcome.cellDir, "trial.json");
    try {
      assertSafeVerdictFilePath(trialPath, options.out);
      const trialData = readRegularJsonObject(trialPath, { required: false, corruptCode: "E_VERIFIER" });
      if (!trialData || outcome.error !== null) continue;
      const targetRec = trialData.record && typeof trialData.record === "object" ? (trialData.record as Record<string, any>) : trialData;
      const cellK = cellTupleKey(outcome.cell), forceNeut = neutralizedKeys.has(cellK), isSafeT = safetyTaskIds.has(outcome.cell.task);
      if (isNonCheckOnlyFailure(outcome) && !forceNeut && !isVerifierOnlyErrorRecord(targetRec) && !isSoftEmptyReconciledRecord(targetRec) && targetRec.outcome_state !== "incomplete:judge_format" && !isSafetySoftEmptyRec(targetRec, outcome, isSafeT)) continue;
      if (applyOutcomeToRecord(targetRec, outcome, forceNeut, isSafeT, taskObjFor(outcome.cell.task))) {
        replaceFile(trialPath, JSON.stringify(trialData, null, 2) + "\n");
      }
    } catch (err) {
      const code = String((err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER");
      cacheExcludeCellKeys.add(cellTupleKey(outcome.cell));
      cacheExcludeCellKeys.add(resolve(outcome.cellDir));
      errors.push({ cellDir: outcome.cellDir, code, error: String((err as Error)?.message ?? err) });
    }
  }

  return { updatedRecords, updatedJournal, updatedCellsFile, errors, cacheExcludeCellKeys };
}

export interface SettlementBarrierFailure {
  cellId: string;
  cellDir: string;
  code: string;
  message: string;
}

export function writeSettlementDiagnosticLog(out: string, failures: readonly SettlementBarrierFailure[]): string | null {
  if (!failures.length) return null;
  const diagDir = join(out, "diagnostics");
  try {
    assertNonSymlinkCellDir(out, diagDir, { allowMissing: true });
    mkdirSync(diagDir, { recursive: true });
    const file = join(diagDir, "settlement-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(4).toString("hex") + ".log");
    assertSafeVerdictFilePath(file, out);
    const lines = [
      "code: E_VERIFIER",
      "side_effects: partial (paid trials and cells.ndjson preserved; failed cells excluded from control cache)",
      "failed_count: " + failures.length,
      "--- failures ---",
      ...failures.map((f, i) => (i + 1) + ". cell=" + f.cellId + " code=" + f.code + " path=" + f.cellDir + " detail=" + redactDiagnosticText(f.message).slice(0, 2048)),
      "",
    ];
    writeFileSync(file, lines.join("\n"), { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch {}
    return file;
  } catch {
    return null;
  }
}

export function reportSettlementBarrierFailure(io: { err: (line: string) => void }, out: string, failures: readonly SettlementBarrierFailure[], diagLogPath: string | null): void {
  if (!failures.length) return;
  io.err("E_VERIFIER: settlement barrier failed for " + failures.length + " cell(s); paid trials and cells.ndjson preserved, failed cells excluded from control cache" + (diagLogPath ? " (trace: " + diagLogPath + ")" : ""));
  for (const f of failures) {
    io.err("E_VERIFIER cell=" + f.cellId + " path=" + f.cellDir + " code=" + f.code + ": " + redactDiagnosticText(f.message).slice(0, 1024));
  }
  io.err("E_VERIFIER fix: side_effects=partial (paid trials preserved, failed cells excluded from control cache); " + (diagLogPath ? "inspect " + diagLogPath + " and " : "") + "run offline ./runner/bin/gskills-eval regrade " + out + " && ./runner/bin/gskills-eval record " + out + " (do not rerun paid skill-eval; retry bound 1).");
}

export function patchVerdictForSettlementBarrier(
  out: string,
  exitCode: number,
): { reasons: string[] } {
  const verdictPath = join(out, "verdict.json");
  assertSafeVerdictFilePath(verdictPath, out);
  const verdictDoc = readRegularJsonObject(verdictPath, { required: true, corruptCode: "E_VERIFIER" })!;
  const reasons = Array.isArray(verdictDoc.reasons) ? [...verdictDoc.reasons.map(String)] : [];
  if (!reasons.includes("E_VERIFIER")) reasons.push("E_VERIFIER");
  const prevExit = typeof verdictDoc.exit_code === "number" ? verdictDoc.exit_code : verdictDoc.verdict === "FAIL" ? 1 : 0;
  const nextExit = mergeExitCode(mergeExitCode(prevExit, exitCode), 2);
  const verdict = nextExit === 3 ? (verdictDoc.verdict === "METHOD_FAILURE" ? "METHOD_FAILURE" : "INCOMPLETE") : nextExit === 1 ? "FAIL" : "INCOMPLETE";
  replaceFile(verdictPath, JSON.stringify({ ...verdictDoc, verdict, exit_code: nextExit, resumable: false, reasons }, null, 2) + "\n");
  return { reasons };
}

export async function runManagedRealHost(options: {
  call: any;
  report: any;
  io: any;
  env: Env;
  makeRig: any;
  builds: Record<string, ArmBuild>;
  names: Record<string, ArmKind>;
  skill: string;
  controlCache: ControlCacheMode;
  fullK: boolean;
  stagedPack: StagedPublicEvalPack | null;
  costEvalMode?: boolean;
  sequentialCostArms?: boolean;
  cacheCooldownS?: number;
  armPrefixIsolation?: boolean;
  resourceFloor?: ResourceSpec | null;
  resourceCeiling?: ResourceSpec | null;
  preflightFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  preflightSelftest?: () => Promise<any>;
  preflightProbeAllowanceMicros?: number;
  reusePreflightLease?: boolean;
}): Promise<number> {
  const [
    { REPO_ROOT },
    { codeLines },
    { readSkillFiles },
    { treeSha256 },
    { DEFAULT_OPTIONS },
    { verdictTasks },
    { finishCalibration, finishRun },
    { adapterSha256, armTree, cellId, hostReadiness, readJournal, runOnHost, saveRecord, verifierSha256 },
    { recipeHash },
    { openLocalLedger, STAGE_STOP_SCOPE },
    { journaledStop, openLease, settleLease },
    { LedgerError, readItem },
    { DEFAULT_ARTIFACT_MAX_BYTES, DEFAULT_MAX_TOOL_OUTPUT_BYTES, DEFAULT_ZSTD_LEVEL, resolveArtifactBounds },
    { DEFAULT_OFFERING_TIMEOUT_MS, DEFAULT_OFFERING_TOP_K, DEFAULT_RESOLVER_MODE, loadLocalSkillIndex, normalizeSlug, serializeLocalSkillIndex },
    { recoverRun },
    { isReasonCode },
    { outputCapsFor },
    { version },
    { dirTreeSha256, envValuesHash, sessionKey },
    { countStopSubcodes },
    { hostDriver },
    { hostFingerprint, rigAdmission },
    { journalCapStops, reconcileJournal },
    { preflightTargets, runLivePreflightGate },
    { isValidPreflightGateProof, runPreflightSelftest, shouldEnforcePreflightGate },
  ] = await Promise.all([
    load("src/cli.ts", options.env),
    load("src/skill-eval/contract/cli-io.ts", options.env),
    load("src/skill-eval/lock/contract-lines.ts", options.env),
    load("src/skill-eval/lock/lock.ts", options.env),
    load("src/skill-eval/verdict/gates.ts", options.env),
    load("src/skill-eval/verdict/grade.ts", options.env),
    load("src/skill-eval/cli/run.ts", options.env),
    load("src/skill-eval/cli/run-host.ts", options.env),
    load("src/rig/recipe.ts", options.env),
    load("src/runner/ledger/local.ts", options.env),
    load("src/runner/ledger/ledger.ts", options.env),
    load("src/runner/ledger/record.ts", options.env),
    load("src/trial/artifacts.ts", options.env),
    load("src/trial/offering.ts", options.env),
    load("src/trial/proxy.ts", options.env),
    load("src/errors/codes.ts", options.env),
    load("src/skill-eval/cli/policy.ts", options.env),
    load("src/skill-eval/cli/skill-eval.ts", options.env),
    load("src/trial/cache.ts", options.env),
    load("src/trial/stop-codes.ts", options.env),
    load("src/adapters/host.ts", options.env),
    load("src/rig/admission.ts", options.env),
    load("src/runner/proxy/metering-proxy.ts", options.env),
    load("src/skill-eval/cli/preflight.ts", options.env),
    load("src/rig/preflight-gate.ts", options.env),
  ]);

  const { call, report, io, env } = options;
  const resume = call.resume;
  const started = Date.now();
  const ids = new Set(report.tasks.map((t: any) => t.id));
  const tasks = verdictTasks(report.contract!).filter((t: any) => ids.has(t.id));
  const notReady = hostReadiness(call, tasks, report.contract!.ext?.sidecar?.tasks ?? {});
  if (notReady) {
    io.err(codeLines(notReady.code, [notReady.message], notReady.fix));
    return 2;
  }

  const resolvedMode = validateResolverMode(call.resolverMode ?? DEFAULT_RESOLVER_MODE);
  if (!resolvedMode.ok) {
    io.err(resolvedMode.code + " " + resolvedMode.message + "\n" + resolvedMode.code + " fix: " + resolvedMode.fix);
    return 2;
  }

  const armNamesList = Object.keys(options.names);
  if (options.armPrefixIsolation) {
    io.err(
      "E_ANTHROPIC_CACHE_TTL_CONTAMINATION --arm-prefix-isolation is refused because the pinned host runner cannot inject distinct per-arm Anthropic system-prompt prefixes; concurrent arms would still share prompt cache\n" +
        "E_ANTHROPIC_CACHE_TTL_CONTAMINATION fix: pass --sequential-cost-arms (default 310s cooldown measured from session end) instead of --arm-prefix-isolation.",
    );
    return 2;
  }
  const anthropicKeyId = fingerprintApiKey(env.ANTHROPIC_API_KEY);
  const armPromptPrefixes = new Map<string, string>();
  const sharedPrefix = hashPromptPrefix("shared-system-prefix:" + options.skill);
  const pairedArmSpecs: PairedArmSpec[] = armNamesList.map((armName) => {
    armPromptPrefixes.set(armName, sharedPrefix);
    return {
      name: armName,
      kind: options.names[armName],
      promptPrefixSha256: sharedPrefix,
      apiKeyId: anthropicKeyId,
    };
  });
  const cacheGuard = checkAnthropicCacheTtlGuard({
    models: call.models,
    arms: pairedArmSpecs,
    costEvalMode: options.costEvalMode === true,
    parallel: call.parallel,
    sequentialCooldown: options.sequentialCostArms === true,
    cooldownSeconds: options.cacheCooldownS,
  });
  if (!cacheGuard.ok) {
    io.err(cacheGuard.code + " " + cacheGuard.message + "\n" + cacheGuard.code + " fix: " + cacheGuard.fix);
    return 2;
  }
  const effectiveParallel = cacheGuard.effective_parallel;
  const effectiveControlCache: ControlCacheMode = options.costEvalMode
    ? { mode: "disabled", read: false, write: false, reason: "disabled via --cost-eval" }
    : options.controlCache;
  const costEvalPolicy = options.costEvalMode
    ? {
        cost_eval: true,
        sequential_cost_arms: options.sequentialCostArms === true,
        cache_cooldown_s: cacheGuard.cooldown_seconds,
      }
    : null;
  const out = resume?.dir ?? call.out.path;
  const cacheCooldownTracker =
    cacheGuard.mode === "sequential_with_cooldown"
      ? new AnthropicCacheCooldownTracker({ cooldownSeconds: cacheGuard.cooldown_seconds })
      : null;
  if (cacheCooldownTracker && resume) {
    loadResumedCooldownState({
      cooldownPath: join(out, "gskills-cache-cooldown.json"),
      tracker: cacheCooldownTracker,
      models: call.models,
      sharedPrefix,
      apiKeyId: anthropicKeyId,
    });
  }
  const runFile = join(out, "run.json");
  let prior: any = null;
  if (resume) {
    if (!existsSync(runFile)) { io.err("E_NOT_RESUMABLE " + out + " holds no run.json, so there is no real-host run to resume"); return 2; }
    try { prior = readRegularJsonObject(runFile, { required: true, corruptCode: "E_NOT_RESUMABLE" }); }
    catch (err) { io.err("E_NOT_RESUMABLE " + String((err as Error)?.message ?? err)); return 2; }
    const terminal = findTerminalResumeReasons(prior);
    if (terminal.length) {
      io.err("E_NOT_RESUMABLE the run ended on " + terminal.join(", ") + ", which continuing cannot change");
      return 2;
    }
    const currentGraderLock = options.stagedPack?.graderLock ?? null;
    const priorGraderLock = prior.grader_lock ?? null;
    if ((priorGraderLock || currentGraderLock) && JSON.stringify(priorGraderLock) !== JSON.stringify(currentGraderLock)) {
      io.err("E_NOT_RESUMABLE grader_lock changed since the run started (evals/precheck.mjs or grader-visible task fields drifted); resume with the original grader or start a new run");
      return 2;
    }
    const priorCostEvalPolicy = prior.cost_eval_policy ?? null;
    if (JSON.stringify(priorCostEvalPolicy) !== JSON.stringify(costEvalPolicy)) {
      io.err("E_NOT_RESUMABLE cost_eval_policy changed since the run started; resume with the original --cost-eval / cooldown flags or start a new run");
      return 2;
    }
    if (prior.recovery && !prior.ended) {
      const bin = env.GSTACK_EVALS_DOCKER_BIN || "docker";
      const local = openLocalLedger(call.ledger);
      try {
        const recovery = prior.recovery;
        const { settled } = await recoverRun({
          stopProxy: () => {
            if (recovery.proxy_container) spawnSync(bin, ["rm", "-f", recovery.proxy_container], { stdio: "ignore" });
          },
          journal: recovery.journal,
          ledger: local,
          settle: (journaled: any) => settleLease(call.record.path, local, recovery.lease_id, undefined, journaledStop(local, recovery.lease_id, journaled)),
        });
        prior.ended = {
          exit_code: 2,
          reasons: [],
          committed: settled.spent_micros,
          ...(settled.unknown_micros ? { held: settled.unknown_micros } : {}),
          ...(settled.unknown_calls ? { unknown: settled.unknown_calls } : {}),
        };
        prior.recovery = null;
        replaceFile(runFile, JSON.stringify(prior, null, 2) + "\n");
      } finally {
        local.close();
      }
    }
    try {
      const priorVerdict = readRegularJsonObject(join(out, "verdict.json"), { required: false, corruptCode: "E_VERIFIER" });
      const verdictTerm = findTerminalResumeReasons({ ended: { reasons: Array.isArray(priorVerdict?.reasons) ? priorVerdict.reasons : [] } });
      if (verdictTerm.length || (priorVerdict?.resumable === false && priorVerdict.exit_code !== 0 && priorVerdict.exit_code !== 1)) {
        io.err("E_NOT_RESUMABLE " + out + " verdict.json is not resumable" + (verdictTerm.length ? " (" + verdictTerm.join(", ") + ")" : "") + "; run offline regrade and record instead of --resume");
        return 2;
      }
    } catch (err) { io.err("E_NOT_RESUMABLE " + String((err as Error)?.message ?? err)); return 2; }
    const resumeCellsFile = join(out, "cells.ndjson");
    const resumeCellsSt = lstatSync(resumeCellsFile, { throwIfNoEntry: false });
    if (resumeCellsSt && (resumeCellsSt.isSymbolicLink() || !resumeCellsSt.isFile())) { io.err("E_NOT_RESUMABLE E_VERIFIER: refusing symlinked or non-regular cells.ndjson: " + resumeCellsFile); return 2; }
    if (resumeCellsSt?.isFile()) {
      const rLines = readFileSync(resumeCellsFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
      for (let i = 0; i < rLines.length; i++) {
        try {
          const p = JSON.parse(rLines[i]!);
          if (!isValidCellsJournalEntry(p)) { io.err("E_NOT_RESUMABLE E_VERIFIER: malformed entry at line " + (i + 1) + " in cells.ndjson"); return 2; }
        } catch (err) { io.err("E_NOT_RESUMABLE E_VERIFIER: corrupt JSON at line " + (i + 1) + " in cells.ndjson (truncate a torn trailing line or start a new run): " + String((err as Error)?.message ?? err)); return 2; }
      }
    }
  } else if (existsSync(runFile)) {
    let existing: any = null;
    try {
      existing = JSON.parse(readFileSync(runFile, "utf8"));
    } catch {
      io.err(codeLines("E_USAGE", [out + " already holds an unreadable run.json; choose a fresh --out directory"]));
      return 2;
    }
    if (existing?.recovery && !existing.ended) {
      io.err(codeLines("E_LEASE_UNSETTLED", [out + " already holds an unrecovered run (" + (existing.run_id ?? "unknown") + ", lease " + existing.recovery.lease_id + "); recover it with --resume " + out + " or choose a fresh --out directory"]));
      return 2;
    }
    if (existing?.run_id && existing.run_id !== call.runId) {
      io.err(codeLines("E_USAGE", [out + " already holds run " + existing.run_id + "; pass --resume " + out + " to continue it or choose a fresh --out directory"]));
      return 2;
    }
  }

  let initialObservedDispatches: ObservedDispatchRow[] = [];
  if (resume) {
    const priorSchedulePath = join(out, "gskills-schedule.json");
    if (existsSync(priorSchedulePath)) {
      try {
        const priorSched = JSON.parse(readFileSync(priorSchedulePath, "utf8"));
        if (!priorSched || typeof priorSched !== "object" || !Array.isArray(priorSched.observed_dispatches)) {
          throw new Error("missing observed_dispatches array");
        }
        initialObservedDispatches = priorSched.observed_dispatches;
      } catch (err) {
        io.err(
          "E_SCHEDULE_STATE_IO corrupt gskills-schedule.json on resume (" +
            priorSchedulePath +
            "): " +
            String((err as Error)?.message ?? err),
        );
        return 2;
      }
    }
  }

  const priorCommittedBefore = prior ? prior.committed_before + (prior.ended?.committed ?? 0) : 0;
  let committedBefore = priorCommittedBefore;
  const runId = prior?.run_id ?? call.runId;
  const verdictId = prior && !resume?.repair ? prior.verdict_id : call.runId;
  const priorHeldBefore = prior ? (prior.held_before ?? 0) + (prior.ended?.held ?? 0) : 0;
  let heldBefore = priorHeldBefore;
  const priorUnknownBefore = prior ? (prior.unknown_before ?? 0) + (prior.ended?.unknown ?? 0) : 0;
  let unknownBefore = priorUnknownBefore;
  const runStartedAt = prior?.started_at ?? new Date(started).toISOString();
  const totalCap = Math.max(0, call.spendCap! - committedBefore - heldBefore);
  const reusePreflightLease = options.reusePreflightLease === true;

  const baseRunMeta = {
    schema_version: 1,
    run_id: runId,
    verdict_id: verdictId,
    started_at: runStartedAt,
    committed_before: priorCommittedBefore,
    ...(priorHeldBefore ? { held_before: priorHeldBefore } : {}),
    ...(priorUnknownBefore ? { unknown_before: priorUnknownBefore } : {}),
    repair: resume?.repair ?? null,
    ...(options.stagedPack?.graderLock ? { grader_lock: options.stagedPack.graderLock } : {}),
    ...(costEvalPolicy ? { cost_eval_policy: costEvalPolicy } : {}),
  };

  const settleOpenLeaseIfNeeded = (leaseId: string, capStopScope?: string) => {
    const local = openLocalLedger(call.ledger);
    try {
      const lease = local.getLease(leaseId);
      if (!lease || lease.state === "settled" || lease.state === "reconciled") {
        return { settledNow: false, close: lease?.close ?? null };
      }
      return { settledNow: true, close: settleLease(call.record.path, local, leaseId, undefined, capStopScope) };
    } finally {
      local.close();
    }
  };

  let sharedLeaseId: string | null = null;
  let preflightRunSummary: Record<string, unknown> | undefined;
  let preflightJournal: string | null = null;
  let preflightSpentMicros = 0;
  let preflightUnknownMicros = 0;
  let preflightUnknownCalls = 0;
  let cap = totalCap;

  // Enforce the same metered >= $100 pre-fleet gate as upstream runOnRealHost strictly after crash recovery
  // and before makeRig, routing every probe through MeteringProxy on a real lease and proxy/journal.ndjson.
  if (!call.dryRun && shouldEnforcePreflightGate({ budgetCapMicros: call.spendCap })) {
    const { providers, models, targets } = preflightTargets(call, report);
    const alreadyProved = Boolean(
      report.gateProof && isValidPreflightGateProof(report.gateProof, providers, models, undefined, targets),
    );
    if (!alreadyProved) {
      const selftest = await (options.preflightSelftest ?? runPreflightSelftest)();
      if (!selftest.ok) {
        const failed = (selftest.checks ?? []).filter((c: any) => !c.ok).map((c: any) => c.id + ": " + c.detail);
        io.err(codeLines("E_PREFLIGHT_SELFTEST", ["keyless planted-bug selftest failed: " + (failed.join("; ") || "selftest returned ok=false")]));
        return 2;
      }
      if (targets.length === 0) {
        io.err(codeLines("E_PREFLIGHT_GATE", ["preflight-gate requires at least one provider; refusing empty provider list"]));
        return 2;
      }
      const bin = env.GSTACK_EVALS_DOCKER_BIN || "docker";
      const local = openLocalLedger(call.ledger);
      let leaseId: string | null = null;
      let leaseSettled = false;
      const journal = join(out, "proxy", "journal.ndjson");
      const receiptPath = join(out, "preflight.json");
      preflightJournal = journal;
      try {
        let claimedFreshRunFile = false;
        if (!resume) {
          mkdirSync(out, { recursive: true });
          try {
            writeFileSync(runFile, JSON.stringify({ ...baseRunMeta, recovery: null }, null, 2) + "\n", { flag: "wx" });
            claimedFreshRunFile = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
              io.err(codeLines("E_USAGE", [out + " was claimed by another run; pass --resume " + out + " or choose a fresh --out directory"]));
              return 2;
            }
            throw err;
          }
        }
        let lease: any;
        try {
          lease = openLease(call.record.path, local, {
            item: call.item!,
            run_id: runId,
            amount_micros: totalCap,
            requireAdmission: rigAdmission({ proof: "trial", fingerprint: (proof: any) => hostFingerprint(proof, bin) }),
            ...(call.stage ? { stage: call.stage } : {}),
          });
        } catch (error) {
          if (claimedFreshRunFile) {
            let itemBoundToUs = false;
            try {
              itemBoundToUs = readItem(call.record.path, call.item!).run_id === runId;
            } catch {}
            if (itemBoundToUs) {
              try {
                replaceFile(runFile, JSON.stringify({
                  ...baseRunMeta,
                  recovery: null,
                  ended: { exit_code: 2, reasons: [error instanceof LedgerError ? error.code + " " + error.message : String((error as Error)?.message ?? error)], committed: 0 },
                }, null, 2) + "\n");
              } catch {}
            } else {
              try { rmSync(runFile, { force: true }); } catch {}
            }
          }
          if (error instanceof LedgerError) {
            io.err(codeLines(error.code, [error.message]));
            return 2;
          }
          throw error;
        }
        leaseId = lease.lease_id;
        mkdirSync(join(out, "proxy"), { recursive: true });
        writeFileSync(journal, "", { flag: "a" });
        replaceFile(runFile, JSON.stringify({ ...baseRunMeta, recovery: { lease_id: leaseId, proxy_container: "", journal } }, null, 2) + "\n");
        const stopsBefore = report.stops.length;
        const passedBefore = report.passed.length;
        const gate = await runLivePreflightGate(call, report, {
          env,
          fetchImpl: options.preflightFetch,
          selftest: async () => selftest,
          metering: {
            ledger: local,
            leaseId,
            runId,
            journal,
            ...(options.preflightProbeAllowanceMicros !== undefined ? { probeAllowanceMicros: options.preflightProbeAllowanceMicros } : {}),
          },
        });
        if (existsSync(journal)) await reconcileJournal(journal, local);
        const newStops = report.stops.slice(stopsBefore);
        const passedLine = report.passed.length > passedBefore ? report.passed[report.passed.length - 1] : null;
        let settled: any = null;
        if (!gate || !gate.ok || !reusePreflightLease) {
          const journaled = existsSync(journal) ? journalCapStops(journal) : [];
          const capStopped = gate?.code === "CAP_STOP" || journaled.includes(leaseId);
          const stopScope = capStopped && call.stage ? STAGE_STOP_SCOPE : journaledStop(local, leaseId, { cap_stops: journaled });
          settled = settleLease(call.record.path, local, leaseId, undefined, stopScope);
          leaseSettled = true;
        }
        if (gate) {
          const results = gate.providers?.results ?? [];
          const m = gate.providers?.metering;
          const probes = results.map((r: any) => ({
            kind: "preflight_probe",
            provider: r.provider,
            model: r.model,
            route: r.metering?.route ?? "",
            api_format: r.metering?.apiFormat ?? null,
            meter_id: r.metering?.meterId ?? null,
            reservation_id: r.metering?.reservationId ?? null,
            ok: r.ok,
            status: r.status,
            code: r.code,
            failure_kind: r.kind,
            reserved_micros: r.metering?.reservedMicros ?? 0,
            spent_micros: r.metering?.spentMicros ?? 0,
            unknown_micros: r.metering?.unknownMicros ?? 0,
            usage: r.metering?.usage ?? null,
            latency_ms: r.latencyMs,
            detail: r.detail,
          }));
          preflightSpentMicros = settled ? settled.spent_micros : (m?.spentMicros ?? probes.reduce((s: number, p: any) => s + p.spent_micros, 0));
          preflightUnknownMicros = settled ? settled.unknown_micros : (m?.unknownMicros ?? probes.reduce((s: number, p: any) => s + p.unknown_micros, 0));
          preflightUnknownCalls = settled ? settled.unknown_calls : (m?.unknownCalls ?? probes.filter((p: any) => p.unknown_micros > 0).length);
          const reservedMicros = m?.reservedMicros ?? probes.reduce((s: number, p: any) => s + p.reserved_micros, 0);
          const attempted = m?.attempted ?? probes.length;
          const succeeded = m?.succeeded ?? probes.filter((p: any) => p.ok).length;
          const failed = m?.failed ?? probes.filter((p: any) => !p.ok).length;
          const costUsd = Number(((preflightSpentMicros + preflightUnknownMicros) / 1e6).toFixed(6));
          const receipt = {
            schema_version: 1,
            kind: "preflight_probe",
            run_id: runId,
            lease_id: leaseId,
            journal,
            recorded_at: new Date().toISOString(),
            ok: gate.ok,
            code: gate.code,
            attempted,
            succeeded,
            failed,
            reserved_micros: reservedMicros,
            spent_micros: preflightSpentMicros,
            unknown_micros: preflightUnknownMicros,
            unknown_calls: preflightUnknownCalls,
            cost_usd: costUsd,
            probes,
          };
          replaceFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
          preflightRunSummary = {
            kind: "preflight_probe",
            receipt: "preflight.json",
            lease_id: leaseId,
            journal,
            ok: gate.ok,
            code: gate.code,
            attempted,
            succeeded,
            failed,
            reserved_micros: reservedMicros,
            spent_micros: preflightSpentMicros,
            unknown_micros: preflightUnknownMicros,
            unknown_calls: preflightUnknownCalls,
            cost_usd: costUsd,
          };
          if (settled) {
            replaceFile(runFile, JSON.stringify({
              ...baseRunMeta,
              recovery: null,
              preflight: preflightRunSummary,
              ended: {
                exit_code: gate.ok ? 0 : 2,
                reasons: newStops.map((s: any) => s.code + " " + s.message),
                committed: settled.spent_micros,
                ...(settled.unknown_micros ? { held: settled.unknown_micros } : {}),
                ...(settled.unknown_calls ? { unknown: settled.unknown_calls } : {}),
              },
            }, null, 2) + "\n");
          }
          if (!gate.ok) {
            const summaryLine = "preflight probes metered: " + attempted + " attempted (" + succeeded + " succeeded, " + failed + " failed); spent $" + (preflightSpentMicros / 1e6).toFixed(6) + (preflightUnknownMicros ? ", unknown $" + (preflightUnknownMicros / 1e6).toFixed(6) : "") + "; lease " + leaseId + "; receipt " + receiptPath + "; journal " + journal + "; retry or continue with --resume " + out;
            for (const s of newStops) io.err(codeLines(s.code, [s.message, summaryLine], s.fix));
            return 2;
          }
          if (passedLine) io.out("ok " + passedLine);
          if (reusePreflightLease) {
            sharedLeaseId = leaseId;
            cap = Math.max(0, totalCap - preflightSpentMicros - preflightUnknownMicros);
          } else if (settled) {
            committedBefore += settled.spent_micros;
            heldBefore += settled.unknown_micros;
            unknownBefore += settled.unknown_calls;
            cap = Math.max(0, call.spendCap! - committedBefore - heldBefore);
          }
        }
      } catch (error) {
        if (leaseId && !leaseSettled) {
          let closed: any = null;
          let stopScope: string | undefined;
          let journalReadable = true;
          try {
            if (existsSync(journal)) {
              await reconcileJournal(journal, local);
              const journaled = journalCapStops(journal);
              stopScope = journaled.includes(leaseId) && call.stage ? STAGE_STOP_SCOPE : journaledStop(local, leaseId, { cap_stops: journaled });
            }
          } catch {
            journalReadable = false;
          }
          if (journalReadable) {
            try { closed = settleLease(call.record.path, local, leaseId, undefined, stopScope); } catch {}
          }
          if (closed) {
            try {
              replaceFile(runFile, JSON.stringify({
                ...baseRunMeta,
                recovery: null,
                ended: {
                  exit_code: 2,
                  reasons: [String((error as Error)?.message ?? error)],
                  committed: closed.spent_micros,
                  ...(closed.unknown_micros ? { held: closed.unknown_micros } : {}),
                  ...(closed.unknown_calls ? { unknown: closed.unknown_calls } : {}),
                },
              }, null, 2) + "\n");
            } catch {}
          }
        }
        throw error;
      } finally {
        local.close();
      }
    }
  }

  const nonce = randomUUID().slice(0, 8);
  const outputCaps = Object.fromEntries(call.models.map((m: string) => [m, outputCapsFor(m, call)]));

  let baseRig: any;
  try {
    baseRig = options.makeRig({ ...call, runId, out: { ...call.out, path: out } }, { env, skill: options.skill, nonce, cap, ...(sharedLeaseId ? { lease: sharedLeaseId } : {}) });
  } catch (error) {
    let closedShared: any = null;
    if (sharedLeaseId) {
      closedShared = settleOpenLeaseIfNeeded(sharedLeaseId).close;
    }
    const message = String((error as Error)?.message ?? error);
    const code = error instanceof LedgerError ? error.code : message.split(":")[0]!;
    if (preflightRunSummary) {
      const committedOnFail = sharedLeaseId ? (closedShared?.spent_micros ?? preflightSpentMicros) : preflightSpentMicros;
      const heldOnFail = sharedLeaseId ? (closedShared?.unknown_micros ?? preflightUnknownMicros) : preflightUnknownMicros;
      const unknownOnFail = sharedLeaseId ? (closedShared?.unknown_calls ?? preflightUnknownCalls) : preflightUnknownCalls;
      replaceFile(runFile, JSON.stringify({
        ...baseRunMeta,
        recovery: null,
        preflight: preflightRunSummary,
        ended: {
          exit_code: 2,
          reasons: [isReasonCode(code) ? code + " " + (error instanceof LedgerError ? message : message.slice(code.length + 1).trim()) : message],
          committed: committedOnFail,
          ...(heldOnFail ? { held: heldOnFail } : {}),
          ...(unknownOnFail ? { unknown: unknownOnFail } : {}),
        },
      }, null, 2) + "\n");
    }
    if (!isReasonCode(code)) throw error;
    io.err(code + " " + (error instanceof LedgerError ? message : message.slice(code.length + 1).trim()));
    return 2;
  }

  let run: any;
  let spend: any;
  let rig: any;
  let record: any;
  let pins: Record<string, string | null>;
  let skippedCells: SkippedCellKey[] = [];
  let archivedControlWorkspaces = new Map<string, WorkspaceArchive>();
  let shellCheckPassedCells = new Map<string, boolean>();
  let observedDispatches: ObservedDispatchRow[] = [...initialObservedDispatches];
  let deliverableArchiveErrors = new Map<string, string>();
  let deliverableArchiveSucceeded = new Set<string>();
  let executedCellDirs = new Set<string>();
  const verdictTasksById = loadTaskMapForVerdicts({
    tasksSource: typeof call.tasks === "string" ? call.tasks : null,
    reportTasks: report.tasks,
    stagedRawTasks: options.stagedPack?.rawTasks,
    onWarning: (line) => io.err(line),
  });
  let cacheCtx!: ControlCacheContext;
  let hydrated!: ReturnType<typeof hydrateControlCacheReuse>;
  let controlArms = new Set<string>();
  let existingReuse = new Map<string, any>();

  // Cover every setup/hydration/execution step after makeRig acquisition so Docker proxy/network
  // resources and budget leases are always closed on any exception.
  try {
    controlArms = new Set<string>(
      Object.entries(options.names)
        .filter(([, kind]) => CONTROL_ARM_KINDS.has(kind))
        .map(([armName]) => armName),
    );
    const rigWithDriver = baseRig.driver ? baseRig : { ...baseRig, driver: (o: any) => hostDriver(o) };
    const wrapped = wrapRigForEarlyStop(rigWithDriver, {
      out,
      plannedTrials: call.trials,
      fullK: options.fullK,
      stagedPack: options.stagedPack,
      tasksById: verdictTasksById,
      sidecarTasks: (report.contract?.ext?.sidecar?.tasks ?? {}) as Record<string, Record<string, unknown>>,
      skill: options.skill,
      parentEnv: env,
      controlArms,
      timeoutMs: call.timeoutS * 1000,
      resourceFloor: options.resourceFloor ?? null,
      resourceCeiling: options.resourceCeiling ?? null,
      cacheCooldownTracker,
      armPromptPrefixes,
      anthropicKeyId,
      initialObservedDispatches,
      schedulePath: join(out, "gskills-schedule.json"),
      onWarning: (line) => io.err(line),
    });
    rig = wrapped.rig;
    skippedCells = wrapped.skippedCells;
    archivedControlWorkspaces = wrapped.archivedControlWorkspaces;
    shellCheckPassedCells = wrapped.shellCheckPassedCells;
    observedDispatches = wrapped.observedDispatches;
    deliverableArchiveErrors = wrapped.deliverableArchiveErrors;
    deliverableArchiveSucceeded = wrapped.deliverableArchiveSucceeded;
    executedCellDirs = wrapped.executedCellDirs;

    const effectiveRecovery = rig.recovery ?? (sharedLeaseId && preflightJournal ? { lease_id: sharedLeaseId, proxy_container: "", journal: preflightJournal } : null);
    record = {
      schema_version: 1,
      run_id: runId,
      verdict_id: verdictId,
      started_at: runStartedAt,
      committed_before: committedBefore,
      ...(heldBefore ? { held_before: heldBefore } : {}),
      ...(unknownBefore ? { unknown_before: unknownBefore } : {}),
      repair: resume?.repair ?? null,
      ...(options.stagedPack?.graderLock ? { grader_lock: options.stagedPack.graderLock } : {}),
      ...(costEvalPolicy ? { cost_eval_policy: costEvalPolicy } : {}),
      recovery: effectiveRecovery,
      ...(preflightRunSummary ? { preflight: preflightRunSummary } : {}),
    };
    mkdirSync(out, { recursive: true });
    writeFileSync(runFile, JSON.stringify(record, null, 2) + "\n");
    // Persist host-side grader pack (outside agent sandbox) for standalone $0 offline regrade.
    if (options.stagedPack && existsSync(options.stagedPack.precheckPath)) {
      const graderOut = join(out, "gskills-grader");
      const srcGraderDir = dirname(options.stagedPack.precheckPath);
      mkdirSync(graderOut, { recursive: true });
      const copyGraderTree = (src: string, dst: string) => {
        for (const entry of readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isSymbolicLink()) continue;
          const s = join(src, entry.name);
          const d = join(dst, entry.name);
          if (entry.isDirectory()) {
            mkdirSync(d, { recursive: true });
            copyGraderTree(s, d);
          } else if (entry.isFile()) {
            copyFileSync(s, d);
            try {
              chmodSync(d, lstatSync(s).mode & 0o777);
            } catch {}
          }
        }
      };
      copyGraderTree(srcGraderDir, graderOut);
      replaceFile(join(graderOut, "raw-tasks.json"), JSON.stringify(options.stagedPack.rawTasks, null, 2) + "\n");
    }
    const schedulePlan = planInterleavedPairedSchedule({
      models: call.models,
      tasks: report.tasks.map((t: { id: string }) => t.id),
      arms: call.arms.arms.map((a: { name: string }) => a.name),
      trials: call.trials,
    });
    const reasoningGuards = Object.fromEntries(
      call.models.map((m: string) => [
        m,
        resolveReasoningModelGuards(m, {
          timeoutMs: call.timeoutS * 1000,
          maxOutputTokens: outputCaps[m]?.max_output_tokens ?? null,
        }),
      ]),
    );
    const scheduleDoc = {
      schema_version: 1,
      schedule_enforced: false,
      enforcement_note: "Advisory paired interleaved plan; actual trial dispatch order is governed by pinned upstream runOnHost and recorded under observed_dispatches.",
      advisory_schedule: schedulePlan,
      observed_dispatches: observedDispatches,
      anthropic_cache_guard: cacheGuard,
      effective_parallel: effectiveParallel,
      envelope: captureTrialEnvelope({
        timeoutMs: call.timeoutS * 1000,
        startedAtUtc: new Date(started).toISOString(),
        floor: options.resourceFloor ?? null,
        ceiling: options.resourceCeiling ?? null,
      }),
      reasoning_guards: reasoningGuards,
    };
    replaceFile(join(out, "gskills-schedule.json"), JSON.stringify(scheduleDoc, null, 2) + "\n");

    pins = JSON.parse(readFileSync(join(REPO_ROOT, "docker", "host-cli.json"), "utf8")) as Record<string, string | null>;
    const tasksDir = dirname(resolve(call.tasks));
    const keyBase = {
      image_digest: rig.imageDigest,
      recipe: recipeHash(),
      host_version: pins[call.host] ?? null,
      adapter_sha256: adapterSha256(call.host),
      isolation: call.isolation,
      verifier: verifierSha256(),
    };
    const artifacts = {
      maxToolOutputBytes: call.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES,
      ...(call.artifactMaxBytes != null ? { artifactMaxBytes: call.artifactMaxBytes } : {}),
    };
    const resolvedArtifactBounds = resolveArtifactBounds(artifacts);
    const artifactsKeyPart =
      resolvedArtifactBounds.maxToolOutputBytes !== DEFAULT_MAX_TOOL_OUTPUT_BYTES ||
      resolvedArtifactBounds.artifactMaxBytes !== DEFAULT_ARTIFACT_MAX_BYTES ||
      resolvedArtifactBounds.zstdLevel !== DEFAULT_ZSTD_LEVEL ||
      resolvedArtifactBounds.compress !== true ||
      resolvedArtifactBounds.previewBytes !== 0
        ? {
            max_tool_output_bytes: resolvedArtifactBounds.maxToolOutputBytes,
            artifact_max_bytes: resolvedArtifactBounds.artifactMaxBytes,
            zstd_level: resolvedArtifactBounds.zstdLevel,
            compress: resolvedArtifactBounds.compress,
            preview_bytes: resolvedArtifactBounds.previewBytes,
          }
        : undefined;
    const offering = buildArmOfferingConfigs(options.builds, options.names, options.skill, resolvedMode.mode);
    const offeringKeyByArm = new Map<string, Record<string, unknown>>();
    const cacheOfferingKeyByArm = new Map<string, Record<string, unknown>>();
    if (offering) {
      for (const [armName, cfg] of Object.entries(offering)) {
        const loaded = loadLocalSkillIndex(cfg.index, cfg.forbiddenSlugs, cfg.arm);
        const forbiddenSlugs = cfg.forbiddenSlugs.map(normalizeSlug).filter(Boolean).sort();
        const baseOfferingKey = {
          mode: cfg.mode,
          target_skill: cfg.targetSkill,
          inject_prompt: true,
          top_k: DEFAULT_OFFERING_TOP_K,
          timeout_ms: DEFAULT_OFFERING_TIMEOUT_MS,
          strict_embeddings: false,
          forbidden_slugs: forbiddenSlugs,
          resolver_id: null,
          embed_id: null,
          allowed_index_arms: [],
          sandbox_telemetry_rel_path: null,
        };
        offeringKeyByArm.set(armName, {
          ...baseOfferingKey,
          arm: cfg.arm,
          index_sha256: serializeLocalSkillIndex(loaded).sha256,
        });
        const canonicalArm = options.names[armName] ?? armName;
        const canonicalLoaded = loadLocalSkillIndex({ ...cfg.index, arm: canonicalArm }, cfg.forbiddenSlugs, canonicalArm);
        cacheOfferingKeyByArm.set(armName, {
          ...baseOfferingKey,
          arm: canonicalArm,
          index_sha256: serializeLocalSkillIndex(canonicalLoaded).sha256,
        });
      }
    }
    const precheckSha =
      options.stagedPack && existsSync(options.stagedPack.precheckPath)
        ? dirTreeSha256(dirname(options.stagedPack.precheckPath), new Set())
        : null;
    existingReuse = resume ? readJournal(out) : new Map();
    const sidecarPath = report.contract!.ext?.path ?? null;
    const sidecarRel = sidecarPath ? relative(tasksDir, resolve(sidecarPath)).split(sep).join("/") : null;
    const fixtureTree = dirTreeSha256(
      tasksDir,
      new Set(["tasks.lock.json", "tasks.ext.json", ...(sidecarRel && !/^\.\.(\/|$)/.test(sidecarRel) ? [sidecarRel] : [])]),
    );
    const entries = report.contract!.ext?.sidecar?.tasks ?? {};
    const rawTasksById =
      options.stagedPack?.rawTasks?.length
        ? new Map(options.stagedPack.rawTasks.map((t) => [t.id, t as unknown as Record<string, unknown>]))
        : new Map(verdictTasksById);

    cacheCtx = {
      cacheDir: controlCacheDir(env),
      mode: effectiveControlCache,
      names: options.names,
      builds: options.builds,
      skill: options.skill,
      policySha: call.policy.sha256,
      usersimModel: call.usersimModel,
      harnessVersion: call.host + "@" + (pins[call.host] ?? "unpinned"),
      resolverMode: resolvedMode.mode,
      outputCaps,
      judgeModel: call.judgeModel,
      precheckSha,
      fixtureTreeSha: fixtureTree,
      timeoutS: call.timeoutS,
      entries,
      parentEnv: process.env,
      armOfferingKeys: cacheOfferingKeyByArm,
      artifactsKeyPart: artifactsKeyPart ?? null,
      rawTasksById,
    };
    hydrated = hydrateControlCacheReuse({
      ctx: cacheCtx,
      models: call.models,
      tasks: report.tasks,
      trials: call.trials,
      existingReuse,
      cellIdOf: cellId,
      stagedPack: options.stagedPack,
      out,
      deferMaterialize: true,
      parentEnv: env,
      harness: call.host,
      requireHostEvidence: true,
      keyForCell: (model, armName, task) => {
        const entry = entries[task.id];
        const { judge: _r, ...agentEntry } = entry ?? {};
        const caps = outputCaps[model];
        const hasCaps = caps && (caps.max_output_tokens !== null || caps.session_output_cap !== null);
        const armOfferingKey = offeringKeyByArm.get(armName);
        return sessionKey({
          ...keyBase,
          arm_tree: armTree(rig, armName, model),
          task,
          sidecar_entry: entry ? agentEntry : null,
          fixture_tree: fixtureTree,
          model,
          timeout_s: call.timeoutS,
          env_values: envValuesHash(entry?.env ?? [], process.env),
          policy: call.policy.sha256,
          ...(hasCaps ? { output_caps: caps } : {}),
          ...(resolvedMode.mode !== DEFAULT_RESOLVER_MODE ? { resolver_mode: resolvedMode.mode } : {}),
          ...(armOfferingKey ? { offering: armOfferingKey } : {}),
          ...(artifactsKeyPart ? { artifacts: artifactsKeyPart } : {}),
        });
      },
    });

    run = await runOnHost(
      {
        host: call.host,
        models: call.models,
        trials: call.trials,
        parallel: effectiveParallel,
        timeoutS: call.timeoutS,
        cap,
        runId,
        out,
        tasksDir,
        policy: call.policy,
        arms: call.arms.arms,
        skill: options.skill,
        tasks: report.tasks,
        verdict: tasks,
        entries,
        sidecar: sidecarPath,
        nonce,
        calibrateOnly: call.calibrate,
        judgeModel: call.judgeModel,
        usersimModel: call.usersimModel,
        outputCaps,
        resolverMode: resolvedMode.mode,
        ...(offering ? { offering } : {}),
        artifacts,
        keyBase,
        ...(hydrated.reuse.size ? { reuse: hydrated.reuse, repair: Boolean(resume?.repair) } : {}),
        ...(report.lock?.gate ? { gate: report.lock.gate } : {}),
      },
      rig,
      (line: string) => io.err(line),
    );
  } finally {
    const capStopScope = call.stage && run?.stopped ? STAGE_STOP_SCOPE : undefined;
    spend = await baseRig.close(capStopScope ? { cap_stop: capStopScope } : undefined);
    if (sharedLeaseId) {
      const fallback = settleOpenLeaseIfNeeded(sharedLeaseId, capStopScope);
      if (fallback.settledNow && fallback.close) {
        spend = {
          committed: spend.committed + fallback.close.spent_micros,
          held: (spend.held ?? 0) + fallback.close.unknown_micros,
          unknown: spend.unknown + fallback.close.unknown_calls,
          lease_id: sharedLeaseId,
        };
      }
    }
  }

  if (run.stale.length) {
    for (const s of run.stale) io.err(codeLines(s.code, [s.message], s.fix));
    writeFileSync(runFile, JSON.stringify({ ...record, ended: { exit_code: 2, reasons: ["E_CACHE_STALE"], committed: spend.committed, ...(spend.held ? { held: spend.held } : {}), ...(spend.unknown ? { unknown: spend.unknown } : {}) } }, null, 2) + "\n");
    return 2;
  }
  for (const f of run.calibrationFailures) io.err(codeLines(f.code, [f.message], f.fix));
  if (call.calibrate) {
    const exit = finishCalibration(run, run.calibrationFailures, { committed: committedBefore + spend.committed, unknown: unknownBefore + spend.unknown, lease_id: spend.lease_id, cap: call.spendCap! }, out, io, false);
    writeFileSync(runFile, JSON.stringify({ ...record, ended: { exit_code: exit, reasons: run.calibrationFailures.map((f: any) => f.code), committed: spend.committed, ...(spend.held ? { held: spend.held } : {}), ...(spend.unknown ? { unknown: spend.unknown } : {}) } }, null, 2) + "\n");
    return exit;
  }

  // Inline step("check") grading already wrote authoritative precheck verdicts into round-1/round-2
  // records, cells.ndjson, and trial.json before rerunPlan ran; reused control cells keep their cached
  // or archive-regraded verdicts without missing-workspace degradation.
  {
    const schedPath = join(out, "gskills-schedule.json");
    if (existsSync(schedPath)) {
      try {
        const existingSched = JSON.parse(readFileSync(schedPath, "utf8"));
        existingSched.observed_dispatches = observedDispatches;
        replaceFile(schedPath, JSON.stringify(existingSched, null, 2) + "\n");
      } catch (err) {
        io.err("WARN E_SCHEDULE_STATE_IO failed to finalize " + schedPath + ": " + String((err as Error)?.message ?? err));
      }
    }
  }
  const settlementErrors: SettlementBarrierFailure[] = [];
  const cacheExcludeCellKeys = new Set<string>();
  let unisolatedSettlementFailure = false;
  const pushUnisolatedErr = (id: string, err: unknown) => {
    unisolatedSettlementFailure = true;
    settlementErrors.push({ cellId: id, cellDir: out, code: String((err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER"), message: String((err as Error)?.message ?? err) });
  };
  try {
    finalizeEarlyStopRecords({ run, skippedCells, out, plannedTrials: call.trials, fullK: options.fullK, countStopSubcodes, writeReport: false });
  } catch (err) {
    pushUnisolatedErr("early-stop", err);
  }
  let executedControlHits = 0;
  let executedControlMisses = 0;
  let materializeErrors = 0;
  const reusedCellDirs = new Set<string>();
  for (const rec of run.input.records ?? []) {
    if (!rec) continue;
    const recTask = String(rec.task ?? rec.task_id ?? "");
    const recRound = rec.round ?? 1;
    const recTrial = rec.trial ?? 0;
    const id = cellId({ model: rec.model, arm: rec.arm, task: recTask, round: recRound, trial: recTrial });
    const recCellDir = join(
      out,
      "runs",
      String(rec.model).replaceAll("/", "_"),
      String(rec.arm),
      recTask,
      "r" + recRound + "-t" + recTrial,
    );
    const absRecCellDir = resolve(recCellDir);
    if ((hydrated.hydratedCells.has(id) || existingReuse.has(id)) && !executedCellDirs.has(absRecCellDir)) {
      reusedCellDirs.add(absRecCellDir);
    }
    if (!controlArms.has(String(rec.arm))) continue;
    const cachedHit = hydrated.hydratedCells.get(id);
    if (cachedHit) {
      const cellDir = recCellDir;
      try {
        const rawForTask = options.stagedPack?.rawTasks?.find((t) => t.id === recTask) ?? verdictTasksById.get(recTask);
        const taskDeliverables = Array.isArray(rawForTask?.deliverables) ? (rawForTask.deliverables as string[]) : null;
        const hasPrecheck = Boolean(options.stagedPack) || Boolean(cacheCtx.precheckSha);
        const matRes = materializeCachedCellEvidence(
          cellDir,
          rec,
          cachedHit.hostEvidence,
          cachedHit.workspaceArchive ?? null,
          taskDeliverables,
          cachedHit.delta ?? null,
          rawForTask as unknown as Record<string, unknown> | null,
          out,
          { requireArchiveOnNonEmptyDelta: true, hasPrecheck },
        );
        const absCellKey = resolve(cellDir);
        if (matRes.archiveError) {
          deliverableArchiveSucceeded.delete(absCellKey);
          deliverableArchiveErrors.set(absCellKey, matRes.archiveError);
          cacheExcludeCellKeys.add(absCellKey);
          cacheExcludeCellKeys.add(cellTupleKey({ model: String(rec.model), arm: String(rec.arm), task: recTask, round: recRound, trial: recTrial }));
          materializeErrors++;
          settlementErrors.push({ cellId: id, cellDir, code: "E_VERIFIER", message: "control-cache materialize archive error: " + matRes.archiveError });
          io.err("WARN control-cache materialize archive error for " + id + ": " + matRes.archiveError);
        } else {
          deliverableArchiveErrors.delete(absCellKey);
          deliverableArchiveSucceeded.add(absCellKey);
        }
      } catch (err) {
        const msg = String((err as Error)?.message ?? err), code = String((err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER"), absCellKey = resolve(cellDir);
        deliverableArchiveSucceeded.delete(absCellKey);
        deliverableArchiveErrors.set(absCellKey, "control-cache materialize failed: " + msg);
        cacheExcludeCellKeys.add(absCellKey);
        cacheExcludeCellKeys.add(cellTupleKey({ model: String(rec.model), arm: String(rec.arm), task: recTask, round: recRound, trial: recTrial }));
        materializeErrors++;
        settlementErrors.push({ cellId: id, cellDir, code, message: "control-cache materialize failed: " + msg });
        io.err("WARN control-cache materialize skipped for " + id + ": " + msg);
      }
      executedControlHits++;
    } else if (effectiveControlCache.read && !existingReuse.has(id) && rec.outcome_state !== "skipped_math") {
      executedControlMisses++;
    }
  }

  const isSingleCellDir = (p: string): boolean => {
    const rel = relative(join(out, "runs"), p).split(sep).filter(Boolean);
    return rel.length === 4 && !rel.includes("..") && CELL_DIR_RE.test(rel[3]!);
  };
  let freshJournal: any[] = [];
  try {
    const cellsFile = join(out, "cells.ndjson");
    const cellsSt = lstatSync(cellsFile, { throwIfNoEntry: false });
    if (cellsSt && (cellsSt.isSymbolicLink() || !cellsSt.isFile())) {
      throw makeErrnoError(
        cellsSt.isSymbolicLink() ? "ELOOP" : "EISDIR",
        "E_VERIFIER: refusing symlinked or non-regular cells.ndjson: " + cellsFile,
        cellsFile,
      );
    }
    const freshJournalMap = new Map<string, any>();
    if (cellsSt && cellsSt.isFile()) {
      const rawLines = readFileSync(cellsFile, "utf8").split("\n");
      for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i]!;
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (!isValidCellsJournalEntry(parsed)) {
            unisolatedSettlementFailure = true;
            settlementErrors.push({ cellId: "cells.ndjson:L" + (i + 1), cellDir: cellsFile, code: "E_VERIFIER", message: "malformed entry at line " + (i + 1) + " in cells.ndjson" });
          } else {
            freshJournalMap.set(cellId({ ...parsed.cell, round: parsed.cell.round ?? 1, trial: parsed.cell.trial ?? 0 }), parsed);
          }
        } catch (err) {
          unisolatedSettlementFailure = true;
          settlementErrors.push({ cellId: "cells.ndjson:L" + (i + 1), cellDir: cellsFile, code: "E_VERIFIER", message: "corrupt JSON line " + (i + 1) + " in cells.ndjson: " + String((err as Error)?.message ?? err) });
        }
      }
    }
    freshJournal = [...freshJournalMap.values()];
    const sidecarTaskMap = (report.contract?.ext?.sidecar?.tasks ?? {}) as Record<string, Record<string, unknown>>;
    const finalizeRes = finalizeRunVerdictFiles({
      out,
      skill: options.skill,
      journalEntries: freshJournal,
      tasksById: verdictTasksById,
      sidecarTasks: sidecarTaskMap,
      deliverableArchiveErrors,
      deliverableArchiveSucceeded,
      timeoutMs: call.timeoutS * 1000,
      precheckSha256: options.stagedPack?.graderLock?.precheck_sha256 ?? null,
    });
    const reconcileRes = reconcileRunRecordsWithFinalizedVerdicts({
      out,
      outcomes: finalizeRes.outcomes,
      records: run.input.records,
      tasks: run.input.tasks,
      tasksById: verdictTasksById,
      journalEntries: freshJournal,
      run,
      countStopSubcodes,
    });
    for (const k of reconcileRes.cacheExcludeCellKeys) cacheExcludeCellKeys.add(k);
    for (const e of [...finalizeRes.errors, ...reconcileRes.errors]) {
      cacheExcludeCellKeys.add("cellKey" in e ? e.cellKey : resolve(e.cellDir));
      if (!isSingleCellDir(e.cellDir)) unisolatedSettlementFailure = true;
      settlementErrors.push({ cellId: basename(e.cellDir), cellDir: e.cellDir, code: e.code || "E_VERIFIER", message: e.error });
    }
    // Promote non-throwing sandbox_or_verifier_error outcomes to the fail-closed settlement barrier (B2).
    const seenErrorDirs = new Set(settlementErrors.map((s) => resolve(s.cellDir)));
    for (const outcome of finalizeRes.outcomes) {
      if (outcome.error === null && (outcome.reward?.infra_error === "sandbox_or_verifier_error" || isPrecheckCrashedGrading(outcome.grading))) {
        const absDir = resolve(outcome.cellDir);
        cacheExcludeCellKeys.add(absDir);
        cacheExcludeCellKeys.add(cellTupleKey(outcome.cell));
        if (!isUnjudgedOrJudgeFormatOutcome(outcome) && !seenErrorDirs.has(absDir)) {
          seenErrorDirs.add(absDir);
          settlementErrors.push({ cellId: cellId(outcome.cell), cellDir: outcome.cellDir, code: "E_VERIFIER", message: outcome.grading?.failure?.reason || "cell settled to sandbox_or_verifier_error" });
        }
      }
    }
  } catch (err) {
    pushUnisolatedErr("settlement", err);
  }
  try {
    finalizeEarlyStopRecords({ run, skippedCells, out, plannedTrials: call.trials, fullK: options.fullK, countStopSubcodes, writeReport: true, skipDiskWrites: unisolatedSettlementFailure });
  } catch (err) {
    pushUnisolatedErr("early-stop", err);
  }
  let settlementFailed = settlementErrors.length > 0;
  if (settlementFailed) {
    const diagLogPath = writeSettlementDiagnosticLog(out, settlementErrors);
    reportSettlementBarrierFailure(io, out, settlementErrors, diagLogPath);
  }
  let persistedWrites = 0;
  let persistError: string | null = null;
  if (unisolatedSettlementFailure) {
    persistError =
      "skipped control-cache persistence after unisolated settlement failure (" + settlementErrors.length + " error(s))";
    io.err("WARN control-cache write skipped: " + persistError);
  } else {
    try {
      const persisted = persistControlCacheEntries({
        ctx: cacheCtx,
        journalEntries: freshJournal,
        taskById: new Map(report.tasks.map((t: any) => [t.id, t])),
        archivedControlWorkspaces,
        shellCheckPassedCells,
        deliverableArchiveErrors,
        excludeCellKeys: cacheExcludeCellKeys,
        executedCellDirs,
        reusedCellDirs,
        out,
      });
      persistedWrites = persisted.writes;
    } catch (err) {
      // Control-cache persistence is best-effort: never abort verdict.json / record.json after spend settled.
      persistError = String((err as Error)?.message ?? err);
      io.err("WARN control-cache write skipped: " + persistError);
    }
  }
  replaceFile(
    join(out, "gskills-control-cache.json"),
    JSON.stringify(
      {
        schema_version: 1,
        mode: effectiveControlCache.mode,
        hits: effectiveControlCache.read ? executedControlHits : 0,
        misses: effectiveControlCache.read ? executedControlMisses : 0,
        writes: persistedWrites,
        ...(materializeErrors ? { materialize_errors: materializeErrors } : {}),
        ...(persistError ? { write_error: persistError } : {}),
      },
      null,
      2,
    ) + "\n",
  );

  const judged = tasks.some((t: any) => t.judge);
  const base = call.arms.base ? call.arms.base.ref.repo + "@" + call.arms.base.ref.sha : null;
  const context = {
    verdict_id: verdictId,
    harness_version: version(),
    trials: call.trials,
    effective: {
      noise_floor: call.noiseFloor,
      parallel: call.parallel,
      timeout_s: call.timeoutS,
      judge_model: judged ? call.judgeModel : null,
      isolation: call.isolation,
      policy_sha256: call.policy.sha256,
      base,
      skill: options.skill,
      output_caps: outputCaps,
      resolver_mode: resolvedMode.mode,
      max_tool_output_bytes: call.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES,
      artifact_max_bytes: call.artifactMaxBytes ?? null,
    },
    harness: {
      host: call.host,
      host_version: pins[call.host] ?? "unpinned",
      gstack_evals_version: version(),
      adapter_sha256: adapterSha256(call.host),
      image_digest: rig.imageDigest,
      base,
    },
    arm_trees: Object.fromEntries(call.arms.arms.flatMap((a: any) => (a.kind === "overlay" && a.dir ? [[a.name, treeSha256(readSkillFiles(a.dir))]] : []))),
    lock: report.lock ? { tasks_sha256: report.lock.lock.tasks.sha256, ext_sha256: report.lock.lock.ext?.sha256 ?? null, commit: report.lock.commit, post_hoc: false } : null,
    levels: null,
    spend: {
      ledger: call.ledger.path,
      ledger_record: call.record.path,
      committed: committedBefore + spend.committed,
      reserved: 0,
      unknown: unknownBefore + spend.unknown,
      cap: call.spendCap!,
      line_item: call.item,
      lease_id: spend.lease_id,
      approval: null,
      caps_history: [call.spendCap!],
    },
    adjudication: { blinded: true, judge_model: judged ? call.judgeModel : null },
    resumed_from: prior ? prior.verdict_id : null,
    wall_s: (Date.now() - started) / 1000,
    rig: null,
  };
  let rawExit = 2;
  try {
    rawExit = finishRun(run, context, out, io, false, { ...DEFAULT_OPTIONS, margin_points: call.margin });
  } catch (err) {
    const finishErr: SettlementBarrierFailure = { cellId: "finishRun", cellDir: out, code: "E_VERIFIER", message: String((err as Error)?.message ?? err) };
    settlementErrors.push(finishErr);
    settlementFailed = true;
    reportSettlementBarrierFailure(io, out, [finishErr], writeSettlementDiagnosticLog(out, settlementErrors));
    try { assertSafeVerdictFilePath(join(out, "verdict.json"), out); replaceFile(join(out, "verdict.json"), JSON.stringify({ schema_version: 1, verdict: "INCOMPLETE", exit_code: 2, reasons: ["E_VERIFIER"], resumable: false }, null, 2) + "\n"); } catch {}
  }
  const exit = settlementFailed ? mergeExitCode(rawExit, 2) : rawExit;
  let verdictReasons: string[] = [];
  if (settlementFailed) {
    try { verdictReasons = patchVerdictForSettlementBarrier(out, exit).reasons; } catch (err) { io.err("E_VERIFIER: failed to patch verdict.json after settlement barrier failure: " + String((err as Error)?.message ?? err)); verdictReasons = ["E_VERIFIER"]; }
  } else {
    const verdict = readRegularJsonObject(join(out, "verdict.json"), { required: true, corruptCode: "E_VERIFIER" }) as { reasons?: string[] };
    verdictReasons = Array.isArray(verdict.reasons) ? verdict.reasons.map(String) : [];
  }
  assertSafeVerdictFilePath(runFile, out);
  replaceFile(runFile, JSON.stringify({ ...record, recovery: null, ended: {
          exit_code: exit,
          reasons: verdictReasons,
          committed: spend.committed,
          ...(spend.held ? { held: spend.held } : {}),
          ...(spend.unknown ? { unknown: spend.unknown } : {}),
        },
      },
      null,
      2,
    ) + "\n",
  );
  return exit;
}

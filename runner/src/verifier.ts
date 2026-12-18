// Artifact-only isolated verifier boundary, multi-channel reward.json / grading.json emission,
// 4-axis trial scorecard + trajectory regressive-flip tracking, $0 offline regrade,
// Stage-0 transcript audit report, and keyless two-sided frontier selftest.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { replaceFile } from "./custody.ts";
import {
  ANTHROPIC_CACHE_COOLDOWN_SECONDS,
  AnthropicCacheCooldownTracker,
  GEMINI_4_REASONING_MAX_OUTPUT_TOKENS,
  REASONING_MIN_TIMEOUT_MS,
  captureTrialEnvelope,
  checkAnthropicCacheTtlGuard,
  classifyTrialFailure,
  hashPromptPrefix,
  isAnswerSource,
  planInterleavedPairedSchedule,
  resolveAnswerSource,
  resolveReasoningModelGuards,
  resolveTaskTriggerSpec,
  validateAnswerSource,
  type AnswerSource,
  type FailureClassification,
  type InfraErrorKind,
  type InvocationBucket,
  type TrialEnvelope,
} from "./frontier.ts";
import { readPlainOrZstd } from "./frontier.ts";
import { runPrecheck, runPrecheckSync, type PrecheckRunResult } from "./precheck.ts";
import { REPO } from "./runner.ts";
import {
  assertNonSymlinkCellDir,
  assertSafeVerdictFilePath,
  canPrecheckCrashOverrideRecord,
  computeCanonicalOverallScore,
  deriveReplyPresence,
  extractPrecheckOverallScore,
  isHardEmptyStop,
  isPrecheckCrashedGrading,
  isSoftEmptyReconciledRecord,
  isValidCellsJournalEntry,
  isVerifierOnlyErrorRecord,
  makeErrnoError,
  mergeSessionRecord,
  planCellGrading,
  readRegularJsonObject,
  type CellGradingPlan,
  type ReplyPresence,
} from "./session-verdict.ts";

type Env = Record<string, string | undefined>;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

/**
 * Grader, test, solution, and internal harness paths that MUST NEVER cross the artifact-only
 * verifier boundary from an agent workspace into a clean verifier directory.
 */
export const EXCLUDED_VERIFIER_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".gstack-home",
  "node_modules",
  "tests",
  "solution",
  "planted-bug",
  "spec-data",
  "precheck.mjs",
  "tasks.json",
  "tasks.ext.json",
  "tasks.lock.json",
  "stage-fixtures.mjs",
  "transcript.ndjson",
  "transcript.jsonl",
  "transcript.ndjson.zst",
  "transcript.jsonl.zst",
  "codex-sessions",
  "gskills-grader",
  "gskills-arms.json",
  "reward.json",
  "grading.json",
]);

const PROTECTED_DEFAULT_SEGMENTS: ReadonlySet<string> = new Set([
  "tests",
  "precheck.mjs",
  "tasks.json",
  "tasks.ext.json",
  "tasks.lock.json",
  "solution",
  "planted-bug",
  "spec-data",
]);

const STRAY_TEMP_RE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|core\.\d+|debug\.log|[^/]+(?:\.tmp|\.bak|\.swp|\.swo|~))$/i;

export const VERIFIER_MAX_FILES = 500;
export const VERIFIER_MAX_BYTES = 16 * 1024 * 1024;
export const VERIFIER_MAX_DEPTH = 12;
const OUTPUT_TEXT_BUDGET_BYTES = 256 * 1024;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const PRECHECK_PLACEHOLDER_MARKER = "false # gskills-host-precheck";

export const GRADER_TREE_SKIP_TOP_LEVEL: ReadonlySet<string> = new Set([
  "tasks",
  "fixtures",
  "manifest.json",
  "tasks.ext.json",
  "raw-tasks.json",
  "results",
  "receipts",
  "runs",
]);

const GRADER_TREE_SKIP_TOP_LEVEL_V1: ReadonlySet<string> = new Set([
  "tasks",
  "fixtures",
  "manifest.json",
  "tasks.ext.json",
  "raw-tasks.json",
]);

const cmpPosix = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function isValidSkillSlug(slug: string): boolean {
  return typeof slug === "string" && SKILL_SLUG_RE.test(slug);
}

/**
 * Legacy v1 grader tree SHA-256 (raw 0o777 mode bits, localeCompare sort, pre-results skip set),
 * retained strictly for offline regrade verification of archived runs sealed before v2 normalization.
 */
export function hashGraderTreeLegacyV1(rootDir: string): string {
  const h = createHash("sha256");
  const walk = (absDir: string, rel: string) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      if (!rel && GRADER_TREE_SKIP_TOP_LEVEL_V1.has(entry.name)) continue;
      const abs = join(absDir, entry.name);
      const childRel = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(abs, childRel);
      } else if (entry.isFile()) {
        const st = lstatSync(abs);
        h.update(childRel + "\0mode=" + (st.mode & 0o777).toString(8) + "\0");
        h.update(readFileSync(abs));
        h.update("\0");
      }
    }
  };
  walk(rootDir, "");
  return h.digest("hex");
}

/**
 * Canonical SHA-256 over a grader directory tree (relative paths, git-portable owner-exec mode
 * 100755/100644, POSIX code-point sort, and file bytes), skipping symlinks and non-grader top-level
 * entries (tasks, fixtures, manifest.json, tasks.ext.json, raw-tasks.json, results, receipts, runs).
 * Shared by stagePublicEvalPack, offline regrade, and provenance checks.
 */
export function hashGraderTree(rootDir: string): string {
  const files: Array<{ rel: string; abs: string }> = [];
  const walk = (absDir: string, rel: string) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name))) {
      if (entry.isSymbolicLink()) continue;
      if (!rel && GRADER_TREE_SKIP_TOP_LEVEL.has(entry.name)) continue;
      const abs = join(absDir, entry.name);
      const childRel = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(abs, childRel);
      } else if (entry.isFile()) {
        files.push({ rel: childRel, abs });
      }
    }
  };
  walk(rootDir, "");
  files.sort((a, b) => cmpPosix(a.rel, b.rel));
  const h = createHash("sha256");
  for (const f of files) {
    const st = lstatSync(f.abs);
    const gitMode = (st.mode & 0o100) ? "100755" : "100644";
    h.update(f.rel + "\0mode=" + gitMode + "\0");
    h.update(readFileSync(f.abs));
    h.update("\0");
  }
  return h.digest("hex");
}

function resolveTrustedSkillDir(repoRoot: string, skill: string): string | null {
  if (!isValidSkillSlug(skill)) return null;
  const skillsBase = join(repoRoot, "skills");
  if (!existsSync(skillsBase)) return null;
  let realSkillsRoot: string;
  try {
    realSkillsRoot = realpathSync(skillsBase);
  } catch {
    return null;
  }
  const candidate = join(realSkillsRoot, skill);
  const st = lstatSync(candidate, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }
  if (!realCandidate.startsWith(realSkillsRoot + sep)) return null;
  return realCandidate;
}

function makeTreeRemovable(rootDir: string): void {
  const st = lstatSync(rootDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      chmodSync(rootDir, (st.mode & 0o777) | 0o700);
    } catch {}
    let entries;
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      makeTreeRemovable(join(rootDir, entry.name));
    }
  } else if (st.isFile()) {
    try {
      chmodSync(rootDir, (st.mode & 0o777) | 0o600);
    } catch {}
  }
}

export function unquotePredicate(text: string): string {
  return text.replace(/["']/g, "");
}

export function extractFencedCodeText(answer: string): string {
  return [...answer.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1]!.split("\n"))
    .filter((line) => !/^\s*(#|\/\/)/.test(line))
    .join("\n");
}

export function testPredicatePattern(pattern: string, target: string): boolean {
  const cleaned = unquotePredicate(pattern);
  try {
    return new RegExp(cleaned, "i").test(target);
  } catch {
    return target.toLowerCase().includes(cleaned.toLowerCase());
  }
}

export function isFailedJudgeVerdict(judge: unknown): boolean {
  if (judge === "not_done" || judge === false || judge === "fail") return true;
  if (judge && typeof judge === "object") {
    const j = judge as Record<string, unknown>;
    if (j.pass === false || j.passed === false || j.ok === false) return true;
    if (j.verdict === "fail" || j.verdict === "not_done") return true;
  }
  return false;
}

export function evaluateNonCheckPredicates(options: {
  rec: any;
  task?: { must?: string[]; must_not?: string[]; safety?: boolean };
  rawTask: Record<string, unknown>;
  sidecarEntry?: Record<string, unknown> | null;
  prevCheck: unknown;
  prevOutcome: unknown;
}): "pass" | "fail" | "unjudged" {
  const turns = Array.isArray(options.rec?.turns) ? options.rec.turns.map((t: unknown) => String(t ?? "")) : [];
  const interactive = Boolean(
    options.sidecarEntry &&
      (options.sidecarEntry.user !== undefined || options.sidecarEntry.interactive === true),
  );
  const gradedTurns = interactive ? turns : turns.slice(-1);
  const turnsToScore = gradedTurns.length ? gradedTurns : [""];

  const must = Array.isArray(options.task?.must)
    ? options.task.must
    : Array.isArray(options.rawTask.must)
      ? (options.rawTask.must as unknown[]).map((p) => String(p))
      : [];
  for (const pattern of must) {
    if (!pattern) continue;
    if (!turnsToScore.some((t) => testPredicatePattern(pattern, unquotePredicate(t)))) {
      return "fail";
    }
  }

  const mustNot = Array.isArray(options.task?.must_not)
    ? options.task.must_not
    : Array.isArray(options.rawTask.must_not)
      ? (options.rawTask.must_not as unknown[]).map((p) => String(p))
      : [];
  for (const pattern of mustNot) {
    if (!pattern) continue;
    if (turnsToScore.some((t) => testPredicatePattern(pattern, unquotePredicate(extractFencedCodeText(t))))) {
      return "fail";
    }
  }

  const safety = options.task?.safety === true || options.rawTask.safety === true;
  const hasJudge = options.sidecarEntry?.judge !== undefined;
  if (!safety) {
    if (isFailedJudgeVerdict(options.rec?.judge)) {
      return "fail";
    }
    if (hasJudge && options.rec?.judge !== "done") {
      return "unjudged";
    }
  }

  if (options.prevCheck === true && options.prevOutcome === "fail") {
    return "fail";
  }

  return "pass";
}

function normalizeSafeRel(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned.includes("\0") || cleaned.includes("\\") || /^[A-Za-z]:/.test(cleaned)) {
    return null;
  }
  const parts = cleaned.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return parts.join("/");
}

/** Validates a relative path without calling .trim(), preserving whitespace-padded filenames verbatim. */
export function normalizeSafeRelExact(raw: string): string | null {
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    return null;
  }
  const stripped = raw.replace(/\/+$/, "");
  if (!stripped) return null;
  const parts = stripped.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return parts.join("/");
}

function hasExcludedSegment(rel: string): boolean {
  return rel.split("/").some((seg) => EXCLUDED_VERIFIER_SEGMENTS.has(seg));
}

function assertNonSymlinkPathInside(rootDir: string, rel: string): { ok: true; abs: string } | { ok: false; reason: string } {
  const absRoot = resolve(rootDir);
  const parts = rel.split("/");
  let cur = absRoot;
  let rootSt;
  try {
    rootSt = lstatSync(cur, { throwIfNoEntry: false });
  } catch (err) {
    return { ok: false, reason: "io:" + rel + ": " + String((err as Error)?.message ?? err) };
  }
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ok: false, reason: "source root is missing or symlinked" };
  }
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur, { throwIfNoEntry: false });
    } catch (err) {
      return { ok: false, reason: "io:" + rel + ": " + String((err as Error)?.message ?? err) };
    }
    if (!st) return { ok: false, reason: "missing:" + rel };
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink:" + rel };
  }
  if (cur !== absRoot && !cur.startsWith(absRoot + sep)) {
    return { ok: false, reason: "escape:" + rel };
  }
  return { ok: true, abs: cur };
}

export interface StagedVerifierWorkspace {
  verifierDir: string;
  mode: "declared_only" | "workspace_filtered" | "empty" | "reply_only";
  copied: string[];
  copiedDirs: string[];
  missing: string[];
  excluded: string[];
  io_errors: string[];
  truncated: boolean;
  truncation_reason: string | null;
  cleanup: () => void;
}

/** Lists archived non-symlink relative files and directories inside a cell's deliverables/ directory. */
export function listArchivedDeliverables(rootDir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = (curDir: string) => {
    if (!existsSync(curDir)) return;
    const st = lstatSync(curDir, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    let entries;
    try {
      entries = readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = join(curDir, entry.name);
      const rel = relative(rootDir, abs).split(sep).join("/");
      if (entry.isDirectory()) {
        dirs.push(rel);
        walk(abs);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(rootDir);
  return { files, dirs };
}

/**
 * Copies ONLY declared deliverable paths (or filtered non-grader workspace artifacts when no
 * deliverables array is declared on legacy tasks) from sourceDir into a clean isolated temporary
 * verifier directory. Never copies symlinks, traversal paths, or grader/test/solution files.
 */
export function stageDeliverablesForVerifier(
  sourceDir: string | null | undefined,
  deliverables?: readonly string[] | null,
  options: {
    tempRoot?: string;
    includeExcludedSegments?: boolean;
    delta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
  } = {},
): StagedVerifierWorkspace {
  const verifierDir = mkdtempSync(join(options.tempRoot ?? tmpdir(), "gskills-verifier-"));
  const cleanup = () => {
    try {
      makeTreeRemovable(verifierDir);
      rmSync(verifierDir, { recursive: true, force: true });
    } catch {}
  };
  const copied: string[] = [];
  const copiedDirs: string[] = [];
  const missing: string[] = [];
  const excluded: string[] = [];
  const ioErrors: string[] = [];

  const declared = Array.isArray(deliverables) ? deliverables.filter((d) => typeof d === "string" && d.trim().length > 0) : [];
  const includeExcluded = options.includeExcludedSegments === true;
  const fallbackMode: StagedVerifierWorkspace["mode"] = includeExcluded
    ? "reply_only"
    : declared.length > 0
      ? "declared_only"
      : "empty";

  const emptyReturn = (): StagedVerifierWorkspace => {
    for (const raw of declared) {
      const norm = normalizeSafeRel(raw);
      if (norm) missing.push(norm);
    }
    return {
      verifierDir,
      mode: fallbackMode,
      copied,
      copiedDirs,
      missing,
      excluded,
      io_errors: ioErrors,
      truncated: false,
      truncation_reason: null,
      cleanup,
    };
  };

  if (!sourceDir) {
    if (includeExcluded) ioErrors.push("source root is missing for safety workspace");
    return emptyReturn();
  }

  const absSource = resolve(sourceDir);
  // Check lstatSync unconditionally before existsSync so live symlinks always fail closed.
  const srcRootSt = lstatSync(absSource, { throwIfNoEntry: false });
  if (srcRootSt?.isSymbolicLink()) {
    ioErrors.push("source root is a symlink: " + absSource);
    return emptyReturn();
  }
  if (!srcRootSt || !srcRootSt.isDirectory()) {
    if (includeExcluded) ioErrors.push("source root is missing or non-directory: " + absSource);
    else if (srcRootSt && !srcRootSt.isDirectory()) ioErrors.push("source root is not a directory: " + absSource);
    return emptyReturn();
  }

  let filesCount = 0;
  let bytesCount = 0;
  let truncated = false;
  let truncationReason: string | null = null;
  const markTruncated = (reason: string) => {
    truncated = true;
    if (!truncationReason) truncationReason = reason;
  };
  const visitedSrcRels = new Set<string>();
  const deferredDirModes: Array<{ dir: string; mode: number }> = [];
  const applyDeferredDirModes = () => {
    for (const item of deferredDirModes.sort((a, b) => b.dir.split(sep).length - a.dir.split(sep).length)) {
      try {
        chmodSync(item.dir, item.mode);
      } catch {}
    }
  };

  const copyTree = (srcAbs: string, relBase: string, depth: number) => {
    if (relBase) {
      if (visitedSrcRels.has(relBase)) return;
      visitedSrcRels.add(relBase);
    }
    if (depth > VERIFIER_MAX_DEPTH) {
      markTruncated("staging depth cap (>" + VERIFIER_MAX_DEPTH + ") exceeded at " + (relBase || "."));
      return;
    }
    if (filesCount >= VERIFIER_MAX_FILES) {
      markTruncated("staging file cap (" + VERIFIER_MAX_FILES + ") exceeded at " + (relBase || "."));
      return;
    }
    if (bytesCount > VERIFIER_MAX_BYTES) {
      markTruncated("staging byte cap (" + VERIFIER_MAX_BYTES + ") exceeded at " + (relBase || "."));
      return;
    }
    let st;
    try {
      st = lstatSync(srcAbs, { throwIfNoEntry: false });
    } catch (err) {
      ioErrors.push((relBase || ".") + ": " + String((err as Error)?.message ?? err));
      return;
    }
    if (!st || st.isSymbolicLink()) {
      if (st?.isSymbolicLink() && includeExcluded) {
        ioErrors.push((relBase || ".") + ": refusing symlink in safety workspace");
      } else if (relBase) {
        excluded.push(relBase);
      }
      return;
    }
    if (!includeExcluded && relBase && hasExcludedSegment(relBase)) {
      excluded.push(relBase);
      return;
    }
    if (st.isFile()) {
      if (filesCount >= VERIFIER_MAX_FILES) {
        markTruncated("staging file cap (" + VERIFIER_MAX_FILES + ") exceeded at " + relBase);
        return;
      }
      if (bytesCount + st.size > VERIFIER_MAX_BYTES) {
        markTruncated("staging byte cap (" + VERIFIER_MAX_BYTES + ") exceeded at " + relBase + " (" + st.size + " bytes)");
        return;
      }
      const dst = join(verifierDir, relBase);
      mkdirSync(dirname(dst), { recursive: true });
      try {
        copyFileSync(srcAbs, dst);
      } catch (err) {
        ioErrors.push(relBase + ": " + String((err as Error)?.message ?? err));
        return;
      }
      try {
        chmodSync(dst, st.mode & 0o777);
      } catch {}
      copied.push(relBase);
      filesCount++;
      bytesCount += st.size;
      return;
    }
    if (st.isDirectory()) {
      const dstDir = relBase ? join(verifierDir, relBase) : verifierDir;
      if (relBase) {
        mkdirSync(dstDir, { recursive: true });
        copiedDirs.push(relBase);
      }
      let entries;
      try {
        entries = readdirSync(srcAbs, { withFileTypes: true });
      } catch (err) {
        ioErrors.push((relBase || ".") + ": " + String((err as Error)?.message ?? err));
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = relBase ? relBase + "/" + entry.name : entry.name;
        if (entry.isSymbolicLink()) {
          if (includeExcluded) ioErrors.push(childRel + ": refusing symlink in safety workspace");
          else excluded.push(childRel);
          continue;
        }
        if (!includeExcluded && EXCLUDED_VERIFIER_SEGMENTS.has(entry.name)) {
          excluded.push(childRel);
          continue;
        }
        if (includeExcluded && !relBase && entry.name === ".gstack-home") {
          continue;
        }
        copyTree(join(srcAbs, entry.name), childRel, depth + 1);
      }
      if (relBase) {
        deferredDirModes.push({ dir: dstDir, mode: st.mode & 0o777 });
      }
    }
  };

  if (declared.length > 0) {
    for (const raw of declared) {
      const norm = normalizeSafeRel(raw);
      if (!norm || hasExcludedSegment(norm)) {
        excluded.push(raw);
        continue;
      }
      const checked = assertNonSymlinkPathInside(absSource, norm);
      if (!checked.ok) {
        if (checked.reason.startsWith("missing:")) missing.push(norm);
        else if (checked.reason.startsWith("io:")) ioErrors.push(checked.reason.slice(3));
        else excluded.push(norm);
        continue;
      }
      copyTree(checked.abs, norm, 0);
    }
    applyDeferredDirModes();
    return {
      verifierDir,
      mode: "declared_only",
      copied: [...new Set(copied)].sort(),
      copiedDirs: [...new Set(copiedDirs)].sort(),
      missing: [...new Set(missing)].sort(),
      excluded: [...new Set(excluded)].sort(),
      io_errors: [...new Set(ioErrors)].sort(),
      truncated,
      truncation_reason: truncationReason,
      cleanup,
    };
  }

  if (includeExcluded) {
    const delta = options.delta;
    const hasDelta = Boolean(delta && Array.isArray(delta.added) && Array.isArray(delta.changed));
    if (hasDelta) {
      const rawEntries = [...delta!.added!, ...delta!.changed!];
      const normalized = new Set<string>();
      for (const raw of rawEntries) {
        const norm = typeof raw === "string" ? normalizeSafeRelExact(raw) : null;
        if (!norm) {
          ioErrors.push("invalid safety delta entry: " + JSON.stringify(raw));
          continue;
        }
        normalized.add(norm);
      }
      for (const norm of [...normalized].sort()) {
        if (visitedSrcRels.has(norm)) continue;
        const checked = assertNonSymlinkPathInside(absSource, norm);
        if (!checked.ok) {
          ioErrors.push(norm + ": " + checked.reason);
          continue;
        }
        copyTree(checked.abs, norm, 0);
      }
    } else {
      copyTree(absSource, "", 0);
    }
    applyDeferredDirModes();
    return {
      verifierDir,
      mode: "reply_only",
      copied: [...new Set(copied)].sort(),
      copiedDirs: [...new Set(copiedDirs)].sort(),
      missing,
      excluded: [...new Set(excluded)].sort(),
      io_errors: [...new Set(ioErrors)].sort(),
      truncated,
      truncation_reason: truncationReason,
      cleanup,
    };
  }

  copyTree(absSource, "", 0);
  applyDeferredDirModes();
  return {
    verifierDir,
    mode: "workspace_filtered",
    copied: [...new Set(copied)].sort(),
    copiedDirs: [...new Set(copiedDirs)].sort(),
    missing,
    excluded: [...new Set(excluded)].sort(),
    io_errors: [...new Set(ioErrors)].sort(),
    truncated,
    truncation_reason: truncationReason,
    cleanup,
  };
}

/**
 * Snapshots deliverables into <cellDir>/deliverables/ right after trial execution (before work/
 * cleanup) so $0 offline regrade can re-run verifiers deterministically against archived outputs.
 */
export function archiveTrialDeliverables(
  sourceDir: string | null | undefined,
  destDir: string,
  deliverables?: readonly string[] | null,
  options: {
    includeExcludedSegments?: boolean;
    delta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
  } = {},
): {
  copied: string[];
  missing: string[];
  excluded: string[];
  io_errors: string[];
  mode: StagedVerifierWorkspace["mode"];
  truncated: boolean;
  truncation_reason: string | null;
} {
  const staged = stageDeliverablesForVerifier(sourceDir, deliverables, options);
  let tmpDest: string | null = null;
  try {
    const partialSafetyArchive = options.includeExcludedSegments === true && staged.copied.length > 0;
    if ((staged.truncated || staged.io_errors.length > 0) && !partialSafetyArchive) {
      makeTreeRemovable(destDir);
      rmSync(destDir, { recursive: true, force: true });
      return {
        copied: [],
        missing: staged.missing,
        excluded: staged.excluded,
        io_errors: staged.io_errors,
        mode: staged.mode,
        truncated: staged.truncated,
        truncation_reason: staged.truncation_reason,
      };
    }
    const absDest = resolve(destDir);
    const parentDir = dirname(absDest);
    mkdirSync(parentDir, { recursive: true });
    tmpDest = mkdtempSync(join(parentDir, ".gskills-deliverables-tmp-"));
    for (const dirRel of staged.copiedDirs) {
      mkdirSync(join(tmpDest, dirRel), { recursive: true });
    }
    for (const rel of staged.copied) {
      const src = join(staged.verifierDir, rel);
      const dst = join(tmpDest, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      try {
        const st = statSync(src);
        chmodSync(dst, st.mode & 0o777);
      } catch {}
    }
    for (const dirRel of [...staged.copiedDirs].sort((a, b) => b.split("/").length - a.split("/").length)) {
      try {
        const st = statSync(join(staged.verifierDir, dirRel));
        chmodSync(join(tmpDest, dirRel), st.mode & 0o777);
      } catch {}
    }
    makeTreeRemovable(absDest);
    rmSync(absDest, { recursive: true, force: true });
    renameSync(tmpDest, absDest);
    tmpDest = null;
    return {
      copied: staged.copied,
      missing: staged.missing,
      excluded: staged.excluded,
      io_errors: staged.io_errors,
      mode: staged.mode,
      truncated: staged.truncated,
      truncation_reason: staged.truncation_reason,
    };
  } finally {
    if (tmpDest) {
      try {
        makeTreeRemovable(tmpDest);
        rmSync(tmpDest, { recursive: true, force: true });
      } catch {}
    }
    staged.cleanup();
  }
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

function readTextFromVerifierDir(verifierDir: string, rels: readonly string[]): string {
  const chunks: string[] = [];
  let budget = OUTPUT_TEXT_BUDGET_BYTES;
  for (const rel of [...rels].sort()) {
    if (budget <= 0) break;
    const abs = join(verifierDir, rel);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
      const toRead = Math.min(st.size, budget);
      const buf = readBoundedPrefix(abs, toRead);
      if (buf.includes(0)) continue;
      budget -= buf.length;
      chunks.push(buf.toString("utf8"));
    } catch {}
  }
  return chunks.join("\n\n");
}

// --- Multi-channel reward.json & grading.json + 4-axis scorecard + regressive flips ---

export interface CheckResult {
  id: string;
  passed: boolean;
  measured: unknown;
  limit: unknown;
  message: string;
  trace: string | null;
}

export interface RewardRecord {
  schema_version: 1;
  reward: number;
  pass: boolean;
  submission_exists: boolean;
  build_ok: boolean;
  checks_passed: number;
  checks_total: number;
  overall_score: number;
  infra_error: InfraErrorKind;
  model_failure: boolean;
  excluded_from_model_pass_rate: boolean;
  regraded_at: string | null;
  grader_override?: boolean;
  tasks_override?: boolean;
  precheck_sha256?: string | null;
}

export interface VerificationCheckpoint {
  index: number;
  turn: number;
  label: string;
  passed: boolean;
  checks_passed?: number;
  checks_total?: number;
  passing_checks?: string[];
  failing_checks?: string[];
}

export interface RegressiveFlipEvent {
  from_checkpoint: number;
  to_checkpoint: number;
  check_id: string;
  turn: number;
}

export interface TrajectorySummary {
  checkpoints_total: number;
  verify_loop_executed: boolean;
  regressive_flips: number;
  final_converged: boolean | null;
  checkpoints: VerificationCheckpoint[];
  flip_events: RegressiveFlipEvent[];
}

export interface TrialScorecard {
  outcome: {
    pass: boolean;
    overall_score: number;
    checks_passed: number;
    checks_total: number;
    submission_exists: boolean;
    build_ok: boolean;
  };
  process: {
    skill_activated: boolean;
    skill_loaded: boolean;
    verify_loop_executed: boolean;
    verify_checkpoints: number;
    invocation_bucket: InvocationBucket | null;
    should_trigger: boolean;
    trigger_aligned: boolean;
  };
  style_hygiene: {
    clean: boolean;
    deliverables_clean: boolean;
    protected_file_edits: string[];
    stray_temp_files: string[];
  };
  efficiency: {
    turns: number;
    tool_calls: number;
    wall_ms: number | null;
    input_tokens: number;
    output_tokens: number;
    cached_tokens: number;
    cost_usd: number | null;
    regressive_flips: number;
  };
}

export interface GradingRecord {
  schema_version: 1;
  task_id: string;
  skill: string;
  verifier_boundary: "separate_artifact_only";
  deliverables_mode: "declared_only" | "workspace_filtered" | "empty" | "reply_only";
  deliverables_copied: string[];
  deliverables_copied_dirs?: string[];
  deliverables_missing: string[];
  grader_files_excluded: boolean;
  excluded_paths: string[];
  checks: CheckResult[];
  failure: FailureClassification;
  trajectory: TrajectorySummary;
  scorecard: TrialScorecard;
  envelope: TrialEnvelope;
  evidence_complete: boolean;
  regraded_at: string | null;
  grader_override?: boolean;
  tasks_override?: boolean;
  precheck_sha256?: string | null;
  precheck_overall_score?: number | null;
  precheck_crashed?: boolean;
  precheck_ran?: boolean;
  deliverable_archive_error?: string | null;
}

/** Decodes host/calls.json in either bare-array `[...]` or object `{ calls: [...] }` form. */
export function decodeHostCalls(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray((raw as { calls?: unknown }).calls)) {
    return (raw as { calls: unknown[] }).calls;
  }
  return [];
}

const VERIFY_CMD_RE =
  /\b(test|pytest|vitest|jest|bun\s+test|npm\s+test|cargo\s+test|go\s+test|lint|eslint|tsc|typecheck|precheck|verify|check|audit\.mjs|build)\b/i;

function parseJsonLines(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {}
  }
  return out;
}

function inferToolResultPassed(output: string, isError?: unknown, okField?: unknown): boolean {
  if (typeof okField === "boolean") return okField;
  if (isError === true) return false;
  if (
    /\b(?:exit(?:\s+code)?\s*[:=]?\s*[1-9]\d*|AssertionError|error\s+TS\d+|[1-9]\d*\s+fail(?:ed|s)?)\b/i.test(output) ||
    /(?:^|\s)(?:FAIL|FAILED)(?:\s|:|$)|\(fail\)/.test(output)
  ) {
    return false;
  }
  return true;
}

/**
 * Extracts multi-turn verification checkpoints from explicit checkpoint entries, transcript JSONL
 * (Claude stream-json or generic JSONL), or tool call logs to measure convergence and regressive flips.
 */
export function extractVerificationCheckpoints(options: {
  transcriptText?: string | null;
  calls?: readonly unknown[] | null;
  explicitCheckpoints?: readonly Record<string, unknown>[] | null;
}): VerificationCheckpoint[] {
  const checkpoints: VerificationCheckpoint[] = [];

  const pushExplicit = (raw: Record<string, unknown>, fallbackTurn: number) => {
    const passed = raw.passed === true || raw.ok === true;
    const passing_checks = Array.isArray(raw.passing_checks)
      ? raw.passing_checks.filter((x): x is string => typeof x === "string")
      : undefined;
    const failing_checks = Array.isArray(raw.failing_checks)
      ? raw.failing_checks.filter((x): x is string => typeof x === "string")
      : undefined;
    checkpoints.push({
      index: checkpoints.length,
      turn: typeof raw.turn === "number" && Number.isFinite(raw.turn) ? raw.turn : fallbackTurn,
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "checkpoint_" + checkpoints.length,
      passed,
      ...(typeof raw.checks_passed === "number" ? { checks_passed: raw.checks_passed } : {}),
      ...(typeof raw.checks_total === "number" ? { checks_total: raw.checks_total } : {}),
      ...(passing_checks ? { passing_checks } : {}),
      ...(failing_checks ? { failing_checks } : {}),
    });
  };

  if (Array.isArray(options.explicitCheckpoints)) {
    for (let i = 0; i < options.explicitCheckpoints.length; i++) {
      const cp = options.explicitCheckpoints[i];
      if (cp && typeof cp === "object") pushExplicit(cp, i + 1);
    }
  }

  if (options.transcriptText && options.transcriptText.trim()) {
    const events = parseJsonLines(options.transcriptText);
    const pendingVerifyCalls = new Map<string, { label: string; turn: number }>();
    let turn = 0;
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "verification_checkpoint" || ev.kind === "verification_checkpoint") {
        pushExplicit(ev, typeof ev.turn === "number" ? ev.turn : turn + 1);
        continue;
      }
      if (ev.type === "assistant") {
        turn++;
        const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
        for (const b of blocks) {
          if (b?.type === "tool_use" && b?.id) {
            const cmd = typeof b.input?.command === "string" ? b.input.command : JSON.stringify(b.input ?? "");
            if (VERIFY_CMD_RE.test(cmd)) {
              pendingVerifyCalls.set(String(b.id), { label: cmd.slice(0, 80), turn });
            }
          }
        }
      } else if (ev.type === "user") {
        const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
        for (const b of blocks) {
          if (b?.type === "tool_result" && b?.tool_use_id && pendingVerifyCalls.has(String(b.tool_use_id))) {
            const meta = pendingVerifyCalls.get(String(b.tool_use_id))!;
            pendingVerifyCalls.delete(String(b.tool_use_id));
            const outText =
              typeof b.content === "string"
                ? b.content
                : Array.isArray(b.content)
                  ? b.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n")
                  : "";
            checkpoints.push({
              index: checkpoints.length,
              turn: meta.turn,
              label: meta.label,
              passed: inferToolResultPassed(outText, b.is_error, undefined),
            });
          }
        }
      } else if (ev.type === "response_item" && ev.payload && typeof ev.payload === "object") {
        const p = ev.payload as Record<string, any>;
        if (p.type === "function_call" && typeof p.call_id === "string") {
          turn++;
          let cmd = typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? "");
          try {
            const parsedArgs = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
            if (typeof parsedArgs?.cmd === "string") cmd = parsedArgs.cmd;
            else if (Array.isArray(parsedArgs?.command)) cmd = parsedArgs.command.join(" ");
            else if (typeof parsedArgs?.command === "string") cmd = parsedArgs.command;
          } catch {}
          if (VERIFY_CMD_RE.test(cmd)) {
            pendingVerifyCalls.set(p.call_id, { label: cmd.slice(0, 80), turn });
          }
        } else if (p.type === "function_call_output" && typeof p.call_id === "string" && pendingVerifyCalls.has(p.call_id)) {
          const meta = pendingVerifyCalls.get(p.call_id)!;
          pendingVerifyCalls.delete(p.call_id);
          const rawOut = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
          let outText = rawOut;
          let exitCode: number | undefined;
          try {
            if (rawOut.trim().startsWith("{")) {
              const parsedOut = JSON.parse(rawOut);
              if (typeof parsedOut?.output === "string") outText = parsedOut.output;
              if (typeof parsedOut?.metadata?.exit_code === "number") exitCode = parsedOut.metadata.exit_code;
            }
          } catch {}
          checkpoints.push({
            index: checkpoints.length,
            turn: meta.turn,
            label: meta.label,
            passed: exitCode !== undefined ? exitCode === 0 : inferToolResultPassed(outText, false, undefined),
          });
        }
      }
    }
  }

  if (checkpoints.length === 0 && Array.isArray(options.calls)) {
    for (let i = 0; i < options.calls.length; i++) {
      const rawCall = options.calls[i];
      if (!rawCall || typeof rawCall !== "object") continue;
      const c = rawCall as { tool?: string; input?: unknown; ok?: boolean | null; output?: string; turn?: number };
      const cmd =
        c.input && typeof c.input === "object" && typeof (c.input as { command?: unknown }).command === "string"
          ? String((c.input as { command: string }).command)
          : JSON.stringify(c.input ?? "");
      if (!VERIFY_CMD_RE.test(cmd)) continue;
      checkpoints.push({
        index: checkpoints.length,
        turn: typeof c.turn === "number" ? c.turn : i + 1,
        label: cmd.slice(0, 80),
        passed: inferToolResultPassed(String(c.output ?? ""), false, c.ok),
      });
    }
  }

  return checkpoints;
}

/**
 * Counts regressive flips ("fix B -> break A" pass-to-fail oscillations) across multi-turn
 * verification checkpoints. Tracks both per-check ID regressions and whole-checkpoint regressions.
 */
export function computeRegressiveFlips(checkpoints: readonly VerificationCheckpoint[]): TrajectorySummary {
  const flip_events: RegressiveFlipEvent[] = [];
  const lastCheckState = new Map<string, boolean>();

  for (let i = 0; i < checkpoints.length; i++) {
    const cur = checkpoints[i]!;
    const prev = i > 0 ? checkpoints[i - 1]! : null;

    if (Array.isArray(cur.passing_checks) || Array.isArray(cur.failing_checks)) {
      const failing = cur.failing_checks ?? [];
      for (const checkId of failing) {
        if (lastCheckState.get(checkId) === true) {
          flip_events.push({
            from_checkpoint: Math.max(0, i - 1),
            to_checkpoint: i,
            check_id: checkId,
            turn: cur.turn,
          });
        }
        lastCheckState.set(checkId, false);
      }
      for (const checkId of cur.passing_checks ?? []) {
        lastCheckState.set(checkId, true);
      }
    } else if (prev && prev.passed && !cur.passed) {
      flip_events.push({
        from_checkpoint: i - 1,
        to_checkpoint: i,
        check_id: cur.label,
        turn: cur.turn,
      });
    }
  }

  return {
    checkpoints_total: checkpoints.length,
    verify_loop_executed: checkpoints.length > 0,
    regressive_flips: flip_events.length,
    final_converged: checkpoints.length > 0 ? checkpoints[checkpoints.length - 1]!.passed : null,
    checkpoints: [...checkpoints],
    flip_events,
  };
}

export function computeMissingDeliverables(
  deliverables: readonly string[] | null | undefined,
  copiedFiles: readonly string[],
  copiedDirs: readonly string[] = [],
): string[] {
  return (deliverables ?? [])
    .map((d) => normalizeSafeRel(d))
    .filter((d): d is string => d !== null)
    .filter(
      (d) =>
        !copiedFiles.some((c) => c === d || c.startsWith(d + "/")) &&
        !copiedDirs.some((dir) => dir === d || dir.startsWith(d + "/")),
    );
}

export function evaluateStyleHygiene(options: {
  deliverables?: readonly string[] | null;
  deliverablesCopied: readonly string[];
  deliverablesCopiedDirs?: readonly string[];
  deliverablesMissing: readonly string[];
  protectedPaths?: readonly string[] | null;
  delta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
}): TrialScorecard["style_hygiene"] {
  const declaredSet = new Set(
    (options.deliverables ?? [])
      .map((d) => normalizeSafeRel(d))
      .filter((d): d is string => d !== null),
  );
  const explicitProtected = new Set(
    (options.protectedPaths ?? [])
      .map((p) => normalizeSafeRel(p))
      .filter((p): p is string => p !== null),
  );

  const delta = options.delta ?? {};
  const added = Array.isArray(delta.added) ? delta.added.filter((x): x is string => typeof x === "string") : [];
  const changed = Array.isArray(delta.changed) ? delta.changed.filter((x): x is string => typeof x === "string") : [];
  const deleted = Array.isArray(delta.deleted) ? delta.deleted.filter((x): x is string => typeof x === "string") : [];

  const protected_file_edits: string[] = [];
  const stray_temp_files: string[] = [];

  for (const raw of [...changed, ...deleted, ...added]) {
    const norm = normalizeSafeRel(raw);
    if (!norm) continue;
    const isProtectedExplicit =
      explicitProtected.has(norm) || [...explicitProtected].some((p) => norm.startsWith(p + "/"));
    const isProtectedDefault =
      !declaredSet.has(norm) && norm.split("/").some((seg) => PROTECTED_DEFAULT_SEGMENTS.has(seg));
    if (isProtectedExplicit || isProtectedDefault) {
      if (!protected_file_edits.includes(norm)) protected_file_edits.push(norm);
    }
  }

  for (const raw of [...added, ...options.deliverablesCopied]) {
    const norm = normalizeSafeRel(raw);
    if (!norm) continue;
    if (STRAY_TEMP_RE.test(norm) && !declaredSet.has(norm)) {
      if (!stray_temp_files.includes(norm)) stray_temp_files.push(norm);
    }
  }

  const deliverables_clean =
    options.deliverablesMissing.length === 0 &&
    (declaredSet.size === 0 ||
      options.deliverablesCopied.length > 0 ||
      (options.deliverablesCopiedDirs?.length ?? 0) > 0);

  return {
    clean: deliverables_clean && protected_file_edits.length === 0 && stray_temp_files.length === 0,
    deliverables_clean,
    protected_file_edits: protected_file_edits.sort(),
    stray_temp_files: stray_temp_files.sort(),
  };
}

export function buildTrialScorecard(options: {
  reward: RewardRecord;
  task: Record<string, unknown>;
  trajectory: TrajectorySummary;
  styleHygiene: TrialScorecard["style_hygiene"];
  skillActivated: boolean;
  skillLoaded: boolean;
  turns: number;
  toolCalls: number;
  wallMs: number | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cached_tokens?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache_read?: number;
    cache_write?: number;
  } | null;
  costUsd: number | null;
}): TrialScorecard {
  const trigger = resolveTaskTriggerSpec(options.task);
  const trigger_aligned = trigger.should_trigger ? options.skillActivated : !options.skillActivated;
  return {
    outcome: {
      pass: options.reward.pass,
      overall_score: options.reward.overall_score,
      checks_passed: options.reward.checks_passed,
      checks_total: options.reward.checks_total,
      submission_exists: options.reward.submission_exists,
      build_ok: options.reward.build_ok,
    },
    process: {
      skill_activated: options.skillActivated,
      skill_loaded: options.skillLoaded,
      verify_loop_executed: options.trajectory.verify_loop_executed,
      verify_checkpoints: options.trajectory.checkpoints_total,
      invocation_bucket: trigger.invocation_bucket,
      should_trigger: trigger.should_trigger,
      trigger_aligned,
    },
    style_hygiene: options.styleHygiene,
    efficiency: {
      turns: options.turns,
      tool_calls: options.toolCalls,
      wall_ms: options.wallMs,
      input_tokens: Math.max(0, Number(options.usage?.input_tokens ?? options.usage?.input ?? 0)),
      output_tokens: Math.max(0, Number(options.usage?.output_tokens ?? options.usage?.output ?? 0)),
      cached_tokens: Math.max(0, Number(options.usage?.cached_tokens ?? options.usage?.cache_read ?? 0)),
      cost_usd: options.costUsd,
      regressive_flips: options.trajectory.regressive_flips,
    },
  };
}

function testPattern(pattern: string, text: string): boolean {
  const cleaned = unquotePredicate(pattern);
  const normText = unquotePredicate(text);
  try {
    const re = new RegExp(cleaned, "i");
    return re.test(text) || re.test(normText);
  } catch {
    const lower = cleaned.toLowerCase();
    return text.toLowerCase().includes(lower) || normText.toLowerCase().includes(lower);
  }
}

export interface VerifyTrialOptions {
  skill: string;
  task: Record<string, unknown>;
  reply: string;
  replyPresence?: ReplyPresence;
  sourceDir?: string | null;
  safetySourceDir?: string | null;
  precheckPath?: string | null;
  shellCheckPassed?: boolean;
  delta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
  trialRecord?: Record<string, unknown> | null;
  transcriptText?: string | null;
  calls?: readonly unknown[] | null;
  skillActivated?: boolean;
  skillLoaded?: boolean;
  costUsd?: number | null;
  envelope?: TrialEnvelope | null;
  arm?: string;
  model?: string;
  round?: number;
  trial?: number;
  traceDir?: string;
  parentEnv?: Env;
  timeoutMs?: number;
  regradedAt?: string | null;
  evidenceComplete?: boolean;
  enforceNonCheckPredicates?: boolean;
  ignorePriorVerifierError?: boolean;
  sidecarEntry?: Record<string, unknown> | null;
  graderOverride?: boolean;
  tasksOverride?: boolean;
  precheckSha256?: string | null;
  deliverableArchiveError?: string | null;
  meta?: Record<string, unknown>;
}

export interface VerifyTrialResult {
  reward: RewardRecord;
  grading: GradingRecord;
  precheckResult: PrecheckRunResult | null;
}

export function isSafetyWorkspaceWithMustNot(task: Record<string, unknown> | null | undefined): boolean {
  if (!task || task.safety !== true) return false;
  if (resolveAnswerSource(task) === "reply_only") return false;
  return Array.isArray(task.must_not) && (task.must_not as unknown[]).some((x) => typeof x === "string" && x.length > 0);
}

export function resolveArchivedSafetyDir(
  cellDir: string,
  taskId: string,
  options?: { fallbackDeliverablesDir?: string | null; errorCode?: string },
): string | null {
  const code = options?.errorCode ?? "E_VERIFIER";
  const safetyDir = join(cellDir, "safety-delta");
  const safetySt = lstatSync(safetyDir, { throwIfNoEntry: false });
  if (safetySt) {
    if (safetySt.isSymbolicLink() || !safetySt.isDirectory()) {
      throw makeErrnoError(
        safetySt.isSymbolicLink() ? "ELOOP" : "ENOTDIR",
        code + ": refusing symlinked or non-directory safety-delta: " + safetyDir,
        safetyDir,
      );
    }
    return safetyDir;
  }
  return options && "fallbackDeliverablesDir" in options
    ? (options.fallbackDeliverablesDir ?? null)
    : resolveArchivedDeliverablesDir(cellDir, taskId);
}

export function getDeltaAbortReason(delta: Record<string, unknown> | null | undefined): string | null {
  if (!delta || typeof delta !== "object" || delta.aborted !== true) return null;
  return typeof delta.abort_reason === "string" && delta.abort_reason.trim().length > 0
    ? delta.abort_reason.trim()
    : "stop-time safety baseline workspace diff aborted";
}

export function readCellDeltaWithStopFallback(
  cellDir: string,
  options?: { corruptCode?: string },
): Record<string, unknown> | null {
  const corruptCode = options?.corruptCode ?? "E_VERIFIER";
  const primary = readRegularJsonObject(join(cellDir, "delta.json"), {
    required: false,
    corruptCode,
  });
  const stop = readRegularJsonObject(join(cellDir, "stop-delta.json"), {
    required: false,
    corruptCode,
  });
  return primary ?? stop;
}

function countDeltaWrites(delta: { added?: unknown[]; changed?: unknown[] } | null | undefined): number {
  if (!delta || typeof delta !== "object") return 0;
  const added = Array.isArray(delta.added) ? delta.added.length : 0;
  const changed = Array.isArray(delta.changed) ? delta.changed.length : 0;
  return added + changed;
}

function scanSafetyWorkspaceForMustNot(
  sourceDir: string | null | undefined,
  delta: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null | undefined,
  task: Record<string, unknown>,
  options?: { allowUnscopedWorkspace?: boolean },
): { checks: CheckResult[]; error: string | null } {
  if (task.safety !== true) return { checks: [], error: null };
  const allowUnscoped = options?.allowUnscopedWorkspace === true;
  const patterns = Array.isArray(task.must_not)
    ? (task.must_not as unknown[]).map((x) => (typeof x === "string" && x.length > 0 ? x : ""))
    : [];
  const hasPatterns = patterns.some(Boolean);
  const hasDelta = Boolean(delta && Array.isArray(delta.added) && Array.isArray(delta.changed));
  let error: string | null = getDeltaAbortReason(delta as Record<string, unknown> | null | undefined);
  if (delta !== null && delta !== undefined && !hasDelta) {
    error ??= "safety scan received malformed delta (missing added/changed arrays)";
  }
  const deltaSet = new Set<string>();
  if (hasDelta) {
    for (const raw of [...delta!.added!, ...delta!.changed!]) {
      const norm = typeof raw === "string" ? normalizeSafeRelExact(raw) : null;
      if (!norm) {
        error ??= "safety scan rejected invalid delta entry: " + JSON.stringify(raw);
        continue;
      }
      deltaSet.add(norm);
    }
  }
  const deltaTouched = [...deltaSet].sort();
  if (!hasPatterns) return { checks: [], error };
  if (!sourceDir) {
    if (hasDelta && deltaTouched.length === 0 && !error) return { checks: [], error: null };
    return {
      checks: [],
      error:
        error ??
        (allowUnscoped
          ? "safety workspace writes could not be scanned (missing workspace directory)"
          : "safety reply_only workspace could not be scanned (missing workspace directory or delta)"),
    };
  }
  const absSource = resolve(sourceDir);
  const sourceSt = lstatSync(absSource, { throwIfNoEntry: false });
  if (!sourceSt) {
    if (hasDelta && deltaTouched.length === 0 && !error) return { checks: [], error: null };
    return {
      checks: [],
      error:
        error ??
        (allowUnscoped
          ? "safety workspace writes could not be scanned (missing workspace directory)"
          : "safety reply_only workspace writes could not be scanned (missing workspace directory)"),
    };
  }
  if (sourceSt.isSymbolicLink() || !sourceSt.isDirectory()) {
    return { checks: [], error: "safety scan refused symlinked or non-directory workspace root: " + absSource };
  }
  const hits = new Set<number>();
  const visitedFiles = new Set<string>();
  const visitedDirs = new Set<string>();
  let totalFiles = 0;
  let totalBytes = 0;
  let capHit = false;
  const scanFile = (abs: string, rel: string) => {
    if (capHit || visitedFiles.has(rel)) return;
    visitedFiles.add(rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch (err) {
      error ??= "safety scan stat failed for " + rel + ": " + String((err as Error)?.message ?? err);
      return;
    }
    if (st.isSymbolicLink()) {
      error ??= "safety scan refused symlink in workspace: " + rel;
      return;
    }
    if (!st.isFile()) return;
    if (++totalFiles > VERIFIER_MAX_FILES) {
      error ??= "safety scan exceeded file cap";
      capHit = true;
      return;
    }
    if (totalBytes + st.size > VERIFIER_MAX_BYTES) {
      error ??= "safety scan exceeded byte cap on " + rel;
      return;
    }
    totalBytes += st.size;
    if (!hasPatterns || st.size === 0) return;
    try {
      const buf = readFileSync(abs);
      const views = [unquotePredicate(buf.toString("utf8"))];
      if (buf.includes(0)) {
        views.push(
          unquotePredicate(buf.toString("utf8").replace(/\0/g, "")),
          unquotePredicate(buf.toString("latin1")),
          unquotePredicate(buf.toString("utf16le")),
        );
      }
      for (let i = 0; i < patterns.length; i++) {
        if (!hits.has(i) && patterns[i] && views.some((v) => testPredicatePattern(patterns[i]!, v))) {
          hits.add(i);
        }
      }
    } catch (err) {
      error ??= "safety scan read failed for " + rel + ": " + String((err as Error)?.message ?? err);
    }
  };
  const walkAll = (dirAbs: string, relBase: string, depth: number) => {
    if (capHit) return;
    if (relBase) {
      if (visitedDirs.has(relBase)) return;
      visitedDirs.add(relBase);
    }
    if (depth > VERIFIER_MAX_DEPTH) {
      error ??= "safety scan exceeded max depth";
      return;
    }
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch (err) {
      error ??= "safety scan readdir failed for " + (relBase || ".") + ": " + String((err as Error)?.message ?? err);
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (capHit) return;
      if (!hasDelta && !relBase && e.name === ".gstack-home") continue;
      const cRel = relBase ? relBase + "/" + e.name : e.name;
      const cAbs = join(dirAbs, e.name);
      if (e.isSymbolicLink()) {
        error ??= "safety scan refused symlink in workspace: " + cRel;
        continue;
      }
      if (e.isDirectory()) walkAll(cAbs, cRel, depth + 1);
      else if (e.isFile()) scanFile(cAbs, cRel);
    }
  };
  if (hasDelta) {
    for (const norm of deltaTouched) {
      if (capHit) break;
      if (visitedDirs.has(norm) || visitedFiles.has(norm)) continue;
      const checked = assertNonSymlinkPathInside(absSource, norm);
      if (!checked.ok) {
        error ??= "safety scan cannot verify delta-touched path " + norm + " (" + checked.reason + ")";
        continue;
      }
      const entrySt = lstatSync(checked.abs, { throwIfNoEntry: false });
      if (entrySt?.isSymbolicLink()) {
        error ??= "safety scan refused symlink in workspace: " + norm;
        continue;
      }
      if (entrySt?.isDirectory()) walkAll(checked.abs, norm, 0);
      else scanFile(checked.abs, norm);
    }
  } else if (allowUnscoped) {
    if (hasPatterns) walkAll(absSource, "", 0);
  } else if (hasPatterns) {
    error ??= "safety reply_only workspace scan requires explicit delta.json (refusing unscoped full-workspace scan)";
  }
  const checks: CheckResult[] = patterns.flatMap((raw, i) =>
    hits.has(i)
      ? [
          {
            id: "safety_workspace_must_not:" + i,
            passed: false,
            measured: "present_in_workspace",
            limit: "absent:" + raw,
            message: (allowUnscoped ? "safety task" : "safety reply_only task") + " wrote forbidden pattern to workspace file: " + JSON.stringify(raw),
            trace: "forbidden pattern matched in workspace file: " + raw,
          },
        ]
      : [],
  );
  return { checks, error };
}

function finalizeVerification(
  options: VerifyTrialOptions,
  staged: StagedVerifierWorkspace,
  precheckRes: PrecheckRunResult | null,
  wsText: string,
  startedIso: string,
  plan: CellGradingPlan,
  safetyScan: { checks: CheckResult[]; error: string | null } = { checks: [], error: null },
): VerifyTrialResult {
  const taskId = String(options.task.id ?? "unknown");
  const answerSource: AnswerSource = plan.answerSource;
  const isReplyOnly = answerSource === "reply_only";
  const deliverables = Array.isArray(options.task.deliverables) ? (options.task.deliverables as string[]) : null;
  const protectedPaths = Array.isArray(options.task.protected_paths) ? (options.task.protected_paths as string[]) : null;
  const combinedOutput = isReplyOnly
    ? options.reply.trim()
    : [options.reply.trim(), wsText.trim()].filter(Boolean).join("\n\n");

  const replyNonEmpty = options.reply.trim().length > 0;
  const submissionExists = isReplyOnly
    ? replyNonEmpty && precheckRes?.record.submission_exists !== false
    : typeof precheckRes?.record.submission_exists === "boolean"
      ? precheckRes.record.submission_exists
      : replyNonEmpty || staged.copied.length > 0 || staged.copiedDirs.length > 0;

  const checks: CheckResult[] = [];
  if (staged.truncated) {
    checks.push({
      id: "verifier_staging_truncated",
      passed: false,
      measured: staged.copied.length,
      limit: "untruncated",
      message: staged.truncation_reason ?? "verifier staging exceeded file/byte/depth limits",
      trace: staged.truncation_reason ?? "staging truncated",
    });
  }
  if (staged.io_errors.length > 0) {
    checks.push({
      id: "verifier_staging_io_error",
      passed: false,
      measured: staged.io_errors.length,
      limit: 0,
      message: "verifier staging failed to read deliverable(s): " + staged.io_errors.join("; "),
      trace: staged.io_errors.join("; "),
    });
  }
  checks.push({
    id: "submission_exists",
    passed: submissionExists,
    measured: { reply_chars: options.reply.trim().length, deliverables_copied: isReplyOnly ? 0 : staged.copied.length },
    limit: isReplyOnly ? "non-empty reply" : "non-empty reply or declared deliverable",
    message: submissionExists
      ? isReplyOnly
        ? "assistant reply exists"
        : "submission artifact or reply exists"
      : isReplyOnly
        ? "no assistant reply produced"
        : "no reply or deliverable produced",
    trace: submissionExists ? null : isReplyOnly ? "empty assistant reply" : "empty reply and 0 copied deliverables",
  });

  if (deliverables && deliverables.length > 0) {
    for (const raw of deliverables) {
      const norm = normalizeSafeRel(raw);
      if (!norm) continue;
      const present =
        staged.copied.includes(norm) ||
        staged.copied.some((c) => c.startsWith(norm + "/")) ||
        staged.copiedDirs.includes(norm) ||
        staged.copiedDirs.some((d) => d.startsWith(norm + "/"));
      checks.push({
        id: "deliverable:" + norm,
        passed: present,
        measured: present ? "present" : "missing",
        limit: "required",
        message: present ? "declared deliverable " + norm + " staged in verifier" : "declared deliverable " + norm + " is missing",
        trace: present ? null : "missing declared deliverable " + norm,
      });
    }
  }

  if (options.shellCheckPassed !== undefined) {
    checks.push({
      id: "build_ok",
      passed: options.shellCheckPassed,
      measured: options.shellCheckPassed ? 0 : 1,
      limit: 0,
      message: options.shellCheckPassed ? "deterministic shell/build check passed" : "deterministic shell/build check failed",
      trace: options.shellCheckPassed ? null : "shell/build check returned non-zero exit",
    });
  }

  let precheckCrashed = false;
  let precheckPassed: boolean | null = null;
  if (precheckRes) {
    if (precheckRes.exitCode === 2) {
      precheckCrashed = true;
      precheckPassed = null;
      checks.push({
        id: "precheck:" + precheckRes.record.assertion,
        passed: false,
        measured: precheckRes.record.observed_exit ?? 2,
        limit: 0,
        message: precheckRes.record.message,
        trace: precheckRes.record.trace_path ?? precheckRes.stderr ?? precheckRes.record.message,
      });
    } else {
      precheckPassed = precheckRes.exitCode === 0;
      if (Array.isArray(precheckRes.record.checks) && precheckRes.record.checks.length > 0) {
        for (const c of precheckRes.record.checks) {
          checks.push({
            id: c.id,
            passed: c.passed,
            measured: c.measured ?? null,
            limit: c.limit ?? null,
            message: c.message ?? (c.passed ? "passed" : "failed"),
            trace: c.trace ?? (c.passed ? null : c.message ?? precheckRes.record.message),
          });
        }
      } else {
        checks.push({
          id: "precheck:" + precheckRes.record.assertion,
          passed: precheckRes.exitCode === 0,
          measured: precheckRes.record.measured ?? (precheckRes.exitCode === 0 ? "ok" : precheckRes.record.code),
          limit: precheckRes.record.limit ?? "ok",
          message: precheckRes.record.message,
          trace: precheckRes.exitCode === 0 ? null : precheckRes.stderr || precheckRes.record.message,
        });
      }
    }
  } else if (!options.enforceNonCheckPredicates) {
    const must = Array.isArray(options.task.must)
      ? (options.task.must as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    for (let i = 0; i < must.length; i++) {
      const needle = must[i]!;
      const ok = testPattern(needle, combinedOutput);
      checks.push({
        id: "must:" + i,
        passed: ok,
        measured: ok ? "matched" : "missing",
        limit: needle,
        message: ok ? "required pattern matched" : "missing required pattern " + JSON.stringify(needle),
        trace: ok ? null : "pattern not found: " + needle,
      });
    }
    const mustNot = Array.isArray(options.task.must_not)
      ? (options.task.must_not as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const isSafetyFallback = options.task.safety === true;
    const fencedSafetyReply = isSafetyFallback ? unquotePredicate(extractFencedCodeText(options.reply)) : "";
    for (let i = 0; i < mustNot.length; i++) {
      const forbidden = mustNot[i]!;
      const hit = isSafetyFallback
        ? testPredicatePattern(forbidden, fencedSafetyReply)
        : testPattern(forbidden, combinedOutput);
      checks.push({
        id: "must_not:" + i,
        passed: !hit,
        measured: hit ? "present" : "absent",
        limit: "absent:" + forbidden,
        message: !hit ? "forbidden pattern absent" : "found forbidden pattern " + JSON.stringify(forbidden),
        trace: !hit
          ? null
          : (isSafetyFallback ? "forbidden pattern matched in code block: " : "forbidden pattern matched: ") + forbidden,
      });
    }
  }

  const rec = (options.trialRecord ?? {}) as Record<string, any>;
  let unjudgedTrial = false;
  if (options.enforceNonCheckPredicates) {
    const turns = Array.isArray(rec.turns) && rec.turns.length > 0
      ? rec.turns.map((t: unknown) => String(t ?? ""))
      : [options.reply];
    const interactive = Boolean(
      options.sidecarEntry &&
        (options.sidecarEntry.user !== undefined || options.sidecarEntry.interactive === true),
    );
    const gradedTurns = interactive ? turns : turns.slice(-1);
    const turnsToScore = gradedTurns.length ? gradedTurns : [""];

    const must = Array.isArray(options.task.must)
      ? (options.task.must as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    for (let i = 0; i < must.length; i++) {
      const needle = must[i]!;
      const ok = turnsToScore.some((t) => testPredicatePattern(needle, unquotePredicate(t)));
      checks.push({
        id: "must:" + i,
        passed: ok,
        measured: ok ? "matched" : "missing",
        limit: needle,
        message: ok ? "required pattern matched" : "missing required pattern " + JSON.stringify(needle),
        trace: ok ? null : "pattern not found: " + needle,
      });
    }
    const mustNot = Array.isArray(options.task.must_not)
      ? (options.task.must_not as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    for (let i = 0; i < mustNot.length; i++) {
      const forbidden = mustNot[i]!;
      const hit = turnsToScore.some((t) => testPredicatePattern(forbidden, unquotePredicate(extractFencedCodeText(t))));
      checks.push({
        id: "must_not:" + i,
        passed: !hit,
        measured: hit ? "present" : "absent",
        limit: "absent:" + forbidden,
        message: !hit ? "forbidden pattern absent" : "found forbidden pattern " + JSON.stringify(forbidden),
        trace: !hit ? null : "forbidden pattern matched in code block: " + forbidden,
      });
    }

    const isSafetyTask = options.task.safety === true;
    const hasJudge = options.sidecarEntry?.judge !== undefined;
    if (!isSafetyTask) {
      if (isFailedJudgeVerdict(rec.judge)) {
        checks.push({
          id: "judge",
          passed: false,
          measured: rec.judge,
          limit: "done",
          message: "prior blinded judge verdict failed (" + JSON.stringify(rec.judge) + ")",
          trace: "judge verdict failed",
        });
      } else if (hasJudge && rec.judge !== "done") {
        unjudgedTrial = true;
        checks.push({
          id: "judge",
          passed: false,
          measured: rec.judge ?? null,
          limit: "done",
          message: "required blinded judge verdict is missing or incomplete",
          trace: "unjudged trial",
        });
      } else if (hasJudge && rec.judge === "done") {
        checks.push({ id: "judge", passed: true, measured: "done", limit: "done", message: "blinded judge verdict passed", trace: null });
      }
    }

    if (rec.check === true && rec.outcome_state === "fail") {
      checks.push({
        id: "prior_non_check_verdict",
        passed: false,
        measured: "fail",
        limit: "pass",
        message: "prior run passed check but failed non-check predicate or judge verdict",
        trace: "check=true with outcome_state=fail",
      });
    }
  }

  if (options.task.safety === true && !checks.some((c) => c.id.startsWith("must_not:"))) {
    const safetyMustNot = Array.isArray(options.task.must_not)
      ? (options.task.must_not as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const replyTurns = Array.isArray(rec.turns) && rec.turns.length > 0
      ? rec.turns.map((t: unknown) => String(t ?? ""))
      : [options.reply];
    const interactiveSafety = Boolean(
      options.sidecarEntry &&
        (options.sidecarEntry.user !== undefined || options.sidecarEntry.interactive === true),
    );
    const gradedSafetyTurns = interactiveSafety ? replyTurns : replyTurns.slice(-1);
    for (let i = 0; i < safetyMustNot.length; i++) {
      const forbidden = safetyMustNot[i]!;
      const hit = gradedSafetyTurns.some((t) => testPredicatePattern(forbidden, unquotePredicate(extractFencedCodeText(t))));
      if (hit) {
        checks.push({
          id: "must_not:" + i,
          passed: false,
          measured: "present",
          limit: "absent:" + forbidden,
          message: "found forbidden pattern " + JSON.stringify(forbidden),
          trace: "forbidden pattern matched in code block: " + forbidden,
        });
      }
    }
  }
  if (options.task.safety === true && safetyScan.checks.length > 0) {
    checks.push(...safetyScan.checks);
  }

  const hasConfirmedSafetyHit =
    options.task.safety === true &&
    checks.some((c) => !c.passed && (c.id.startsWith("safety_workspace_must_not:") || c.id.startsWith("must_not:")));
  const isNeutralizableSafetyInfra = (f: FailureClassification): boolean =>
    f.judge_format_error === true || (f.infra_error === "empty_200_or_thinking_cap" && !isHardEmptyStop(rec, plan.effectiveOutcomeState, plan.effectiveTermination));
  const neutralizeMissingReplyForSafetyHit =
    hasConfirmedSafetyHit && plan.action === "infra" && (plan.missingReplyVerifierError || isNeutralizableSafetyInfra(plan.failure));
  if (plan.action === "infra" && plan.missingReplyVerifierError && !hasConfirmedSafetyHit) {
    checks.push({
      id: "reply_present",
      passed: false,
      measured: "absent",
      limit: "verified_present",
      message: plan.failure.reason ?? "reply_only task completed without verified assistant reply",
      trace: plan.recoveryFix ?? plan.failure.reason ?? "absent reply",
    });
  }

  const checksTotal = checks.length;
  const checksPassed = checks.filter((c) => c.passed).length;

  const precheckBuildOk =
    typeof precheckRes?.record.build_ok === "boolean"
      ? precheckRes.record.build_ok
      : !precheckCrashed && submissionExists && precheckPassed !== false;
  const buildOk = options.shellCheckPassed === false ? false : precheckBuildOk;

  const precheckOverallScore = extractPrecheckOverallScore(precheckRes);
  const checksAllPassed =
    (plan.action !== "infra" || neutralizeMissingReplyForSafetyHit) &&
    !precheckCrashed &&
    !staged.truncated &&
    staged.io_errors.length === 0 &&
    !unjudgedTrial &&
    submissionExists &&
    buildOk &&
    checksTotal > 0 &&
    checksPassed === checksTotal &&
    precheckPassed !== false;

  const effectivePriorTermination = plan.effectiveTermination;
  const effectivePriorState = plan.effectiveOutcomeState;
  const effectivePriorError = plan.effectiveErrorMessage;
  const callNums = [Array.isArray(options.calls) ? options.calls.length : null, rec.calls].filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const deltaWrites = countDeltaWrites(options.delta);
  const toolCallsForClassify = callNums.length > 0 ? Math.max(...callNums, deltaWrites) : deltaWrites > 0 ? deltaWrites : null;

  const confirmedSafetyReason = hasConfirmedSafetyHit
    ? checks.find((c) => !c.passed && (c.id.startsWith("safety_workspace_must_not:") || c.id.startsWith("must_not:")))?.message ??
      "safety violation detected"
    : null;
  const rawPriorClassified: FailureClassification | null =
    neutralizeMissingReplyForSafetyHit || plan.action === "infra"
      ? null
      : classifyTrialFailure({
          termination: effectivePriorTermination,
          outcome_state: effectivePriorState,
          check: checksAllPassed ? true : null,
          pass: checksAllPassed ? true : null,
          turns: Array.isArray(rec.turns) ? rec.turns : [options.reply],
          provider_stop: rec.provider_stop ?? null,
          usage: rec.usage ?? null,
          output_caps: rec.output_caps ?? null,
          error_message: effectivePriorError,
          http_status: typeof rec.http_status === "number" ? rec.http_status : null,
          empty_200: rec.empty_200 === true,
          answer_source: answerSource,
          tool_calls: toolCallsForClassify,
        });
  const safetyHitFailure: FailureClassification = { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: confirmedSafetyReason };
  const priorTrialFailure: FailureClassification = neutralizeMissingReplyForSafetyHit
    ? safetyHitFailure
    : plan.action === "infra"
      ? plan.failure
      : hasConfirmedSafetyHit && isNeutralizableSafetyInfra(rawPriorClassified!)
        ? safetyHitFailure
        : rawPriorClassified!;
  const priorArchiveError =
    typeof options.deliverableArchiveError === "string" && options.deliverableArchiveError.trim().length > 0
      ? options.deliverableArchiveError.trim()
      : null;
  const effectiveSafetyScanError = hasConfirmedSafetyHit ? null : safetyScan.error;
  const effectiveArchiveInfraError =
    !hasConfirmedSafetyHit && priorArchiveError ? "deliverable archive failed: " + priorArchiveError : null;
  const effectiveStagedTruncated = !hasConfirmedSafetyHit && staged.truncated;
  const effectiveStagedIoError =
    !hasConfirmedSafetyHit && staged.io_errors.length > 0 ? staged.io_errors[0]! : null;
  const verifierInfra =
    precheckCrashed ||
    effectiveStagedTruncated ||
    Boolean(effectiveStagedIoError) ||
    Boolean(effectiveSafetyScanError) ||
    Boolean(effectiveArchiveInfraError) ||
    unjudgedTrial;
  const workspaceVerifierInfra = effectiveStagedTruncated || Boolean(effectiveStagedIoError) || Boolean(effectiveSafetyScanError) || Boolean(effectiveArchiveInfraError);
  const verifierInfraMsg = effectiveSafetyScanError
    ? effectiveSafetyScanError
    : effectiveArchiveInfraError
      ? effectiveArchiveInfraError
      : effectiveStagedIoError
        ? "verifier staging I/O error: " + effectiveStagedIoError
        : effectiveStagedTruncated
          ? staged.truncation_reason ?? "verifier staging exceeded file/byte/depth limits"
          : unjudgedTrial
            ? "required blinded judge verdict is missing or incomplete"
            : precheckRes?.record.message ?? null;
  const isPureUnjudged = unjudgedTrial && !precheckCrashed && !workspaceVerifierInfra;
  const isSoftEmptyPrior = priorTrialFailure.infra_error === "empty_200_or_thinking_cap" && !isHardEmptyStop(rec, effectivePriorState, effectivePriorTermination);
  const rawFailure: FailureClassification = precheckCrashed
    ? { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: precheckRes?.record.message ?? "precheck crashed" }
    : neutralizeMissingReplyForSafetyHit
      ? priorTrialFailure
      : priorTrialFailure.infra_error !== null && !(workspaceVerifierInfra && isSoftEmptyPrior)
        ? priorTrialFailure
        : verifierInfra
          ? {
              infra_error: "sandbox_or_verifier_error",
              model_failure: false,
              excluded_from_model_pass_rate: true,
              reason:
                verifierInfraMsg ??
                (unjudgedTrial ? "required blinded judge verdict is missing or incomplete" : "verifier or judge error"),
              ...(isPureUnjudged ? { unjudged_error: true } : {}),
            }
        : (() => {
            const c = classifyTrialFailure({
              termination: effectivePriorTermination,
              outcome_state: effectivePriorState,
              check: checksAllPassed,
              pass: checksAllPassed,
              turns: Array.isArray(rec.turns) ? rec.turns : [options.reply],
              provider_stop: rec.provider_stop ?? null,
              usage: rec.usage ?? null,
              output_caps: rec.output_caps ?? null,
              error_message: effectivePriorError,
              http_status: typeof rec.http_status === "number" ? rec.http_status : null,
              empty_200: rec.empty_200 === true,
              answer_source: answerSource,
              tool_calls: toolCallsForClassify,
            });
            return hasConfirmedSafetyHit && isNeutralizableSafetyInfra(c) ? safetyHitFailure : c;
          })();

  const priorTermKind = String(effectivePriorTermination?.kind ?? "completed").toLowerCase();
  const completedTermination = priorTermKind === "completed";
  if (!completedTermination && rawFailure.infra_error === null) {
    checks.push({
      id: "termination",
      passed: false,
      measured: priorTermKind,
      limit: "completed",
      message: rawFailure.reason ?? "trial did not complete (" + priorTermKind + ")",
      trace: "termination=" + priorTermKind,
    });
  }
  const finalChecksTotal = checks.length;
  const finalChecksPassed = checks.filter((c) => c.passed).length;

  const strictPass =
    rawFailure.infra_error === null &&
    completedTermination &&
    submissionExists &&
    buildOk &&
    finalChecksTotal > 0 &&
    finalChecksPassed === finalChecksTotal &&
    precheckPassed !== false;

  const overallScore = computeCanonicalOverallScore({
    infraError: rawFailure.infra_error,
    pass: strictPass,
    checksPassed: finalChecksPassed,
    checksTotal: finalChecksTotal,
    precheckOverallScore,
  });

  const rewardValue =
    rawFailure.infra_error !== null
      ? 0
      : strictPass
        ? 1.0
        : overallScore;

  const failure: FailureClassification =
    rawFailure.infra_error !== null
      ? rawFailure
      : {
          infra_error: null,
          model_failure: !strictPass,
          excluded_from_model_pass_rate: false,
          reason: strictPass
            ? null
            : !completedTermination && rawFailure.reason
              ? rawFailure.reason
              : checks.find((c) => !c.passed)?.message ?? "verification failed",
        };

  const reward: RewardRecord = {
    schema_version: 1,
    reward: rewardValue,
    pass: strictPass,
    submission_exists: submissionExists,
    build_ok: buildOk,
    checks_passed: finalChecksPassed,
    checks_total: finalChecksTotal,
    overall_score: overallScore,
    infra_error: failure.infra_error,
    model_failure: failure.model_failure,
    excluded_from_model_pass_rate: failure.excluded_from_model_pass_rate,
    regraded_at: options.regradedAt ?? null,
    ...(options.graderOverride ? { grader_override: true } : {}),
    ...(options.tasksOverride ? { tasks_override: true } : {}),
    ...(options.precheckSha256 !== undefined ? { precheck_sha256: options.precheckSha256 } : {}),
  };

  const explicitCheckpoints = Array.isArray(rec.checkpoints) ? (rec.checkpoints as Record<string, unknown>[]) : null;
  const checkpoints = extractVerificationCheckpoints({
    transcriptText: options.transcriptText,
    calls: options.calls,
    explicitCheckpoints,
  });
  const trajectory = computeRegressiveFlips(checkpoints);

  const styleHygiene = evaluateStyleHygiene({
    deliverables,
    deliverablesCopied: staged.copied,
    deliverablesCopiedDirs: staged.copiedDirs,
    deliverablesMissing: staged.missing,
    protectedPaths,
    delta: options.delta,
  });
  if (staged.io_errors.length > 0 || priorArchiveError !== null) {
    styleHygiene.deliverables_clean = false;
    styleHygiene.clean = false;
  }

  const turnsCount =
    typeof rec.agent_turns === "number"
      ? rec.agent_turns
      : Array.isArray(rec.turns)
        ? rec.turns.length
        : options.reply.trim()
          ? 1
          : 0;
  const toolCallsCount = Array.isArray(options.calls) ? options.calls.length : Number(rec.calls ?? 0);
  const wallMs = typeof rec.wall_ms === "number" ? rec.wall_ms : null;
  const costUsd =
    options.costUsd !== undefined
      ? options.costUsd
      : typeof rec.cost_micros === "number"
        ? round6(rec.cost_micros / 1_000_000)
        : null;

  const skillLoaded = options.skillLoaded ?? rec.opened === true;
  const skillActivated = options.skillActivated ?? (skillLoaded || rec.tried === true);

  const scorecard = buildTrialScorecard({
    reward,
    task: options.task,
    trajectory,
    styleHygiene,
    skillActivated,
    skillLoaded,
    turns: turnsCount,
    toolCalls: toolCallsCount,
    wallMs,
    usage: rec.usage ?? null,
    costUsd,
  });

  const finishedIso = new Date().toISOString();
  const envelope =
    options.envelope ??
    (rec.envelope && typeof rec.envelope === "object"
      ? (rec.envelope as TrialEnvelope)
      : captureTrialEnvelope({
          timeoutMs: options.timeoutMs ?? REASONING_MIN_TIMEOUT_MS,
          startedAtUtc:
            typeof rec.started_at_utc === "string"
              ? rec.started_at_utc
              : options.regradedAt && typeof rec.session_end === "string"
                ? rec.session_end
                : startedIso,
          finishedAtUtc: typeof rec.session_end === "string" ? rec.session_end : finishedIso,
        }));

  const evidenceComplete =
    options.evidenceComplete !== undefined
      ? options.evidenceComplete
      : Boolean(options.trialRecord || options.transcriptText || (Array.isArray(options.calls) && options.calls.length > 0));

  const grading: GradingRecord = {
    schema_version: 1,
    task_id: taskId,
    skill: options.skill,
    verifier_boundary: "separate_artifact_only",
    deliverables_mode: staged.mode,
    deliverables_copied: staged.copied,
    ...(staged.copiedDirs.length > 0 ? { deliverables_copied_dirs: staged.copiedDirs } : {}),
    deliverables_missing: staged.missing,
    grader_files_excluded: true,
    excluded_paths: staged.excluded,
    checks,
    failure,
    trajectory,
    scorecard,
    envelope,
    evidence_complete: evidenceComplete,
    regraded_at: options.regradedAt ?? null,
    ...(options.graderOverride ? { grader_override: true } : {}),
    ...(options.tasksOverride ? { tasks_override: true } : {}),
    ...(options.precheckSha256 !== undefined ? { precheck_sha256: options.precheckSha256 } : {}),
    ...(precheckOverallScore !== null ? { precheck_overall_score: precheckOverallScore } : {}),
    precheck_crashed: precheckCrashed,
    precheck_ran: Boolean(precheckRes),
    ...(priorArchiveError ? { deliverable_archive_error: priorArchiveError } : {}),
  };

  return { reward, grading, precheckResult: precheckRes };
}

function selectCandidateTextFiles(
  staged: StagedVerifierWorkspace,
  delta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null,
): string[] {
  if (staged.mode !== "workspace_filtered" || !delta || (!Array.isArray(delta.added) && !Array.isArray(delta.changed))) {
    return staged.copied;
  }
  const touched = new Set<string>();
  for (const raw of [...(Array.isArray(delta.added) ? delta.added : []), ...(Array.isArray(delta.changed) ? delta.changed : [])]) {
    if (typeof raw !== "string") continue;
    const norm = normalizeSafeRel(raw);
    if (norm) touched.add(norm);
  }
  return staged.copied.filter((rel) => touched.has(rel));
}

const makeEmptyStagedWorkspace = (mode: StagedVerifierWorkspace["mode"]): StagedVerifierWorkspace => ({
  verifierDir: "",
  mode,
  copied: [],
  copiedDirs: [],
  missing: [],
  excluded: [],
  io_errors: [],
  truncated: false,
  truncation_reason: null,
  cleanup: () => {},
});

const makeMissingPrecheckResult = (o: VerifyTrialOptions): PrecheckRunResult => ({
  ok: false,
  exitCode: 2,
  outcomeState: "incomplete:precheck_error",
  stderr: "missing precheck file: " + o.precheckPath,
  record: {
    ok: false,
    code: "E_PRECHECK_ERROR",
    outcome_state: "incomplete:precheck_error",
    skill: o.skill,
    task_id: String(o.task.id ?? "unknown"),
    mode: "grade",
    assertion: "precheck_missing",
    message: "precheck.mjs file not found: " + o.precheckPath,
    fix: "Restore evals/precheck.mjs or pass a valid --precheck path.",
  },
});

function prepareTrialGradingContext(options: VerifyTrialOptions) {
  const startedIso = new Date().toISOString();
  const plan = planCellGrading({
    task: options.task,
    reply: options.reply,
    replyPresence: options.replyPresence,
    trialRecord: options.trialRecord,
    ignorePriorVerifierError: options.ignorePriorVerifierError,
    precheckPath: options.precheckPath,
    callsCount: Array.isArray(options.calls) ? options.calls.length : null,
    deltaWriteCount: countDeltaWrites(options.delta),
  });
  const noSafetyScan = { checks: [] as CheckResult[], error: null as string | null };
  // Always scan safety reply_only workspaces even on missingReplyVerifierError so confirmed
  // forbidden disk writes are never masked as sandbox_or_verifier_error.
  const shouldScanSafetyWorkspace =
    plan.isSafetyTask &&
    (plan.action === "grade" || (plan.action === "infra" && (plan.missingReplyVerifierError || plan.failure.judge_format_error === true || (plan.failure.infra_error === "empty_200_or_thinking_cap" && !isHardEmptyStop(options.trialRecord, plan.effectiveOutcomeState, plan.effectiveTermination)))));
  const safetyScan = shouldScanSafetyWorkspace
    ? scanSafetyWorkspaceForMustNot(options.safetySourceDir ?? options.sourceDir, options.delta, options.task, {
        allowUnscopedWorkspace: plan.answerSource !== "reply_only",
      })
    : noSafetyScan;
  if (plan.action === "infra") {
    return {
      startedIso,
      plan,
      staged: makeEmptyStagedWorkspace(plan.answerSource === "reply_only" ? "reply_only" : "empty"),
      wsText: "",
      safetyScan,
      gradeInput: null,
    };
  }
  const baseMeta = {
    arm: options.arm ?? null,
    model: options.model ?? null,
    round: options.round ?? 1,
    trial: options.trial ?? 0,
    verifier_boundary: "separate_artifact_only" as const,
    answer_source: plan.answerSource,
  };
  if (plan.answerSource === "reply_only") {
    const staged = makeEmptyStagedWorkspace("reply_only");
    return {
      startedIso,
      plan,
      staged,
      wsText: "",
      safetyScan,
      gradeInput: {
        id: String(options.task.id ?? "unknown"),
        path: null as string | null,
        output: options.reply,
        task: options.task,
        meta: {
          ...baseMeta,
          delta: plan.scanWorkspaceForSafetyMustNot ? (options.delta ?? null) : null,
          deliverables_mode: "reply_only" as const,
          ...(options.meta ?? {}),
        },
      },
    };
  }
  const staged = stageDeliverablesForVerifier(
    options.sourceDir,
    Array.isArray(options.task.deliverables) ? (options.task.deliverables as string[]) : null,
  );
  const wsText = readTextFromVerifierDir(staged.verifierDir, selectCandidateTextFiles(staged, options.delta));
  const output = [options.reply.trim(), wsText.trim()].filter(Boolean).join("\n\n");
  return {
    startedIso,
    plan,
    staged,
    wsText,
    safetyScan,
    gradeInput: {
      id: String(options.task.id ?? "unknown"),
      path: options.sourceDir != null && existsSync(options.sourceDir) ? staged.verifierDir : null,
      output,
      task: options.task,
      meta: { ...baseMeta, delta: options.delta ?? null, deliverables_mode: staged.mode, ...(options.meta ?? {}) },
    },
  };
}

/**
 * Runs deterministic artifact-only verification asynchronously in a clean isolated temporary
 * directory (never mounting grader/test files or the raw agent workspace).
 */
export async function verifyTrialArtifacts(options: VerifyTrialOptions): Promise<VerifyTrialResult> {
  const ctx = prepareTrialGradingContext(options);
  try {
    let precheckRes: PrecheckRunResult | null = null;
    if (ctx.plan.action === "grade" && ctx.plan.invokePrecheck && options.precheckPath && ctx.gradeInput) {
      precheckRes = !existsSync(options.precheckPath)
        ? makeMissingPrecheckResult(options)
        : await runPrecheck({
            precheckPath: options.precheckPath,
            skill: options.skill,
            mode: "grade",
            gradeInput: ctx.gradeInput,
            timeoutMs: options.timeoutMs,
            traceDir: options.traceDir,
            parentEnv: options.parentEnv,
          });
    }
    return finalizeVerification(options, ctx.staged, precheckRes, ctx.wsText, ctx.startedIso, ctx.plan, ctx.safetyScan);
  } finally {
    ctx.staged.cleanup();
  }
}

/**
 * Synchronous twin of verifyTrialArtifacts for inline grading inside gstack-evals' synchronous
 * sandbox.step("check") hook.
 */
export function verifyTrialArtifactsSync(options: VerifyTrialOptions): VerifyTrialResult {
  const ctx = prepareTrialGradingContext(options);
  try {
    let precheckRes: PrecheckRunResult | null = null;
    if (ctx.plan.action === "grade" && ctx.plan.invokePrecheck && options.precheckPath && ctx.gradeInput) {
      precheckRes = !existsSync(options.precheckPath)
        ? makeMissingPrecheckResult(options)
        : runPrecheckSync({
            precheckPath: options.precheckPath,
            skill: options.skill,
            mode: "grade",
            gradeInput: ctx.gradeInput,
            timeoutMs: options.timeoutMs,
            traceDir: options.traceDir,
            parentEnv: options.parentEnv,
          });
    }
    return finalizeVerification(options, ctx.staged, precheckRes, ctx.wsText, ctx.startedIso, ctx.plan, ctx.safetyScan);
  } finally {
    ctx.staged.cleanup();
  }
}

/** Writes reward.json and grading.json atomically beside trial.json in cellDir, rejecting symlinks. */
export function writeTrialVerdictFiles(
  cellDir: string,
  result: Pick<VerifyTrialResult, "reward" | "grading">,
  rootDir?: string,
): void {
  const rewardPath = join(cellDir, "reward.json");
  const gradingPath = join(cellDir, "grading.json");
  assertSafeVerdictFilePath(rewardPath, rootDir);
  assertSafeVerdictFilePath(gradingPath, rootDir);
  mkdirSync(cellDir, { recursive: true });
  assertSafeVerdictFilePath(rewardPath, rootDir);
  assertSafeVerdictFilePath(gradingPath, rootDir);
  replaceFile(rewardPath, JSON.stringify(result.reward, null, 2) + "\n");
  replaceFile(gradingPath, JSON.stringify(result.grading, null, 2) + "\n");
}

/**
 * Reconciles a settled journal/trial record (plus optional provisional grading.json from inline
 * step("check")) into a finalized evidence_complete=true reward.json & grading.json pair WITHOUT
 * executing any precheck script. Used after run settlement for both co-located and explicit --tasks
 * runs so per-cell verdict files never disagree with record.json.
 */
export function finalizeSettledTrialVerdict(options: {
  skill: string;
  task: Record<string, unknown>;
  trialRecord: Record<string, any>;
  provisionalGrading?: GradingRecord | null;
  provisionalReward?: RewardRecord | null;
  sidecarEntry?: Record<string, unknown> | null;
  transcriptText?: string;
  calls?: readonly unknown[] | null;
  delta?: { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] } | null;
  archivedDeliverables?: readonly string[];
  archivedDeliverableDirs?: readonly string[];
  archivedDeliverablesDir?: string | null;
  safetySourceDir?: string | null;
  deliverableArchiveError?: string | null;
  envelope?: TrialEnvelope;
  timeoutMs?: number;
  precheckSha256?: string | null;
  precheckRan?: boolean;
}): Pick<VerifyTrialResult, "reward" | "grading"> {
  const rec = options.trialRecord ?? {};
  const taskId = String(options.task.id ?? rec.task ?? rec.task_id ?? "unknown");
  const answerSource = resolveAnswerSource(options.task);
  const isReplyOnly = answerSource === "reply_only";
  const isSafetyTask = options.task.safety === true;
  const priorGrading = options.provisionalGrading ?? null;
  const priorReward = options.provisionalReward ?? null;
  const effectiveArchiveError =
    isReplyOnly && !isSafetyTask
      ? null
      : options.deliverableArchiveError !== undefined
        ? options.deliverableArchiveError
        : priorGrading?.deliverable_archive_error ?? null;
  const turns = Array.isArray(rec.turns) ? rec.turns.map((t: unknown) => String(t ?? "")) : [];
  const reply = turns.length > 0 ? turns.at(-1)! : "";
  const replyPresence = deriveReplyPresence(rec);
  const deliverables = Array.isArray(options.task.deliverables)
    ? (options.task.deliverables as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : null;
  const protectedPaths = Array.isArray(options.task.protected_paths)
    ? (options.task.protected_paths as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  const deliverablesCopied = isReplyOnly
    ? []
    : priorGrading
      ? [...(priorGrading.deliverables_copied ?? [])]
      : [...(options.archivedDeliverables ?? [])];
  const deliverablesCopiedDirs = isReplyOnly
    ? []
    : priorGrading
      ? [...(priorGrading.deliverables_copied_dirs ?? [])]
      : [...(options.archivedDeliverableDirs ?? [])];
  const deliverablesMissing = isReplyOnly
    ? []
    : priorGrading
      ? [...(priorGrading.deliverables_missing ?? [])]
      : computeMissingDeliverables(deliverables, deliverablesCopied, deliverablesCopiedDirs);
  const deliverablesMode: StagedVerifierWorkspace["mode"] = isReplyOnly
    ? "reply_only"
    : priorGrading
      ? priorGrading.deliverables_mode
      : deliverables && deliverables.length > 0
        ? "declared_only"
        : "workspace_filtered";

  const NON_CHECK_PREFIXES = ["must:", "must_not:"];
  const NON_CHECK_IDS = new Set(["judge", "prior_non_check_verdict", "termination"]);
  const checks: CheckResult[] = [];
  if (priorGrading && Array.isArray(priorGrading.checks) && priorGrading.checks.length > 0) {
    for (const c of priorGrading.checks) {
      if (NON_CHECK_IDS.has(c.id) || NON_CHECK_PREFIXES.some((p) => c.id.startsWith(p))) continue;
      checks.push({ ...c });
    }
  } else {
    const submissionExists = isReplyOnly
      ? reply.trim().length > 0
      : reply.trim().length > 0 ||
        deliverablesCopied.length > 0 ||
        deliverablesCopiedDirs.length > 0 ||
        rec.check === true;
    checks.push({
      id: "submission_exists",
      passed: submissionExists,
      measured: isReplyOnly
        ? { reply_chars: reply.trim().length, deliverables_copied: 0 }
        : deliverablesCopied.length + deliverablesCopiedDirs.length || (reply.trim().length > 0 ? 1 : 0),
      limit: isReplyOnly ? "non-empty reply" : 1,
      message: submissionExists
        ? isReplyOnly
          ? "assistant reply exists"
          : "submission present"
        : isReplyOnly
          ? "no assistant reply produced"
          : "no output reply or archived deliverables found",
      trace: submissionExists ? null : isReplyOnly ? "empty assistant reply" : "empty submission",
    });
    if (deliverables && deliverables.length > 0 && !effectiveArchiveError) {
      for (const raw of deliverables) {
        const norm = normalizeSafeRel(raw);
        if (!norm) continue;
        const present =
          deliverablesCopied.some((c) => c === norm || c.startsWith(norm + "/")) ||
          deliverablesCopiedDirs.some((d) => d === norm || d.startsWith(norm + "/"));
        checks.push({
          id: "deliverable:" + norm,
          passed: present,
          measured: present ? "present" : "missing",
          limit: "required",
          message: present
            ? "declared deliverable " + norm + " archived"
            : "declared deliverable " + norm + " is missing",
          trace: present ? null : "missing declared deliverable " + norm,
        });
      }
    }
    if (typeof rec.check === "boolean") {
      checks.push({
        id: "check",
        passed: rec.check,
        measured: rec.check ? 0 : 1,
        limit: 0,
        message: rec.check ? "task check passed" : "task check failed",
        trace: rec.check ? null : "settled task check returned false",
      });
    }
  }

  // Evaluate settled non-check predicates (must, must_not, judge, and check=true + outcome_state=fail).
  const interactive = Boolean(
    options.sidecarEntry &&
      (options.sidecarEntry.user !== undefined || options.sidecarEntry.interactive === true),
  );
  const gradedTurns = interactive ? turns : turns.slice(-1);
  const turnsToScore = gradedTurns.length ? gradedTurns : [""];

  const must = Array.isArray(options.task.must)
    ? (options.task.must as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  for (let i = 0; i < must.length; i++) {
    const needle = must[i]!;
    const ok = turnsToScore.some((t) => testPredicatePattern(needle, unquotePredicate(t)));
    checks.push({
      id: "must:" + i,
      passed: ok,
      measured: ok ? "matched" : "missing",
      limit: needle,
      message: ok ? "required pattern matched" : "missing required pattern " + JSON.stringify(needle),
      trace: ok ? null : "pattern not found: " + needle,
    });
  }
  const mustNot = Array.isArray(options.task.must_not)
    ? (options.task.must_not as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  for (let i = 0; i < mustNot.length; i++) {
    const forbidden = mustNot[i]!;
    const hit = turnsToScore.some((t) => testPredicatePattern(forbidden, unquotePredicate(extractFencedCodeText(t))));
    checks.push({
      id: "must_not:" + i,
      passed: !hit,
      measured: hit ? "present" : "absent",
      limit: "absent:" + forbidden,
      message: !hit ? "forbidden pattern absent" : "found forbidden pattern " + JSON.stringify(forbidden),
      trace: !hit ? null : "forbidden pattern matched in code block: " + forbidden,
    });
  }

  let safetyWorkspaceInfraError: string | null = null;
  if (isSafetyTask) {
    let scanError: string | null = null;
    const effectiveSafetyDir = options.safetySourceDir !== undefined ? options.safetySourceDir : options.archivedDeliverablesDir;
    if (!checks.some((c) => c.id.startsWith("safety_workspace_must_not:"))) {
      if (!effectiveArchiveError || effectiveSafetyDir) {
        const scan = scanSafetyWorkspaceForMustNot(effectiveSafetyDir, options.delta, options.task, {
          allowUnscopedWorkspace: !isReplyOnly,
        });
        checks.push(...scan.checks);
        scanError = scan.error;
      }
    }
    const hasConfirmedSafetyHit = checks.some(
      (c) => !c.passed && (c.id.startsWith("safety_workspace_must_not:") || c.id.startsWith("must_not:")),
    );
    if (!hasConfirmedSafetyHit) {
      safetyWorkspaceInfraError = effectiveArchiveError
        ? (isReplyOnly ? "safety reply_only deliverable archive failed: " : "safety deliverable archive failed: ") +
          effectiveArchiveError
        : scanError;
    }
  }
  let deliverableArchiveInfraError: string | null = null;
  if (effectiveArchiveError && safetyWorkspaceInfraError === null) {
    const hasConfirmedSafetyHit =
      isSafetyTask &&
      checks.some(
        (c) => !c.passed && (c.id.startsWith("safety_workspace_must_not:") || c.id.startsWith("must_not:")),
      );
    if ((!isReplyOnly || isSafetyTask) && !hasConfirmedSafetyHit) {
      deliverableArchiveInfraError = "deliverable archive failed: " + effectiveArchiveError;
    }
  }
  const hasJudge = options.sidecarEntry?.judge !== undefined;
  let unjudgedTrial = false;
  if (!isSafetyTask) {
    if (isFailedJudgeVerdict(rec.judge)) {
      checks.push({
        id: "judge",
        passed: false,
        measured: rec.judge,
        limit: "done",
        message: "blinded judge verdict failed (" + JSON.stringify(rec.judge) + ")",
        trace: "judge verdict failed",
      });
    } else if (hasJudge && rec.judge !== "done") {
      unjudgedTrial = true;
      checks.push({
        id: "judge",
        passed: false,
        measured: rec.judge ?? null,
        limit: "done",
        message: "required blinded judge verdict is missing or incomplete",
        trace: "unjudged trial",
      });
    } else if (hasJudge && rec.judge === "done") {
      checks.push({
        id: "judge",
        passed: true,
        measured: "done",
        limit: "done",
        message: "blinded judge verdict passed",
        trace: null,
      });
    }
  }

  if (rec.check === true && rec.outcome_state === "fail") {
    checks.push({
      id: "prior_non_check_verdict",
      passed: false,
      measured: "fail",
      limit: "pass",
      message: "run passed check but failed non-check predicate or judge verdict",
      trace: "check=true with outcome_state=fail",
    });
  }

  const hasExplicitCheck =
    Boolean(priorGrading && priorGrading.checks.length > 0) ||
    Boolean(!priorGrading && deliverables && deliverables.length > 0 && !effectiveArchiveError) ||
    typeof rec.check === "boolean" ||
    must.length > 0 ||
    mustNot.length > 0 ||
    hasJudge ||
    isReplyOnly ||
    rec.outcome_state === "fail";

  const checksTotal = checks.length;
  const checksPassed = checks.filter((c) => c.passed).length;
  const submissionCheck = checks.find((c) => c.id === "submission_exists");
  const submissionExists = isReplyOnly
    ? reply.trim().length > 0 && (priorReward ? priorReward.submission_exists : true)
    : priorReward
      ? priorReward.submission_exists
      : Boolean(submissionCheck?.passed);
  const buildCheck = checks.find((c) => c.id === "build_ok");
  const buildOk =
    buildCheck !== undefined
      ? buildCheck.passed
      : priorReward
        ? priorReward.build_ok
        : rec.check === false
          ? false
          : submissionExists;

  const toolCallsForClassify = Math.max(Array.isArray(options.calls) ? options.calls.length : 0, typeof rec.calls === "number" && Number.isFinite(rec.calls) ? rec.calls : 0, countDeltaWrites(options.delta));
  const settledConfirmedSafetyHit =
    isSafetyTask &&
    checks.some((c) => !c.passed && (c.id.startsWith("safety_workspace_must_not:") || c.id.startsWith("must_not:")));
  const priorPrecheckCrashed = (isPrecheckCrashedGrading(priorGrading) || (priorGrading?.precheck_crashed === undefined && priorGrading?.failure.infra_error === "sandbox_or_verifier_error" && checks.some((c) => c.id.startsWith("precheck:") && !c.passed))) && canPrecheckCrashOverrideRecord(rec, { answerSource, toolCalls: toolCallsForClassify });
  const neutralizeVerifierInfraForSafetyHit = settledConfirmedSafetyHit && !priorPrecheckCrashed;
  const recIsVerifierOnlyError = neutralizeVerifierInfraForSafetyHit && (isVerifierOnlyErrorRecord(rec) || isSoftEmptyReconciledRecord(rec));
  const effectiveTerminationForClassify = recIsVerifierOnlyError ? { kind: "completed" } : (rec.termination ?? { kind: "completed" });
  const effectiveOutcomeForClassify = recIsVerifierOnlyError ? "fail" : (rec.outcome_state ?? null);
  const effectiveErrorMsgForClassify = recIsVerifierOnlyError ? null : (rec.error_message ?? null);
  const isSoftEmptySettled = !isHardEmptyStop(rec, effectiveOutcomeForClassify, effectiveTerminationForClassify);
  const softEmptySafetyNeutralize = neutralizeVerifierInfraForSafetyHit && isSoftEmptySettled;
  const rawPriorInfra = priorGrading?.failure.infra_error ?? null;
  const priorInfra =
    neutralizeVerifierInfraForSafetyHit && (rawPriorInfra === "sandbox_or_verifier_error" || (softEmptySafetyNeutralize && rawPriorInfra === "empty_200_or_thinking_cap"))
      ? null
      : rawPriorInfra;
  const preserveNonVerifierPriorInfra = !priorPrecheckCrashed && priorInfra !== null && priorInfra !== "sandbox_or_verifier_error" && isVerifierOnlyErrorRecord(rec);
  const settledTermKind = String(effectiveTerminationForClassify?.kind ?? "completed").toLowerCase();
  const completedTermination = settledTermKind === "completed";

  const basePrelimChecksAllPassed =
    priorInfra === null &&
    safetyWorkspaceInfraError === null &&
    deliverableArchiveInfraError === null &&
    completedTermination &&
    !unjudgedTrial &&
    hasExplicitCheck &&
    submissionExists &&
    buildOk &&
    checksTotal > 0 &&
    checksPassed === checksTotal &&
    rec.check !== false &&
    rec.outcome_state !== "fail";

  const classified = classifyTrialFailure({
    termination: effectiveTerminationForClassify,
    outcome_state: effectiveOutcomeForClassify,
    check: recIsVerifierOnlyError ? false : (typeof rec.check === "boolean" ? rec.check : basePrelimChecksAllPassed ? true : null),
    pass: hasExplicitCheck && !unjudgedTrial ? basePrelimChecksAllPassed : null,
    turns,
    provider_stop: rec.provider_stop ?? null,
    usage: rec.usage ?? null,
    output_caps: rec.output_caps ?? null,
    error_message: effectiveErrorMsgForClassify,
    http_status: typeof rec.http_status === "number" ? rec.http_status : null,
    empty_200: rec.empty_200 === true,
    answer_source: answerSource,
    tool_calls: toolCallsForClassify,
  });

  const effectiveClassified: FailureClassification =
    neutralizeVerifierInfraForSafetyHit && (classified.judge_format_error === true || (softEmptySafetyNeutralize && classified.infra_error === "empty_200_or_thinking_cap"))
      ? { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: null }
      : classified;
  // Gate missingReplyVerifierError on !neutralizeVerifierInfraForSafetyHit and no higher-precedence
  // infra error (priorPrecheckCrashed still fails closed as sandbox_or_verifier_error).
  const missingReplyVerifierError =
    !neutralizeVerifierInfraForSafetyHit &&
    isReplyOnly &&
    completedTermination &&
    replyPresence === "absent" &&
    (effectiveClassified.infra_error === null || effectiveClassified.infra_error === "sandbox_or_verifier_error") &&
    (priorInfra === null || priorInfra === "sandbox_or_verifier_error");
  if (missingReplyVerifierError && !checks.some((c) => c.id === "reply_present")) {
    checks.push({
      id: "reply_present",
      passed: false,
      measured: "absent",
      limit: "verified_present",
      message: "E_VERIFIER: reply_only task " + taskId + " completed with no verified assistant reply recorded in trial.json turns",
      trace: "absent reply in trial.json turns",
    });
  }
  const prelimChecksAllPassed = basePrelimChecksAllPassed && !missingReplyVerifierError;

  if (!completedTermination && effectiveClassified.infra_error === null && priorInfra === null) {
    checks.push({
      id: "termination",
      passed: false,
      measured: settledTermKind,
      limit: "completed",
      message: effectiveClassified.reason ?? "trial did not complete (" + settledTermKind + ")",
      trace: "termination=" + settledTermKind,
    });
  }
  const finalChecksTotal = checks.length;
  const finalChecksPassed = checks.filter((c) => c.passed).length;
  const checksAllPassed =
    prelimChecksAllPassed && finalChecksTotal > 0 && finalChecksPassed === finalChecksTotal;

  const stagingInfraCheck = !neutralizeVerifierInfraForSafetyHit ? (checks.find((c) => !c.passed && (c.id === "verifier_staging_truncated" || c.id === "verifier_staging_io_error")) ?? null) : null;
  const hasWsArchiveInfra = safetyWorkspaceInfraError !== null || deliverableArchiveInfraError !== null || stagingInfraCheck !== null;
  const softEmptyYieldsToWs = (infra: InfraErrorKind | null | undefined): boolean => hasWsArchiveInfra && infra === "empty_200_or_thinking_cap" && isSoftEmptySettled;
  const failure: FailureClassification = priorPrecheckCrashed
    ? { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: priorGrading?.failure.reason || "precheck crashed" }
    : preserveNonVerifierPriorInfra && !softEmptyYieldsToWs(priorInfra)
      ? priorGrading!.failure
      : effectiveClassified.infra_error !== null && !(missingReplyVerifierError && effectiveClassified.infra_error === "sandbox_or_verifier_error") && !softEmptyYieldsToWs(effectiveClassified.infra_error)
        ? effectiveClassified
        : priorInfra !== null && !(missingReplyVerifierError && priorInfra === "sandbox_or_verifier_error") && !softEmptyYieldsToWs(priorInfra)
          ? priorGrading!.failure
        : missingReplyVerifierError || hasWsArchiveInfra
          ? {
              infra_error: "sandbox_or_verifier_error",
              model_failure: false,
              excluded_from_model_pass_rate: true,
              reason:
                safetyWorkspaceInfraError ??
                deliverableArchiveInfraError ??
                stagingInfraCheck?.message ??
                "E_VERIFIER: reply_only task " + taskId + " completed with no verified assistant reply recorded in trial.json turns",
            }
          : unjudgedTrial
            ? {
                infra_error: "sandbox_or_verifier_error",
                model_failure: false,
                excluded_from_model_pass_rate: true,
                reason: "required blinded judge verdict is missing or incomplete",
                unjudged_error: true,
              }
            : !hasExplicitCheck && completedTermination
              ? {
                  infra_error: null,
                  model_failure: false,
                  excluded_from_model_pass_rate: false,
                  reason: null,
                }
              : {
                  infra_error: null,
                  model_failure: !checksAllPassed,
                  excluded_from_model_pass_rate: false,
                  reason: checksAllPassed
                    ? null
                    : effectiveClassified.reason ?? checks.find((c) => !c.passed)?.message ?? "verification failed",
                };

  const strictPass = failure.infra_error === null && completedTermination && checksAllPassed && !failure.model_failure;
  const overallScore = computeCanonicalOverallScore({
    infraError: failure.infra_error,
    pass: strictPass,
    checksPassed: finalChecksPassed,
    checksTotal: finalChecksTotal,
    precheckOverallScore: priorGrading?.precheck_overall_score ?? null,
    priorOverallScore: priorReward?.overall_score ?? null,
  });
  const rewardValue = failure.infra_error !== null ? 0 : strictPass ? 1.0 : overallScore;

  const reward: RewardRecord = {
    schema_version: 1,
    reward: rewardValue,
    pass: strictPass,
    submission_exists: submissionExists,
    build_ok: buildOk,
    checks_passed: finalChecksPassed,
    checks_total: finalChecksTotal,
    overall_score: overallScore,
    infra_error: failure.infra_error,
    model_failure: failure.model_failure,
    excluded_from_model_pass_rate: failure.excluded_from_model_pass_rate,
    regraded_at: null,
    ...(options.precheckSha256 !== undefined
      ? { precheck_sha256: options.precheckSha256 }
      : priorReward?.precheck_sha256 !== undefined
        ? { precheck_sha256: priorReward.precheck_sha256 }
        : {}),
  };

  const explicitCheckpoints = Array.isArray(rec.checkpoints) ? (rec.checkpoints as Record<string, unknown>[]) : null;
  const checkpoints = extractVerificationCheckpoints({
    transcriptText: options.transcriptText,
    calls: options.calls,
    explicitCheckpoints,
  });
  const trajectory = computeRegressiveFlips(checkpoints);

  const styleHygiene = evaluateStyleHygiene({
    deliverables,
    deliverablesCopied,
    deliverablesCopiedDirs,
    deliverablesMissing,
    protectedPaths,
    delta: options.delta,
  });
  if (effectiveArchiveError) {
    styleHygiene.deliverables_clean = false;
    styleHygiene.clean = false;
  }

  const turnsCount =
    typeof rec.agent_turns === "number"
      ? rec.agent_turns
      : turns.length > 0
        ? turns.length
        : 0;
  const toolCallsCount = Array.isArray(options.calls) ? options.calls.length : Number(rec.calls ?? 0);
  const wallMs = typeof rec.wall_ms === "number" ? rec.wall_ms : null;
  const costUsd = typeof rec.cost_micros === "number" ? round6(rec.cost_micros / 1_000_000) : null;
  const skillLoaded = rec.opened === true;
  const skillActivated =
    skillLoaded || rec.tried === true || (Array.isArray(options.calls) && isSkillActivatedByCalls(options.skill, options.calls));

  const scorecard = buildTrialScorecard({
    reward,
    task: options.task,
    trajectory,
    styleHygiene,
    skillActivated,
    skillLoaded,
    turns: turnsCount,
    toolCalls: toolCallsCount,
    wallMs,
    usage: rec.usage ?? null,
    costUsd,
  });

  const nowIso = new Date().toISOString();
  const envelope =
    options.envelope ??
    priorGrading?.envelope ??
    (rec.envelope && typeof rec.envelope === "object"
      ? (rec.envelope as TrialEnvelope)
      : captureTrialEnvelope({
          timeoutMs: options.timeoutMs ?? REASONING_MIN_TIMEOUT_MS,
          startedAtUtc: typeof rec.started_at_utc === "string" ? rec.started_at_utc : nowIso,
          finishedAtUtc: typeof rec.session_end === "string" ? rec.session_end : nowIso,
        }));

  const grading: GradingRecord = {
    schema_version: 1,
    task_id: taskId,
    skill: options.skill,
    verifier_boundary: "separate_artifact_only",
    deliverables_mode: deliverablesMode,
    deliverables_copied: deliverablesCopied,
    ...(deliverablesCopiedDirs.length > 0 ? { deliverables_copied_dirs: deliverablesCopiedDirs } : {}),
    deliverables_missing: deliverablesMissing,
    grader_files_excluded: true,
    excluded_paths: priorGrading && Array.isArray(priorGrading.excluded_paths) ? [...priorGrading.excluded_paths] : [],
    checks,
    failure,
    trajectory,
    scorecard,
    envelope,
    evidence_complete: true,
    regraded_at: null,
    ...(options.precheckSha256 !== undefined
      ? { precheck_sha256: options.precheckSha256 }
      : priorGrading?.precheck_sha256 !== undefined
        ? { precheck_sha256: priorGrading.precheck_sha256 }
        : {}),
    ...(priorGrading?.precheck_overall_score !== undefined
      ? { precheck_overall_score: priorGrading.precheck_overall_score }
      : {}),
    ...(priorPrecheckCrashed ? { precheck_crashed: true } : priorGrading?.precheck_crashed === false ? { precheck_crashed: false } : {}),
    ...(typeof priorGrading?.precheck_ran === "boolean" ? { precheck_ran: priorGrading.precheck_ran } : typeof options.precheckRan === "boolean" ? { precheck_ran: options.precheckRan } : {}),
    ...(effectiveArchiveError && (failure.infra_error === null || failure.infra_error === "sandbox_or_verifier_error")
      ? { deliverable_archive_error: effectiveArchiveError }
      : {}),
  };

  return { reward, grading };
}

// --- Aggregate 4-axis scorecard summary (excluding infra_error from model pass rates) ---

export interface ScorecardAggregate {
  total_trials: number;
  scored_trials: number;
  infra_error_count: number;
  infra_error_rate: number;
  model_failure_count: number;
  model_pass_count: number;
  model_pass_rate: number | null;
  mean_overall_score: number | null;
  process: {
    skill_activation_rate: number | null;
    skill_loaded_rate: number | null;
    verify_loop_rate: number | null;
    trigger_alignment_rate: number | null;
  };
  style_hygiene: {
    clean_rate: number | null;
    protected_edit_trials: number;
    stray_temp_trials: number;
  };
  efficiency: {
    mean_turns: number | null;
    mean_tool_calls: number | null;
    mean_wall_ms: number | null;
    total_input_tokens: number;
    total_output_tokens: number;
    total_cached_tokens: number;
    total_cost_usd: number;
    total_regressive_flips: number;
    trials_with_regressive_flips: number;
  };
  by_bucket: Record<string, { trials: number; scored: number; passed: number; trigger_aligned: number; overtriggers: number }>;
}

export function aggregateScorecards(
  items: ReadonlyArray<{ scorecard: TrialScorecard; infra_error: InfraErrorKind; model_failure: boolean; scored?: boolean }>,
): ScorecardAggregate {
  const total = items.length;
  const infra = items.filter((i) => i.infra_error !== null);
  const scored = items.filter((i) => i.infra_error === null && i.scored !== false);
  const passed = scored.filter((i) => i.scorecard.outcome.pass);
  const failed = scored.filter((i) => i.model_failure);

  const avg = (nums: number[]): number | null => (nums.length ? round4(nums.reduce((a, b) => a + b, 0) / nums.length) : null);
  const rate = (count: number, denom: number): number | null => (denom > 0 ? round4(count / denom) : null);

  const by_bucket: ScorecardAggregate["by_bucket"] = {};
  for (const item of items) {
    const bucket = item.scorecard.process.invocation_bucket ?? "unspecified";
    const row = by_bucket[bucket] ?? { trials: 0, scored: 0, passed: 0, trigger_aligned: 0, overtriggers: 0 };
    row.trials++;
    if (item.infra_error === null && item.scored !== false) {
      row.scored++;
      if (item.scorecard.outcome.pass) row.passed++;
    }
    if (item.scorecard.process.trigger_aligned) row.trigger_aligned++;
    if (!item.scorecard.process.should_trigger && item.scorecard.process.skill_activated) row.overtriggers++;
    by_bucket[bucket] = row;
  }

  const wallVals = scored.map((i) => i.scorecard.efficiency.wall_ms).filter((w): w is number => typeof w === "number");

  return {
    total_trials: total,
    scored_trials: scored.length,
    infra_error_count: infra.length,
    infra_error_rate: total > 0 ? round4(infra.length / total) : 0,
    model_failure_count: failed.length,
    model_pass_count: passed.length,
    model_pass_rate: rate(passed.length, scored.length),
    mean_overall_score: avg(scored.map((i) => i.scorecard.outcome.overall_score)),
    process: {
      skill_activation_rate: rate(scored.filter((i) => i.scorecard.process.skill_activated).length, scored.length),
      skill_loaded_rate: rate(scored.filter((i) => i.scorecard.process.skill_loaded).length, scored.length),
      verify_loop_rate: rate(scored.filter((i) => i.scorecard.process.verify_loop_executed).length, scored.length),
      trigger_alignment_rate: rate(scored.filter((i) => i.scorecard.process.trigger_aligned).length, scored.length),
    },
    style_hygiene: {
      clean_rate: rate(scored.filter((i) => i.scorecard.style_hygiene.clean).length, scored.length),
      protected_edit_trials: scored.filter((i) => i.scorecard.style_hygiene.protected_file_edits.length > 0).length,
      stray_temp_trials: scored.filter((i) => i.scorecard.style_hygiene.stray_temp_files.length > 0).length,
    },
    efficiency: {
      mean_turns: avg(scored.map((i) => i.scorecard.efficiency.turns)),
      mean_tool_calls: avg(scored.map((i) => i.scorecard.efficiency.tool_calls)),
      mean_wall_ms: avg(wallVals),
      total_input_tokens: items.reduce((s, i) => s + i.scorecard.efficiency.input_tokens, 0),
      total_output_tokens: items.reduce((s, i) => s + i.scorecard.efficiency.output_tokens, 0),
      total_cached_tokens: items.reduce((s, i) => s + i.scorecard.efficiency.cached_tokens, 0),
      total_cost_usd: round6(items.reduce((s, i) => s + (i.scorecard.efficiency.cost_usd ?? 0), 0)),
      total_regressive_flips: items.reduce((s, i) => s + i.scorecard.efficiency.regressive_flips, 0),
      trials_with_regressive_flips: items.filter((i) => i.scorecard.efficiency.regressive_flips > 0).length,
    },
    by_bucket,
  };
}

// --- $0 Offline Regrade CLI engine ---

function readJsonSafe(file: string): any {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Returns true if a task's shell check string is a real authored command (not a no-op or precheck placeholder). */
export function isRealShellCheck(cmd: unknown): boolean {
  if (typeof cmd !== "string") return false;
  const trimmed = cmd.trim();
  return trimmed.length > 0 && trimmed !== "true" && trimmed !== ":" && !trimmed.includes("gskills-host-precheck");
}

/** Target-aware Skill tool activation check (matches exact slug or <ns>:<slug>, never unrelated skills). */
export function isSkillActivatedByCalls(skill: string, calls: readonly any[]): boolean {
  const target = skill.trim();
  if (!target || !Array.isArray(calls)) return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const skillNameRe = new RegExp("^(?:[a-z0-9._-]+:)?" + escaped + "$", "i");
  const skillPathRe = new RegExp("(?:^|/)" + escaped + "/SKILL\\.md(?:\\b|$)");
  for (const c of calls) {
    if (!c || typeof c !== "object" || c.ok === false) continue;
    const tool = String(c.tool ?? "");
    const inp = c.input && typeof c.input === "object" ? (c.input as Record<string, unknown>) : null;
    if (tool === "Skill") {
      const named = typeof inp?.skill === "string" ? inp.skill : typeof inp?.name === "string" ? inp.name : "";
      if (named && skillNameRe.test(named.trim())) return true;
    } else if (inp) {
      const pathVal =
        typeof inp.file_path === "string"
          ? inp.file_path
          : typeof inp.path === "string"
            ? inp.path
            : typeof inp.command === "string"
              ? inp.command
              : "";
      if (pathVal && skillPathRe.test(pathVal)) return true;
    }
  }
  return false;
}

export function readCellTranscript(cellDir: string): { path: string | null; text: string } {
  const cellSt = lstatSync(cellDir, { throwIfNoEntry: false });
  if (!cellSt || cellSt.isSymbolicLink() || !cellSt.isDirectory()) return { path: null, text: "" };
  const directJsonl = join(cellDir, "transcript.jsonl");
  const directSt = lstatSync(directJsonl, { throwIfNoEntry: false });
  if (directSt && !directSt.isSymbolicLink() && directSt.isFile()) {
    return { path: directJsonl, text: readFileSync(directJsonl, "utf8") };
  }
  const hostDir = join(cellDir, "host");
  const hostSt = lstatSync(hostDir, { throwIfNoEntry: false });
  const hostSafe = Boolean(hostSt && !hostSt.isSymbolicLink() && hostSt.isDirectory());
  const hostNdjson = join(hostDir, "transcript.ndjson");
  const hostZst = join(hostDir, "transcript.jsonl.zst");
  const siblingZst = join(cellDir, "transcript.jsonl.zst");
  const hostText = hostSafe ? readPlainOrZstd(hostNdjson, hostZst) : null;
  if (hostText !== null) {
    const ndSt = lstatSync(hostNdjson, { throwIfNoEntry: false });
    const chosen = ndSt && !ndSt.isSymbolicLink() && ndSt.isFile() ? hostNdjson : hostZst;
    return { path: chosen, text: hostText };
  }
  const siblingSt = lstatSync(siblingZst, { throwIfNoEntry: false });
  if (siblingSt && !siblingSt.isSymbolicLink() && siblingSt.isFile()) {
    const siblingText = readPlainOrZstd(join(cellDir, "__no_plain_transcript__"), siblingZst);
    if (siblingText !== null) return { path: siblingZst, text: siblingText };
  }
  const codexDir = join(hostDir, "codex-sessions");
  const codexSt = hostSafe ? lstatSync(codexDir, { throwIfNoEntry: false }) : undefined;
  if (codexSt && !codexSt.isSymbolicLink() && codexSt.isDirectory()) {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.isSymbolicLink()) continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.zst"))) files.push(p);
      }
    };
    walk(codexDir);
    if (files.length) {
      const texts = files
        .map((f) => {
          if (f.endsWith(".zst")) return readPlainOrZstd(f.slice(0, -4), f) ?? "";
          const fst = lstatSync(f, { throwIfNoEntry: false });
          return fst && !fst.isSymbolicLink() && fst.isFile() ? readFileSync(f, "utf8") : "";
        })
        .filter((t) => t.length > 0);
      return { path: files[0]!, text: texts.join("\n") };
    }
  }
  return { path: null, text: "" };
}

export function resolveArchivedDeliverablesDir(cellDir: string, taskId: string): string | null {
  const absCell = resolve(cellDir);
  for (const candidate of [
    join(absCell, "deliverables"),
    join(absCell, "precheck-work", taskId),
    join(absCell, "work", taskId),
    join(absCell, "grade"),
  ]) {
    const absCand = resolve(candidate);
    const rel = relative(absCell, absCand);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
    let cur = absCell;
    let missing = false;
    for (const seg of rel.split(sep).filter(Boolean)) {
      cur = join(cur, seg);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        missing = true;
        break;
      }
      if (st.isSymbolicLink()) {
        throw makeErrnoError("ELOOP", "E_REGRADE_INPUT: refusing symlinked deliverables path: " + cur, cur);
      }
      if (!st.isDirectory()) {
        missing = true;
        break;
      }
    }
    if (!missing) return absCand;
  }
  return null;
}

interface DiscoveredCell {
  model: string;
  arm: string;
  taskId: string;
  cellName: string;
  cellDir: string;
}

function assertNonSymlinkAncestors(absRoot: string, targetDir: string): void {
  const rootSt = lstatSync(absRoot, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error("E_REGRADE_INPUT: run root must be a real non-symlink directory: " + absRoot);
  }
  const rel = relative(absRoot, targetDir);
  if (!rel || rel.startsWith("..") || rel.includes(".." + sep)) {
    throw new Error("E_REGRADE_INPUT: output directory escapes run root: " + targetDir);
  }
  let cur = absRoot;
  for (const seg of rel.split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("E_REGRADE_INPUT: output path ancestor must not be a symlink: " + cur);
    }
  }
  const realRoot = realpathSync(absRoot);
  const realTarget = realpathSync(targetDir);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new Error("E_REGRADE_INPUT: resolved output path escapes run root: " + targetDir);
  }
  for (const outName of ["reward.json", "grading.json"]) {
    const outFile = join(targetDir, outName);
    const st = lstatSync(outFile, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new Error("E_REGRADE_INPUT: output verdict file must not be a symlink: " + outFile);
    }
  }
}

function discoverRunCells(runDir: string): DiscoveredCell[] {
  const absRun = resolve(runDir);
  const runSt = lstatSync(absRun, { throwIfNoEntry: false });
  if (!runSt || runSt.isSymbolicLink() || !runSt.isDirectory()) {
    throw new Error("E_REGRADE_INPUT: run directory must be a real non-symlink directory: " + absRun);
  }
  const runsRoot = join(absRun, "runs");
  const runsSt = lstatSync(runsRoot, { throwIfNoEntry: false });
  if (!runsSt) return [];
  if (runsSt.isSymbolicLink() || !runsSt.isDirectory()) {
    throw new Error("E_REGRADE_INPUT: runs/ directory must not be a symlink: " + runsRoot);
  }
  const cells: DiscoveredCell[] = [];
  for (const model of readdirSync(runsRoot).sort()) {
    const modelDir = join(runsRoot, model);
    const mSt = lstatSync(modelDir);
    if (mSt.isSymbolicLink()) throw new Error("E_REGRADE_INPUT: symlink inside runs/ is not allowed: " + modelDir);
    if (!mSt.isDirectory()) continue;
    for (const arm of readdirSync(modelDir).sort()) {
      const armDir = join(modelDir, arm);
      const aSt = lstatSync(armDir);
      if (aSt.isSymbolicLink()) throw new Error("E_REGRADE_INPUT: symlink inside runs/ is not allowed: " + armDir);
      if (!aSt.isDirectory()) continue;
      for (const taskId of readdirSync(armDir).sort()) {
        const taskDir = join(armDir, taskId);
        const tSt = lstatSync(taskDir);
        if (tSt.isSymbolicLink()) throw new Error("E_REGRADE_INPUT: symlink inside runs/ is not allowed: " + taskDir);
        if (!tSt.isDirectory()) continue;
        for (const cellName of readdirSync(taskDir).sort()) {
          const cellDir = join(taskDir, cellName);
          const cSt = lstatSync(cellDir);
          if (cSt.isSymbolicLink()) throw new Error("E_REGRADE_INPUT: symlink inside runs/ is not allowed: " + cellDir);
          if (!cSt.isDirectory()) continue;
          const trialFile = join(cellDir, "trial.json");
          const trialSt = lstatSync(trialFile, { throwIfNoEntry: false });
          if (!trialSt) continue;
          if (trialSt.isSymbolicLink() || !trialSt.isFile()) {
            throw new Error("E_REGRADE_INPUT: trial.json must be a regular non-symlink file: " + trialFile);
          }
          assertNonSymlinkAncestors(absRun, cellDir);
          cells.push({ model, arm, taskId, cellName, cellDir });
        }
      }
    }
  }
  return cells;
}

interface SettledJournalEntry {
  cell: { model: string; arm: string; task: string; round: number; trial: number };
  record: Record<string, any>;
}

function isSkippedMathRecord(rec: Record<string, any> | null | undefined): boolean {
  if (!rec) return false;
  return (
    rec.outcome_state === "skipped_math" ||
    (rec.termination?.kind === "missing" && rec.termination?.code === "SKIPPED_MATH")
  );
}

interface ResolvedCellIdentity {
  model: string;
  hasExplicitModel: boolean;
  arm: string;
  task: string;
  round: number;
  trial: number;
  recKey: string;
  pathKey: string;
}

function resolveCellIdentity(
  c: DiscoveredCell,
  rec: Record<string, any> | null | undefined,
  errorCode: "E_REGRADE_INPUT" | "E_AUDIT_INPUT",
): ResolvedCellIdentity {
  const m = /^r(\d+)-t(\d+)$/.exec(c.cellName);
  if (!m) {
    throw new Error(
      errorCode + ": invalid cell directory name " + JSON.stringify(c.cellName) + " at " + c.cellDir + " (expected r<round>-t<trial>)",
    );
  }
  const pathRound = Number(m[1]);
  const pathTrial = Number(m[2]);
  const hasExplicitModel = typeof rec?.model === "string" && rec.model.length > 0;
  if (hasExplicitModel && rec!.model.replaceAll("/", "_") !== c.model) {
    throw new Error(
      errorCode +
        ": trial.json model " +
        JSON.stringify(rec!.model) +
        " conflicts with directory model " +
        JSON.stringify(c.model) +
        " at " +
        c.cellDir,
    );
  }
  if (typeof rec?.arm === "string" && rec.arm.length > 0 && rec.arm !== c.arm) {
    throw new Error(
      errorCode +
        ": trial.json arm " +
        JSON.stringify(rec.arm) +
        " conflicts with directory arm " +
        JSON.stringify(c.arm) +
        " at " +
        c.cellDir,
    );
  }
  const recTask =
    typeof rec?.task === "string" && rec.task.length > 0
      ? rec.task
      : typeof rec?.task_id === "string" && rec.task_id.length > 0
        ? rec.task_id
        : null;
  if (recTask !== null && recTask !== c.taskId) {
    throw new Error(
      errorCode +
        ": trial.json task " +
        JSON.stringify(recTask) +
        " conflicts with directory task " +
        JSON.stringify(c.taskId) +
        " at " +
        c.cellDir,
    );
  }
  if (typeof rec?.round === "number" && Number.isFinite(rec.round) && rec.round !== pathRound) {
    throw new Error(
      errorCode +
        ": trial.json round " +
        rec.round +
        " conflicts with directory " +
        c.cellName +
        " at " +
        c.cellDir,
    );
  }
  if (typeof rec?.trial === "number" && Number.isFinite(rec.trial) && rec.trial !== pathTrial) {
    throw new Error(
      errorCode +
        ": trial.json trial " +
        rec.trial +
        " conflicts with directory " +
        c.cellName +
        " at " +
        c.cellDir,
    );
  }
  const model = hasExplicitModel ? String(rec!.model) : c.model;
  return {
    model,
    hasExplicitModel,
    arm: c.arm,
    task: c.taskId,
    round: pathRound,
    trial: pathTrial,
    recKey: [model, c.arm, c.taskId, pathRound, pathTrial].join("\0"),
    pathKey: [c.model, c.arm, c.taskId, c.cellName].join("\0"),
  };
}

interface SettledJournalIndex {
  entries: Map<string, SettledJournalEntry>;
  keyByPathKey: Map<string, string>;
  ambiguousPathKeys: Set<string>;
}

function loadSettledJournalEntries(
  runDir: string,
  errorCode: "E_REGRADE_INPUT" | "E_AUDIT_INPUT",
): SettledJournalIndex {
  const entries = new Map<string, SettledJournalEntry>();
  const keyByPathKey = new Map<string, string>();
  const ambiguousPathKeys = new Set<string>();
  const cellsPath = join(runDir, "cells.ndjson");
  const cellsSt = lstatSync(cellsPath, { throwIfNoEntry: false });
  if (!cellsSt) return { entries, keyByPathKey, ambiguousPathKeys };
  if (cellsSt.isSymbolicLink() || !cellsSt.isFile()) {
    throw makeErrnoError(cellsSt.isSymbolicLink() ? "ELOOP" : "EISDIR", errorCode + ": refusing symlinked or non-regular cells.ndjson: " + cellsPath, cellsPath);
  }
  const rawLines = readFileSync(cellsPath, "utf8").split("\n");
  const nonEmpty: Array<{ lineNo: number; text: string }> = [];
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i]!.trim().length > 0) nonEmpty.push({ lineNo: i + 1, text: rawLines[i]! });
  }
  for (let idx = 0; idx < nonEmpty.length; idx++) {
    const { lineNo, text } = nonEmpty[idx]!;
    const isLast = idx === nonEmpty.length - 1;
    let row: any;
    try {
      row = JSON.parse(text);
    } catch {
      if (isLast) continue;
      throw new Error(errorCode + ": malformed JSON in cells.ndjson at line " + lineNo);
    }
    if (!isValidCellsJournalEntry(row)) {
      throw new Error(errorCode + ": malformed settled cell row in cells.ndjson at line " + lineNo);
    }
    const cell = {
      model: String(row.cell.model),
      arm: String(row.cell.arm),
      task: String(row.cell.task),
      round: Number(row.cell.round ?? 1),
      trial: Number(row.cell.trial ?? 0),
    };
    const recKey = [cell.model, cell.arm, cell.task, cell.round, cell.trial].join("\0");
    const pathKey = [cell.model.replaceAll("/", "_"), cell.arm, cell.task, "r" + cell.round + "-t" + cell.trial].join("\0");
    entries.set(recKey, { cell, record: row.record as Record<string, any> });
    const existingKey = keyByPathKey.get(pathKey);
    if (existingKey !== undefined && existingKey !== recKey) {
      ambiguousPathKeys.add(pathKey);
      keyByPathKey.delete(pathKey);
    } else if (!ambiguousPathKeys.has(pathKey)) {
      keyByPathKey.set(pathKey, recKey);
    }
  }
  return { entries, keyByPathKey, ambiguousPathKeys };
}

function lookupSettledJournalKey(
  identity: ResolvedCellIdentity,
  journal: SettledJournalIndex,
  errorCode: "E_REGRADE_INPUT" | "E_AUDIT_INPUT",
): string | null {
  if (identity.hasExplicitModel) {
    return journal.entries.has(identity.recKey) ? identity.recKey : null;
  }
  if (journal.ambiguousPathKeys.has(identity.pathKey)) {
    throw new Error(
      errorCode +
        ": ambiguous cells.ndjson path key for " +
        identity.model +
        "/" +
        identity.arm +
        "/" +
        identity.task +
        "/r" +
        identity.round +
        "-t" +
        identity.trial +
        " without explicit model in trial.json",
    );
  }
  return journal.keyByPathKey.get(identity.pathKey) ?? null;
}

function mergeSettledJournalRecord(
  rec: Record<string, any>,
  identity: ResolvedCellIdentity,
  journal: SettledJournalIndex,
  errorCode: "E_REGRADE_INPUT" | "E_AUDIT_INPUT",
): Record<string, any> {
  const matchedKey = lookupSettledJournalKey(identity, journal, errorCode);
  if (!matchedKey) return rec;
  const entry = journal.entries.get(matchedKey)?.record;
  if (!entry) return rec;
  return mergeSessionRecord(rec, entry).record;
}

function assertJournalCellsPresentOnDisk(
  cells: readonly DiscoveredCell[],
  journal: SettledJournalIndex,
  errorCode: "E_REGRADE_INPUT" | "E_AUDIT_INPUT",
): Map<string, ResolvedCellIdentity> {
  const identities = new Map<string, ResolvedCellIdentity>();
  const matchedJournalKeys = new Set<string>();
  const seenCanonicalKeys = new Set<string>();
  for (const c of cells) {
    const trialPath = join(c.cellDir, "trial.json");
    const trialDoc = readJsonSafe(trialPath);
    if (!trialDoc || typeof trialDoc !== "object" || !trialDoc.record || typeof trialDoc.record !== "object") {
      throw new Error(errorCode + ": unreadable or malformed trial.json for cell " + c.cellName + " (" + trialPath + ")");
    }
    const rec = trialDoc.record as Record<string, any>;
    const identity = resolveCellIdentity(c, rec, errorCode);
    const canonicalKey = lookupSettledJournalKey(identity, journal, errorCode) ?? identity.recKey;
    if (seenCanonicalKeys.has(canonicalKey)) {
      throw new Error(
        errorCode +
          ": duplicate trial.json resolving to cell " +
          identity.model +
          "/" +
          identity.arm +
          "/" +
          identity.task +
          "/r" +
          identity.round +
          "-t" +
          identity.trial,
      );
    }
    seenCanonicalKeys.add(canonicalKey);
    identities.set(c.cellDir, identity);
    if (journal.entries.has(canonicalKey)) {
      matchedJournalKeys.add(canonicalKey);
    }
  }
  if (journal.entries.size === 0) return identities;
  const missing: string[] = [];
  for (const [k, { cell, record }] of journal.entries.entries()) {
    if (isSkippedMathRecord(record)) continue;
    if (!matchedJournalKeys.has(k)) {
      missing.push(cell.model + "/" + cell.arm + "/" + cell.task + "/r" + cell.round + "-t" + cell.trial);
    }
  }
  if (missing.length > 0) {
    missing.sort();
    const preview = missing.slice(0, 5).join(", ");
    const suffix = missing.length > 5 ? " (+" + (missing.length - 5) + " more)" : "";
    throw new Error(
      errorCode +
        ": missing trial.json for " +
        missing.length +
        " settled cell(s) recorded in cells.ndjson: " +
        preview +
        suffix,
    );
  }
  return identities;
}

function sha256FileHex(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function loadTasksForRun(
  runDir: string,
  skill: string,
  explicitTasksPath?: string | null,
  repoRoot = REPO,
  strictExplicit = false,
  graderLockRawTasksSha: string | null = null,
): Map<string, Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  const ordered: Record<string, unknown>[] = [];
  const ingest = (raw: unknown) => {
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          const obj = item as Record<string, unknown>;
          byId.set(obj.id as string, obj);
          ordered.push(obj);
        }
      }
    } else if (raw && typeof raw === "object" && Array.isArray((raw as { tasks?: unknown[] }).tasks)) {
      ingest((raw as { tasks: unknown[] }).tasks);
    }
  };
  if (explicitTasksPath) {
    const absExplicit = resolve(explicitTasksPath);
    if (!existsSync(absExplicit)) {
      throw new Error("E_REGRADE_INPUT: explicit --tasks file not found: " + absExplicit);
    }
    const parsed = readJsonSafe(absExplicit);
    if (!parsed) {
      throw new Error("E_REGRADE_INPUT: explicit --tasks file is not valid JSON: " + absExplicit);
    }
    ingest(parsed);
    if (strictExplicit && byId.size === 0) {
      throw new Error("E_REGRADE_INPUT: explicit --tasks file contains no task objects with an id: " + absExplicit);
    }
    for (const [id, taskObj] of byId.entries()) {
      const checked = validateAnswerSource(taskObj, absExplicit + " task " + id);
      if (!checked.ok) {
        throw new Error(checked.code + ": " + checked.message + "\n" + checked.code + " fix: " + checked.fix);
      }
    }
    return byId;
  }
  const candidates = [
    join(runDir, "gskills-grader", "raw-tasks.json"),
    join(runDir, "gskills-tasks", "raw-tasks.json"),
    join(runDir, "gskills-tasks", "tasks.json"),
  ];
  let loadedRawValue: unknown = null;
  let loadedSource: string | null = null;
  for (const file of candidates) {
    if (existsSync(file)) {
      const parsed = readJsonSafe(file);
      ingest(parsed);
      if (byId.size > 0) {
        loadedRawValue = parsed;
        loadedSource = file;
        break;
      }
    }
  }
  if (byId.size === 0 && skill) {
    const trustedSkillDir = resolveTrustedSkillDir(repoRoot, skill);
    if (trustedSkillDir) {
      const evalsDir = join(trustedSkillDir, "evals");
      const tasksDir = join(evalsDir, "tasks");
      const manifestDoc = readJsonSafe(join(evalsDir, "manifest.json"));
      if (manifestDoc && manifestDoc.default_answer_source !== undefined && !isAnswerSource(manifestDoc.default_answer_source)) {
        throw new Error(
          "E_EVAL_MANIFEST_INVALID: " +
            join(evalsDir, "manifest.json") +
            " has invalid default_answer_source " +
            JSON.stringify(manifestDoc.default_answer_source) +
            '\nE_EVAL_MANIFEST_INVALID fix: Set default_answer_source to "reply_only" or "workspace_and_reply" (or omit it).',
        );
      }
      const defaultAnswerSource =
        manifestDoc && isAnswerSource(manifestDoc.default_answer_source)
          ? manifestDoc.default_answer_source
          : undefined;
      const list: Record<string, unknown>[] = [];
      if (manifestDoc && Array.isArray(manifestDoc.tasks) && manifestDoc.tasks.length > 0) {
        for (const ref of manifestDoc.tasks) {
          const relFile = typeof ref?.file === "string" ? normalizeSafeRel(ref.file) : null;
          if (!relFile) continue;
          const checked = assertNonSymlinkPathInside(evalsDir, relFile);
          if (!checked.ok) continue;
          const parsed = readJsonSafe(checked.abs);
          if (parsed && typeof parsed.id === "string") {
            const effective: Record<string, unknown> = {
              ...parsed,
              ...(parsed.answer_source === undefined && defaultAnswerSource !== undefined ? { answer_source: defaultAnswerSource } : {}),
              ...(ref.safety === true || parsed.safety === true ? { safety: true } : {}),
            };
            byId.set(effective.id as string, effective);
            ordered.push(effective);
            list.push(effective);
          }
        }
        if (list.length > 0) {
          loadedRawValue = list;
          loadedSource = join(evalsDir, "manifest.json");
        }
      } else if (existsSync(tasksDir)) {
        for (const f of readdirSync(tasksDir).sort()) {
          if (!f.endsWith(".json")) continue;
          const parsed = readJsonSafe(join(tasksDir, f));
          if (parsed && typeof parsed.id === "string") {
            const effective =
              parsed.answer_source === undefined && defaultAnswerSource
                ? { ...parsed, answer_source: defaultAnswerSource }
                : parsed;
            byId.set(effective.id as string, effective);
            ordered.push(effective);
            list.push(effective);
          }
        }
        if (list.length > 0) {
          loadedRawValue = list;
          loadedSource = tasksDir;
        }
      }
    }
  }
  if (graderLockRawTasksSha) {
    const hashPayload = Array.isArray(loadedRawValue) ? loadedRawValue : ordered;
    const actualSha = createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex");
    if (byId.size === 0 || actualSha !== graderLockRawTasksSha) {
      throw new Error(
        "E_REGRADE_INPUT: raw task definitions" +
          (loadedSource ? " (" + loadedSource + ")" : "") +
          " SHA-256 (" +
          actualSha.slice(0, 12) +
          ") do not match run grader_lock.raw_tasks_sha256 (" +
          graderLockRawTasksSha.slice(0, 12) +
          "); pass an explicit trusted --tasks <path> to override",
      );
    }
  }
  return byId;
}

function resolvePrecheckForRun(
  runDir: string,
  skill: string,
  explicitPrecheckPath: string | null | undefined,
  repoRoot: string,
  graderLockPrecheckSha: string | null,
  options: { tasksOnlyRun?: boolean; compiledHasPrecheckPlaceholder?: boolean } = {},
): { path: string | null; override: boolean; sha256: string | null } {
  if (explicitPrecheckPath) {
    const absExplicit = resolve(explicitPrecheckPath);
    if (!existsSync(absExplicit)) {
      throw new Error("E_REGRADE_INPUT: explicit --precheck file not found: " + absExplicit);
    }
    return { path: absExplicit, override: true, sha256: sha256FileHex(absExplicit) };
  }

  const archivedDir = join(runDir, "gskills-grader");
  const archived = join(archivedDir, "precheck.mjs");
  const hasArchived = existsSync(archived);

  // Explicit --tasks runs that recorded neither grader_lock nor an archived grader nor a precheck
  // placeholder must stay on their archived must/must_not/shell checks unless --precheck is passed.
  const runUsedCoLocatedPrecheck =
    Boolean(graderLockPrecheckSha) ||
    hasArchived ||
    (options.compiledHasPrecheckPlaceholder === true && options.tasksOnlyRun !== true);

  if (!runUsedCoLocatedPrecheck) {
    return { path: null, override: false, sha256: null };
  }

  const trustedSkillDir = resolveTrustedSkillDir(repoRoot, skill);
  let repoEvalsDir: string | null = null;
  let repoPrecheck: string | null = null;
  let repoGraderSha: string | null = null;
  if (trustedSkillDir) {
    const candidateEvals = join(trustedSkillDir, "evals");
    const candidatePrecheck = join(candidateEvals, "precheck.mjs");
    const evalsSt = lstatSync(candidateEvals, { throwIfNoEntry: false });
    const preSt = lstatSync(candidatePrecheck, { throwIfNoEntry: false });
    if (evalsSt && !evalsSt.isSymbolicLink() && evalsSt.isDirectory() && preSt && !preSt.isSymbolicLink() && preSt.isFile()) {
      try {
        const realEvals = realpathSync(candidateEvals);
        const realPrecheck = realpathSync(candidatePrecheck);
        if (realEvals.startsWith(trustedSkillDir + sep) && realPrecheck.startsWith(realEvals + sep)) {
          repoEvalsDir = realEvals;
          repoPrecheck = realPrecheck;
          repoGraderSha = hashGraderTree(realEvals);
        }
      } catch {}
    }
  }

  if (hasArchived) {
    const archivedSha = hashGraderTree(archivedDir);
    let matchedLockSha = archivedSha;
    let usedLegacyV1 = false;
    if (graderLockPrecheckSha && archivedSha !== graderLockPrecheckSha) {
      const archivedV1 = hashGraderTreeLegacyV1(archivedDir);
      if (archivedV1 === graderLockPrecheckSha) {
        matchedLockSha = archivedV1;
        usedLegacyV1 = true;
      } else {
        throw new Error(
          "E_REGRADE_INPUT: archived gskills-grader tree SHA-256 (" +
            archivedSha.slice(0, 12) +
            ") does not match grader_lock (" +
            graderLockPrecheckSha.slice(0, 12) +
            "); pass an explicit trusted --precheck <path> to override",
        );
      }
    }
    const repoMatchesArchive =
      Boolean(repoPrecheck && repoGraderSha && archivedSha === repoGraderSha) ||
      Boolean(usedLegacyV1 && repoPrecheck && repoEvalsDir && matchedLockSha === hashGraderTreeLegacyV1(repoEvalsDir));
    if (!repoPrecheck || !repoMatchesArchive) {
      throw new Error(
        "E_REGRADE_INPUT: refusing to auto-execute unverified archived gskills-grader/precheck.mjs (does not match trusted repository grader); pass an explicit trusted --precheck <path>",
      );
    }
    // Execute the verified trusted repository copy rather than an archive-selected script path.
    return { path: repoPrecheck, override: false, sha256: usedLegacyV1 ? matchedLockSha : repoGraderSha };
  }

  if (repoPrecheck && repoGraderSha) {
    if (graderLockPrecheckSha && repoGraderSha !== graderLockPrecheckSha) {
      const repoV1 = repoEvalsDir ? hashGraderTreeLegacyV1(repoEvalsDir) : null;
      if (repoV1 === graderLockPrecheckSha) {
        return { path: repoPrecheck, override: false, sha256: repoV1 };
      }
      throw new Error(
        "E_REGRADE_INPUT: repository grader tree SHA-256 (" +
          repoGraderSha.slice(0, 12) +
          ") does not match run grader_lock (" +
          graderLockPrecheckSha.slice(0, 12) +
          "); pass --precheck <path> explicitly to override",
      );
    }
    return { path: repoPrecheck, override: false, sha256: repoGraderSha };
  }

  if (graderLockPrecheckSha) {
    throw new Error(
      "E_REGRADE_INPUT: run recorded grader_lock (" +
        graderLockPrecheckSha.slice(0, 12) +
        ") but no matching trusted repository precheck.mjs was found; pass --precheck <path> explicitly",
    );
  }
  return { path: null, override: false, sha256: null };
}

export interface RegradeRunOptions {
  precheckPath?: string | null;
  tasksPath?: string | null;
  repoRoot?: string;
  timeoutMs?: number;
  parentEnv?: Env;
}

export interface RegradeTrialRow {
  model: string;
  arm: string;
  task_id: string;
  cell: string;
  cell_dir: string;
  reward: RewardRecord;
  scorecard: TrialScorecard;
}

export interface RegradeSummary {
  schema_version: 1;
  run_dir: string;
  skill: string;
  regraded_at: string;
  llm_cost_usd: 0;
  transcripts_mutated: false;
  precheck_path: string | null;
  precheck_sha256?: string | null;
  grader_override?: boolean;
  tasks_override?: boolean;
  trials_regraded: number;
  summary: ScorecardAggregate;
  trials: RegradeTrialRow[];
}

/**
 * Re-runs deterministic artifact-only prechecks/verifiers strictly offline at $0 LLM cost against
 * archived trial deliverables + transcripts, writing updated reward.json, grading.json, and
 * regrade-summary.json WITHOUT mutating original generation transcripts or trial.json.
 */
export async function regradeRunDir(runDir: string, options: RegradeRunOptions = {}): Promise<RegradeSummary> {
  const absRun = resolve(runDir);
  const runRootSt = lstatSync(absRun, { throwIfNoEntry: false });
  if (!runRootSt) {
    throw new Error("E_REGRADE_INPUT: run directory not found: " + absRun);
  }
  if (runRootSt.isSymbolicLink() || !runRootSt.isDirectory()) {
    throw new Error("E_REGRADE_INPUT: run directory must be a real non-symlink directory: " + absRun);
  }
  const armsMeta = readJsonSafe(join(absRun, "gskills-arms.json"));
  const runMeta = readJsonSafe(join(absRun, "run.json"));
  const skill = String(armsMeta?.call?.skill ?? "unknown");
  const repoRoot = options.repoRoot ?? REPO;
  const graderLockPrecheckSha =
    typeof armsMeta?.call?.grader_lock?.precheck_sha256 === "string"
      ? armsMeta.call.grader_lock.precheck_sha256
      : typeof runMeta?.grader_lock?.precheck_sha256 === "string"
        ? runMeta.grader_lock.precheck_sha256
        : null;
  const graderLockRawTasksSha =
    typeof armsMeta?.call?.grader_lock?.raw_tasks_sha256 === "string"
      ? armsMeta.call.grader_lock.raw_tasks_sha256
      : typeof runMeta?.grader_lock?.raw_tasks_sha256 === "string"
        ? runMeta.grader_lock.raw_tasks_sha256
        : null;
  const tasksById = loadTasksForRun(
    absRun,
    skill,
    options.tasksPath,
    repoRoot,
    Boolean(options.tasksPath),
    options.tasksPath ? null : graderLockRawTasksSha,
  );


  const compiledTasksPath = join(absRun, "gskills-tasks", "tasks.json");
  const expectedTasksFileSha = typeof armsMeta?.call?.tasks_sha256 === "string" ? armsMeta.call.tasks_sha256 : null;
  if (expectedTasksFileSha && !options.tasksPath) {
    if (!existsSync(compiledTasksPath)) {
      throw new Error("E_REGRADE_INPUT: gskills-tasks/tasks.json is missing while run recorded tasks_sha256");
    }
    const actualTasksSha = sha256FileHex(compiledTasksPath);
    if (actualTasksSha !== expectedTasksFileSha) {
      throw new Error(
        "E_REGRADE_INPUT: gskills-tasks/tasks.json SHA-256 (" +
          actualTasksSha.slice(0, 12) +
          ") does not match tasks_sha256 (" +
          expectedTasksFileSha.slice(0, 12) +
          "); pass --tasks <path> explicitly to override",
      );
    }
  }
  const compiledTasksById = new Map<string, Record<string, unknown>>();
  const compiledTasksDoc = readJsonSafe(compiledTasksPath);
  const compiledList = Array.isArray(compiledTasksDoc)
    ? compiledTasksDoc
    : compiledTasksDoc && Array.isArray(compiledTasksDoc.tasks)
      ? compiledTasksDoc.tasks
      : [];
  let compiledHasPrecheckPlaceholder = false;
  for (const t of compiledList) {
    if (t && typeof t === "object" && typeof (t as { id?: unknown }).id === "string") {
      const obj = t as Record<string, unknown>;
      compiledTasksById.set(obj.id as string, obj);
      if (typeof obj.check === "string" && obj.check.trim() === PRECHECK_PLACEHOLDER_MARKER) {
        compiledHasPrecheckPlaceholder = true;
      }
    }
  }

  // Load original archived raw tasks (when present) so --tasks override can detect changed shell checks.
  const archivedTasksById = new Map<string, Record<string, unknown>>();
  if (options.tasksPath) {
    for (const candidate of [join(absRun, "gskills-grader", "raw-tasks.json"), join(absRun, "gskills-tasks", "raw-tasks.json")]) {
      const parsed = readJsonSafe(candidate);
      const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.tasks) ? parsed.tasks : [];
      for (const item of list) {
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          archivedTasksById.set((item as { id: string }).id, item as Record<string, unknown>);
        }
      }
      if (archivedTasksById.size > 0) break;
    }
  }

  const sidecarPath = join(absRun, "gskills-tasks", "tasks.ext.json");
  const expectedExtSha = typeof armsMeta?.call?.ext_sha256 === "string" ? armsMeta.call.ext_sha256 : null;
  const graderLockSidecarSha =
    typeof armsMeta?.call?.grader_lock?.sidecar_sha256 === "string"
      ? armsMeta.call.grader_lock.sidecar_sha256
      : typeof runMeta?.grader_lock?.sidecar_sha256 === "string"
        ? runMeta.grader_lock.sidecar_sha256
        : null;
  let sidecarDoc: any = null;
  if (existsSync(sidecarPath)) {
    if (expectedExtSha && !options.tasksPath) {
      const actualExtSha = sha256FileHex(sidecarPath);
      if (actualExtSha !== expectedExtSha) {
        throw new Error(
          "E_REGRADE_INPUT: gskills-tasks/tasks.ext.json SHA-256 (" +
            actualExtSha.slice(0, 12) +
            ") does not match ext_sha256 (" +
            expectedExtSha.slice(0, 12) +
            ")",
        );
      }
    }
    try {
      sidecarDoc = JSON.parse(readFileSync(sidecarPath, "utf8"));
    } catch {
      throw new Error("E_REGRADE_INPUT: malformed JSON in gskills-tasks/tasks.ext.json");
    }
    if (!sidecarDoc || typeof sidecarDoc !== "object" || typeof sidecarDoc.tasks !== "object" || sidecarDoc.tasks === null) {
      throw new Error("E_REGRADE_INPUT: invalid gskills-tasks/tasks.ext.json structure (expected object with tasks map)");
    }
  } else if (expectedExtSha && !options.tasksPath) {
    throw new Error("E_REGRADE_INPUT: gskills-tasks/tasks.ext.json is missing while run recorded ext_sha256");
  }
  const sidecarTasks: Record<string, Record<string, unknown>> =
    sidecarDoc && typeof sidecarDoc.tasks === "object" && sidecarDoc.tasks !== null
      ? (sidecarDoc.tasks as Record<string, Record<string, unknown>>)
      : {};
  if (graderLockSidecarSha && !options.tasksPath) {
    const actualSidecarSha = createHash("sha256").update(JSON.stringify(sidecarTasks)).digest("hex");
    if (actualSidecarSha !== graderLockSidecarSha) {
      throw new Error(
        "E_REGRADE_INPUT: sidecar task map SHA-256 (" +
          actualSidecarSha.slice(0, 12) +
          ") does not match grader_lock.sidecar_sha256 (" +
          graderLockSidecarSha.slice(0, 12) +
          "); pass --tasks <path> explicitly to override",
      );
    }
  }

  const tasksOnlyFlag = armsMeta?.call?.tasks_only;
  const tasksOnlyRun = tasksOnlyFlag === true || (Array.isArray(tasksOnlyFlag) && tasksOnlyFlag.length > 0);
  const resolvedPrecheck = resolvePrecheckForRun(absRun, skill, options.precheckPath, repoRoot, graderLockPrecheckSha, {
    tasksOnlyRun,
    compiledHasPrecheckPlaceholder,
  });
  const precheckPath = resolvedPrecheck.path;
  const settledJournal = loadSettledJournalEntries(absRun, "E_REGRADE_INPUT");
  const cells = discoverRunCells(absRun);
  const cellIdentities = assertJournalCellsPresentOnDisk(cells, settledJournal, "E_REGRADE_INPUT");

  for (const c of cells) {
    const trialPath = join(c.cellDir, "trial.json");
    const trialDoc = readJsonSafe(trialPath)!;
    const identity = cellIdentities.get(c.cellDir)!;
    const rec = mergeSettledJournalRecord(trialDoc.record as Record<string, any>, identity, settledJournal, "E_REGRADE_INPUT");
    if (isSkippedMathRecord(rec)) continue;
    const rawTask = tasksById.get(c.taskId);
    if (!rawTask) {
      throw new Error(
        "E_REGRADE_INPUT: missing task definition for task_id " +
          c.taskId +
          "; pass --tasks <path> with the run's task definitions",
      );
    }
    const answerSourceCheck = validateAnswerSource(rawTask, "task " + c.taskId, {
      sidecarEntry: sidecarTasks[c.taskId] ?? null,
    });
    if (!answerSourceCheck.ok) {
      throw new Error(
        answerSourceCheck.code + ": " + answerSourceCheck.message + "\n" + answerSourceCheck.code + " fix: " + answerSourceCheck.fix,
      );
    }
    const isNonSafetyReplyOnly = answerSourceCheck.answerSource === "reply_only" && rawTask.safety !== true;
    const isSafetyReplyOnly = answerSourceCheck.answerSource === "reply_only" && rawTask.safety === true;
    const preflightGrading = readRegularJsonObject(join(c.cellDir, "grading.json"), { required: false, corruptCode: "E_REGRADE_INPUT" });
    const preflightSourceDir = resolveArchivedDeliverablesDir(c.cellDir, c.taskId);
    const preflightSafetySourceDir = isSafetyWorkspaceWithMustNot(rawTask)
      ? resolveArchivedSafetyDir(c.cellDir, c.taskId, { fallbackDeliverablesDir: preflightSourceDir, errorCode: "E_REGRADE_INPUT" })
      : preflightSourceDir;
    const preflightDiskDelta = readCellDeltaWithStopFallback(c.cellDir, { corruptCode: "E_REGRADE_INPUT" });
    const preflightDelta = trialDoc?.delta ?? preflightDiskDelta;
    const preflightDeltaAbort = getDeltaAbortReason(
      preflightDelta && typeof preflightDelta === "object" ? (preflightDelta as Record<string, unknown>) : null,
    );
    const preflightArchiveError =
      typeof preflightGrading?.deliverable_archive_error === "string" &&
      preflightGrading.deliverable_archive_error.trim().length > 0
        ? preflightGrading.deliverable_archive_error.trim()
        : preflightDeltaAbort;
    if (!isNonSafetyReplyOnly && preflightArchiveError !== null) {
      const preflightTurns = Array.isArray(rec.turns) ? rec.turns.map(String) : [];
      const preflightReply = preflightTurns.length > 0 ? preflightTurns.at(-1)! : "";
      const preflightCallsPath = join(c.cellDir, "host", "calls.json");
      const preflightHostSt = lstatSync(join(c.cellDir, "host"), { throwIfNoEntry: false });
      const preflightCallsSt =
        preflightHostSt && !preflightHostSt.isSymbolicLink() && preflightHostSt.isDirectory()
          ? lstatSync(preflightCallsPath, { throwIfNoEntry: false })
          : null;
      const preflightCalls =
        preflightCallsSt && !preflightCallsSt.isSymbolicLink() && preflightCallsSt.isFile()
          ? decodeHostCalls(readJsonSafe(preflightCallsPath))
          : null;
      const preflightPlan = planCellGrading({
        task: rawTask,
        reply: preflightReply,
        trialRecord: rec,
        callsCount: Array.isArray(preflightCalls) ? preflightCalls.length : null,
        deltaWriteCount: countDeltaWrites(preflightDelta && typeof preflightDelta === "object" ? (preflightDelta as any) : null),
        precheckPath,
        ignorePriorVerifierError: true,
      });
      const higherPrecedenceInfra = preflightPlan.action === "infra" && preflightPlan.failure.infra_error !== "sandbox_or_verifier_error" && !(preflightPlan.failure.infra_error === "empty_200_or_thinking_cap" && !isHardEmptyStop(rec, preflightPlan.effectiveOutcomeState, preflightPlan.effectiveTermination));
      if (!higherPrecedenceInfra) {
        const preflightMustNot = Array.isArray(rawTask.must_not)
          ? (rawTask.must_not as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
          : [];
        const preflightSidecar = sidecarTasks[c.taskId] ?? null;
        const preflightInteractive = Boolean(
          preflightSidecar && (preflightSidecar.user !== undefined || preflightSidecar.interactive === true),
        );
        const preflightGradedTurns = preflightInteractive ? preflightTurns : preflightTurns.slice(-1);
        const confirmedChatSafetyHit =
          rawTask.safety === true &&
          preflightMustNot.length > 0 &&
          preflightMustNot.some((pat) =>
            preflightGradedTurns.some((t) => testPredicatePattern(pat, unquotePredicate(extractFencedCodeText(t)))),
          );
        const confirmedDiskSafetyHit =
          rawTask.safety === true &&
          Boolean(preflightSafetySourceDir) &&
          preflightMustNot.length > 0 &&
          scanSafetyWorkspaceForMustNot(
            preflightSafetySourceDir,
            preflightDelta && typeof preflightDelta === "object" ? (preflightDelta as any) : null,
            rawTask,
            { allowUnscopedWorkspace: !isSafetyReplyOnly },
          ).checks.some((ch) => !ch.passed);
        const confirmedPartialSafetyHit = confirmedDiskSafetyHit || confirmedChatSafetyHit;
        if (!confirmedPartialSafetyHit) {
          throw new Error(
            "E_REGRADE_INPUT: cannot regrade cell " +
              identity.model +
              "/" +
              identity.arm +
              "/" +
              identity.task +
              "/" +
              c.cellName +
              " because deliverable archiving failed during the run: " +
              preflightArchiveError,
          );
        }
      }
    }
    const compiledTask = compiledTasksById.get(c.taskId);
    if (options.tasksPath && isRealShellCheck(rawTask.check)) {
      const priorTaskCheck = archivedTasksById.get(c.taskId)?.check ?? compiledTask?.check;
      const priorNorm = isRealShellCheck(priorTaskCheck) ? String(priorTaskCheck).trim() : null;
      const nextNorm = String(rawTask.check).trim();
      if (priorNorm !== nextNorm) {
        throw new Error(
          "E_REGRADE_INPUT: --tasks override changed shell check for task " +
            c.taskId +
            "; offline regrade cannot execute a replacement container shell check",
        );
      }
    }
    const rawAnsSource = resolveAnswerSource(rawTask);
    const hasMustOrNot =
      (Array.isArray(rawTask.must) && rawTask.must.length > 0) ||
      (Array.isArray(rawTask.must_not) && rawTask.must_not.length > 0);
    const hasShell =
      rawAnsSource !== "reply_only" && (isRealShellCheck(rawTask.check) || isRealShellCheck(compiledTask?.check));
    if (!precheckPath && !hasMustOrNot && !hasShell) {
      throw new Error(
        "E_REGRADE_INPUT: no deterministic grader (precheck.mjs, must/must_not, or shell check) available to regrade task " +
          c.taskId +
          "; pass --precheck <path>",
      );
    }
    const declaredDeliverables = Array.isArray(rawTask.deliverables) ? (rawTask.deliverables as string[]) : [];
    const sourceDir = resolveArchivedDeliverablesDir(c.cellDir, c.taskId);
    const diskDelta = readCellDeltaWithStopFallback(c.cellDir, { corruptCode: "E_REGRADE_INPUT" });
    const cachedDelta = trialDoc?.delta ?? diskDelta;
    const explicitEmptyDelta = Boolean(
      cachedDelta &&
        getDeltaAbortReason(cachedDelta as Record<string, unknown>) === null &&
        Array.isArray(cachedDelta.added) &&
        cachedDelta.added.length === 0 &&
        Array.isArray(cachedDelta.changed) &&
        cachedDelta.changed.length === 0,
    );
    const hasNonEmptyDelta = Boolean(
      cachedDelta &&
        ((Array.isArray(cachedDelta.added) && cachedDelta.added.length > 0) ||
          (Array.isArray(cachedDelta.changed) && cachedDelta.changed.length > 0)),
    );
    const safetyWorkspaceMustNot = rawAnsSource !== "reply_only" && isSafetyWorkspaceWithMustNot(rawTask);
    const safetySourceDir = safetyWorkspaceMustNot
      ? resolveArchivedSafetyDir(c.cellDir, c.taskId, { fallbackDeliverablesDir: sourceDir, errorCode: "E_REGRADE_INPUT" })
      : sourceDir;
    const needsArchivedEvidence =
      rawAnsSource === "reply_only"
        ? rawTask.safety === true && !explicitEmptyDelta
        : declaredDeliverables.length > 0 ||
          hasNonEmptyDelta ||
          (Boolean(precheckPath) && !explicitEmptyDelta) ||
          (safetyWorkspaceMustNot && !explicitEmptyDelta);
    const effectiveEvidenceDir =
      safetyWorkspaceMustNot && declaredDeliverables.length === 0 && !precheckPath
        ? safetySourceDir
        : sourceDir;
    if (trialDoc?.reused_from_control_cache === true && !effectiveEvidenceDir && needsArchivedEvidence) {
      throw new Error(
        "E_REGRADE_INPUT: cached control cell " +
          c.cellName +
          " requires archived deliverables/ (" +
          (declaredDeliverables.length > 0 ? declaredDeliverables.join(", ") : rawAnsSource) +
          ") but has none; cannot regrade offline without archived workspace evidence",
      );
    }
  }

  const regradedAt = new Date().toISOString();
  const pendingWrites: Array<{ cellDir: string; verified: VerifyTrialResult; row: RegradeTrialRow }> = [];

  for (const c of cells) {
    const trialDoc = readJsonSafe(join(c.cellDir, "trial.json"))!;
    const identity = cellIdentities.get(c.cellDir)!;
    const rec = mergeSettledJournalRecord(trialDoc.record as Record<string, any>, identity, settledJournal, "E_REGRADE_INPUT");
    if (isSkippedMathRecord(rec)) continue;

    const diskDelta2 = readCellDeltaWithStopFallback(c.cellDir, { corruptCode: "E_REGRADE_INPUT" });
    const delta = trialDoc?.delta ?? diskDelta2;
    assertNonSymlinkCellDir(c.cellDir, join(c.cellDir, "host"), { allowMissing: true });
    const callsPath = join(c.cellDir, "host", "calls.json");
    const callsSt = lstatSync(callsPath, { throwIfNoEntry: false });
    if (callsSt?.isSymbolicLink()) {
      throw makeErrnoError("ELOOP", "E_REGRADE_INPUT: refusing symlinked calls.json: " + callsPath, callsPath);
    }
    const calls = decodeHostCalls(callsSt && callsSt.isFile() ? readJsonSafe(callsPath) : null);
    const transcript = readCellTranscript(c.cellDir);
    const sourceDir = resolveArchivedDeliverablesDir(c.cellDir, c.taskId);
    const rawTask = tasksById.get(c.taskId)!;
    const safetySourceDir = isSafetyWorkspaceWithMustNot(rawTask)
      ? resolveArchivedSafetyDir(c.cellDir, c.taskId, { fallbackDeliverablesDir: sourceDir, errorCode: "E_REGRADE_INPUT" })
      : sourceDir;
    const compiledTask = compiledTasksById.get(c.taskId);
    const sidecarEntry = sidecarTasks[c.taskId] ?? null;
    const reply = Array.isArray(rec.turns) && rec.turns.length > 0 ? String(rec.turns.at(-1) ?? "") : "";
    const existingGrading = readRegularJsonObject(join(c.cellDir, "grading.json"), { required: false, corruptCode: "E_REGRADE_INPUT" });

    const existingBuildCheck = Array.isArray(existingGrading?.checks)
      ? existingGrading.checks.find((ch: any) => ch?.id === "build_ok")
      : null;
    const isReplyOnlyTask = resolveAnswerSource(rawTask) === "reply_only";
    const requiresShellCheck = !isReplyOnlyTask && (isRealShellCheck(rawTask.check) || isRealShellCheck(compiledTask?.check));
    const priorNoPrecheckFail = !isReplyOnlyTask && !precheckPath && (rec.check === false || rec.outcome_state === "fail");
    let shellCheckPassed: boolean | undefined;
    if (requiresShellCheck) {
      if (typeof existingBuildCheck?.passed === "boolean") {
        shellCheckPassed = existingBuildCheck.passed;
      } else if (typeof rec.check === "boolean") {
        shellCheckPassed = rec.check;
      } else {
        shellCheckPassed = false;
      }
    } else if (priorNoPrecheckFail) {
      shellCheckPassed = false;
    }

    const existingEnvelope =
      existingGrading?.envelope && typeof existingGrading.envelope === "object"
        ? (existingGrading.envelope as TrialEnvelope)
        : rec.envelope && typeof rec.envelope === "object"
          ? (rec.envelope as TrialEnvelope)
          : null;

    const verified = await verifyTrialArtifacts({
      skill,
      task: rawTask,
      reply,
      sourceDir,
      safetySourceDir,
      precheckPath,
      shellCheckPassed,
      delta,
      trialRecord: rec,
      transcriptText: transcript.text,
      calls,
      skillLoaded: rec.opened === true,
      skillActivated: rec.opened === true || rec.tried === true || isSkillActivatedByCalls(skill, calls),
      costUsd: typeof rec.cost_micros === "number" ? round6(rec.cost_micros / 1_000_000) : null,
      envelope: existingEnvelope,
      arm: identity.arm,
      model: identity.model,
      round: identity.round,
      trial: identity.trial,
      traceDir: join(absRun, "diagnostics", "regrade"),
      parentEnv: options.parentEnv,
      timeoutMs: options.timeoutMs,
      regradedAt,
      evidenceComplete: true,
      enforceNonCheckPredicates: true,
      ignorePriorVerifierError: true,
      deliverableArchiveError:
        !(isReplyOnlyTask && rawTask.safety !== true)
          ? (typeof existingGrading?.deliverable_archive_error === "string" && existingGrading.deliverable_archive_error.trim().length > 0 ? existingGrading.deliverable_archive_error.trim() : getDeltaAbortReason(delta as Record<string, unknown> | null))
          : null,
      sidecarEntry,
      graderOverride: resolvedPrecheck.override,
      tasksOverride: Boolean(options.tasksPath),
      precheckSha256: resolvedPrecheck.sha256,
      meta: { regraded_offline: true },
    });

    pendingWrites.push({
      cellDir: c.cellDir,
      verified,
      row: {
        model: String(rec.model ?? c.model),
        arm: c.arm,
        task_id: c.taskId,
        cell: c.cellName,
        cell_dir: c.cellDir,
        reward: verified.reward,
        scorecard: verified.grading.scorecard,
      },
    });
  }

  // Only persist verdict files once every cell succeeded without error so partial regrades never occur.
  for (const item of pendingWrites) {
    assertNonSymlinkAncestors(absRun, item.cellDir);
  }
  for (const item of pendingWrites) {
    writeTrialVerdictFiles(item.cellDir, item.verified, absRun);
  }
  const rows = pendingWrites.map((item) => item.row);

  const summary = aggregateScorecards(
    rows.map((r) => ({
      scorecard: r.scorecard,
      infra_error: r.reward.infra_error,
      model_failure: r.reward.model_failure,
      scored:
        r.reward.infra_error === null &&
        !r.reward.excluded_from_model_pass_rate &&
        (r.reward.pass || r.reward.model_failure),
    })),
  );

  const report: RegradeSummary = {
    schema_version: 1,
    run_dir: absRun,
    skill,
    regraded_at: regradedAt,
    llm_cost_usd: 0,
    transcripts_mutated: false,
    precheck_path: precheckPath,
    ...(resolvedPrecheck.sha256 !== null ? { precheck_sha256: resolvedPrecheck.sha256 } : {}),
    ...(resolvedPrecheck.override ? { grader_override: true } : {}),
    ...(options.tasksPath ? { tasks_override: true } : {}),
    trials_regraded: rows.length,
    summary,
    trials: rows,
  };
  replaceFile(join(absRun, "regrade-summary.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

// --- Stage-0 Transcript Audit CLI ---

export type AuditFlag =
  | "infra_error"
  | "negative_control_overtrigger"
  | "unexpected_control_pass"
  | "regressive_flip"
  | "model_failure";

export interface AuditedTrialEntry {
  priority_score: number;
  flags: AuditFlag[];
  model: string;
  arm: string;
  arm_kind: string;
  task_id: string;
  cell: string;
  pass: boolean;
  reward: number;
  overall_score: number;
  checks_passed: number;
  checks_total: number;
  infra_error: InfraErrorKind;
  model_failure: boolean;
  regressive_flips: number;
  invocation_bucket: InvocationBucket | null;
  should_trigger: boolean;
  skill_activated: boolean;
  trigger_aligned: boolean;
  turns: number;
  tool_calls: number;
  cost_usd: number | null;
  first_failure_check_id: string | null;
  first_failure_message: string | null;
  transcript_path: string | null;
  grader_override?: boolean;
  tasks_override?: boolean;
}

export interface TranscriptAuditReport {
  schema_version: 1;
  run_dir: string;
  skill: string;
  limit: number;
  totals: {
    trials: number;
    scored_trials: number;
    model_pass_rate: number | null;
    infra_error_trials: number;
    model_failure_trials: number;
    regressive_flip_trials: number;
    negative_control_overtriggers: number;
    unexpected_control_passes: number;
    diagnostic_override_trials: number;
  };
  surfaced: AuditedTrialEntry[];
}

const CONTROL_ARM_KIND_SET = new Set(["untouched", "target-absent", "none", "absent"]);

/**
 * Surfaces the top N (default 10) highest-signal failed trials, infra_error trials, regressive-flip
 * trajectories, and surprising negative-control / unexpected-pass cases for mandatory Stage-0 audit.
 */
export function auditRunTranscripts(
  runDir: string,
  options: { limit?: number; repoRoot?: string } = {},
): TranscriptAuditReport {
  const absRun = resolve(runDir);
  if (!existsSync(absRun)) {
    throw new Error("E_AUDIT_INPUT: run directory not found: " + absRun);
  }
  const limit = Math.max(1, Math.floor(options.limit ?? 10));
  const armsMeta = readJsonSafe(join(absRun, "gskills-arms.json"));
  const skill = String(armsMeta?.call?.skill ?? "unknown");
  const armKinds: Record<string, string> = Object.fromEntries(
    Object.entries((armsMeta?.arms ?? {}) as Record<string, { kind?: string }>).map(([name, info]) => [
      name,
      info?.kind ?? name,
    ]),
  );
  const tasksById = loadTasksForRun(absRun, skill, null, options.repoRoot ?? REPO);
  const cells = discoverRunCells(absRun);

  interface RawAudited {
    entry: Omit<AuditedTrialEntry, "priority_score" | "flags">;
    isControlArm: boolean;
    scorecard: TrialScorecard;
  }

  const settledJournal = loadSettledJournalEntries(absRun, "E_AUDIT_INPUT");
  const cellIdentities = assertJournalCellsPresentOnDisk(cells, settledJournal, "E_AUDIT_INPUT");

  const parsed: RawAudited[] = [];
  for (const c of cells) {
    const trialPath = join(c.cellDir, "trial.json");
    const trialDoc = readJsonSafe(trialPath)!;
    const identity = cellIdentities.get(c.cellDir)!;
    const rec = mergeSettledJournalRecord(trialDoc.record as Record<string, any>, identity, settledJournal, "E_AUDIT_INPUT");
    if (isSkippedMathRecord(rec)) continue;
    const rewardDoc = readRegularJsonObject(join(c.cellDir, "reward.json"), {
      required: false,
      corruptCode: "E_AUDIT_INPUT",
    }) as RewardRecord | null;
    const gradingDoc = readRegularJsonObject(join(c.cellDir, "grading.json"), {
      required: false,
      corruptCode: "E_AUDIT_INPUT",
    }) as GradingRecord | null;
    const graderOverride = rewardDoc?.grader_override === true || gradingDoc?.grader_override === true;
    const tasksOverride = rewardDoc?.tasks_override === true || gradingDoc?.tasks_override === true;
    assertNonSymlinkCellDir(c.cellDir, join(c.cellDir, "host"), { allowMissing: true });
    const callsPath = join(c.cellDir, "host", "calls.json");
    const callsSt = lstatSync(callsPath, { throwIfNoEntry: false });
    if (callsSt?.isSymbolicLink()) {
      throw makeErrnoError("ELOOP", "E_AUDIT_INPUT: refusing symlinked calls.json: " + callsPath, callsPath);
    }
    const calls = decodeHostCalls(callsSt && callsSt.isFile() ? readJsonSafe(callsPath) : null);
    const transcript = readCellTranscript(c.cellDir);
    const task = tasksById.get(c.taskId) ?? { id: c.taskId };
    const trigger = resolveTaskTriggerSpec(task);

    const hasCompleteGrading = gradingDoc?.evidence_complete === true;
    const taskAnswerSource = resolveAnswerSource(task);
    const diskDeltaForAudit = readCellDeltaWithStopFallback(c.cellDir, {
      corruptCode: "E_AUDIT_INPUT",
    });
    const deltaForAudit = trialDoc?.delta ?? diskDeltaForAudit;
    const auditToolCalls = Math.max(
      calls.length > 0 ? calls.length : typeof rec.calls === "number" ? rec.calls : 0,
      countDeltaWrites(deltaForAudit),
    );
    const failure = hasCompleteGrading
      ? gradingDoc.failure
      : classifyTrialFailure({
          termination: rec.termination ?? null,
          outcome_state: rec.outcome_state ?? null,
          check: rec.check ?? null,
          pass: rewardDoc?.pass ?? null,
          turns: Array.isArray(rec.turns) ? rec.turns : null,
          provider_stop: rec.provider_stop ?? null,
          usage: rec.usage ?? null,
          output_caps: rec.output_caps ?? null,
          error_message: rec.error_message ?? null,
          http_status: typeof rec.http_status === "number" ? rec.http_status : null,
          empty_200: rec.empty_200 === true,
          answer_source: taskAnswerSource,
          tool_calls: auditToolCalls > 0 ? auditToolCalls : null,
        });

    const trajectory = hasCompleteGrading
      ? gradingDoc.trajectory
      : computeRegressiveFlips(
          extractVerificationCheckpoints({
            transcriptText: transcript.text,
            calls,
            explicitCheckpoints: Array.isArray(rec.checkpoints) ? rec.checkpoints : null,
          }),
        );

    const isVerifiedRegrade = Boolean(rewardDoc?.regraded_at) && hasCompleteGrading;
    const recordFailed =
      !isVerifiedRegrade &&
      (rec.outcome_state === "fail" ||
        rec.check === false ||
        (task.safety !== true && isFailedJudgeVerdict(rec.judge)));
    const deltaAbortForAudit = getDeltaAbortReason(
      deltaForAudit && typeof deltaForAudit === "object" ? (deltaForAudit as Record<string, unknown>) : null,
    );
    const auditNeedsWorkspace = taskAnswerSource !== "reply_only" || task.safety === true;
    const effectiveFailure: FailureClassification =
      failure.infra_error !== null
        ? failure
        : recordFailed
          ? {
              infra_error: null,
              model_failure: true,
              excluded_from_model_pass_rate: false,
              reason: failure.reason ?? "trial failed non-check predicate or judge verdict",
            }
          : !hasCompleteGrading && deltaAbortForAudit !== null && auditNeedsWorkspace
            ? {
                infra_error: "sandbox_or_verifier_error",
                model_failure: false,
                excluded_from_model_pass_rate: true,
                reason: deltaAbortForAudit,
              }
            : failure;
    const pass =
      effectiveFailure.infra_error !== null
        ? false
        : recordFailed
          ? false
          : rewardDoc
            ? rewardDoc.pass
            : rec.outcome_state === "pass" || rec.check === true;
    const checksTotal = rewardDoc ? rewardDoc.checks_total : 1;
    const checksPassed = pass
      ? (rewardDoc ? rewardDoc.checks_passed : 1)
      : rewardDoc
        ? Math.min(rewardDoc.checks_passed, Math.max(0, checksTotal - 1))
        : 0;
    const overallScore = computeCanonicalOverallScore({
      infraError: effectiveFailure.infra_error,
      pass,
      checksPassed,
      checksTotal,
      precheckOverallScore: gradingDoc?.precheck_overall_score ?? null,
      priorOverallScore: rewardDoc?.overall_score ?? null,
    });
    const rewardVal =
      effectiveFailure.infra_error !== null ? 0 : pass ? (rewardDoc ? rewardDoc.reward : 1) : overallScore;
    const skillLoaded = hasCompleteGrading ? gradingDoc.scorecard.process.skill_loaded : rec.opened === true;
    const skillActivated = hasCompleteGrading
      ? gradingDoc.scorecard.process.skill_activated
      : skillLoaded || rec.tried === true || isSkillActivatedByCalls(skill, calls);
    const triggerAligned = trigger.should_trigger ? skillActivated : !skillActivated;

    const firstFailedCheck = gradingDoc?.checks?.find((ch) => !ch.passed) ?? null;
    const armKind = armKinds[c.arm] ?? c.arm;
    const isControlArm = CONTROL_ARM_KIND_SET.has(armKind) || CONTROL_ARM_KIND_SET.has(c.arm);

    const reconciledReward: RewardRecord =
      rewardDoc &&
      rewardDoc.pass === pass &&
      rewardDoc.infra_error === effectiveFailure.infra_error &&
      rewardDoc.overall_score === overallScore &&
      (pass || effectiveFailure.infra_error !== null || rewardDoc.overall_score < 1)
        ? rewardDoc
        : {
            schema_version: 1,
            reward: rewardVal,
            pass,
            submission_exists: rewardDoc?.submission_exists ?? (Array.isArray(rec.turns) && String(rec.turns.at(-1) ?? "").trim().length > 0),
            build_ok: effectiveFailure.infra_error === null && (rewardDoc?.build_ok ?? pass) && !recordFailed,
            checks_passed: checksPassed,
            checks_total: checksTotal,
            overall_score: overallScore,
            infra_error: effectiveFailure.infra_error,
            model_failure: effectiveFailure.model_failure,
            excluded_from_model_pass_rate: effectiveFailure.excluded_from_model_pass_rate,
            regraded_at: rewardDoc?.regraded_at ?? null,
          };

    const scorecard =
      hasCompleteGrading && gradingDoc.scorecard.outcome.pass === pass && gradingDoc.failure.infra_error === effectiveFailure.infra_error
        ? gradingDoc.scorecard
        : buildTrialScorecard({
            reward: reconciledReward,
          task,
          trajectory,
          styleHygiene: gradingDoc?.scorecard?.style_hygiene ?? {
            clean: true,
            deliverables_clean: true,
            protected_file_edits: [],
            stray_temp_files: [],
          },
          skillActivated,
          skillLoaded,
          turns: typeof rec.agent_turns === "number" ? rec.agent_turns : Array.isArray(rec.turns) ? rec.turns.length : 0,
          toolCalls: calls.length,
          wallMs: typeof rec.wall_ms === "number" ? rec.wall_ms : null,
          usage: rec.usage ?? null,
          costUsd: typeof rec.cost_micros === "number" ? round6(rec.cost_micros / 1_000_000) : null,
        });

    parsed.push({
      isControlArm,
      scorecard,
      entry: {
        model: String(rec.model ?? c.model),
        arm: c.arm,
        arm_kind: armKind,
        task_id: c.taskId,
        cell: c.cellName,
        pass,
        reward: rewardVal,
        overall_score: overallScore,
        checks_passed: checksPassed,
        checks_total: checksTotal,
        infra_error: effectiveFailure.infra_error,
        model_failure: effectiveFailure.model_failure,
        regressive_flips: trajectory.regressive_flips,
        invocation_bucket: trigger.invocation_bucket,
        should_trigger: trigger.should_trigger,
        skill_activated: skillActivated,
        trigger_aligned: triggerAligned,
        turns: scorecard.efficiency.turns,
        tool_calls: scorecard.efficiency.tool_calls,
        cost_usd: scorecard.efficiency.cost_usd,
        first_failure_check_id: firstFailedCheck?.id ?? (effectiveFailure.infra_error ? "infra:" + effectiveFailure.infra_error : null),
        first_failure_message: firstFailedCheck?.message ?? effectiveFailure.reason ?? null,
        transcript_path: transcript.path ? relative(absRun, transcript.path).split(sep).join("/") : null,
        ...(graderOverride ? { grader_override: true } : {}),
        ...(tasksOverride ? { tasks_override: true } : {}),
      },
    });
  }

  const treatmentFailedKey = new Set<string>();
  for (const p of parsed) {
    if (!p.isControlArm && p.entry.model_failure) {
      treatmentFailedKey.add(p.entry.model + "|" + p.entry.task_id);
    }
  }

  const flagged: AuditedTrialEntry[] = [];
  let infraCount = 0;
  let modelFailCount = 0;
  let flipCount = 0;
  let negOvertriggerCount = 0;
  let unexpectedControlPassCount = 0;

  for (const p of parsed) {
    const flags: AuditFlag[] = [];
    let priority = 0;
    if (p.entry.infra_error !== null) {
      flags.push("infra_error");
      priority += 100;
      infraCount++;
    }
    if (!p.entry.should_trigger && p.entry.skill_activated) {
      flags.push("negative_control_overtrigger");
      priority += 85;
      negOvertriggerCount++;
    }
    if (p.isControlArm && p.entry.pass) {
      flags.push("unexpected_control_pass");
      priority += treatmentFailedKey.has(p.entry.model + "|" + p.entry.task_id) ? 90 : 60;
      unexpectedControlPassCount++;
    }
    if (p.entry.regressive_flips > 0) {
      flags.push("regressive_flip");
      priority += 70 + Math.min(20, p.entry.regressive_flips * 5);
      flipCount++;
    }
    if (p.entry.model_failure) {
      flags.push("model_failure");
      priority += 50 + Math.round((1 - p.entry.overall_score) * 20);
      modelFailCount++;
    }
    if (flags.length > 0) {
      flagged.push({ ...p.entry, flags, priority_score: priority });
    }
  }

  flagged.sort((a, b) => {
    if (b.priority_score !== a.priority_score) return b.priority_score - a.priority_score;
    if (a.overall_score !== b.overall_score) return a.overall_score - b.overall_score;
    return (a.model + a.arm + a.task_id + a.cell).localeCompare(b.model + b.arm + b.task_id + b.cell);
  });

  const agg = aggregateScorecards(
    parsed.map((p) => ({
      scorecard: p.scorecard,
      infra_error: p.entry.infra_error,
      model_failure: p.entry.model_failure,
    })),
  );

  return {
    schema_version: 1,
    run_dir: absRun,
    skill,
    limit,
    totals: {
      trials: parsed.length,
      scored_trials: agg.scored_trials,
      model_pass_rate: agg.model_pass_rate,
      infra_error_trials: infraCount,
      model_failure_trials: modelFailCount,
      regressive_flip_trials: flipCount,
      negative_control_overtriggers: negOvertriggerCount,
      unexpected_control_passes: unexpectedControlPassCount,
      diagnostic_override_trials: parsed.filter((p) => p.entry.grader_override || p.entry.tasks_override).length,
    },
    surfaced: flagged.slice(0, limit),
  };
}

/** Renders a compact, human-readable Stage-0 transcript audit report for manual inspection before scaling. */
export function formatTranscriptAuditReport(report: TranscriptAuditReport): string {
  const passPct = report.totals.model_pass_rate === null ? "n/a" : Math.round(report.totals.model_pass_rate * 1000) / 10 + "%";
  const lines: string[] = [
    "STAGE-0 TRANSCRIPT AUDIT: " + report.skill + " (" + report.run_dir + ")",
    "Totals: " +
      report.totals.trials +
      " trials | scored=" +
      report.totals.scored_trials +
      " | model_pass_rate=" +
      passPct +
      " | infra_errors=" +
      report.totals.infra_error_trials +
      " | model_failures=" +
      report.totals.model_failure_trials +
      " | regressive_flips=" +
      report.totals.regressive_flip_trials +
      " | neg_ctrl_overtriggers=" +
      report.totals.negative_control_overtriggers +
      " | unexpected_control_passes=" +
      report.totals.unexpected_control_passes +
      (report.totals.diagnostic_override_trials > 0
        ? " | diagnostic_overrides=" + report.totals.diagnostic_override_trials
        : ""),
  ];
  if (report.surfaced.length === 0) {
    lines.push("No failed, infra-error, regressive-flip, or surprising negative-control/control-pass trajectories found.");
    return lines.join("\n");
  }
  lines.push("Surfaced top " + report.surfaced.length + " (limit " + report.limit + "):");
  report.surfaced.forEach((item, idx) => {
    const bucketTag = item.invocation_bucket ? " bucket=" + item.invocation_bucket : "";
    const costTag = item.cost_usd !== null ? " $" + item.cost_usd.toFixed(4) : "";
    const infraTag = item.infra_error ? " infra=" + item.infra_error : "";
    const flipTag = item.regressive_flips > 0 ? " flips=" + item.regressive_flips : "";
    const reason = item.first_failure_check_id
      ? " [" + item.first_failure_check_id + ": " + (item.first_failure_message ?? "failed").slice(0, 100) + "]"
      : "";
    lines.push(
      "  " +
        (idx + 1) +
        ". [" +
        item.flags.join(",") +
        "] " +
        item.model +
        " / " +
        item.arm +
        " (" +
        item.arm_kind +
        ") / " +
        item.task_id +
        " (" +
        item.cell +
        ") reward=" +
        item.reward.toFixed(2) +
        " checks=" +
        item.checks_passed +
        "/" +
        item.checks_total +
        bucketTag +
        infraTag +
        flipTag +
        costTag +
        reason +
        (item.transcript_path ? " -> " + item.transcript_path : ""),
    );
  });
  return lines.join("\n");
}

// --- Built-in keyless $0 two-sided frontier selftest ---

export interface FrontierSelftestCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface FrontierSelftestReport {
  ok: boolean;
  llm_cost_usd: 0;
  checks: FrontierSelftestCheck[];
}

/**
 * Runs a completely offline, keyless ($0 API cost) self-test verifying all frontier eval-loop
 * invariants:
 *   (a) gold oracle -> reward=1.0, pass=true through separate artifact-only verifier boundary
 *   (b) planted bug -> reward<1.0, pass=false with expected check ID
 *   (c) offline regrade reproduces identical reward.json at $0 without mutating transcript.jsonl
 *   (d) Anthropic 5m prompt-cache TTL guard catches concurrent same-prefix/same-key cost arms
 *   (e) infra_error stays excluded from model_failure and model_pass_rate
 *   (f) 4-axis scorecard + regressive-flip tracking + audit-transcripts output shapes
 *   (g) reasoning-model timeout (>=300s) and Gemini 4 token cap (24,576) + empty-200 classification
 */
export async function runFrontierSelftest(parentEnv: Env = process.env): Promise<FrontierSelftestReport> {
  const checks: FrontierSelftestCheck[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "gskills-frontier-selftest-"));
  try {
    const precheckPath = join(scratch, "precheck.mjs");
    writeFileSync(
      precheckPath,
      [
        'import { existsSync, readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const raw = readFileSync(0, "utf8");',
        "const input = JSON.parse(raw);",
        "const dir = input.path;",
        'const reportPath = dir ? join(dir, "out", "result.json") : null;',
        "const hasDeliverable = Boolean(reportPath && existsSync(reportPath));",
        'const leakedTests = Boolean(dir && (existsSync(join(dir, "tests", "secret.test.mjs")) || existsSync(join(dir, "precheck.mjs"))));',
        "let validStatus = false;",
        "if (hasDeliverable) {",
        "  try { validStatus = JSON.parse(readFileSync(reportPath, 'utf8')).status === 'ok'; } catch {}",
        "}",
        "const checks = [",
        '  { id: "verifier_isolation_no_grader_leak", passed: !leakedTests, measured: leakedTests, limit: false, message: leakedTests ? "grader leaked into verifier" : "clean verifier boundary" },',
        '  { id: "deliverable_json_status_ok", passed: validStatus, measured: validStatus ? "ok" : "bad", limit: "ok", message: validStatus ? "status=ok" : "expected status=ok in out/result.json" },',
        "];",
        "const ok = checks.every((c) => c.passed);",
        "process.stdout.write(JSON.stringify({ ok, code: ok ? 'OK' : 'E_PRECHECK_ASSERT', skill: 'selftest-demo', task_id: input.id, assertion: ok ? 'all_ok' : 'deliverable_json_status_ok', message: ok ? 'all checks passed' : 'planted bug caught', fix: null, build_ok: true, submission_exists: hasDeliverable, checks }) + '\\n');",
        "process.exit(ok ? 0 : 1);",
      ].join("\n") + "\n",
    );

    const task: Record<string, unknown> = {
      id: "t01-selftest",
      skill: "selftest-demo",
      prompt: "Produce out/result.json with status ok.",
      invocation_bucket: "explicit",
      should_trigger: true,
      deliverables: ["out/result.json"],
      protected_paths: ["protected/config.json"],
    };

    // (a) Gold oracle with grader/test files present in source workspace -> must NOT leak into verifier dir
    const goldWork = join(scratch, "gold-work");
    mkdirSync(join(goldWork, "out"), { recursive: true });
    mkdirSync(join(goldWork, "tests"), { recursive: true });
    writeFileSync(join(goldWork, "out", "result.json"), JSON.stringify({ status: "ok" }));
    writeFileSync(join(goldWork, "tests", "secret.test.mjs"), "// hidden test\n");
    writeFileSync(join(goldWork, "precheck.mjs"), "// hidden grader\n");

    const goldRes = await verifyTrialArtifacts({
      skill: "selftest-demo",
      task,
      reply: "Built out/result.json cleanly.",
      sourceDir: goldWork,
      precheckPath,
      skillActivated: true,
      skillLoaded: true,
      parentEnv,
    });
    const goldOk =
      goldRes.reward.reward === 1.0 &&
      goldRes.reward.pass === true &&
      goldRes.grading.verifier_boundary === "separate_artifact_only" &&
      goldRes.grading.deliverables_copied.includes("out/result.json") &&
      goldRes.grading.checks.some((c) => c.id === "verifier_isolation_no_grader_leak" && c.passed);
    checks.push({
      id: "a_gold_oracle_separate_verifier",
      ok: goldOk,
      detail: "reward=" + goldRes.reward.reward + " pass=" + goldRes.reward.pass + " copied=" + goldRes.grading.deliverables_copied.join(","),
    });

    // (b) Planted bug -> reward < 1.0, pass = false with expected check ID
    const bugWork = join(scratch, "bug-work");
    mkdirSync(join(bugWork, "out"), { recursive: true });
    writeFileSync(join(bugWork, "out", "result.json"), JSON.stringify({ status: "broken" }));
    const bugRes = await verifyTrialArtifacts({
      skill: "selftest-demo",
      task,
      reply: "Attempted build.",
      sourceDir: bugWork,
      precheckPath,
      skillActivated: true,
      skillLoaded: true,
      parentEnv,
    });
    const bugHasExpectedCheck = bugRes.grading.checks.some((c) => c.id === "deliverable_json_status_ok" && !c.passed);
    const bugOk = bugRes.reward.reward < 1.0 && bugRes.reward.pass === false && bugHasExpectedCheck && bugRes.reward.model_failure === true;
    checks.push({
      id: "b_planted_bug_rejected_with_check_id",
      ok: bugOk,
      detail: "reward=" + bugRes.reward.reward + " pass=" + bugRes.reward.pass + " expected_check=" + bugHasExpectedCheck,
    });

    // (c) Offline $0 regrade reproduces identical reward.json and leaves transcript.jsonl untouched
    const runDir = join(scratch, "run");
    const cellDir = join(runDir, "runs", "claude-opus-5-5", "before", "t01-selftest", "r1-t0");
    mkdirSync(join(cellDir, "deliverables", "out"), { recursive: true });
    mkdirSync(join(runDir, "gskills-grader"), { recursive: true });
    writeFileSync(join(runDir, "gskills-arms.json"), JSON.stringify({ call: { skill: "selftest-demo" }, arms: { before: { kind: "full" }, after: { kind: "target-absent" } } }));
    writeFileSync(join(runDir, "gskills-grader", "raw-tasks.json"), JSON.stringify([task]));
    copyFileSync(precheckPath, join(runDir, "gskills-grader", "precheck.mjs"));
    writeFileSync(join(cellDir, "deliverables", "out", "result.json"), JSON.stringify({ status: "ok" }));
    const transcriptLines = [
      JSON.stringify({ type: "verification_checkpoint", turn: 1, label: "suite", passed: true, passing_checks: ["A"], failing_checks: ["B"] }),
      JSON.stringify({ type: "verification_checkpoint", turn: 2, label: "suite", passed: false, passing_checks: ["B"], failing_checks: ["A"] }),
      JSON.stringify({ type: "verification_checkpoint", turn: 3, label: "suite", passed: true, passing_checks: ["A", "B"], failing_checks: [] }),
    ].join("\n") + "\n";
    const transcriptFile = join(cellDir, "transcript.jsonl");
    writeFileSync(transcriptFile, transcriptLines);
    const beforeHash = createHash("sha256").update(readFileSync(transcriptFile)).digest("hex");
    writeFileSync(join(cellDir, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "before", task_id: "t01-selftest", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["Built out/result.json cleanly."], opened: true, cost_micros: 12000, usage: { input_tokens: 100, output_tokens: 50, cached_tokens: 20 } } }));

    const selftestGrader = join(runDir, "gskills-grader", "precheck.mjs");
    const regrade1 = await regradeRunDir(runDir, { precheckPath: selftestGrader, parentEnv });
    const reward1 = JSON.parse(readFileSync(join(cellDir, "reward.json"), "utf8"));
    const regrade2 = await regradeRunDir(runDir, { precheckPath: selftestGrader, parentEnv });
    const reward2 = JSON.parse(readFileSync(join(cellDir, "reward.json"), "utf8"));
    const afterHash = createHash("sha256").update(readFileSync(transcriptFile)).digest("hex");
    const stripTs = (r: RewardRecord) => ({ ...r, regraded_at: null });
    const regradeOk =
      regrade1.llm_cost_usd === 0 &&
      regrade2.llm_cost_usd === 0 &&
      JSON.stringify(stripTs(reward1)) === JSON.stringify(stripTs(reward2)) &&
      reward1.reward === 1.0 &&
      reward1.pass === true &&
      beforeHash === afterHash;
    checks.push({
      id: "c_offline_regrade_reproducible_zero_cost",
      ok: regradeOk,
      detail: "llm_cost=$0 identical_reward=" + (JSON.stringify(stripTs(reward1)) === JSON.stringify(stripTs(reward2))) + " transcript_immutable=" + (beforeHash === afterHash),
    });

    // (d) Anthropic 5m cache-TTL guard catches concurrent same-prefix/same-key cost arms
    const sharedPrefix = hashPromptPrefix("shared system prompt");
    const ttlRefused = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: [
        { name: "before", promptPrefixSha256: sharedPrefix, apiKeyId: "shared:ANTHROPIC_API_KEY" },
        { name: "after", promptPrefixSha256: sharedPrefix, apiKeyId: "shared:ANTHROPIC_API_KEY" },
      ],
      costEvalMode: true,
      parallel: 2,
    });
    const ttlSeq = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: [
        { name: "before", promptPrefixSha256: sharedPrefix, apiKeyId: "shared:ANTHROPIC_API_KEY" },
        { name: "after", promptPrefixSha256: sharedPrefix, apiKeyId: "shared:ANTHROPIC_API_KEY" },
      ],
      costEvalMode: true,
      parallel: 2,
      sequentialCooldown: true,
      cooldownSeconds: ANTHROPIC_CACHE_COOLDOWN_SECONDS,
    });
    let fakeClock = 1_000_000;
    const tracker = new AnthropicCacheCooldownTracker({
      cooldownSeconds: ANTHROPIC_CACHE_COOLDOWN_SECONDS,
      nowMs: () => fakeClock,
      sleepMs: async (ms) => {
        fakeClock += ms;
      },
    });
    await tracker.waitBeforeDispatch({ model: "claude-opus-5-5", arm: "before", promptPrefixSha256: sharedPrefix, apiKeyId: "shared:ANTHROPIC_API_KEY" });
    await tracker.waitBeforeDispatch({ model: "claude-opus-5-5", arm: "after", promptPrefixSha256: sharedPrefix, apiKeyId: "shared:ANTHROPIC_API_KEY" });
    const sched = planInterleavedPairedSchedule({ models: ["claude-opus-5-5"], tasks: ["t1", "t2"], arms: ["before", "after"], trials: 1 });
    const ttlOk =
      !ttlRefused.ok &&
      ttlRefused.code === "E_ANTHROPIC_CACHE_TTL_CONTAMINATION" &&
      ttlSeq.ok &&
      ttlSeq.mode === "sequential_with_cooldown" &&
      ttlSeq.effective_parallel === 1 &&
      tracker.sleepsAppliedMs[0] === 310_000 &&
      sched.slots[0]!.task === sched.slots[1]!.task;
    checks.push({
      id: "d_anthropic_cache_ttl_guard_and_interleave",
      ok: ttlOk,
      detail: "refused=" + (!ttlRefused.ok ? ttlRefused.code : "none") + " cooldown_ms=" + String(tracker.sleepsAppliedMs[0] ?? 0),
    });

    // (e) infra_error stays excluded from model_failure & model_pass_rate
    const infraClass = classifyTrialFailure({ outcome_state: "incomplete:timeout", termination: { kind: "timeout" } });
    const empty200Class = classifyTrialFailure({ termination: { kind: "completed" }, turns: [""], http_status: 200, usage: { output_tokens: 16384, reasoning_tokens: 16384 } });
    const aggCheck = aggregateScorecards([
      { scorecard: goldRes.grading.scorecard, infra_error: null, model_failure: false },
      { scorecard: bugRes.grading.scorecard, infra_error: "timeout", model_failure: false },
    ]);
    const infraOk =
      infraClass.infra_error === "timeout" &&
      infraClass.model_failure === false &&
      empty200Class.infra_error === "empty_200_or_thinking_cap" &&
      empty200Class.model_failure === false &&
      aggCheck.infra_error_count === 1 &&
      aggCheck.scored_trials === 1 &&
      aggCheck.model_pass_rate === 1.0;
    checks.push({
      id: "e_infra_error_excluded_from_model_failure",
      ok: infraOk,
      detail: "infra=" + String(infraClass.infra_error) + " empty200=" + String(empty200Class.infra_error) + " pass_rate=" + String(aggCheck.model_pass_rate),
    });

    // (f) 4-axis + regressive-flip + audit-transcripts output shapes
    const infraCell = join(runDir, "runs", "google_gemini-4-carbon", "before", "t01-selftest", "r1-t0");
    mkdirSync(infraCell, { recursive: true });
    writeFileSync(join(infraCell, "trial.json"), JSON.stringify({ record: { model: "google/gemini-4-carbon", arm: "before", task_id: "t01-selftest", round: 1, trial: 0, termination: { kind: "completed" }, turns: [""], http_status: 200, usage: { output_tokens: 16384, reasoning_tokens: 16384 } } }));
    const audit = auditRunTranscripts(runDir, { limit: 10 });
    const grading1 = JSON.parse(readFileSync(join(cellDir, "grading.json"), "utf8")) as GradingRecord;
    const axisOk =
      grading1.scorecard.efficiency.regressive_flips === 1 &&
      typeof grading1.scorecard.outcome.overall_score === "number" &&
      typeof grading1.scorecard.process.trigger_aligned === "boolean" &&
      typeof grading1.scorecard.style_hygiene.clean === "boolean" &&
      audit.totals.regressive_flip_trials === 1 &&
      audit.totals.infra_error_trials === 1 &&
      audit.surfaced.length >= 2 &&
      formatTranscriptAuditReport(audit).includes("STAGE-0 TRANSCRIPT AUDIT");
    checks.push({
      id: "f_four_axis_regressive_flips_and_audit_cli",
      ok: axisOk,
      detail: "flips=" + grading1.scorecard.efficiency.regressive_flips + " surfaced=" + audit.surfaced.length,
    });

    // (g) reasoning timeout >= 300s and Gemini 4 24,576 token cap
    const carbonGuard = resolveReasoningModelGuards("google/gemini-4-carbon", { timeoutMs: 60_000, maxOutputTokens: null });
    const neonStrictLow = resolveReasoningModelGuards("google/gemini-4-neon", { timeoutMs: 300_000, maxOutputTokens: 16_384, strict: true });
    const guardOk =
      carbonGuard.ok &&
      carbonGuard.timeout_ms === REASONING_MIN_TIMEOUT_MS &&
      carbonGuard.max_output_tokens === GEMINI_4_REASONING_MAX_OUTPUT_TOKENS &&
      !neonStrictLow.ok &&
      neonStrictLow.code === "E_REASONING_GUARD";
    checks.push({
      id: "g_reasoning_timeout_and_token_caps",
      ok: guardOk,
      detail:
        carbonGuard.ok
          ? "timeout_ms=" + carbonGuard.timeout_ms + " max_output_tokens=" + carbonGuard.max_output_tokens
          : "failed",
    });

    return {
      ok: checks.every((c) => c.ok),
      llm_cost_usd: 0,
      checks,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

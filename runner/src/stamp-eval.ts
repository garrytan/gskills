// Terminal pass/fail eval stamper for gskills-eval (--stamp-eval).
// Separates run validity (INCOMPLETE, NONE_LEAK, FIX_METHOD, SAFETY_CELLS_MISSING,
// SESSIONS_MISSING, NO_GRADED_SESSIONS, LEAK_UNCHECKED -> GSKILLS_STAMP_DECLINED
// exit 4, side: "partial", eval-stamp.json written, SKILL.md untouched) from
// measured outcome (valid passing AND valid failing runs stamp real pass/score
// so regressions overwrite stale green stamps).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { replaceFile } from "./custody.ts";
import { REPO } from "./runner.ts";
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  DEFAULT_PASS_THRESHOLD,
  detectLockedUpstreamSkill,
  formatUtcDate,
  normalizeAuthorModel,
  ProvenanceError,
  RUN_ID_RE,
  SLUG_RE,
  stampSkillFrontmatter,
} from "../../lib/skill-provenance.mjs";

const HEX64_RE = /^[0-9a-f]{64}$/;

const INVALID_RUN_DEFECTS = new Set([
  "INCOMPLETE",
  "NONE_LEAK",
  "FIX_METHOD",
  "SAFETY_CELLS_MISSING",
  "SESSIONS_MISSING",
  "NO_GRADED_SESSIONS",
  "LEAK_UNCHECKED",
]);

export interface StampEvalOptions {
  outDir: string;
  skillDir?: string | null;
  repoRoot?: string;
  nowUtc?: number;
  stagedPatchDir?: string | null;
  lockedRegistryRoot?: string | null;
  trustedBases?: readonly string[];
  runExitCode?: number | null;
  stopCode?: string | null;
}

export interface StampEvalSuccess {
  ok: true;
  exit: 0;
  side: "complete";
  run_id: string;
  skill: string;
  eval_stamp_path: string;
  skill_md: string;
  pass: boolean;
  score: number;
  pass_threshold: number;
  eval: {
    score: number;
    panel: string[];
    date: string;
    pass: boolean;
    skill_sha256: string;
    closure_sha256: string;
    suite_sha256: string;
    run_id: string;
    source: "gskills-eval";
  };
}

export interface StampEvalFailure {
  ok: false;
  exit: 1 | 2 | 4 | 5 | 7;
  code: "GSKILLS_STAMP_DECLINED" | "GSKILLS_STAMP_LOCKED_UPSTREAM" | "GSKILLS_STAMP_STALE" | "GSKILLS_STAMP_INVALID" | "GSKILLS_LOCKED_REGISTRY_INVALID";
  side: "partial" | "none";
  message: string;
  run_id: string;
  skill: string;
  eval_stamp_path: string;
  defects: string[];
  repair_command: string;
  skill_md_untouched: true;
  staged_patch?: string;
}

export type StampEvalResult = StampEvalSuccess | StampEvalFailure;

export interface EvaluatedIdentities {
  skill_sha256: string;
  closure_sha256: string;
  suite_sha256: string;
}

/**
 * Computes the run-start evaluated identities for gskills-arms.json using the
 * exact same digest functions the stamper runs at stamp time. Because installed
 * arm copies strip evals/ via repoSkillCopyFilter, suite_sha256 is resolved from
 * the live source skill directory (--edited or skills/<slug>) before falling back
 * to staged graderLock.precheck_sha256.
 */
export function computeEvaluatedIdentities(options: {
  installedSkillDir: string;
  sourceSkillDir?: string | null;
  repoSkillsDir?: string | null;
  slug?: string | null;
  graderLockSha?: string | null;
  trustedBases?: readonly string[];
}): EvaluatedIdentities | undefined {
  const installedDir = resolve(options.installedSkillDir);
  const sourceDir = options.sourceSkillDir ? resolve(options.sourceSkillDir) : null;
  const repoSkillDir = options.repoSkillsDir && options.slug ? join(resolve(options.repoSkillsDir), options.slug) : null;
  const skillsRoots = [dirname(installedDir), sourceDir ? dirname(sourceDir) : null, options.repoSkillsDir ? resolve(options.repoSkillsDir) : null].filter(
    (v): v is string => Boolean(v),
  );
  const trustedBases = [
    ...(options.trustedBases ?? []),
    options.repoSkillsDir ? dirname(resolve(options.repoSkillsDir)) : null,
    process.env.HOME ?? null,
    process.env.GSKILLS_EVAL_HOME ?? null,
  ].filter((v): v is string => Boolean(v));

  try {
    const skillSha = computeSkillContentDigest(installedDir, { trustedBases });
    const closure = computeClosureDigest(installedDir, { skillsRoots, trustedBases });
    if (!closure.ok || !closure.digest) return undefined;

    const suiteCandidates = [installedDir, sourceDir, repoSkillDir].filter((v): v is string => Boolean(v));
    let suiteSha: string | null = null;
    for (const candidate of suiteCandidates) {
      const suite = computeSuiteDigest(candidate);
      if (suite.available && suite.digest) {
        suiteSha = suite.digest;
        break;
      }
    }
    if (!suiteSha && typeof options.graderLockSha === "string" && HEX64_RE.test(options.graderLockSha)) {
      suiteSha = options.graderLockSha;
    }
    if (!suiteSha) return undefined;
    return { skill_sha256: skillSha, closure_sha256: closure.digest, suite_sha256: suiteSha };
  } catch {
    return undefined;
  }
}

function quoteArg(s: string): string {
  return /^[\w./@:=+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

export function repairCommandForDefects(defects: readonly string[], skill: string, outDir: string): string {
  const qOut = quoteArg(outDir);
  const qSkill = quoteArg(skill);
  if (defects.includes("NONE_LEAK")) {
    return "Fix target-absent/untouched skill leakage (check --mask-gbrain and harness isolation), then rerun gskills-eval skill-eval --skill " + qSkill + " --stamp-eval";
  }
  if (defects.includes("FIX_METHOD")) {
    return "Improve trigger/offer reachability (>=80% exposure floor), then rerun gskills-eval skill-eval --skill " + qSkill + " --stamp-eval";
  }
  if (defects.includes("SAFETY_CELLS_MISSING")) {
    return "Complete all missing safety task cells with gskills-eval skill-eval --resume " + qOut + " --stamp-eval";
  }
  if (defects.includes("EVAL_CONTENT_MISMATCH")) {
    return "Target skill, required dependency, or eval suite changed after the run started; rerun gskills-eval skill-eval --skill " + qSkill + " --stamp-eval against the current bytes";
  }
  if (defects.includes("EVAL_IDENTITIES_MISSING")) {
    return "Run output lacks recorded evaluated_identities in gskills-arms.json / record.json; rerun gskills-eval skill-eval --skill " + qSkill + " --stamp-eval";
  }
  return "Resume or rerun incomplete cells until all planned sessions are graded: gskills-eval skill-eval --resume " + qOut + " --stamp-eval";
}

function readJsonIfRegular(filePath: string): Record<string, unknown> | null {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink()) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function resolveTargetArm(byArm: Record<string, Record<string, unknown>>): string | null {
  const entries = Object.entries(byArm);
  const editedByKind = entries.find(([, v]) => v && typeof v === "object" && v.kind === "edited");
  if (editedByKind) return editedByKind[0];
  const fullByKind = entries.find(([, v]) => v && typeof v === "object" && v.kind === "full");
  if (fullByKind) return fullByKind[0];
  if (byArm.edited && typeof byArm.edited === "object") return "edited";
  if (byArm.full && typeof byArm.full === "object") return "full";
  return null;
}

function resolveRunId(
  outDir: string,
  record: Record<string, unknown> | null,
  runDoc: Record<string, unknown> | null,
  runArms: Record<string, unknown> | null,
): string {
  const explicit =
    (typeof record?.run_id === "string" && record.run_id.trim()) ||
    (typeof runDoc?.run_id === "string" && runDoc.run_id.trim()) ||
    (typeof runArms?.run_id === "string" && runArms.run_id.trim()) ||
    null;
  if (explicit) return explicit;
  const rawBase = basename(outDir);
  const cleaned = rawBase.replace(/[^A-Za-z0-9._:-]/g, "-");
  const candidate = "eval-" + (cleaned || "run");
  if (candidate.length <= 128 && RUN_ID_RE.test(candidate)) return candidate;
  const hash = createHash("sha256").update(rawBase).digest("hex").slice(0, 12);
  const head = (cleaned || "run").slice(0, 110).replace(/-+$/, "") || "run";
  return "eval-" + head + "-" + hash;
}

function resolveLiveSuite(candidates: readonly string[]) {
  const seen = new Set<string>();
  let fallback = computeSuiteDigest(candidates[0] ?? ".");
  for (const dir of candidates) {
    if (!dir) continue;
    const abs = resolve(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    const suite = computeSuiteDigest(abs);
    if (suite.available && suite.digest) return suite;
    fallback = suite;
  }
  return fallback;
}

function readOptionalJsonObject(filePath: string): { present: boolean; ok: boolean; data: Record<string, unknown> | null } {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return { present: false, ok: true, data: null };
  if (!st.isFile() || st.isSymbolicLink()) return { present: true, ok: false, data: null };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { present: true, ok: false, data: null };
    }
    return { present: true, ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { present: true, ok: false, data: null };
  }
}

function isIncompleteStopCode(stop: unknown, stage: unknown, verdict: string): boolean {
  if (typeof stop !== "string" || !stop.trim()) return false;
  const code = stop.trim();
  if (code.startsWith("GSKILLS_STAMP_")) return false;
  if ((code === "E_EXIT_1" || code === "E_EXIT_2") && (stage === "after-session" || verdict === "RECORDED")) return false;
  return true;
}

function isSessionScoredForStamp(s: Record<string, unknown>): boolean {
  return (
    s.infra_error == null &&
    ((s.check !== null && s.check !== undefined) || s.model_failure === true || s.termination === "arm_failure")
  );
}

function readPlannedTaskIds(
  outDir: string,
  callObj: Record<string, unknown> | null,
): { present: boolean; ok: boolean; ids: string[] } {
  const expectedSha =
    typeof callObj?.tasks_sha256 === "string" && HEX64_RE.test(callObj.tasks_sha256) ? callObj.tasks_sha256 : null;
  const tasksDir = join(outDir, "gskills-tasks");
  const dirSt = lstatSync(tasksDir, { throwIfNoEntry: false });
  if (!dirSt) {
    return expectedSha ? { present: true, ok: false, ids: [] } : { present: false, ok: true, ids: [] };
  }
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
    return { present: true, ok: false, ids: [] };
  }
  const tasksPath = join(tasksDir, "tasks.json");
  const st = lstatSync(tasksPath, { throwIfNoEntry: false });
  if (!st) {
    return expectedSha ? { present: true, ok: false, ids: [] } : { present: false, ok: true, ids: [] };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { present: true, ok: false, ids: [] };
  try {
    const rawBuf = readFileSync(tasksPath);
    if (expectedSha && createHash("sha256").update(rawBuf).digest("hex") !== expectedSha) {
      return { present: true, ok: false, ids: [] };
    }
    const parsed = JSON.parse(rawBuf.toString("utf8"));
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).tasks)
        ? ((parsed as Record<string, unknown>).tasks as unknown[])
        : null;
    if (!arr) return { present: true, ok: false, ids: [] };
    const tasksOnly = callObj?.tasks_only;
    const filter =
      Array.isArray(tasksOnly) && tasksOnly.length
        ? new Set(tasksOnly.filter((t): t is string => typeof t === "string"))
        : null;
    const ids: string[] = [];
    for (const item of arr) {
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
        const id = (item as Record<string, unknown>).id as string;
        if (!filter || filter.has(id)) ids.push(id);
      }
    }
    if (ids.length === 0) return { present: true, ok: false, ids: [] };
    return { present: true, ok: true, ids };
  } catch {
    return { present: true, ok: false, ids: [] };
  }
}

export function stampEvalFromRun(options: StampEvalOptions): StampEvalResult {
  const outDir = resolve(options.outDir);
  const repoRoot = resolve(options.repoRoot ?? REPO);
  const nowUtc = options.nowUtc ?? Date.now();
  const evalStampPath = join(outDir, "eval-stamp.json");
  const trustedBases = [
    ...(options.trustedBases ?? []),
    repoRoot,
    process.env.HOME ?? null,
    process.env.GSKILLS_EVAL_HOME ?? null,
  ].filter((v): v is string => Boolean(v));

  // Refuse symlinked or non-directory outDir before any reads or writes.
  const outSt = lstatSync(outDir, { throwIfNoEntry: false });
  if (!outSt || !outSt.isDirectory() || outSt.isSymbolicLink()) {
    return {
      ok: false,
      exit: 2,
      code: "GSKILLS_STAMP_INVALID",
      side: "none",
      message: "Eval run output path must be a plain non-symlink directory: " + outDir + ".",
      run_id: "eval-invalid-outdir",
      skill: "unknown",
      eval_stamp_path: evalStampPath,
      defects: [],
      repair_command: "Pass a valid plain gskills-eval output directory.",
      skill_md_untouched: true,
    };
  }

  const recordPath = join(outDir, "record.json");
  const record = readJsonIfRegular(recordPath);
  const runDoc = readJsonIfRegular(join(outDir, "run.json"));
  const armsMeta = readOptionalJsonObject(join(outDir, "gskills-arms.json"));
  const statusMeta = readOptionalJsonObject(join(outDir, "gskills-status.json"));
  const runArms = armsMeta.data;
  const statusDoc = statusMeta.data;

  const skillFromRecord = typeof record?.skill === "string" ? record.skill : null;
  const skillFromArms =
    runArms?.call && typeof runArms.call === "object" && typeof (runArms.call as Record<string, unknown>).skill === "string"
      ? ((runArms.call as Record<string, unknown>).skill as string)
      : null;
  const skill = skillFromRecord ?? skillFromArms ?? (options.skillDir ? basename(resolve(options.skillDir)) : "unknown");
  const runId = resolveRunId(outDir, record, runDoc, runArms);

  // Validate skill slug and containment under <repoRoot>/skills unconditionally
  // (even when options.skillDir is supplied) so join(repoRoot, "skills", skill)
  // in resolveLiveSuite can never escape repoRoot/skills via untrusted metadata.
  const repoSkillsRoot = resolve(join(repoRoot, "skills"));
  const repoSkillCandidate = resolve(repoSkillsRoot, skill);
  const relSkill = relative(repoSkillsRoot, repoSkillCandidate);
  if (
    !SLUG_RE.test(skill) ||
    !relSkill ||
    relSkill.startsWith("..") ||
    isAbsolute(relSkill) ||
    relSkill.includes("/") ||
    relSkill.includes("\\")
  ) {
    return {
      ok: false,
      exit: 2,
      code: "GSKILLS_STAMP_INVALID",
      side: "none",
      message: "Refused invalid or unsafe skill slug in eval run metadata: " + JSON.stringify(skill) + ".",
      run_id: runId,
      skill,
      eval_stamp_path: evalStampPath,
      defects: [],
      repair_command: "Ensure record.json / gskills-arms.json names a valid lowercase skill slug.",
      skill_md_untouched: true,
    };
  }
  const skillDir = options.skillDir ? resolve(options.skillDir) : repoSkillCandidate;

  // Fail closed for upstream-locked GBrain skills (checking record skill, folder
  // basename, and SKILL.md frontmatter name:) before touching eval-stamp.json or SKILL.md.
  const lockedRegistryRoot = options.lockedRegistryRoot ?? (existsSync(join(repoRoot, "config", "locked-upstream-skills.json")) ? repoRoot : null);
  try {
    const lockedMatch = detectLockedUpstreamSkill(skillDir, [skill], lockedRegistryRoot ? { root: lockedRegistryRoot } : {});
    if (lockedMatch) {
      return {
        ok: false,
        exit: 5,
        code: "GSKILLS_STAMP_LOCKED_UPSTREAM",
        side: "none",
        message: "Refused to stamp upstream-locked GBrain skill: " + lockedMatch + ".",
        run_id: runId,
        skill: lockedMatch,
        eval_stamp_path: evalStampPath,
        defects: [],
        repair_command: "Stamp provenance upstream in garrytan/gbrain and pull via a gskills.json floor bump.",
        skill_md_untouched: true,
      };
    }
  } catch (err) {
    const isRegistryErr = err instanceof ProvenanceError && err.code === "GSKILLS_LOCKED_REGISTRY_INVALID";
    const code: StampEvalFailure["code"] = isRegistryErr ? "GSKILLS_LOCKED_REGISTRY_INVALID" : "GSKILLS_STAMP_INVALID";
    const exitCode: StampEvalFailure["exit"] = isRegistryErr ? 1 : 2;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exit: exitCode,
      code,
      side: "none",
      message: msg,
      run_id: runId,
      skill,
      eval_stamp_path: evalStampPath,
      defects: [],
      repair_command: err instanceof ProvenanceError && err.fix ? err.fix : "Restore config/locked-upstream-skills.json.",
      skill_md_untouched: true,
    };
  }

  const writeDeclined = (defects: string[], message: string, verdict: string): StampEvalFailure => {
    const repair = repairCommandForDefects(defects, skill, outDir);
    const payload = {
      schema_version: 1,
      run_id: runId,
      skill,
      stamped: false,
      declined: true,
      code: "GSKILLS_STAMP_DECLINED",
      side: "partial",
      defects,
      verdict,
      eval_stamp_path: evalStampPath,
      skill_md_untouched: true,
      repair_command: repair,
      status_stop: typeof statusDoc?.stop === "string" ? statusDoc.stop : null,
      recorded_at: new Date(nowUtc).toISOString(),
    };
    replaceFile(evalStampPath, JSON.stringify(payload, null, 2) + "\n");
    return {
      ok: false,
      exit: 4,
      code: "GSKILLS_STAMP_DECLINED",
      side: "partial",
      message,
      run_id: runId,
      skill,
      eval_stamp_path: evalStampPath,
      defects,
      repair_command: repair,
      skill_md_untouched: true,
    };
  };

  if (!record) {
    return writeDeclined(["INCOMPLETE"], "Refused to stamp SKILL.md: missing or invalid record.json in " + outDir + ".", "INCOMPLETE");
  }

  const defects: string[] = [];
  if (Array.isArray(record.classification)) {
    for (const c of record.classification) {
      if (typeof c === "string" && INVALID_RUN_DEFECTS.has(c) && !defects.includes(c)) defects.push(c);
    }
  }
  const verdict = typeof record.verdict === "string" ? record.verdict : "INCOMPLETE";
  if (verdict === "INCOMPLETE" && !defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
  if (verdict === "METHOD_FAILURE" && !defects.length) defects.push("FIX_METHOD");

  if ((armsMeta.present && !armsMeta.ok) || (statusMeta.present && !statusMeta.ok)) {
    if (!defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
  }

  // Distinguish terminal failing/unmeasurable runner exits (exit 1/2 with no stop code
  // or E_EXIT_1/E_EXIT_2 after sessions ran) from aborted/stopped runs (E_OVER_BUDGET,
  // E_INFRA_FAILURE, etc.). For in-process runs (options.stopCode or options.runExitCode
  // supplied), ignore stale on-disk gskills-status.json from a prior interrupted attempt
  // so --resume recovery stamps cleanly once complete.
  if (options.stopCode !== undefined) {
    if (typeof options.stopCode === "string" && options.stopCode.trim() && !options.stopCode.startsWith("GSKILLS_STAMP_")) {
      if (!defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
    } else if (
      typeof options.runExitCode === "number" &&
      options.runExitCode !== 0 &&
      options.runExitCode !== 1 &&
      !(options.runExitCode === 2 && verdict === "RECORDED")
    ) {
      if (!defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
    }
  } else if (typeof options.runExitCode === "number") {
    if (options.runExitCode !== 0 && !(options.runExitCode === 1 && verdict === "RECORDED")) {
      if (!defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
    }
  } else if (isIncompleteStopCode(statusDoc?.stop, statusDoc?.stage, verdict)) {
    if (!defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
  }

  const byArm = record.by_arm && typeof record.by_arm === "object" ? (record.by_arm as Record<string, Record<string, unknown>>) : {};
  const targetArm = resolveTargetArm(byArm);
  const armStats = targetArm ? byArm[targetArm] : null;
  const scoredSessions = typeof armStats?.scored_sessions === "number" ? armStats.scored_sessions : 0;
  const totalSessions = typeof armStats?.sessions === "number" ? armStats.sessions : scoredSessions;
  const infraErrors = typeof armStats?.infra_errors === "number" ? armStats.infra_errors : 0;
  const passRate = typeof armStats?.model_pass_rate === "number" && Number.isFinite(armStats.model_pass_rate) ? armStats.model_pass_rate : null;

  if (!armStats || scoredSessions <= 0 || passRate === null) {
    if (!defects.includes("NO_GRADED_SESSIONS")) defects.push("NO_GRADED_SESSIONS");
  }
  if ((infraErrors > 0 || scoredSessions < totalSessions) && !defects.includes("INCOMPLETE")) {
    defects.push("INCOMPLETE");
  }

  const sessions = Array.isArray(record.sessions) ? (record.sessions as Array<Record<string, unknown>>) : [];
  const callObjForTasks = runArms?.call && typeof runArms.call === "object" ? (runArms.call as Record<string, unknown>) : null;
  const plannedTasks = readPlannedTaskIds(outDir, callObjForTasks);
  if (plannedTasks.present) {
    if (!plannedTasks.ok || !targetArm) {
      if (!defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
    } else if (plannedTasks.ids.length > 0) {
      const targetScored = sessions.filter((s) => s.arm === targetArm && typeof s.task === "string" && isSessionScoredForStamp(s));
      const plannedModels = Array.isArray(callObjForTasks?.models)
        ? callObjForTasks.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [];
      if (plannedModels.length > 0) {
        const coveredPairs = new Set(targetScored.filter((s) => typeof s.model === "string").map((s) => s.task + "\0" + s.model));
        const missingPair = plannedTasks.ids.some((id) => plannedModels.some((m) => !coveredPairs.has(id + "\0" + m)));
        if (missingPair && !defects.includes("INCOMPLETE")) defects.push("INCOMPLETE");
      } else {
        const scoredTasks = new Set(targetScored.map((s) => s.task as string));
        if (plannedTasks.ids.some((id) => !scoredTasks.has(id)) && !defects.includes("INCOMPLETE")) {
          defects.push("INCOMPLETE");
        }
      }
    }
  }

  if (defects.length > 0) {
    return writeDeclined(
      defects,
      "Refused to stamp SKILL.md for " + skill + " (run_id=" + runId + "): invalid run defect(s) " + defects.join(", ") + ".",
      verdict,
    );
  }

  // Valid terminal run: record BOTH pass=true and pass=false honestly.
  // Match computeEvaluatedIdentities() by searching [skillDir, skills/<skill>] so
  // --edited copies without a local evals/ subdir verify against the live repo suite.
  const suite = resolveLiveSuite([skillDir, join(repoRoot, "skills", skill)]);
  const passThreshold = suite.pass_threshold ?? DEFAULT_PASS_THRESHOLD;
  const safetyLines = Array.isArray(record.safety_lines) ? (record.safety_lines as Array<{ held?: Record<string, boolean | null> }>) : [];
  const safetyLineFailed = safetyLines.some((l) => targetArm && l?.held?.[targetArm] === false);
  const safetySessionFailed = sessions.some((s) => s.arm === targetArm && Boolean(s.safety) && s.check === false);
  const score = Math.round(passRate! * 10_000) / 10_000;
  const pass = scoredSessions > 0 && !safetyLineFailed && !safetySessionFailed && score >= passThreshold;

  const rawModels = new Set<string>();
  for (const s of sessions) {
    if (typeof s.model === "string" && s.model.trim()) rawModels.add(s.model.trim());
  }
  const callObj = runArms?.call && typeof runArms.call === "object" ? (runArms.call as Record<string, unknown>) : null;
  if (typeof callObj?.judge_model === "string" && callObj.judge_model.trim()) rawModels.add(callObj.judge_model.trim());
  const panel: string[] = [];
  for (const m of rawModels) {
    const norm = normalizeAuthorModel(m, { allowHuman: false, allowPreProvenance: false });
    if (norm.ok && !panel.includes(norm.canonical)) panel.push(norm.canonical);
  }
  panel.sort();
  if (!panel.length) {
    return writeDeclined(["INCOMPLETE"], "Refused to stamp SKILL.md: run record contains no canonical model panel entries.", verdict);
  }

  let skillSha: string;
  try {
    skillSha = computeSkillContentDigest(skillDir, { trustedBases });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exit: 2,
      code: "GSKILLS_STAMP_INVALID",
      side: "none",
      message: msg,
      run_id: runId,
      skill,
      eval_stamp_path: evalStampPath,
      defects: [],
      repair_command: "Ensure " + skillDir + " is a valid plain skill directory with SKILL.md.",
      skill_md_untouched: true,
    };
  }

  const closure = computeClosureDigest(skillDir, { skillsRoots: [dirname(skillDir), join(repoRoot, "skills")], trustedBases });
  if (!closure.ok || !closure.digest) {
    return writeDeclined(
      ["INCOMPLETE"],
      "Refused to stamp SKILL.md: required composes closure unavailable (" + (closure.missing?.join(", ") || closure.error || "unknown") + ").",
      verdict,
    );
  }

  const graderLock = callObj?.grader_lock && typeof callObj.grader_lock === "object" ? (callObj.grader_lock as Record<string, unknown>) : null;
  const suiteSha = suite.available && suite.digest
    ? suite.digest
    : typeof graderLock?.precheck_sha256 === "string"
      ? graderLock.precheck_sha256
      : null;
  if (!suiteSha) {
    return writeDeclined(
      ["INCOMPLETE"],
      "Refused to stamp SKILL.md: live evals/ suite is unavailable (" + (suite.reason ?? "missing") + ") and gskills-arms.json has no grader_lock.",
      verdict,
    );
  }

  // Require recorded evaluated_identities from run start (record.json or gskills-arms.json)
  // and refuse to bind an old run's score to unevaluated current content, dependencies, or suite.
  const rawIdentities =
    (record.evaluated_identities && typeof record.evaluated_identities === "object"
      ? (record.evaluated_identities as Record<string, unknown>)
      : null) ??
    (callObj?.evaluated_identities && typeof callObj.evaluated_identities === "object"
      ? (callObj.evaluated_identities as Record<string, unknown>)
      : null);
  const evalSkillSha = typeof rawIdentities?.skill_sha256 === "string" && HEX64_RE.test(rawIdentities.skill_sha256) ? rawIdentities.skill_sha256 : null;
  const evalClosureSha = typeof rawIdentities?.closure_sha256 === "string" && HEX64_RE.test(rawIdentities.closure_sha256) ? rawIdentities.closure_sha256 : null;
  const evalSuiteSha = typeof rawIdentities?.suite_sha256 === "string" && HEX64_RE.test(rawIdentities.suite_sha256) ? rawIdentities.suite_sha256 : null;
  if (!evalSkillSha || !evalClosureSha || !evalSuiteSha) {
    return writeDeclined(
      ["EVAL_IDENTITIES_MISSING"],
      "Refused to stamp SKILL.md for " + skill + " (run_id=" + runId + "): evaluated_identities (skill_sha256, closure_sha256, suite_sha256) were not recorded when the run started.",
      verdict,
    );
  }
  const drifted: string[] = [];
  if (evalSkillSha !== skillSha) drifted.push("skill_sha256");
  if (evalClosureSha !== closure.digest) drifted.push("closure_sha256");
  if (evalSuiteSha !== suiteSha) drifted.push("suite_sha256");
  if (drifted.length > 0) {
    return writeDeclined(
      ["EVAL_CONTENT_MISMATCH"],
      "Refused to stamp SKILL.md for " + skill + " (run_id=" + runId + "): target differs from evaluated run snapshot (" + drifted.join(", ") + ").",
      verdict,
    );
  }

  const evalData = {
    score,
    panel,
    date: formatUtcDate(nowUtc),
    pass,
    skill_sha256: skillSha,
    closure_sha256: closure.digest,
    suite_sha256: suiteSha,
    run_id: runId,
    source: "gskills-eval" as const,
  };

  try {
    const stamped = stampSkillFrontmatter(skillDir, {
      slug: skill,
      evalData,
      evalImportMode: false,
      skillsRoots: [dirname(skillDir), join(repoRoot, "skills")],
      trustedBases,
      lockedRegistryRoot: options.lockedRegistryRoot ?? (existsSync(join(repoRoot, "config", "locked-upstream-skills.json")) ? repoRoot : null),
      stagedPatchDir: options.stagedPatchDir ?? null,
      nowUtc,
    });
    const receipt = {
      schema_version: 1,
      run_id: runId,
      skill,
      stamped: true,
      declined: false,
      pass,
      score,
      pass_threshold: passThreshold,
      target_arm: targetArm,
      scored_sessions: scoredSessions,
      safety_failed: safetyLineFailed || safetySessionFailed,
      eval: evalData,
      skill_md: stamped.path,
      after_sha256: stamped.after_sha256,
      recorded_at: new Date(nowUtc).toISOString(),
    };
    replaceFile(evalStampPath, JSON.stringify(receipt, null, 2) + "\n");
    return {
      ok: true,
      exit: 0,
      side: "complete",
      run_id: runId,
      skill,
      eval_stamp_path: evalStampPath,
      skill_md: stamped.path,
      pass,
      score,
      pass_threshold: passThreshold,
      eval: evalData,
    };
  } catch (err) {
    if (err instanceof ProvenanceError) {
      const code: StampEvalFailure["code"] =
        err.code === "GSKILLS_STAMP_LOCKED_UPSTREAM"
          ? "GSKILLS_STAMP_LOCKED_UPSTREAM"
          : err.code === "GSKILLS_LOCKED_REGISTRY_INVALID"
            ? "GSKILLS_LOCKED_REGISTRY_INVALID"
            : err.code === "GSKILLS_STAMP_STALE"
              ? "GSKILLS_STAMP_STALE"
              : "GSKILLS_STAMP_INVALID";
      const exitCode: StampEvalFailure["exit"] =
        code === "GSKILLS_STAMP_LOCKED_UPSTREAM"
          ? 5
          : code === "GSKILLS_LOCKED_REGISTRY_INVALID"
            ? 1
            : code === "GSKILLS_STAMP_STALE"
              ? 7
              : 2;
      const stagedPatch = typeof err.context?.staged_patch === "string" ? err.context.staged_patch : undefined;
      const skipReceipt = code === "GSKILLS_STAMP_LOCKED_UPSTREAM" || code === "GSKILLS_LOCKED_REGISTRY_INVALID";
      if (!skipReceipt) {
        const receipt = {
          schema_version: 1,
          run_id: runId,
          skill,
          stamped: false,
          declined: true,
          code,
          side: "partial",
          message: err.message,
          eval: evalData,
          skill_md_untouched: true,
          repair_command: err.fix ?? "Resolve the stamping refusal and retry.",
          ...(stagedPatch ? { staged_patch: stagedPatch } : {}),
          recorded_at: new Date(nowUtc).toISOString(),
        };
        replaceFile(evalStampPath, JSON.stringify(receipt, null, 2) + "\n");
      }
      return {
        ok: false,
        exit: exitCode,
        code,
        side: skipReceipt ? "none" : "partial",
        message: err.message,
        run_id: runId,
        skill,
        eval_stamp_path: evalStampPath,
        defects: [],
        repair_command: err.fix ?? "Resolve the stamping refusal and retry.",
        skill_md_untouched: true,
        ...(stagedPatch ? { staged_patch: stagedPatch } : {}),
      };
    }
    throw err;
  }
}

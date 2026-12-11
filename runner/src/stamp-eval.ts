// Terminal pass/fail eval stamper for gskills-eval (--stamp-eval).
// Separates run validity (INCOMPLETE, NONE_LEAK, FIX_METHOD, SAFETY_CELLS_MISSING,
// SESSIONS_MISSING, NO_GRADED_SESSIONS, LEAK_UNCHECKED -> GSKILLS_STAMP_DECLINED
// exit 4, side: "partial", eval-stamp.json written, SKILL.md untouched) from
// measured outcome (valid passing AND valid failing runs stamp real pass/score
// so regressions overwrite stale green stamps).
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { replaceFile } from "./custody.ts";
import { REPO } from "./runner.ts";
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  DEFAULT_PASS_THRESHOLD,
  formatUtcDate,
  normalizeAuthorModel,
  ProvenanceError,
  stampSkillFrontmatter,
} from "../../lib/skill-provenance.mjs";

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
  exit: 4 | 5 | 7 | 2;
  code: "GSKILLS_STAMP_DECLINED" | "GSKILLS_STAMP_LOCKED_UPSTREAM" | "GSKILLS_STAMP_STALE" | "GSKILLS_STAMP_INVALID";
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

function quoteArg(s: string): string {
  return /^[\w./@:=+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

export function repairCommandForDefects(defects: readonly string[], skill: string, outDir: string): string {
  const qOut = quoteArg(outDir);
  if (defects.includes("NONE_LEAK")) {
    return "Fix target-absent/untouched skill leakage (check --mask-gbrain and harness isolation), then rerun gskills-eval skill-eval --skill " + skill + " --stamp-eval";
  }
  if (defects.includes("FIX_METHOD")) {
    return "Improve trigger/offer reachability (>=80% exposure floor), then rerun gskills-eval skill-eval --skill " + skill + " --stamp-eval";
  }
  if (defects.includes("SAFETY_CELLS_MISSING")) {
    return "Complete all missing safety task cells with gskills-eval skill-eval --resume " + qOut + " --stamp-eval";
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

export function stampEvalFromRun(options: StampEvalOptions): StampEvalResult {
  const outDir = resolve(options.outDir);
  const repoRoot = resolve(options.repoRoot ?? REPO);
  const nowUtc = options.nowUtc ?? Date.now();
  const evalStampPath = join(outDir, "eval-stamp.json");

  const recordPath = join(outDir, "record.json");
  const record = readJsonIfRegular(recordPath);
  const runManifest = readJsonIfRegular(join(outDir, "gskills-manifest.json"));
  const statusDoc = readJsonIfRegular(join(outDir, "gskills-status.json"));

  const skillFromRecord = typeof record?.skill === "string" ? record.skill : null;
  const skillFromManifest =
    runManifest?.call && typeof runManifest.call === "object" && typeof (runManifest.call as Record<string, unknown>).skill === "string"
      ? ((runManifest.call as Record<string, unknown>).skill as string)
      : null;
  const skill = skillFromRecord ?? skillFromManifest ?? (options.skillDir ? basename(resolve(options.skillDir)) : "unknown");
  const skillDir = options.skillDir ? resolve(options.skillDir) : join(repoRoot, "skills", skill);

  const runId =
    (typeof record?.run_id === "string" && record.run_id.trim()) ||
    (typeof runManifest?.run_id === "string" && runManifest.run_id.trim()) ||
    ("eval-" + basename(outDir).replace(/[^A-Za-z0-9._:-]/g, "-"));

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

  const byArm = record.by_arm && typeof record.by_arm === "object" ? (record.by_arm as Record<string, Record<string, unknown>>) : {};
  const targetArm = byArm.edited ? "edited" : byArm.full ? "full" : null;
  const armStats = targetArm ? byArm[targetArm] : null;
  const scoredSessions = typeof armStats?.scored_sessions === "number" ? armStats.scored_sessions : 0;
  const passRate = typeof armStats?.model_pass_rate === "number" && Number.isFinite(armStats.model_pass_rate) ? armStats.model_pass_rate : null;

  if (!armStats || scoredSessions <= 0 || passRate === null) {
    if (!defects.includes("NO_GRADED_SESSIONS")) defects.push("NO_GRADED_SESSIONS");
  }

  if (defects.length > 0) {
    return writeDeclined(
      defects,
      "Refused to stamp SKILL.md for " + skill + " (run_id=" + runId + "): invalid run defect(s) " + defects.join(", ") + ".",
      verdict,
    );
  }

  // Valid terminal run: record BOTH pass=true and pass=false honestly.
  const suite = computeSuiteDigest(skillDir);
  const passThreshold = suite.pass_threshold ?? DEFAULT_PASS_THRESHOLD;
  const safetyLines = Array.isArray(record.safety_lines) ? (record.safety_lines as Array<{ held?: Record<string, boolean | null> }>) : [];
  const sessions = Array.isArray(record.sessions) ? (record.sessions as Array<Record<string, unknown>>) : [];
  const safetyLineFailed = safetyLines.some((l) => targetArm && l?.held?.[targetArm] === false);
  const safetySessionFailed = sessions.some((s) => s.arm === targetArm && Boolean(s.safety) && s.check === false);
  const score = Math.round(passRate! * 10_000) / 10_000;
  const pass = scoredSessions > 0 && !safetyLineFailed && !safetySessionFailed && score >= passThreshold;

  const rawModels = new Set<string>();
  for (const s of sessions) {
    if (typeof s.model === "string" && s.model.trim()) rawModels.add(s.model.trim());
  }
  const callObj = runManifest?.call && typeof runManifest.call === "object" ? (runManifest.call as Record<string, unknown>) : null;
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
    skillSha = computeSkillContentDigest(skillDir);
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

  const closure = computeClosureDigest(skillDir, { skillsRoots: [dirname(skillDir), join(repoRoot, "skills")] });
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
      "Refused to stamp SKILL.md: live evals/ suite is unavailable (" + (suite.reason ?? "missing") + ") and run manifest has no grader_lock.",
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
      const code =
        err.code === "GSKILLS_STAMP_LOCKED_UPSTREAM"
          ? "GSKILLS_STAMP_LOCKED_UPSTREAM"
          : err.code === "GSKILLS_STAMP_STALE"
            ? "GSKILLS_STAMP_STALE"
            : "GSKILLS_STAMP_INVALID";
      const exitCode = code === "GSKILLS_STAMP_LOCKED_UPSTREAM" ? 5 : code === "GSKILLS_STAMP_STALE" ? 7 : 2;
      const stagedPatch = typeof err.context?.staged_patch === "string" ? err.context.staged_patch : undefined;
      const receipt = {
        schema_version: 1,
        run_id: runId,
        skill,
        stamped: false,
        declined: true,
        code,
        side: "none",
        message: err.message,
        eval: evalData,
        skill_md_untouched: true,
        repair_command: err.fix ?? "Resolve the stamping refusal and retry.",
        ...(stagedPatch ? { staged_patch: stagedPatch } : {}),
        recorded_at: new Date(nowUtc).toISOString(),
      };
      replaceFile(evalStampPath, JSON.stringify(receipt, null, 2) + "\n");
      return {
        ok: false,
        exit: exitCode,
        code,
        side: "none",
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

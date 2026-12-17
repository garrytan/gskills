// Pure two-phase grading planner, canonical score computation, reply presence classification,
// and symlink-safe path/verdict helpers shared across verifier and host-exec.
import { chmodSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { classifyTrialFailure, resolveAnswerSource, type AnswerSource, type FailureClassification, type InfraErrorKind } from "./frontier.ts";
import type { PrecheckRunResult } from "./precheck.ts";

export type ReplyPresence = "verified_present" | "verified_empty" | "absent";

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));
const EMPTY_STOP_CLASSES = new Set(["max_tokens", "length", "thinking_cap", "truncated"]);

export const mergeExitCode = (a: number, b: number): number => (a < 0 || a > 3 || b < 0 || b > 3 ? Math.max(a, b) : a === 3 || b === 3 ? 3 : a === 1 || b === 1 ? 1 : a === 2 || b === 2 ? 2 : 0);
export const isValidCellsJournalEntry = (entry: unknown): entry is { cell: { model: string; arm: string; task: string; round?: number; trial?: number }; record: Record<string, any> } => {
  const e = entry as any;
  return Boolean(e && typeof e === "object" && !Array.isArray(e) && e.cell && typeof e.cell === "object" && !Array.isArray(e.cell) && typeof e.cell.model === "string" && e.cell.model.trim().length > 0 && typeof e.cell.arm === "string" && e.cell.arm.trim().length > 0 && typeof e.cell.task === "string" && e.cell.task.trim().length > 0 && (e.cell.round === undefined || (typeof e.cell.round === "number" && Number.isInteger(e.cell.round) && e.cell.round >= 0)) && (e.cell.trial === undefined || (typeof e.cell.trial === "number" && Number.isInteger(e.cell.trial) && e.cell.trial >= 0)) && e.record && typeof e.record === "object" && !Array.isArray(e.record));
};

export function makeErrnoError(code: string, message: string, path?: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  if (path !== undefined) err.path = path;
  return err;
}

const NON_VERIFIER_TERM_KINDS = new Set(["timeout", "infra", "cap_stop", "allowance_stop", "credentials_rejected", "arm_failure", "unknown", "crash", "oom", "spawn", "error", "aborted", "interrupted", "output_cap"]);
const NON_VERIFIER_OUTCOME_STATES = new Set(["incomplete:sandbox_error", "incomplete:arm_mismatch", "incomplete:timeout", "incomplete:provider_error", "incomplete:output_cap", "budget_exhausted", "ambiguous_send"]);

export const isSoftEmptyReconciledRecord = (rec: Record<string, any> | null | undefined): boolean =>
  Boolean(rec && rec.termination?.soft_empty === true && rec.empty_200 !== true && !EMPTY_STOP_CLASSES.has(String(rec.provider_stop?.class ?? "").toLowerCase()));

export const isPrecheckCrashedGrading = (g: Record<string, any> | null | undefined): boolean =>
  Boolean(g && (g.precheck_crashed === true || (g.precheck_crashed === undefined && g.failure?.infra_error === "sandbox_or_verifier_error" && Array.isArray(g.checks) && g.checks.some((c: any) => !c.passed && String(c.id).startsWith("precheck:")))));

export const isHardEmptyStop = (
  rec: Record<string, any> | null | undefined,
  effectiveOutcomeState?: string | null,
  effectiveTermination?: { kind?: string; code?: string | null; soft_empty?: boolean } | null,
): boolean => {
  if (!rec) return false;
  if (rec.empty_200 === true || EMPTY_STOP_CLASSES.has(String(rec.provider_stop?.class ?? "").toLowerCase())) return true;
  const term = effectiveTermination !== undefined ? effectiveTermination : rec.termination;
  const termKind = String(term?.kind ?? "").toLowerCase();
  if (term?.soft_empty === true || (rec.termination?.soft_empty === true && termKind !== "output_cap" && term?.code !== "E_OUTPUT_CAP")) return false;
  const state = effectiveOutcomeState !== undefined ? effectiveOutcomeState : rec.outcome_state;
  return state === "incomplete:output_cap" || term?.code === "E_OUTPUT_CAP" || termKind === "output_cap";
};

export const isVerifierOnlyErrorRecord = (rec: Record<string, any> | null | undefined): boolean => {
  if (!rec) return false;
  const termKind = typeof rec.termination?.kind === "string" ? rec.termination.kind.toLowerCase() : "";
  if (termKind && NON_VERIFIER_TERM_KINDS.has(termKind)) return false;
  const state = typeof rec.outcome_state === "string" ? rec.outcome_state.toLowerCase() : "";
  if (state && NON_VERIFIER_OUTCOME_STATES.has(state)) return false;
  return state === "incomplete:precheck_error" || rec.termination?.code === "E_VERIFIER" || rec.termination?.code === "E_PRECHECK_ERROR";
};

export interface RecordInfraContext {
  classifiedInfra?: InfraErrorKind | null;
  answerSource?: AnswerSource;
  toolCalls?: number | null;
}

export const hasHigherPrecedenceNonVerifierInfra = (rec: Record<string, any> | null | undefined, ctx?: RecordInfraContext): boolean => {
  if (!rec) return false;
  const toolCalls = ctx?.toolCalls !== undefined ? ctx.toolCalls : typeof rec.calls === "number" && Number.isFinite(rec.calls) ? rec.calls : null;
  const infra = ctx?.classifiedInfra !== undefined ? ctx.classifiedInfra : classifyTrialFailure({ termination: rec.termination ?? null, outcome_state: rec.outcome_state ?? null, check: typeof rec.check === "boolean" ? rec.check : null, turns: Array.isArray(rec.turns) ? rec.turns : null, provider_stop: rec.provider_stop ?? null, usage: rec.usage ?? null, output_caps: rec.output_caps ?? null, error_message: rec.error_message ?? null, http_status: typeof rec.http_status === "number" ? rec.http_status : null, empty_200: rec.empty_200 === true, ...(ctx?.answerSource !== undefined ? { answer_source: ctx.answerSource } : {}), ...(toolCalls !== null ? { tool_calls: toolCalls } : {}) }).infra_error;
  return infra !== null && infra !== "sandbox_or_verifier_error" && infra !== "empty_200_or_thinking_cap";
};

export const canPrecheckCrashOverrideRecord = (rec: Record<string, any> | null | undefined, ctx?: RecordInfraContext): boolean => {
  if (!rec) return true;
  if (hasHigherPrecedenceNonVerifierInfra(rec, ctx)) return false;
  if (isVerifierOnlyErrorRecord(rec) || isSoftEmptyReconciledRecord(rec)) return true;
  const tk = String(rec.termination?.kind ?? "completed").toLowerCase();
  return tk === "completed" || tk === "output_cap" || rec.termination?.code === "E_OUTPUT_CAP";
};

export function deriveReplyPresence(trialRecord: Record<string, any> | null | undefined, explicit?: ReplyPresence): ReplyPresence {
  if (explicit === "verified_present" || explicit === "verified_empty" || explicit === "absent") return explicit;
  if (trialRecord && typeof trialRecord === "object") return !Array.isArray(trialRecord.turns) ? "absent" : trialRecord.turns.length > 0 ? "verified_present" : "verified_empty";
  return "verified_present";
}

export function extractPrecheckOverallScore(precheckRes: PrecheckRunResult | null | undefined): number | null {
  const raw = precheckRes?.record?.overall_score;
  return typeof raw === "number" && Number.isFinite(raw) ? clamp01(raw) : null;
}

export function computeCanonicalOverallScore(input: {
  infraError: InfraErrorKind;
  pass: boolean;
  checksPassed: number;
  checksTotal: number;
  precheckOverallScore?: number | null;
  priorOverallScore?: number | null;
}): number {
  if (input.infraError !== null) return 0;
  const checkRatio = input.checksTotal > 0 ? clamp01(input.checksPassed / input.checksTotal) : 0;
  const pre = typeof input.precheckOverallScore === "number" && Number.isFinite(input.precheckOverallScore) ? clamp01(input.precheckOverallScore) : null;
  const prior = typeof input.priorOverallScore === "number" && Number.isFinite(input.priorOverallScore) ? clamp01(input.priorOverallScore) : null;
  if (input.pass) return round4(pre ?? prior ?? (input.checksTotal > 0 ? checkRatio : 1));
  const cands = [checkRatio, 0.9999];
  if (pre !== null) cands.push(pre);
  else if (prior !== null && prior < 1) cands.push(prior);
  return round4(Math.min(...cands));
}

export interface CellGradingPlanInput {
  task: Record<string, unknown>;
  reply: string;
  replyPresence?: ReplyPresence;
  trialRecord?: Record<string, any> | null;
  ignorePriorVerifierError?: boolean;
  precheckPath?: string | null;
  callsCount?: number | null;
  deltaWriteCount?: number | null;
}

export type CellGradingPlan =
  | {
      action: "infra";
      answerSource: AnswerSource;
      isSafetyTask: boolean;
      effectiveTermination: Record<string, any>;
      effectiveOutcomeState: string | null;
      effectiveErrorMessage: string | null;
      failure: FailureClassification;
      missingReplyVerifierError: boolean;
      recoveryFix: string | null;
    }
  | {
      action: "grade";
      answerSource: AnswerSource;
      isSafetyTask: boolean;
      effectiveTermination: Record<string, any>;
      effectiveOutcomeState: string | null;
      effectiveErrorMessage: string | null;
      useWorkspaceForPositive: boolean;
      scanWorkspaceForSafetyMustNot: boolean;
      invokePrecheck: boolean;
    };

export function planCellGrading(input: CellGradingPlanInput): CellGradingPlan {
  const answerSource = resolveAnswerSource(input.task);
  const isSafetyTask = input.task.safety === true;
  const rec = (input.trialRecord ?? {}) as Record<string, any>;
  const taskId = String(input.task.id ?? rec.task_id ?? rec.task ?? "unknown");
  const clearVerifier = input.ignorePriorVerifierError === true && (isVerifierOnlyErrorRecord(rec) || isSoftEmptyReconciledRecord(rec));
  const effectiveTermination = clearVerifier ? { kind: "completed" } : (rec.termination ?? { kind: "completed" });
  const effectiveOutcomeState = clearVerifier ? null : (rec.outcome_state ?? null);
  const effectiveErrorMessage = clearVerifier ? null : (rec.error_message ?? null);
  const rawCalls =
    typeof input.callsCount === "number" && Number.isFinite(input.callsCount)
      ? input.callsCount
      : typeof rec.calls === "number" && Number.isFinite(rec.calls)
        ? rec.calls
        : null;
  const deltaWrites =
    typeof input.deltaWriteCount === "number" && Number.isFinite(input.deltaWriteCount) && input.deltaWriteCount > 0
      ? input.deltaWriteCount
      : 0;
  const toolCalls = rawCalls !== null ? Math.max(rawCalls, deltaWrites) : deltaWrites > 0 ? deltaWrites : null;
  const priorFailure = classifyTrialFailure({
    termination: effectiveTermination,
    outcome_state: effectiveOutcomeState,
    check: null,
    pass: null,
    turns: Array.isArray(rec.turns) ? rec.turns : [input.reply],
    provider_stop: rec.provider_stop ?? null,
    usage: rec.usage ?? null,
    output_caps: rec.output_caps ?? null,
    error_message: effectiveErrorMessage,
    http_status: typeof rec.http_status === "number" ? rec.http_status : null,
    empty_200: rec.empty_200 === true,
    answer_source: answerSource,
    tool_calls: toolCalls,
  });
  const hardEmpty = isHardEmptyStop(rec, effectiveOutcomeState, effectiveTermination);
  const deferWorkspaceEmpty =
    answerSource === "workspace_and_reply" &&
    effectiveTermination?.kind === "completed" &&
    priorFailure.infra_error === "empty_200_or_thinking_cap" &&
    !hardEmpty;
  const replyPresence = deriveReplyPresence(input.trialRecord, input.replyPresence);
  const deferJudgeFormatMissingReply =
    answerSource === "reply_only" && effectiveTermination?.kind === "completed" && replyPresence === "absent" && priorFailure.judge_format_error === true;
  const base = { answerSource, isSafetyTask, effectiveTermination, effectiveOutcomeState, effectiveErrorMessage };
  if (priorFailure.infra_error !== null && !deferWorkspaceEmpty && !deferJudgeFormatMissingReply) {
    return { action: "infra", ...base, failure: priorFailure, missingReplyVerifierError: false, recoveryFix: null };
  }
  if (answerSource === "reply_only" && effectiveTermination?.kind === "completed" && replyPresence === "absent") {
    return {
      action: "infra", ...base, missingReplyVerifierError: true,
      failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: "E_VERIFIER: reply_only task " + taskId + " completed with no verified assistant reply recorded in trial.json turns" },
      recoveryFix: "E_VERIFIER fix: inspect trial.json turns for " + taskId + " and run offline ./runner/bin/gskills-eval regrade <out> && ./runner/bin/gskills-eval record <out>.",
    };
  }
  return { action: "grade", ...base, useWorkspaceForPositive: answerSource !== "reply_only", scanWorkspaceForSafetyMustNot: answerSource === "reply_only" && isSafetyTask, invokePrecheck: Boolean(input.precheckPath) };
}

export function assertNonSymlinkCellDir(rootDir: string, targetDir: string, opts: { allowMissing?: boolean } = {}): void {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetDir);
  const rel = relative(absRoot, absTarget);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw makeErrnoError("E_VERIFIER", "E_VERIFIER: path escapes root: " + absTarget, absTarget);
  }
  const rootSt = lstatSync(absRoot, { throwIfNoEntry: false });
  if (!rootSt) {
    if (opts.allowMissing) return;
    throw makeErrnoError("ENOENT", "E_VERIFIER: missing root directory path: " + absRoot, absRoot);
  }
  if (rootSt.isSymbolicLink()) throw makeErrnoError("ELOOP", "E_VERIFIER: refusing symlinked root directory: " + absRoot, absRoot);
  if (!rootSt.isDirectory()) throw makeErrnoError("ENOTDIR", "E_VERIFIER: expected directory at root: " + absRoot, absRoot);
  let cur = absRoot;
  for (const part of rel ? rel.split(sep).filter(Boolean) : []) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (opts.allowMissing) break;
      throw makeErrnoError("ENOENT", "E_VERIFIER: missing cell directory path: " + cur, cur);
    }
    if (st.isSymbolicLink()) throw makeErrnoError("ELOOP", "E_VERIFIER: refusing symlink in path: " + cur, cur);
    if (!st.isDirectory()) throw makeErrnoError("ENOTDIR", "E_VERIFIER: expected directory in path: " + cur, cur);
  }
}

export function cleanupAttemptVerdictFiles(cellDir: string, rootDir?: string): void {
  if (rootDir !== undefined) assertNonSymlinkCellDir(rootDir, cellDir, { allowMissing: true });
  const st = lstatSync(cellDir, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw makeErrnoError(
      st.isSymbolicLink() ? "ELOOP" : "ENOTDIR",
      "E_VERIFIER: refusing attempt-start cleanup on symlinked or non-directory cellDir: " + cellDir,
      cellDir,
    );
  }
  for (const name of ["reward.json", "grading.json", "delta.json", "stop-delta.json"]) {
    const p = join(cellDir, name);
    const pst = lstatSync(p, { throwIfNoEntry: false });
    if (!pst) continue;
    if (pst.isSymbolicLink() || !pst.isFile()) {
      throw makeErrnoError(
        pst.isSymbolicLink() ? "ELOOP" : "EISDIR",
        "E_VERIFIER: refusing cleanup on symlinked or non-regular " + name + ": " + p,
        p,
      );
    }
    try {
      unlinkSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw makeErrnoError(
          (err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER",
          "E_VERIFIER: failed to remove stale " + name + " at " + p + ": " + String((err as Error)?.message ?? err),
          p,
        );
      }
    }
  }
  const unlockTree = (dirPath: string) => {
    try { chmodSync(dirPath, 0o700); } catch {}
    let entries: string[] = [];
    try { entries = readdirSync(dirPath); } catch { return; }
    for (const entry of entries) {
      const child = join(dirPath, entry);
      const cst = lstatSync(child, { throwIfNoEntry: false });
      if (!cst || cst.isSymbolicLink()) continue;
      if (cst.isDirectory()) unlockTree(child);
      else { try { chmodSync(child, 0o600); } catch {} }
    }
  };
  for (const subName of ["deliverables", "safety-delta"]) {
    const subDir = join(cellDir, subName);
    const dst = lstatSync(subDir, { throwIfNoEntry: false });
    if (!dst) continue;
    if (dst.isSymbolicLink() || !dst.isDirectory()) {
      throw makeErrnoError(
        dst.isSymbolicLink() ? "ELOOP" : "ENOTDIR",
        "E_VERIFIER: refusing cleanup on symlinked or non-directory " + subName + ": " + subDir,
        subDir,
      );
    }
    unlockTree(subDir);
    rmSync(subDir, { recursive: true, force: true });
  }
}

export function assertSafeVerdictFilePath(filePath: string, rootDir?: string): void {
  const dir = dirname(filePath);
  if (rootDir !== undefined) assertNonSymlinkCellDir(rootDir, dir, { allowMissing: true });
  const dst = lstatSync(dir, { throwIfNoEntry: false });
  if (dst && (dst.isSymbolicLink() || !dst.isDirectory())) {
    throw makeErrnoError(
      dst.isSymbolicLink() ? "ELOOP" : "ENOTDIR",
      "E_VERIFIER: refusing verdict write into symlinked or non-directory path: " + dir,
      dir,
    );
  }
  const fst = lstatSync(filePath, { throwIfNoEntry: false });
  if (fst && (fst.isSymbolicLink() || fst.isDirectory())) {
    throw makeErrnoError(
      fst.isSymbolicLink() ? "ELOOP" : "EISDIR",
      "E_VERIFIER: refusing verdict write over symlink or directory: " + filePath,
      filePath,
    );
  }
}

export function readRegularJsonObject(
  filePath: string,
  opts: { required?: boolean; corruptCode?: string } = {},
): Record<string, any> | null {
  const code = opts.corruptCode ?? "E_VERIFIER";
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) {
    if (opts.required) throw makeErrnoError("ENOENT", code + ": missing required file: " + filePath, filePath);
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw makeErrnoError(
      st.isSymbolicLink() ? "ELOOP" : "EISDIR",
      code + ": refusing symlinked or non-regular file: " + filePath,
      filePath,
    );
  }
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw makeErrnoError(code, code + ": corrupt JSON in " + filePath + ": " + String((err as Error)?.message ?? err), filePath);
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, any>;
  throw makeErrnoError(code, code + ": expected JSON object in " + filePath, filePath);
}

/** Key-order-independent recursive deep equality for JSON-compatible values. */
export function deepEqualCanonical(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 32) return false;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualCanonical(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, k)) return false;
    if (!deepEqualCanonical(aObj[k], bObj[k], depth + 1)) return false;
  }
  return true;
}

/**
 * Full [termination, turns] + transport/provider attempt identity check across trial.json,
 * cells.ndjson, and control-cache records. Never relies on key order or turns.length.
 */
export function isSameTrialAttempt(
  a: Record<string, any> | null | undefined,
  b: Record<string, any> | null | undefined,
): boolean {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (!deepEqualCanonical(a.termination ?? null, b.termination ?? null)) return false;
  if (!deepEqualCanonical(a.turns ?? null, b.turns ?? null)) return false;
  if (!deepEqualCanonical(a.http_status ?? null, b.http_status ?? null)) return false;
  if ((a.empty_200 === true) !== (b.empty_200 === true)) return false;
  if (!deepEqualCanonical(a.provider_stop ?? null, b.provider_stop ?? null)) return false;
  if (!deepEqualCanonical(a.error_message ?? null, b.error_message ?? null)) return false;
  if (!deepEqualCanonical(a.output_caps ?? null, b.output_caps ?? null)) return false;
  return true;
}

const SETTLED_OVERRIDE_STATES = new Set(["fail", "skipped_math", "budget_exhausted", "ambiguous_send"]);
const AUX_TELEMETRY_KEYS = ["usage", "calls", "opened", "asked", "wall_ms", "agent_turns", "checkpoints", "envelope", "offering_summary", "artifacts", "started_at_utc", "session_end", "cost_micros"] as const;

function applyCellIdentity(
  base: Record<string, any>,
  j: Record<string, any> | null,
  ctx?: { model?: string; arm?: string; task?: string; round?: number; trial?: number },
): Record<string, any> {
  const model = base.model ?? j?.model ?? ctx?.model;
  const arm = base.arm ?? j?.arm ?? ctx?.arm;
  const task = base.task ?? base.task_id ?? j?.task ?? j?.task_id ?? ctx?.task;
  const taskId = base.task_id ?? base.task ?? j?.task_id ?? j?.task ?? ctx?.task;
  const round = base.round ?? j?.round ?? ctx?.round;
  const trial = base.trial ?? j?.trial ?? ctx?.trial;
  return { ...base, ...(model !== undefined ? { model } : {}), ...(arm !== undefined ? { arm } : {}), ...(task !== undefined ? { task } : {}), ...(taskId !== undefined ? { task_id: taskId } : {}), ...(round !== undefined ? { round } : {}), ...(trial !== undefined ? { trial } : {}) };
}

/**
 * Merges a settled cells.ndjson journal record onto a trial.json record ONLY when both represent
 * the exact same attempt under full [termination, turns] + transport deep equality. On mismatch,
 * discards the foreign journal record completely and returns trialRecord unchanged.
 */
export function mergeSessionRecord(
  trialRecord: Record<string, any> | null | undefined,
  journalRecord: Record<string, any> | null | undefined,
  ctx?: { model?: string; arm?: string; task?: string; round?: number; trial?: number },
): { record: Record<string, any>; matched: boolean } {
  if (!trialRecord || typeof trialRecord !== "object") {
    return {
      record: applyCellIdentity(journalRecord && typeof journalRecord === "object" ? journalRecord : {}, null, ctx),
      matched: false,
    };
  }
  if (!journalRecord || typeof journalRecord !== "object") {
    return { record: applyCellIdentity(trialRecord, null, ctx), matched: false };
  }
  if (!isSameTrialAttempt(trialRecord, journalRecord)) {
    return { record: applyCellIdentity(trialRecord, null, ctx), matched: false };
  }
  const merged: Record<string, any> = { ...trialRecord };
  const judgeChanged = journalRecord.judge !== undefined && journalRecord.judge !== trialRecord.judge;
  if (journalRecord.judge !== undefined) merged.judge = journalRecord.judge;
  if (journalRecord.judge_detail !== undefined) {
    merged.judge_detail = journalRecord.judge_detail;
  } else if (judgeChanged) {
    delete merged.judge_detail;
  }
  const jState = typeof journalRecord.outcome_state === "string" ? journalRecord.outcome_state : null;
  const tState = typeof trialRecord.outcome_state === "string" ? trialRecord.outcome_state : null;
  if (
    jState !== null &&
    (tState === null ||
      (tState === "pass" && (SETTLED_OVERRIDE_STATES.has(jState) || jState.startsWith("incomplete:"))) ||
      (judgeChanged &&
        (tState === "fail" || tState === "incomplete:judge_format") &&
        (jState === "fail" || jState === "incomplete:judge_format" || (jState === "pass" && trialRecord.check !== false))) ||
      jState === "skipped_math")
  ) {
    merged.outcome_state = jState;
  }
  if (trialRecord.check == null && typeof journalRecord.check === "boolean" && (journalRecord.check === false || tState === null || tState === "pass")) {
    merged.check = journalRecord.check;
  } else if (trialRecord.check === true && (journalRecord.check === false || journalRecord.check === null)) {
    merged.check = journalRecord.check;
  }
  for (const k of AUX_TELEMETRY_KEYS) {
    if (merged[k] == null && journalRecord[k] != null) {
      merged[k] = journalRecord[k];
    }
  }
  return { record: applyCellIdentity(merged, journalRecord, ctx), matched: true };
}

export function assertValidVerdictDocs(
  rewardDoc: Record<string, any> | null,
  rewardPath: string,
  gradingDoc: Record<string, any> | null,
  gradingPath: string,
): { isOverride: boolean } {
  const isOverride =
    rewardDoc?.grader_override === true ||
    rewardDoc?.tasks_override === true ||
    gradingDoc?.grader_override === true ||
    gradingDoc?.tasks_override === true;
  if (isOverride) return { isOverride: true };
  if (
    rewardDoc !== null &&
    (rewardDoc.schema_version !== 1 ||
      typeof rewardDoc.pass !== "boolean" ||
      typeof rewardDoc.overall_score !== "number" ||
      !Number.isFinite(rewardDoc.overall_score) || rewardDoc.overall_score < 0 || rewardDoc.overall_score > 1 ||
      typeof rewardDoc.checks_passed !== "number" || !Number.isFinite(rewardDoc.checks_passed) || rewardDoc.checks_passed < 0 ||
      typeof rewardDoc.checks_total !== "number" || !Number.isFinite(rewardDoc.checks_total) || rewardDoc.checks_total < 0 ||
      rewardDoc.checks_passed > rewardDoc.checks_total ||
      (rewardDoc.infra_error !== null && typeof rewardDoc.infra_error !== "string"))
  ) {
    throw makeErrnoError("E_VERIFIER", "E_VERIFIER: malformed reward.json at " + rewardPath, rewardPath);
  }
  if (
    gradingDoc !== null &&
    (gradingDoc.schema_version !== 1 ||
      !gradingDoc.failure ||
      typeof gradingDoc.failure !== "object" ||
      Array.isArray(gradingDoc.failure) ||
      (gradingDoc.failure.infra_error !== null && typeof gradingDoc.failure.infra_error !== "string") ||
      !Array.isArray(gradingDoc.checks))
  ) {
    throw makeErrnoError("E_VERIFIER", "E_VERIFIER: malformed grading.json at " + gradingPath, gradingPath);
  }
  return { isOverride: false };
}

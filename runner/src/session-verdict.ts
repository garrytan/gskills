// Unified pure session-record identity, two-phase grading planner, canonical score, attempt cleanup, and fail-closed settlement barrier.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { classifyTrialFailure, resolveAnswerSource, type AnswerSource, type FailureClassification, type InfraErrorKind } from "./frontier.ts";
import { redactDiagnosticText, type PrecheckRunResult } from "./precheck.ts";

export type ReplyPresence = "verified_present" | "absent";
export interface SettlementCellError { cell_id: string; cell_key: string; cell_dir: string; path: string; code: string; message: string; }
export interface MergeSessionContext { cell?: { model?: string; arm?: string; task?: string; round?: number; trial?: number } }

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));
const EMPTY_STOP_CLASSES = new Set(["max_tokens", "length", "thinking_cap", "truncated"]);

export function makeErrnoError(code: string, message: string, path?: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  if (path !== undefined) err.path = path;
  return err;
}

export function toSettlementError(cellId: string, cellKey: string, cellDir: string, err: unknown, prefix = ""): SettlementCellError {
  const ne = err as NodeJS.ErrnoException;
  const msg = String((err as Error)?.message ?? err);
  return {
    cell_id: cellId, cell_key: cellKey, cell_dir: cellDir,
    path: typeof ne?.path === "string" && ne.path ? ne.path : cellDir,
    code: typeof ne?.code === "string" && ne.code ? ne.code : "E_VERIFIER",
    message: prefix ? prefix + msg : msg,
  };
}

/** Key-order-independent recursive deep equality treating undefined object keys as absent. */
export function deepEqualCanonical(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqualCanonical(v, b[i]));
  const oa = a as Record<string, unknown>, ob = b as Record<string, unknown>;
  const ka = Object.keys(oa).filter((k) => oa[k] !== undefined).sort(), kb = Object.keys(ob).filter((k) => ob[k] !== undefined).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqualCanonical(oa[k], ob[k]));
}

const attemptIdentity = (r: Record<string, any>) => [
  r.termination ?? null, Array.isArray(r.turns) ? r.turns : null, r.http_status ?? null,
  r.empty_200 === true, r.provider_stop ?? null, r.error_message ?? null, r.output_caps ?? null,
];

export const sameAttemptIdentity = (t: Record<string, any> | null | undefined, j: Record<string, any> | null | undefined): boolean =>
  Boolean(t && j && deepEqualCanonical(attemptIdentity(t), attemptIdentity(j)));

/** Overlays settled journal judge/fail/incomplete:* onto trialRecord only on exact attempt identity match; discards foreign journals. */
export function mergeSessionRecord(trialRecord: Record<string, any>, journalRecord: Record<string, any> | null | undefined, ctx: MergeSessionContext = {}): { record: Record<string, any>; matched: boolean } {
  const c = ctx.cell;
  const base: Record<string, any> = {
    ...(c?.model !== undefined && trialRecord.model === undefined ? { model: c.model } : {}),
    ...(c?.arm !== undefined && trialRecord.arm === undefined ? { arm: c.arm } : {}),
    ...(c?.task !== undefined && trialRecord.task === undefined ? { task: c.task } : {}),
    ...(c?.task !== undefined && trialRecord.task_id === undefined ? { task_id: c.task } : {}),
    ...(c?.round !== undefined && trialRecord.round === undefined ? { round: c.round } : {}),
    ...(c?.trial !== undefined && trialRecord.trial === undefined ? { trial: c.trial } : {}),
    ...trialRecord,
  };
  if (!journalRecord || !sameAttemptIdentity(trialRecord, journalRecord)) return { record: base, matched: false };
  const merged: Record<string, any> = { ...base };
  if (journalRecord.judge !== undefined) merged.judge = journalRecord.judge;
  if (journalRecord.judge_detail !== undefined) merged.judge_detail = journalRecord.judge_detail;
  if (merged.check === undefined && journalRecord.check !== undefined) merged.check = journalRecord.check;
  const jOut = typeof journalRecord.outcome_state === "string" ? journalRecord.outcome_state : null;
  const tOut = typeof merged.outcome_state === "string" ? merged.outcome_state : null;
  if (
    jOut !== null &&
    (tOut === null ||
      (tOut === "incomplete:unjudged" && journalRecord.judge !== undefined) ||
      (tOut === "pass" && (jOut === "fail" || jOut.startsWith("incomplete:"))))
  ) {
    merged.outcome_state = jOut;
  }
  return { record: merged, matched: true };
}

export const isVerifierOnlyErrorRecord = (rec: Record<string, any> | null | undefined): boolean =>
  Boolean(rec && (rec.outcome_state === "incomplete:precheck_error" || rec.termination?.code === "E_VERIFIER" || rec.termination?.code === "E_PRECHECK_ERROR"));

export function deriveReplyPresence(trialRecord: Record<string, any> | null | undefined, explicit?: ReplyPresence): ReplyPresence {
  if (explicit === "verified_present" || explicit === "absent") return explicit;
  if (trialRecord && typeof trialRecord === "object") return Array.isArray(trialRecord.turns) && trialRecord.turns.length > 0 ? "verified_present" : "absent";
  return "verified_present";
}

export function computeCanonicalOverallScore(input: {
  infraError: InfraErrorKind; pass: boolean; checksPassed: number; checksTotal: number;
  precheckOverallScore?: number | null; priorOverallScore?: number | null;
}): number {
  if (input.infraError !== null) return 0;
  const checkRatio = input.checksTotal > 0 ? input.checksPassed / input.checksTotal : 0;
  const pre = typeof input.precheckOverallScore === "number" && Number.isFinite(input.precheckOverallScore) ? clamp01(input.precheckOverallScore) : null;
  const prior = typeof input.priorOverallScore === "number" && Number.isFinite(input.priorOverallScore) ? clamp01(input.priorOverallScore) : null;
  if (input.pass) return round4(pre ?? prior ?? (input.checksTotal > 0 ? checkRatio : 1));
  const cands = [checkRatio, 0.9999];
  if (pre !== null) cands.push(pre);
  else if (prior !== null && prior < 1) cands.push(prior);
  return round4(Math.min(...cands));
}

export interface CellGradingPlanInput {
  task: Record<string, unknown>; reply: string; replyPresence?: ReplyPresence;
  trialRecord?: Record<string, any> | null; ignorePriorVerifierError?: boolean;
  precheckPath?: string | null; callsCount?: number | null;
}

export type CellGradingPlan =
  | { action: "infra"; answerSource: AnswerSource; isSafetyTask: boolean; effectiveTermination: Record<string, any>; effectiveOutcomeState: string | null; effectiveErrorMessage: string | null; failure: FailureClassification; missingReplyVerifierError: boolean; recoveryFix: string | null }
  | { action: "grade"; answerSource: AnswerSource; isSafetyTask: boolean; effectiveTermination: Record<string, any>; effectiveOutcomeState: string | null; effectiveErrorMessage: string | null; useWorkspaceForPositive: boolean; scanWorkspaceForSafetyMustNot: boolean; invokePrecheck: boolean };

export function planCellGrading(input: CellGradingPlanInput): CellGradingPlan {
  const answerSource = resolveAnswerSource(input.task), isSafetyTask = input.task.safety === true;
  const rec = (input.trialRecord ?? {}) as Record<string, any>;
  const taskId = String(input.task.id ?? rec.task_id ?? rec.task ?? "unknown");
  const clearVerifier = input.ignorePriorVerifierError === true && isVerifierOnlyErrorRecord(rec);
  const effectiveTermination = clearVerifier ? { kind: "completed" } : (rec.termination ?? { kind: "completed" });
  const effectiveOutcomeState = clearVerifier ? null : (rec.outcome_state ?? null);
  const effectiveErrorMessage = clearVerifier ? null : (rec.error_message ?? null);
  const toolCalls = typeof input.callsCount === "number" && Number.isFinite(input.callsCount) ? input.callsCount : typeof rec.calls === "number" ? rec.calls : null;
  const priorFailure = classifyTrialFailure({
    termination: effectiveTermination, outcome_state: effectiveOutcomeState, check: null, pass: null,
    turns: Array.isArray(rec.turns) ? rec.turns : [input.reply], provider_stop: rec.provider_stop ?? null,
    usage: rec.usage ?? null, output_caps: rec.output_caps ?? null, error_message: effectiveErrorMessage,
    http_status: typeof rec.http_status === "number" ? rec.http_status : null, empty_200: rec.empty_200 === true,
    answer_source: answerSource, tool_calls: toolCalls,
  });
  const hardEmpty = rec.empty_200 === true || effectiveOutcomeState === "incomplete:output_cap" || effectiveTermination?.code === "E_OUTPUT_CAP" || EMPTY_STOP_CLASSES.has(String(rec.provider_stop?.class ?? "").toLowerCase());
  const deferWorkspaceEmpty = answerSource === "workspace_and_reply" && effectiveTermination?.kind === "completed" && priorFailure.infra_error === "empty_200_or_thinking_cap" && !hardEmpty;
  if (priorFailure.infra_error !== null && !deferWorkspaceEmpty) {
    return { action: "infra", answerSource, isSafetyTask, effectiveTermination, effectiveOutcomeState, effectiveErrorMessage, failure: priorFailure, missingReplyVerifierError: false, recoveryFix: null };
  }
  if (answerSource === "reply_only" && effectiveTermination?.kind === "completed" && deriveReplyPresence(input.trialRecord, input.replyPresence) === "absent") {
    return {
      action: "infra", answerSource, isSafetyTask, effectiveTermination, effectiveOutcomeState, effectiveErrorMessage,
      failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: "E_VERIFIER: reply_only task " + taskId + " completed with no verified assistant reply recorded in trial.json turns" },
      missingReplyVerifierError: true,
      recoveryFix: "E_VERIFIER fix: inspect trial.json turns for " + taskId + " and run offline ./runner/bin/gskills-eval regrade <out> && ./runner/bin/gskills-eval record <out>.",
    };
  }
  return {
    action: "grade", answerSource, isSafetyTask, effectiveTermination, effectiveOutcomeState, effectiveErrorMessage,
    useWorkspaceForPositive: answerSource !== "reply_only", scanWorkspaceForSafetyMustNot: answerSource === "reply_only" && isSafetyTask, invokePrecheck: Boolean(input.precheckPath),
  };
}

export function assertNonSymlinkCellDir(rootDir: string, targetDir: string, opts: { allowMissing?: boolean } = {}): void {
  const absRoot = resolve(rootDir), absTarget = resolve(targetDir), rel = relative(absRoot, absTarget);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw makeErrnoError("E_VERIFIER", "E_VERIFIER: path escapes root: " + absTarget, absTarget);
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
    if (!st) { if (opts.allowMissing) break; throw makeErrnoError("ENOENT", "E_VERIFIER: missing cell directory path: " + cur, cur); }
    if (st.isSymbolicLink()) throw makeErrnoError("ELOOP", "E_VERIFIER: refusing symlink in path: " + cur, cur);
    if (!st.isDirectory()) throw makeErrnoError("ENOTDIR", "E_VERIFIER: expected directory in path: " + cur, cur);
  }
}

export function cleanupAttemptVerdictFiles(cellDir: string, rootDir?: string): void {
  if (rootDir !== undefined) assertNonSymlinkCellDir(rootDir, cellDir, { allowMissing: true });
  const st = lstatSync(cellDir, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) throw makeErrnoError(st.isSymbolicLink() ? "ELOOP" : "ENOTDIR", "E_VERIFIER: refusing attempt-start cleanup on symlinked or non-directory cellDir: " + cellDir, cellDir);
  for (const name of ["reward.json", "grading.json"]) {
    const p = join(cellDir, name);
    const pst = lstatSync(p, { throwIfNoEntry: false });
    if (!pst) continue;
    if (pst.isSymbolicLink() || !pst.isFile()) throw makeErrnoError(pst.isSymbolicLink() ? "ELOOP" : "EISDIR", "E_VERIFIER: refusing cleanup on symlinked or non-regular " + name + ": " + p, p);
    try { unlinkSync(p); } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw makeErrnoError((err as NodeJS.ErrnoException)?.code ?? "E_VERIFIER", "E_VERIFIER: failed to remove stale " + name + " at " + p + ": " + String((err as Error)?.message ?? err), p);
    }
  }
}

export function assertSafeVerdictFilePath(filePath: string, rootDir?: string): void {
  const dir = dirname(filePath);
  if (rootDir !== undefined) assertNonSymlinkCellDir(rootDir, dir, { allowMissing: true });
  const dst = lstatSync(dir, { throwIfNoEntry: false });
  if (dst && (dst.isSymbolicLink() || !dst.isDirectory())) throw makeErrnoError(dst.isSymbolicLink() ? "ELOOP" : "ENOTDIR", "E_VERIFIER: refusing verdict write into symlinked or non-directory path: " + dir, dir);
  const fst = lstatSync(filePath, { throwIfNoEntry: false });
  if (fst && (fst.isSymbolicLink() || fst.isDirectory())) throw makeErrnoError(fst.isSymbolicLink() ? "ELOOP" : "EISDIR", "E_VERIFIER: refusing verdict write over symlink or directory: " + filePath, filePath);
}

export function readRegularJsonObject(filePath: string, opts: { required?: boolean; corruptCode?: string } = {}): Record<string, any> | null {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) { if (opts.required) throw makeErrnoError("ENOENT", "E_VERIFIER: missing required file: " + filePath, filePath); return null; }
  if (st.isSymbolicLink() || !st.isFile()) throw makeErrnoError(st.isSymbolicLink() ? "ELOOP" : "EISDIR", "E_VERIFIER: refusing symlinked or non-regular file: " + filePath, filePath);
  const raw = readFileSync(filePath, "utf8");
  const code = opts.corruptCode ?? "E_VERIFIER";
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) { throw makeErrnoError(code, "E_VERIFIER: corrupt JSON in " + filePath + ": " + String((err as Error)?.message ?? err), filePath); }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, any>;
  throw makeErrnoError(code, "E_VERIFIER: expected JSON object in " + filePath, filePath);
}

export function writeSettlementDiagnosticLog(out: string, errors: readonly SettlementCellError[]): string | null {
  if (errors.length === 0) return null;
  try {
    const absOut = resolve(out), diagDir = join(absOut, "diagnostics");
    assertNonSymlinkCellDir(absOut, diagDir, { allowMissing: true });
    mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    assertNonSymlinkCellDir(absOut, diagDir);
    const file = join(diagDir, "settlement-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(4).toString("hex") + ".log");
    const lines = ["settlement_errors: " + errors.length, "out: " + absOut, ...errors.map((e) => "cell=" + e.cell_id + " path=" + e.path + " err.code=" + e.code + " message=" + redactDiagnosticText(e.message).replace(/\s+/g, " ").slice(0, 1024)), ""];
    writeFileSync(file, lines.join("\n"), { mode: 0o600, flag: "wx" });
    return file;
  } catch { return null; }
}

export function reportSettlementBarrierFailure(io: { err: (line: string) => void }, out: string, errors: readonly SettlementCellError[], tracePath: string | null): void {
  if (errors.length === 0) return;
  const absOut = resolve(out);
  io.err([
    "E_VERIFIER verdict settlement failed for " + errors.length + " cell(s) (trace: " + (tracePath ?? "none") + ")",
    ...errors.map((e) => "E_VERIFIER cell=" + e.cell_id + " path=" + e.path + " err.code=" + e.code + ": " + redactDiagnosticText(e.message).replace(/\s+/g, " ").slice(0, 500)),
    "E_VERIFIER fix: side_effects=partial (paid trials preserved in cells.ndjson; failed cells excluded from control cache); inspect " + (tracePath ?? join(absOut, "diagnostics")) + " and recover offline at $0 with ./runner/bin/gskills-eval regrade " + absOut + " && ./runner/bin/gskills-eval record " + absOut + " (do not rerun paid skill-eval; retry bound 1).",
  ].join("\n"));
}

export const extractPrecheckOverallScore = (precheckRes: PrecheckRunResult | null | undefined): number | null => {
  const raw = precheckRes?.record?.overall_score;
  return typeof raw === "number" && Number.isFinite(raw) ? round4(clamp01(raw)) : null;
};

// Offline dual-mode precheck.mjs executor with strict allowlist-only environment isolation,
// bounded deadline + process-group termination, and parent-synthesized exit-2 crash diagnostics.
//
// Contract for skills/<slug>/evals/precheck.mjs:
//   Mode 1: node precheck.mjs static <skill-dir>
//   Mode 2: node precheck.mjs grade   (receives { id, path, output, task, meta } JSON on stdin)
//   Exit 0 = pass (stdout JSON { ok: true, ... })
//   Exit 1 = assertion fail (stdout JSON { ok: false, code, ... }; fail-fast at 0 LLM calls)
//   Exit 2 / signal / timeout / malformed JSON = incomplete:precheck_error (parent synthesizes
//            an exit-2 JSON record + redacted diagnostic trace path, never miscounted as scored fail).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RULES as PRIVACY_RULES } from "../../lib/privacy-check.mjs";

export type PrecheckMode = "static" | "grade";

export interface PrecheckGradeInput {
  id: string;
  path: string | null;
  output: string;
  task: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface PrecheckCheckDetail {
  id: string;
  passed: boolean;
  measured?: unknown;
  limit?: unknown;
  message?: string;
  trace?: string | null;
}

export interface PrecheckRecord {
  ok: boolean;
  code: string;
  outcome_state: "pass" | "fail" | "incomplete:precheck_error";
  skill: string;
  task_id: string | null;
  mode: PrecheckMode;
  assertion: string;
  message: string;
  fix: string | null;
  checks?: PrecheckCheckDetail[];
  build_ok?: boolean;
  submission_exists?: boolean;
  overall_score?: number;
  measured?: unknown;
  limit?: unknown;
  deadline_ms?: number;
  timed_out?: boolean;
  observed_exit?: number | null;
  observed_signal?: string | null;
  trace_path?: string;
}

export interface PrecheckRunResult {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  outcomeState: "pass" | "fail" | "incomplete:precheck_error";
  record: PrecheckRecord;
  stderr: string;
}

export const DEFAULT_PRECHECK_TIMEOUT_MS = 30_000;
const MAX_CAPTURE_BYTES = 1024 * 1024;
const ALLOWED_CHILD_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "NODE_NO_WARNINGS"] as const;

/** Strict allowlist-only child environment: never forwards API keys, tokens, PATs, or provider secrets. */
export function precheckEnv(parentEnv: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NODE_NO_WARNINGS: "1",
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = parentEnv[key];
    if (typeof val === "string" && val.length > 0) out[key] = val;
  }
  return out;
}

const BEARER_RE = /(Authorization:\s*Bearer\s+)\S+/gi;
const KV_SECRET_RE = /((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;\n]{8,}/gi;

/** Scrubs accidental secret-like values from captured diagnostic output before writing trace files. */
export function redactDiagnosticText(text: string): string {
  let clean = text;
  for (const rule of PRIVACY_RULES) {
    if (rule.kind !== "secret") continue;
    clean = clean.replace(new RegExp(rule.re.source, rule.re.flags), "[REDACTED]");
  }
  clean = clean.replace(BEARER_RE, "$1[REDACTED]");
  clean = clean.replace(KV_SECRET_RE, "$1[REDACTED]");
  return clean;
}

function writeDiagnosticTrace(
  traceDir: string,
  meta: {
    skill: string;
    mode: PrecheckMode;
    taskId: string | null;
    deadlineMs: number;
    timedOut: boolean;
    observedExit: number | null;
    observedSignal: string | null;
    reason: string;
    stdout: string;
    stderr: string;
  },
): string {
  mkdirSync(traceDir, { recursive: true });
  const name = "precheck-" + meta.skill + "-" + meta.mode + "-" + randomBytes(6).toString("hex") + ".log";
  const file = join(traceDir, name);
  const body = [
    "skill: " + meta.skill,
    "mode: " + meta.mode,
    "task_id: " + (meta.taskId ?? "null"),
    "deadline_ms: " + meta.deadlineMs,
    "timed_out: " + String(meta.timedOut),
    "observed_exit: " + String(meta.observedExit),
    "observed_signal: " + String(meta.observedSignal),
    "reason: " + meta.reason,
    "--- stdout ---",
    redactDiagnosticText(meta.stdout.slice(0, 16_384)),
    "--- stderr ---",
    redactDiagnosticText(meta.stderr.slice(0, 16_384)),
    "",
  ].join("\n");
  writeFileSync(file, body, { mode: 0o600 });
  return file;
}

function parseSingleJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  // Accept a single trailing JSON line if the script emitted nothing non-JSON after it.
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1) {
    try {
      const parsed = JSON.parse(lines[0]!);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {}
  }
  return null;
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

/**
 * Executes a skill's evals/precheck.mjs in either "static" or "grade" mode under strict env
 * isolation and a hard wall-clock deadline. Always resolves with a structured PrecheckRunResult;
 * crashes, kills, timeouts, or invalid JSON output synthesize exit 2 (incomplete:precheck_error)
 * with a redacted diagnostic trace file.
 */
export interface RunPrecheckOptions {
  precheckPath: string;
  skill: string;
  mode: PrecheckMode;
  skillDir?: string;
  gradeInput?: PrecheckGradeInput;
  timeoutMs?: number;
  traceDir?: string;
  parentEnv?: Record<string, string | undefined>;
  nodeBin?: string;
}

const EXIT2_ASSERTION_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;
const EXIT2_DIAG_MAX_CHARS = 2048;

function synthesizePrecheckError(
  ctx: { skill: string; mode: PrecheckMode; taskId: string | null; deadlineMs: number; traceDir: string },
  detail: {
    reason: string;
    timedOut: boolean;
    observedExit: number | null;
    observedSignal: string | null;
    stdout: string;
    stderr: string;
    assertion?: string;
    fix?: string;
  },
): PrecheckRunResult {
  const tracePath = writeDiagnosticTrace(ctx.traceDir, {
    skill: ctx.skill,
    mode: ctx.mode,
    taskId: ctx.taskId,
    deadlineMs: ctx.deadlineMs,
    timedOut: detail.timedOut,
    observedExit: detail.observedExit,
    observedSignal: detail.observedSignal,
    reason: detail.reason,
    stdout: detail.stdout,
    stderr: detail.stderr,
  });
  const resolvedFix = detail.fix
    ? detail.fix.includes(tracePath)
      ? detail.fix
      : detail.fix + " (trace: " + tracePath + ")"
    : "Inspect " + tracePath + " and ensure evals/precheck.mjs exits 0 or 1 with one JSON object on stdout within " + ctx.deadlineMs + "ms.";
  const record: PrecheckRecord = {
    ok: false,
    code: "E_PRECHECK_ERROR",
    outcome_state: "incomplete:precheck_error",
    skill: ctx.skill,
    task_id: ctx.taskId,
    mode: ctx.mode,
    assertion: detail.assertion ?? "precheck_process",
    message: detail.reason,
    fix: resolvedFix,
    deadline_ms: ctx.deadlineMs,
    timed_out: detail.timedOut,
    observed_exit: detail.observedExit,
    observed_signal: detail.observedSignal,
    trace_path: tracePath,
  };
  return {
    ok: false,
    exitCode: 2,
    outcomeState: "incomplete:precheck_error",
    record,
    stderr: "E_PRECHECK_ERROR " + ctx.skill + " (" + ctx.mode + "): " + detail.reason + " (trace: " + tracePath + ")",
  };
}

function interpretPrecheckOutcome(
  ctx: { skill: string; mode: PrecheckMode; taskId: string | null; deadlineMs: number; traceDir: string },
  outcome: { timedOut: boolean; code: number | null; signal: string | null; stdout: string; stderr: string },
): PrecheckRunResult {
  if (outcome.timedOut) {
    return synthesizePrecheckError(ctx, {
      reason: "precheck.mjs timed out after " + ctx.deadlineMs + "ms (mode=" + ctx.mode + (ctx.taskId ? ", task=" + ctx.taskId : "") + ")",
      timedOut: true,
      observedExit: outcome.code,
      observedSignal: outcome.signal,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    });
  }
  if (outcome.signal !== null) {
    return synthesizePrecheckError(ctx, {
      reason: "precheck.mjs terminated by signal " + outcome.signal + " (mode=" + ctx.mode + (ctx.taskId ? ", task=" + ctx.taskId : "") + ")",
      timedOut: false,
      observedExit: outcome.code,
      observedSignal: outcome.signal,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    });
  }
  if (outcome.code === 2 || (outcome.code !== 0 && outcome.code !== 1)) {
    const parsedExit2 = outcome.code === 2 ? parseSingleJson(outcome.stdout) : null;
    const validExit2Json = Boolean(parsedExit2 && parsedExit2.ok !== true);
    const defaultReason =
      "precheck.mjs exited with code " + String(outcome.code) + " (mode=" + ctx.mode + (ctx.taskId ? ", task=" + ctx.taskId : "") + ")";
    const rawMessage =
      validExit2Json && typeof parsedExit2!.message === "string" && parsedExit2!.message.trim()
        ? parsedExit2!.message.trim()
        : null;
    const rawFix =
      validExit2Json && typeof parsedExit2!.fix === "string" && parsedExit2!.fix.trim()
        ? parsedExit2!.fix.trim()
        : null;
    const rawAssertion =
      validExit2Json && typeof parsedExit2!.assertion === "string" && EXIT2_ASSERTION_RE.test(parsedExit2!.assertion.trim())
        ? parsedExit2!.assertion.trim()
        : undefined;
    return synthesizePrecheckError(ctx, {
      reason: rawMessage ? redactDiagnosticText(rawMessage).slice(0, EXIT2_DIAG_MAX_CHARS) : defaultReason,
      timedOut: false,
      observedExit: outcome.code,
      observedSignal: null,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      ...(rawAssertion ? { assertion: rawAssertion } : {}),
      ...(rawFix ? { fix: redactDiagnosticText(rawFix).slice(0, EXIT2_DIAG_MAX_CHARS) } : {}),
    });
  }
  const parsed = parseSingleJson(outcome.stdout);
  if (!parsed || typeof parsed.ok !== "boolean") {
    return synthesizePrecheckError(ctx, {
      reason: "precheck.mjs exited " + String(outcome.code) + " without a valid JSON object containing boolean ok on stdout",
      timedOut: false,
      observedExit: outcome.code,
      observedSignal: null,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    });
  }
  const expectedOk = outcome.code === 0;
  if (parsed.ok !== expectedOk) {
    return synthesizePrecheckError(ctx, {
      reason: "precheck.mjs exit code (" + String(outcome.code) + ") contradicted stdout ok=" + String(parsed.ok),
      timedOut: false,
      observedExit: outcome.code,
      observedSignal: null,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    });
  }
  const parsedChecks: PrecheckCheckDetail[] | undefined = Array.isArray(parsed.checks)
    ? parsed.checks
        .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object" && !Array.isArray(c))
        .map((c, idx) => ({
          id: typeof c.id === "string" && c.id.trim() ? c.id.trim() : "check_" + idx,
          passed: c.passed === true,
          ...(c.measured !== undefined ? { measured: c.measured } : {}),
          ...(c.limit !== undefined ? { limit: c.limit } : {}),
          ...(typeof c.message === "string" ? { message: c.message } : {}),
          ...(typeof c.trace === "string" || c.trace === null ? { trace: c.trace } : {}),
        }))
    : undefined;
  const record: PrecheckRecord = {
    ok: expectedOk,
    code: typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : expectedOk ? "OK" : "E_PRECHECK_ASSERT",
    outcome_state: expectedOk ? "pass" : "fail",
    skill: typeof parsed.skill === "string" && parsed.skill.trim() ? parsed.skill.trim() : ctx.skill,
    task_id: typeof parsed.task_id === "string" ? parsed.task_id : ctx.taskId,
    mode: ctx.mode,
    assertion: typeof parsed.assertion === "string" && parsed.assertion.trim() ? parsed.assertion.trim() : ctx.mode,
    message: typeof parsed.message === "string" ? parsed.message : expectedOk ? "passed" : "assertion failed",
    fix: typeof parsed.fix === "string" ? parsed.fix : null,
    ...(parsedChecks && parsedChecks.length ? { checks: parsedChecks } : {}),
    ...(typeof parsed.build_ok === "boolean" ? { build_ok: parsed.build_ok } : {}),
    ...(typeof parsed.submission_exists === "boolean" ? { submission_exists: parsed.submission_exists } : {}),
    ...(typeof parsed.overall_score === "number" && Number.isFinite(parsed.overall_score) ? { overall_score: parsed.overall_score } : {}),
    ...(parsed.measured !== undefined ? { measured: parsed.measured } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
  };
  return {
    ok: expectedOk,
    exitCode: expectedOk ? 0 : 1,
    outcomeState: expectedOk ? "pass" : "fail",
    record,
    stderr: outcome.stderr.trim(),
  };
}

/** Synchronous twin of runPrecheck for inline grading inside gstack-evals' synchronous sandbox.step("check"). */
export function runPrecheckSync(options: RunPrecheckOptions): PrecheckRunResult {
  const deadlineMs = options.timeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS;
  const traceDir = options.traceDir ?? join(tmpdir(), "gskills-precheck-traces");
  const taskId = options.mode === "grade" ? (options.gradeInput?.id ?? null) : null;
  const scriptPath = resolve(options.precheckPath);
  const ctx = { skill: options.skill, mode: options.mode, taskId, deadlineMs, traceDir };

  if (!existsSync(scriptPath)) {
    return synthesizePrecheckError(ctx, {
      reason: "precheck.mjs not found at " + scriptPath,
      timedOut: false,
      observedExit: null,
      observedSignal: null,
      stdout: "",
      stderr: "",
    });
  }

  const args = options.mode === "static"
    ? [scriptPath, "static", resolve(options.skillDir ?? join(scriptPath, "..", ".."))]
    : [scriptPath, "grade"];
  const input = options.mode === "grade" ? JSON.stringify(options.gradeInput ?? {}) + "\n" : "";

  const watchdog = [
    'const { spawn } = require("node:child_process");',
    'const [nodeBin, deadlineRaw, maxBytesRaw, ...childArgs] = process.argv.slice(1);',
    'const deadlineMs = Number(deadlineRaw);',
    'const maxBytes = Number(maxBytesRaw);',
    'const chunks = [];',
    'process.stdin.on("data", (c) => chunks.push(c));',
    'process.stdin.on("end", () => {',
    '  const stdinBuf = Buffer.concat(chunks);',
    '  const outChunks = [], errChunks = [];',
    '  let outB = 0, errB = 0, timedOut = false, done = false;',
    '  const child = spawn(nodeBin, childArgs, { env: process.env, stdio: ["pipe", "pipe", "pipe"], detached: true });',
    '  const killGroup = () => { if (!child.pid) return; try { process.kill(-child.pid, "SIGKILL"); } catch { try { process.kill(child.pid, "SIGKILL"); } catch {} } };',
    '  process.stdout.on("error", () => process.exit(0));',
    '  const emit = (payload) => {',
    '    if (done) return;',
    '    done = true;',
    '    clearTimeout(timer);',
    '    killGroup();',
    '    const body = JSON.stringify({ ...payload, stdoutB64: Buffer.concat(outChunks).toString("base64"), stderrB64: Buffer.concat(errChunks).toString("base64") });',
    '    process.stdout.write(body, () => process.exit(0));',
    '  };',
    '  const timer = setTimeout(() => { timedOut = true; killGroup(); emit({ timedOut: true, code: null, signal: "SIGKILL" }); }, deadlineMs);',
    '  child.stdout.on("data", (c) => { if (outB < maxBytes) { const t = c.subarray(0, maxBytes - outB); outB += t.length; outChunks.push(t); } });',
    '  child.stderr.on("data", (c) => { if (errB < maxBytes) { const t = c.subarray(0, maxBytes - errB); errB += t.length; errChunks.push(t); } });',
    '  child.on("error", (err) => emit({ error: err.message, timedOut, code: null, signal: null }));',
    '  child.on("close", (code, signal) => emit({ timedOut, code, signal }));',
    '  child.stdin.on("error", () => {});',
    '  try { child.stdin.end(stdinBuf); } catch {}',
    '});',
  ].join("\n");
  const nodeBin = options.nodeBin ?? "node";
  // Base64-encoding two 1 MiB streams caps the JSON envelope at ~2.68 MiB regardless of quotes/escapes.
  const r = spawnSync(nodeBin, ["-e", watchdog, nodeBin, String(deadlineMs), String(MAX_CAPTURE_BYTES), ...args], {
    env: precheckEnv(options.parentEnv),
    input,
    encoding: "utf8",
    timeout: deadlineMs + 5_000,
    maxBuffer: MAX_CAPTURE_BYTES * 4,
    killSignal: "SIGKILL",
  });

  if (r.error) {
    const errCode = (r.error as NodeJS.ErrnoException).code;
    const timedOut = errCode === "ETIMEDOUT";
    return synthesizePrecheckError(ctx, {
      reason: timedOut
        ? "precheck.mjs timed out after " + deadlineMs + "ms (mode=" + options.mode + (taskId ? ", task=" + taskId : "") + ")"
        : "failed to launch precheck.mjs: " + r.error.message,
      timedOut,
      observedExit: r.status,
      observedSignal: r.signal,
      stdout: String(r.stdout ?? ""),
      stderr: String(r.stderr ?? ""),
    });
  }

  let envelope: { error?: string; timedOut?: boolean; code?: number | null; signal?: string | null; stdoutB64?: string; stderrB64?: string; stdout?: string; stderr?: string };
  try {
    envelope = JSON.parse(String(r.stdout ?? ""));
  } catch {
    return synthesizePrecheckError(ctx, {
      reason: "precheck watchdog exited without a valid result envelope (exit=" + String(r.status) + ")",
      timedOut: false,
      observedExit: r.status,
      observedSignal: r.signal,
      stdout: String(r.stdout ?? ""),
      stderr: String(r.stderr ?? ""),
    });
  }

  const decodedStdout = typeof envelope.stdoutB64 === "string"
    ? Buffer.from(envelope.stdoutB64, "base64").toString("utf8")
    : (envelope.stdout ?? "");
  const decodedStderr = typeof envelope.stderrB64 === "string"
    ? Buffer.from(envelope.stderrB64, "base64").toString("utf8")
    : (envelope.stderr ?? "");

  if (envelope.error) {
    return synthesizePrecheckError(ctx, {
      reason: "failed to launch precheck.mjs: " + envelope.error,
      timedOut: Boolean(envelope.timedOut),
      observedExit: envelope.code ?? null,
      observedSignal: envelope.signal ?? null,
      stdout: decodedStdout,
      stderr: decodedStderr,
    });
  }

  return interpretPrecheckOutcome(ctx, {
    timedOut: Boolean(envelope.timedOut),
    code: envelope.code ?? null,
    signal: envelope.signal ?? null,
    stdout: decodedStdout,
    stderr: decodedStderr,
  });
}

export async function runPrecheck(options: RunPrecheckOptions): Promise<PrecheckRunResult> {
  const deadlineMs = options.timeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS;
  const traceDir = options.traceDir ?? join(tmpdir(), "gskills-precheck-traces");
  const taskId = options.mode === "grade" ? (options.gradeInput?.id ?? null) : null;
  const scriptPath = resolve(options.precheckPath);
  const ctx = { skill: options.skill, mode: options.mode, taskId, deadlineMs, traceDir };

  if (!existsSync(scriptPath)) {
    return synthesizePrecheckError(ctx, {
      reason: "precheck.mjs not found at " + scriptPath,
      timedOut: false,
      observedExit: null,
      observedSignal: null,
      stdout: "",
      stderr: "",
    });
  }

  const args = options.mode === "static"
    ? [scriptPath, "static", resolve(options.skillDir ?? join(scriptPath, "..", ".."))]
    : [scriptPath, "grade"];

  return await new Promise<PrecheckRunResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const child = spawn(options.nodeBin ?? "node", args, {
      env: precheckEnv(options.parentEnv),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const finish = (result: PrecheckRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid);
    }, deadlineMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) return;
      const take = chunk.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes);
      stdoutBytes += take.length;
      stdout += take.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_CAPTURE_BYTES) return;
      const take = chunk.subarray(0, MAX_CAPTURE_BYTES - stderrBytes);
      stderrBytes += take.length;
      stderr += take.toString("utf8");
    });

    child.on("error", (err) => {
      killProcessGroup(child.pid);
      finish(synthesizePrecheckError(ctx, {
        reason: "failed to launch precheck.mjs: " + err.message,
        timedOut,
        observedExit: null,
        observedSignal: null,
        stdout,
        stderr,
      }));
    });

    child.on("close", (code, signal) => {
      killProcessGroup(child.pid);
      finish(interpretPrecheckOutcome(ctx, { timedOut, code, signal, stdout, stderr }));
    });

    child.stdin?.on("error", () => {});
    if (options.mode === "grade") {
      try {
        child.stdin?.end(JSON.stringify(options.gradeInput ?? {}) + "\n");
      } catch {}
    } else {
      try {
        child.stdin?.end();
      } catch {}
    }
  });
}

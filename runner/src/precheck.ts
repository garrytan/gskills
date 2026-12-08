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
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type PrecheckMode = "static" | "grade";

export interface PrecheckGradeInput {
  id: string;
  path: string | null;
  output: string;
  task: Record<string, unknown>;
  meta?: Record<string, unknown>;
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

const REDACT_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|ghs_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,})\b/g,
  /(Authorization:\s*Bearer\s+)\S+/gi,
  /((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;\n]{8,}/gi,
];

/** Scrubs accidental secret-like values from captured diagnostic output before writing trace files. */
export function redactDiagnosticText(text: string): string {
  let clean = text;
  clean = clean.replace(REDACT_PATTERNS[0]!, "[REDACTED]");
  clean = clean.replace(REDACT_PATTERNS[1]!, "$1[REDACTED]");
  clean = clean.replace(REDACT_PATTERNS[2]!, "$1[REDACTED]");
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
export async function runPrecheck(options: {
  precheckPath: string;
  skill: string;
  mode: PrecheckMode;
  skillDir?: string;
  gradeInput?: PrecheckGradeInput;
  timeoutMs?: number;
  traceDir?: string;
  parentEnv?: Record<string, string | undefined>;
  nodeBin?: string;
}): Promise<PrecheckRunResult> {
  const deadlineMs = options.timeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS;
  const traceDir = options.traceDir ?? join(tmpdir(), "gskills-precheck-traces");
  const taskId = options.mode === "grade" ? (options.gradeInput?.id ?? null) : null;
  const scriptPath = resolve(options.precheckPath);

  const synthesizeError = (detail: {
    reason: string;
    timedOut: boolean;
    observedExit: number | null;
    observedSignal: string | null;
    stdout: string;
    stderr: string;
  }): PrecheckRunResult => {
    const tracePath = writeDiagnosticTrace(traceDir, {
      skill: options.skill,
      mode: options.mode,
      taskId,
      deadlineMs,
      timedOut: detail.timedOut,
      observedExit: detail.observedExit,
      observedSignal: detail.observedSignal,
      reason: detail.reason,
      stdout: detail.stdout,
      stderr: detail.stderr,
    });
    const record: PrecheckRecord = {
      ok: false,
      code: "E_PRECHECK_ERROR",
      outcome_state: "incomplete:precheck_error",
      skill: options.skill,
      task_id: taskId,
      mode: options.mode,
      assertion: "precheck_process",
      message: detail.reason,
      fix: "Inspect " + tracePath + " and ensure evals/precheck.mjs exits 0 or 1 with one JSON object on stdout within " + deadlineMs + "ms.",
      deadline_ms: deadlineMs,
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
      stderr: "E_PRECHECK_ERROR " + options.skill + " (" + options.mode + "): " + detail.reason + " (trace: " + tracePath + ")",
    };
  };

  if (!existsSync(scriptPath)) {
    return synthesizeError({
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
      finish(synthesizeError({
        reason: "failed to launch precheck.mjs: " + err.message,
        timedOut,
        observedExit: null,
        observedSignal: null,
        stdout,
        stderr,
      }));
    });

    child.on("close", (code, signal) => {
      // Ensure any lingering descendants in the child process group are cleaned up.
      killProcessGroup(child.pid);

      if (timedOut) {
        return finish(synthesizeError({
          reason: "precheck.mjs timed out after " + deadlineMs + "ms (mode=" + options.mode + (taskId ? ", task=" + taskId : "") + ")",
          timedOut: true,
          observedExit: code,
          observedSignal: signal,
          stdout,
          stderr,
        }));
      }

      if (signal !== null) {
        return finish(synthesizeError({
          reason: "precheck.mjs terminated by signal " + signal + " (mode=" + options.mode + (taskId ? ", task=" + taskId : "") + ")",
          timedOut: false,
          observedExit: code,
          observedSignal: signal,
          stdout,
          stderr,
        }));
      }

      if (code === 2 || (code !== 0 && code !== 1)) {
        return finish(synthesizeError({
          reason: "precheck.mjs exited with code " + String(code) + " (mode=" + options.mode + (taskId ? ", task=" + taskId : "") + ")",
          timedOut: false,
          observedExit: code,
          observedSignal: null,
          stdout,
          stderr,
        }));
      }

      const parsed = parseSingleJson(stdout);
      if (!parsed || typeof parsed.ok !== "boolean") {
        return finish(synthesizeError({
          reason: "precheck.mjs exited " + String(code) + " without a valid JSON object containing boolean ok on stdout",
          timedOut: false,
          observedExit: code,
          observedSignal: null,
          stdout,
          stderr,
        }));
      }

      const expectedOk = code === 0;
      if (parsed.ok !== expectedOk) {
        return finish(synthesizeError({
          reason: "precheck.mjs exit code (" + String(code) + ") contradicted stdout ok=" + String(parsed.ok),
          timedOut: false,
          observedExit: code,
          observedSignal: null,
          stdout,
          stderr,
        }));
      }

      const record: PrecheckRecord = {
        ok: expectedOk,
        code: typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : expectedOk ? "OK" : "E_PRECHECK_ASSERT",
        outcome_state: expectedOk ? "pass" : "fail",
        skill: typeof parsed.skill === "string" && parsed.skill.trim() ? parsed.skill.trim() : options.skill,
        task_id: typeof parsed.task_id === "string" ? parsed.task_id : taskId,
        mode: options.mode,
        assertion: typeof parsed.assertion === "string" && parsed.assertion.trim() ? parsed.assertion.trim() : options.mode,
        message: typeof parsed.message === "string" ? parsed.message : expectedOk ? "passed" : "assertion failed",
        fix: typeof parsed.fix === "string" ? parsed.fix : null,
      };
      finish({
        ok: expectedOk,
        exitCode: expectedOk ? 0 : 1,
        outcomeState: expectedOk ? "pass" : "fail",
        record,
        stderr: stderr.trim(),
      });
    });

    if (options.mode === "grade") {
      try {
        child.stdin?.end(JSON.stringify(options.gradeInput ?? {}) + "\n");
      } catch {}
    } else {
      child.stdin?.end();
    }
  });
}

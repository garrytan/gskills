// Frontier eval-loop reliability controls:
// 1. OpenAI 4-bucket invocation tags & trigger spec validation.
// 2. Infra-error vs model-failure separation (never lumping infra crashes into model pass rates).
// 3. Host resource envelope stamping (CPU, RAM, timeout, UTC timestamps, optional floor/ceiling).
// 4. Task-by-task interleaved paired-arm scheduling with fail-closed Anthropic 5-minute prompt-cache TTL guard.
// 5. Reasoning-model reliability guards (>=300s timeout floor, Gemini 4 24,576 maxOutputTokens, empty-200 detection).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { zstdDecompressSync } from "node:zlib";
import { canonicalModelId, modelFamily } from "./policy.ts";

const MAX_ZSTD_DECOMPRESS_BYTES = 64 * 1024 * 1024;

/** Reads a regular non-symlink plain text file or falls back to a bounded zstd-compressed regular sibling (e.g. transcript.jsonl.zst). */
export function readPlainOrZstd(plainPath: string, zstFallbackPath?: string): string | null {
  const plainSt = lstatSync(plainPath, { throwIfNoEntry: false });
  if (plainSt) {
    if (plainSt.isSymbolicLink() || !plainSt.isFile()) return null;
    return readFileSync(plainPath, "utf8");
  }
  const zst = zstFallbackPath ?? plainPath + ".zst";
  const zstSt = lstatSync(zst, { throwIfNoEntry: false });
  if (!zstSt || zstSt.isSymbolicLink() || !zstSt.isFile()) return null;
  try {
    const raw = zstdDecompressSync(readFileSync(zst), { maxOutputLength: MAX_ZSTD_DECOMPRESS_BYTES });
    return Buffer.from(raw).toString("utf8");
  } catch {
    return null;
  }
}

export const ANSWER_SOURCES = ["reply_only", "workspace_and_reply"] as const;
export type AnswerSource = (typeof ANSWER_SOURCES)[number];
const PRECHECK_PLACEHOLDER_CMD = "false # gskills-host-precheck";

export const isAnswerSource = (value: unknown): value is AnswerSource =>
  value === "reply_only" || value === "workspace_and_reply";

export const resolveAnswerSource = (
  task: Record<string, unknown> | null | undefined,
  manifestDefault?: AnswerSource | null,
): AnswerSource =>
  isAnswerSource(task?.answer_source)
    ? task!.answer_source
    : isAnswerSource(manifestDefault)
      ? manifestDefault
      : "workspace_and_reply";

export const isRealShellCheckCommand = (check: unknown): boolean =>
  typeof check === "string" && Boolean(check.trim() && check.trim() !== "true" && check.trim() !== PRECHECK_PLACEHOLDER_CMD);

export function validateAnswerSource(
  task: Record<string, unknown>,
  label: string,
  options: { sidecarEntry?: Record<string, unknown> | null } = {},
): { ok: true; answerSource: AnswerSource } | { ok: false; code: "E_EVAL_TASK_INVALID"; message: string; fix: string } {
  const fail = (message: string, fix: string) => ({ ok: false as const, code: "E_EVAL_TASK_INVALID" as const, message, fix });
  if (task.answer_source !== undefined && !isAnswerSource(task.answer_source)) {
    return fail(
      label + " has invalid answer_source " + JSON.stringify(task.answer_source),
      'Set answer_source to "reply_only" or "workspace_and_reply" (or omit it).',
    );
  }
  if (options.sidecarEntry && Object.hasOwn(options.sidecarEntry, "answer_source")) {
    return fail(
      label + " has misplaced answer_source in tasks.ext.json sidecar",
      "Move answer_source to the task JSON or set default_answer_source at the root of manifest.json.",
    );
  }
  const answerSource = resolveAnswerSource(task);
  if (answerSource === "reply_only") {
    if (Array.isArray(task.deliverables) && task.deliverables.length > 0) {
      return fail(
        label + ' sets answer_source="reply_only" with non-empty deliverables',
        'Remove deliverables for a reply_only task, or set "answer_source": "workspace_and_reply".',
      );
    }
    if (isRealShellCheckCommand(task.check)) {
      return fail(
        label + ' sets answer_source="reply_only" with a shell check command',
        'Remove the shell check command for a reply_only task, or set "answer_source": "workspace_and_reply".',
      );
    }
    const sc = options.sidecarEntry;
    if (sc && (sc.user !== undefined || sc.interactive === true)) {
      return fail(
        label + ' sets answer_source="reply_only" with an interactive sidecar (user / interactive: true)',
        'Remove user/interactive from tasks.ext.json for this task, or set "answer_source": "workspace_and_reply".',
      );
    }
  }
  return { ok: true, answerSource };
}

export const INVOCATION_BUCKETS = ["explicit", "implicit", "contextual", "negative_control"] as const;
export type InvocationBucket = (typeof INVOCATION_BUCKETS)[number];
const BUCKET_SET: ReadonlySet<string> = new Set(INVOCATION_BUCKETS);

export function isInvocationBucket(value: unknown): value is InvocationBucket {
  return typeof value === "string" && BUCKET_SET.has(value);
}

export interface TaskTriggerSpec {
  invocation_bucket: InvocationBucket | null;
  should_trigger: boolean;
}

/** Resolves optional 4-bucket invocation metadata with backwards-compatible defaults for existing tasks. */
export function resolveTaskTriggerSpec(task: Record<string, unknown> | null | undefined): TaskTriggerSpec {
  const rawBucket = task?.invocation_bucket;
  const invocation_bucket = isInvocationBucket(rawBucket) ? rawBucket : null;
  if (typeof task?.should_trigger === "boolean") {
    return { invocation_bucket, should_trigger: task.should_trigger };
  }
  return {
    invocation_bucket,
    should_trigger: invocation_bucket === "negative_control" ? false : true,
  };
}

function isSafeRelativeArtifactPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  const parts = trimmed.split("/");
  return parts.length > 0 && parts.every((p) => p.length > 0 && p !== "." && p !== "..");
}

/** Validates optional frontier task fields (invocation_bucket, should_trigger, deliverables, protected_paths). */
export function validateTaskFrontierFields(
  task: Record<string, unknown>,
  label: string,
): { ok: true } | { ok: false; code: "E_EVAL_TASK_INVALID"; message: string; fix: string } {
  if (task.invocation_bucket !== undefined && !isInvocationBucket(task.invocation_bucket)) {
    return {
      ok: false,
      code: "E_EVAL_TASK_INVALID",
      message: label + " has invalid invocation_bucket " + JSON.stringify(task.invocation_bucket),
      fix: "Use one of: " + INVOCATION_BUCKETS.join(", ") + ".",
    };
  }
  if (task.should_trigger !== undefined && typeof task.should_trigger !== "boolean") {
    return {
      ok: false,
      code: "E_EVAL_TASK_INVALID",
      message: label + " should_trigger must be a boolean",
      fix: "Set should_trigger to true or false (or omit it).",
    };
  }
  if (task.invocation_bucket === "negative_control" && task.should_trigger === true) {
    return {
      ok: false,
      code: "E_EVAL_TASK_INVALID",
      message: label + " sets invocation_bucket=negative_control with should_trigger=true",
      fix: "Negative-control tasks must set should_trigger: false (or omit should_trigger).",
    };
  }
  for (const field of ["deliverables", "protected_paths"] as const) {
    const raw = task[field];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || raw.some((item) => !isSafeRelativeArtifactPath(item))) {
      return {
        ok: false,
        code: "E_EVAL_TASK_INVALID",
        message: label + " " + field + " must be an array of safe relative paths without '..' or leading '/'",
        fix: "List relative workspace paths in " + field + " (for example [\"output/report.json\"]).",
      };
    }
  }
  return { ok: true };
}

// --- Infra-error vs model-failure classification ---

export type InfraErrorKind =
  | "timeout"
  | "rate_limit_429"
  | "provider_5xx"
  | "oom_or_spawn_crash"
  | "empty_200_or_thinking_cap"
  | "provider_safety_filter"
  | "sandbox_or_verifier_error"
  | "budget_or_ambiguous"
  | null;

export interface FailureClassification {
  infra_error: InfraErrorKind;
  model_failure: boolean;
  excluded_from_model_pass_rate: boolean;
  reason: string | null;
  judge_format_error?: boolean;
  unjudged_error?: boolean;
}

export interface TrialFailureInput {
  termination?: { kind?: string; code?: string; failure?: string; message?: string; signal?: string | null; exit_code?: number | null } | null;
  outcome_state?: string | null;
  check?: boolean | null;
  pass?: boolean | null;
  turns?: readonly unknown[] | null;
  provider_stop?: { class?: string; raw?: string; http_status?: number | null } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    reasoning_tokens?: number;
    cached_tokens?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache_read?: number;
    cache_write?: number;
  } | null;
  output_caps?: { max_output_tokens?: number | null; output_tokens?: number | null } | null;
  error_message?: string | null;
  http_status?: number | null;
  empty_200?: boolean;
  answer_source?: AnswerSource;
  tool_calls?: number | null;
}

const EMPTY_PROVIDER_STOP_CLASSES = new Set(["max_tokens", "length", "thinking_cap", "truncated"]);
const SAFETY_FILTER_STOP_CLASSES = new Set([
  "safety",
  "content_filter",
  "filtered",
  "refusal",
  "recitation",
  "blocklist",
  "prohibited_content",
  "spii",
]);

/** Detects provider safety/content-filter/refusal stops separately from empty-200 / thinking-cap truncation. */
export function detectProviderSafetyFilterStop(input: TrialFailureInput): { detected: boolean; reason: string | null } {
  const stopClass = String(input.provider_stop?.class ?? "").toLowerCase();
  if (!SAFETY_FILTER_STOP_CLASSES.has(stopClass)) return { detected: false, reason: null };
  const lastTurn = Array.isArray(input.turns) && input.turns.length > 0 ? String(input.turns.at(-1) ?? "") : "";
  if (lastTurn.trim().length > 0) return { detected: false, reason: null };
  const outputTokens = Number(input.usage?.output_tokens ?? input.usage?.output ?? input.output_caps?.output_tokens ?? 0);
  return {
    detected: true,
    reason: "provider safety/content filter stop (" + stopClass + ") returned empty visible reply (output_tokens=" + outputTokens + ")",
  };
}

/** Detects silent empty-200 replies and reasoning thinking-cap exhaustion on frontier reasoning models. */
export function detectEmpty200OrThinkingCap(input: TrialFailureInput): { detected: boolean; reason: string | null } {
  if (input.empty_200 === true) {
    return { detected: true, reason: "empty HTTP 200 completion returned no visible content" };
  }
  if (input.outcome_state === "incomplete:output_cap" || input.termination?.code === "E_OUTPUT_CAP" || String(input.termination?.kind ?? "").toLowerCase() === "output_cap") {
    return { detected: true, reason: "session stopped at output/thinking token cap (E_OUTPUT_CAP)" };
  }
  const stopClass = String(input.provider_stop?.class ?? "").toLowerCase();
  if (SAFETY_FILTER_STOP_CLASSES.has(stopClass)) {
    return { detected: false, reason: null };
  }
  const lastTurn = Array.isArray(input.turns) && input.turns.length > 0 ? String(input.turns.at(-1) ?? "") : "";
  const emptyReply = lastTurn.trim().length === 0;
  const outputTokens = Number(input.usage?.output_tokens ?? input.usage?.output ?? input.output_caps?.output_tokens ?? 0);
  const reasoningTokens = Number(input.usage?.reasoning_tokens ?? input.usage?.reasoning ?? 0);
  const httpStatus = input.http_status ?? input.provider_stop?.http_status ?? null;
  if (emptyReply && EMPTY_PROVIDER_STOP_CLASSES.has(stopClass)) {
    return {
      detected: true,
      reason: "empty visible reply after hitting provider stop class " + stopClass + " (output_tokens=" + outputTokens + ")",
    };
  }
  if (
    emptyReply &&
    input.termination?.kind === "completed" &&
    input.pass !== true &&
    input.check !== true
  ) {
    const cap =
      typeof input.output_caps?.max_output_tokens === "number" &&
      Number.isFinite(input.output_caps.max_output_tokens) &&
      input.output_caps.max_output_tokens > 0
        ? input.output_caps.max_output_tokens
        : null;
    const hitCap = outputTokens >= 16_000 || (cap !== null && (outputTokens >= cap || reasoningTokens >= cap));
    const toolCalls = typeof input.tool_calls === "number" && Number.isFinite(input.tool_calls) ? input.tool_calls : 0;
    const zeroTokenHttp200 = httpStatus === 200 && outputTokens === 0 && reasoningTokens === 0 && toolCalls === 0;
    const allowVerifiedEmptyReply = input.answer_source === "reply_only";
    if (allowVerifiedEmptyReply ? (hitCap || zeroTokenHttp200) : (reasoningTokens > 0 || hitCap || httpStatus === 200)) {
      return {
        detected: true,
        reason:
          "completed with empty visible reply (" +
          (httpStatus === 200 ? "HTTP 200, " : "") +
          "output_tokens=" +
          outputTokens +
          ", reasoning_tokens=" +
          reasoningTokens +
          (cap !== null ? ", max_output_tokens=" + cap : "") +
          ")",
      };
    }
  }
  return { detected: false, reason: null };
}

/**
 * Separates infrastructure errors (timeouts, 429/5xx, OOM/spawn crash, provider safety-filter stops,
 * empty-200/thinking-cap, verifier/sandbox errors, budget stops) cleanly from genuine model failures.
 */
export function classifyTrialFailure(input: TrialFailureInput): FailureClassification {
  const termKind = String(input.termination?.kind ?? "").toLowerCase();
  const termCode = String(input.termination?.code ?? "").toUpperCase();
  const armFailureKind = String(input.termination?.failure ?? "").toLowerCase();
  const state = String(input.outcome_state ?? "").toLowerCase();
  const detailText = [input.termination?.message, input.error_message, input.provider_stop?.raw]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join(" ");
  const httpStatus = input.http_status ?? input.provider_stop?.http_status ?? null;

  const explicitTimeout =
    termKind === "timeout" ||
    state === "incomplete:timeout" ||
    termCode === "E_BACKGROUND_DEADLINE" ||
    termCode === "ETIMEDOUT";
  if (explicitTimeout) {
    return {
      infra_error: "timeout",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "trial exceeded timeout deadline",
    };
  }

  const explicitUnknownReservation =
    termKind === "unknown" &&
    typeof (input.termination as { reservation_id?: unknown } | null)?.reservation_id === "string" &&
    String((input.termination as { reservation_id?: unknown }).reservation_id).trim().length > 0;
  if (
    state === "budget_exhausted" ||
    state === "ambiguous_send" ||
    termKind === "cap_stop" ||
    termKind === "allowance_stop" ||
    explicitUnknownReservation ||
    termCode === "CAP_STOP" ||
    termCode === "E_ALLOWANCE"
  ) {
    return {
      infra_error: "budget_or_ambiguous",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "budget cap or ambiguous send stopped trial",
    };
  }

  if (httpStatus === 429 || termCode === "E_RATE_LIMIT") {
    return {
      infra_error: "rate_limit_429",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "provider returned HTTP 429 rate limit",
    };
  }

  if (termCode === "E_SAFETY_FILTER") {
    return {
      infra_error: "provider_safety_filter",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "provider safety filter terminated trial",
    };
  }

  if (
    (typeof httpStatus === "number" && httpStatus >= 500 && httpStatus < 600) ||
    termKind === "credentials_rejected" ||
    termCode === "UPSTREAM" ||
    termCode === "E_KEY_REJECTED" ||
    termCode === "E_KEY_MISSING"
  ) {
    return {
      infra_error: "provider_5xx",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "upstream provider error (" + (termCode || String(httpStatus ?? "5xx")) + ")",
    };
  }

  const safetyStop = detectProviderSafetyFilterStop(input);
  if (safetyStop.detected) {
    return {
      infra_error: "provider_safety_filter",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: safetyStop.reason,
    };
  }

  const emptyCap = detectEmpty200OrThinkingCap(input);
  if (emptyCap.detected) {
    return {
      infra_error: "empty_200_or_thinking_cap",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: emptyCap.reason,
    };
  }

  if (termKind === "infra" || state === "incomplete:provider_error") {
    if (/\b(timed?\s*out|deadline exceeded)\b/i.test(detailText)) {
      return {
        infra_error: "timeout",
        model_failure: false,
        excluded_from_model_pass_rate: true,
        reason: detailText || "trial exceeded timeout deadline",
      };
    }
    if (/\b(429|rate[\s_-]?limit|too many requests)\b/i.test(detailText)) {
      return {
        infra_error: "rate_limit_429",
        model_failure: false,
        excluded_from_model_pass_rate: true,
        reason: detailText || "provider returned HTTP 429 rate limit",
      };
    }
    return {
      infra_error: "provider_5xx",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "upstream provider error (" + (termCode || String(httpStatus ?? "5xx")) + ")",
    };
  }

  if (
    input.termination?.exit_code === 137 ||
    input.termination?.signal === "SIGKILL" ||
    termKind === "crash" ||
    termCode === "ENOMEM" ||
    termCode === "E_SPAWN" ||
    (termKind === "arm_failure" && armFailureKind === "harness_crash") ||
    state === "incomplete:sandbox_error" ||
    state === "incomplete:arm_mismatch"
  ) {
    return {
      infra_error: "oom_or_spawn_crash",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "container OOM, spawn crash, or sandbox failure",
    };
  }

  if (
    state === "incomplete:precheck_error" ||
    state === "incomplete:judge_format" ||
    termCode === "E_VERIFIER" ||
    termCode === "E_PRECHECK_ERROR"
  ) {
    const isJudgeFormat = state === "incomplete:judge_format" && (!termKind || termKind === "completed") && termCode !== "E_VERIFIER" && termCode !== "E_PRECHECK_ERROR";
    return {
      infra_error: "sandbox_or_verifier_error",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "verifier or judge format error (" + (isJudgeFormat ? state : termCode || (state === "incomplete:judge_format" ? termKind : state)) + ")",
      ...(isJudgeFormat ? { judge_format_error: true } : {}),
    };
  }

  if (/\b(timed?\s*out|deadline exceeded)\b/i.test(detailText)) {
    return {
      infra_error: "timeout",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "trial exceeded timeout deadline",
    };
  }

  if (/\b(429|rate[\s_-]?limit|too many requests)\b/i.test(detailText)) {
    return {
      infra_error: "rate_limit_429",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "provider returned HTTP 429 rate limit",
    };
  }

  if (
    /\b(?:http\s*5(?:0[0234]|2[0-9])|status(?:\s*code)?\s*[:=]?\s*5(?:0[0234]|2[0-9])|5(?:0[0234]|2[0-9])\s+(?:internal\s+server|bad\s+gateway|service\s+unavailable|gateway\s+timeout)|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded(?:_error)?|internal\s+server\s+error)\b/i.test(
      detailText,
    )
  ) {
    return {
      infra_error: "provider_5xx",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "upstream provider error (" + (termCode || String(httpStatus ?? "5xx")) + ")",
    };
  }

  if (/\b(out of memory|oom|cannot allocate memory|spawn\s+\S+\s+enoent|sigkill)\b/i.test(detailText)) {
    return {
      infra_error: "oom_or_spawn_crash",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "container OOM, spawn crash, or sandbox failure",
    };
  }

  const unknownReservationId =
    termKind === "unknown" &&
    typeof (input.termination as { reservation_id?: unknown } | null)?.reservation_id === "string" &&
    String((input.termination as { reservation_id?: unknown }).reservation_id).trim().length > 0;
  if (
    state === "budget_exhausted" ||
    state === "ambiguous_send" ||
    termKind === "cap_stop" ||
    termKind === "allowance_stop" ||
    unknownReservationId ||
    termCode === "CAP_STOP" ||
    termCode === "E_ALLOWANCE"
  ) {
    return {
      infra_error: "budget_or_ambiguous",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "budget cap or ambiguous send stopped trial",
    };
  }

  const KNOWN_INFRA_TERM_KINDS = new Set([
    "timeout",
    "rate_limit",
    "allowance",
    "allowance_stop",
    "infra",
    "credentials_rejected",
    "spawn",
    "crash",
    "oom",
    "error",
    "missing",
    "aborted",
    "interrupted",
    "verifier_error",
    "network_error",
    "provider_error",
    "api_error",
  ]);
  if (termKind && KNOWN_INFRA_TERM_KINDS.has(termKind)) {
    return {
      infra_error: "oom_or_spawn_crash",
      model_failure: false,
      excluded_from_model_pass_rate: true,
      reason: detailText || "non-completed infra termination (" + termKind + (termCode ? ":" + termCode : "") + ")",
    };
  }

  if (termKind === "arm_failure") {
    return {
      infra_error: null,
      model_failure: true,
      excluded_from_model_pass_rate: false,
      reason: detailText || "arm failure" + (armFailureKind ? " (" + armFailureKind + ")" : ""),
    };
  }

  const failed = input.pass === false || input.check === false || state === "fail";
  if (failed) {
    return {
      infra_error: null,
      model_failure: true,
      excluded_from_model_pass_rate: false,
      reason: null,
    };
  }

  return {
    infra_error: null,
    model_failure: false,
    excluded_from_model_pass_rate: false,
    reason: null,
  };
}

// --- Host / Resource Envelope Stamping ---

export const DEFAULT_RESOURCE_SPIKE_MULTIPLIER = 3;

export interface ResourceSpec {
  cpu_count?: number;
  mem_mb?: number;
}

export interface TrialEnvelope {
  cpu_count: number;
  mem_mb: number;
  timeout_ms: number;
  started_at_utc: string;
  finished_at_utc: string;
  floor: ResourceSpec | null;
  ceiling: ResourceSpec | null;
}

export interface CaptureEnvelopeOptions {
  timeoutMs: number;
  startedAtUtc?: string;
  finishedAtUtc?: string;
  cpuCount?: number;
  memMb?: number;
  floor?: ResourceSpec | null;
  ceiling?: ResourceSpec | null;
  spikeMultiplier?: number;
}

/** Stamps host resource envelope (CPU, RAM, timeout, UTC window, optional floor/3x spike ceiling) on a trial. */
export function captureTrialEnvelope(options: CaptureEnvelopeOptions): TrialEnvelope {
  const cpu_count = Math.max(1, Math.floor(options.cpuCount ?? (cpus().length || 1)));
  const mem_mb = Math.max(1, Math.round(options.memMb ?? totalmem() / (1024 * 1024)));
  const timeout_ms = Math.max(1, Math.round(options.timeoutMs));
  const nowIso = new Date().toISOString();
  const started_at_utc = options.startedAtUtc ?? nowIso;
  const finished_at_utc = options.finishedAtUtc ?? nowIso;

  const floor = options.floor && (options.floor.cpu_count || options.floor.mem_mb) ? { ...options.floor } : null;
  let ceiling = options.ceiling && (options.ceiling.cpu_count || options.ceiling.mem_mb) ? { ...options.ceiling } : null;
  if (!ceiling && floor) {
    const mult = options.spikeMultiplier ?? DEFAULT_RESOURCE_SPIKE_MULTIPLIER;
    ceiling = {
      ...(floor.cpu_count ? { cpu_count: Math.min(cpu_count, Math.round(floor.cpu_count * mult)) } : {}),
      ...(floor.mem_mb ? { mem_mb: Math.min(mem_mb, Math.round(floor.mem_mb * mult)) } : {}),
    };
  }

  return {
    cpu_count,
    mem_mb,
    timeout_ms,
    started_at_utc,
    finished_at_utc,
    floor,
    ceiling,
  };
}

// --- Interleaved Paired-Arm Schedule + Anthropic 5m Cache-TTL Guard ---

export const ANTHROPIC_CACHE_TTL_SECONDS = 300;
export const ANTHROPIC_CACHE_COOLDOWN_SECONDS = 310;

export interface PairedArmSpec {
  name: string;
  kind?: string;
  /** Prompt prefix text or precomputed digest used to detect identical Anthropic cache prefixes across arms. */
  promptPrefix?: string;
  promptPrefixSha256?: string;
  /** Non-secret identifier for the credential slot (e.g. env var name or hashed key fingerprint). */
  apiKeyId?: string;
}

export interface ScheduledTrialSlot {
  index: number;
  utc_window_id: string;
  trial: number;
  model: string;
  task: string;
  arm: string;
  pair_position: number;
}

export interface InterleavedSchedulePlan {
  mode: "interleaved_paired";
  window_grouping: "task_by_task_same_utc_window";
  slots: ScheduledTrialSlot[];
}

/**
 * Schedules paired A/B arms task-by-task interleaved inside the same UTC window so API latency or
 * traffic drift never confounds bare-vs-treatment diffs. Alternates arm order across odd/even tasks
 * when alternateOrder is enabled (default true) to neutralize ordering bias.
 */
export function planInterleavedPairedSchedule(options: {
  models: readonly string[];
  tasks: readonly string[];
  arms: readonly string[];
  trials: number;
  windowPrefixUtc?: string;
  alternateOrder?: boolean;
}): InterleavedSchedulePlan {
  const prefix = options.windowPrefixUtc ?? new Date().toISOString().slice(0, 16) + "Z";
  const alternate = options.alternateOrder !== false;
  const slots: ScheduledTrialSlot[] = [];
  let idx = 0;

  for (let trial = 0; trial < options.trials; trial++) {
    for (const model of options.models) {
      for (let tIdx = 0; tIdx < options.tasks.length; tIdx++) {
        const task = options.tasks[tIdx]!;
        const orderedArms =
          alternate && (tIdx + trial) % 2 === 1 && options.arms.length > 1
            ? [...options.arms].reverse()
            : [...options.arms];
        const utc_window_id = prefix + "|t" + trial + "|" + model + "|" + task;
        for (let pairPos = 0; pairPos < orderedArms.length; pairPos++) {
          slots.push({
            index: idx++,
            utc_window_id,
            trial,
            model,
            task,
            arm: orderedArms[pairPos]!,
            pair_position: pairPos,
          });
        }
      }
    }
  }

  return {
    mode: "interleaved_paired",
    window_grouping: "task_by_task_same_utc_window",
    slots,
  };
}

/** Computes a non-reversible short key fingerprint without ever storing or printing raw API secrets. */
export function fingerprintApiKey(rawKey: string | null | undefined, label = "shared:ANTHROPIC_API_KEY"): string {
  if (!rawKey || !rawKey.trim()) return label;
  return "key:" + createHash("sha256").update("gskills-key-fp:" + rawKey.trim()).digest("hex").slice(0, 16);
}

export function hashPromptPrefix(prefix: string | null | undefined): string {
  return createHash("sha256").update(String(prefix ?? "")).digest("hex");
}

export interface ArmDispatchRecord {
  arm: string;
  model: string;
  startedAtMs: number;
  promptPrefixSha256: string;
  apiKeyId: string;
}

export interface AnthropicCacheGuardInput {
  models: readonly string[];
  arms: readonly PairedArmSpec[];
  costEvalMode: boolean;
  parallel: number;
  sequentialCooldown?: boolean;
  cooldownSeconds?: number;
  ttlSeconds?: number;
  dispatchHistory?: readonly ArmDispatchRecord[];
}

export type AnthropicCacheGuardResult =
  | {
      ok: true;
      mode: "not_applicable" | "isolated_concurrent" | "sequential_with_cooldown";
      effective_parallel: number;
      cooldown_seconds: number;
      ttl_seconds: number;
      collisions: Array<{ model: string; arm_a: string; arm_b: string }>;
      note: string;
    }
  | {
      ok: false;
      code: "E_ANTHROPIC_CACHE_TTL_CONTAMINATION";
      message: string;
      fix: string;
      ttl_seconds: number;
      cooldown_seconds: number;
      collisions: Array<{ model: string; arm_a: string; arm_b: string; elapsed_s?: number }>;
    };

/**
 * Fail-closed Anthropic 5-minute prompt-cache TTL guard for paired cost evaluations.
 * Whenever two arms on an Anthropic model share an identical prompt prefix and API key in paired
 * cost-eval mode, refuses concurrent execution or dispatches within ttlSeconds (default 300s)
 * unless distinct prefix/key isolation is provided or sequential mode with >=310s cooldown is active.
 */
export function checkAnthropicCacheTtlGuard(input: AnthropicCacheGuardInput): AnthropicCacheGuardResult {
  const ttlSeconds = input.ttlSeconds ?? ANTHROPIC_CACHE_TTL_SECONDS;
  const cooldownSeconds = input.cooldownSeconds ?? ANTHROPIC_CACHE_COOLDOWN_SECONDS;
  const anthropicModels = input.models.map((m) => canonicalModelId(m, "subject")).filter((m) => modelFamily(m) === "anthropic");

  if (!input.costEvalMode || anthropicModels.length === 0 || input.arms.length < 2) {
    return {
      ok: true,
      mode: "not_applicable",
      effective_parallel: Math.max(1, input.parallel),
      cooldown_seconds: 0,
      ttl_seconds: ttlSeconds,
      collisions: [],
      note: "Anthropic paired cost-eval cache-TTL guard not triggered",
    };
  }

  const normalizedArms = input.arms.map((a) => ({
    name: a.name,
    prefixSha: a.promptPrefixSha256 ?? hashPromptPrefix(a.promptPrefix ?? "default-shared-prefix"),
    apiKeyId: a.apiKeyId ?? "shared:ANTHROPIC_API_KEY",
  }));

  const collisions: Array<{ model: string; arm_a: string; arm_b: string; elapsed_s?: number }> = [];
  for (const model of anthropicModels) {
    for (let i = 0; i < normalizedArms.length; i++) {
      for (let j = i + 1; j < normalizedArms.length; j++) {
        const a = normalizedArms[i]!;
        const b = normalizedArms[j]!;
        if (a.prefixSha === b.prefixSha && a.apiKeyId === b.apiKeyId) {
          collisions.push({ model, arm_a: a.name, arm_b: b.name });
        }
      }
    }
  }

  // Also inspect observed dispatch timestamps if provided: any two colliding arms within ttlSeconds fails closed.
  if (input.dispatchHistory && input.dispatchHistory.length >= 2) {
    const history = [...input.dispatchHistory].sort((x, y) => x.startedAtMs - y.startedAtMs);
    for (let i = 0; i < history.length; i++) {
      const prev = history[i]!;
      if (modelFamily(prev.model) !== "anthropic") continue;
      for (let j = i + 1; j < history.length; j++) {
        const next = history[j]!;
        if (canonicalModelId(next.model) !== canonicalModelId(prev.model)) continue;
        if (next.arm === prev.arm) continue;
        if (next.promptPrefixSha256 === prev.promptPrefixSha256 && next.apiKeyId === prev.apiKeyId) {
          const elapsedS = (next.startedAtMs - prev.startedAtMs) / 1000;
          if (elapsedS < ttlSeconds) {
            return {
              ok: false,
              code: "E_ANTHROPIC_CACHE_TTL_CONTAMINATION",
              ttl_seconds: ttlSeconds,
              cooldown_seconds: cooldownSeconds,
              collisions: [{ model: canonicalModelId(prev.model), arm_a: prev.arm, arm_b: next.arm, elapsed_s: Math.round(elapsedS * 10) / 10 }],
              message:
                "paired Anthropic cost-eval arms " +
                prev.arm +
                " and " +
                next.arm +
                " on " +
                canonicalModelId(prev.model) +
                " share an identical prompt prefix and API key within the " +
                ttlSeconds +
                "s cache TTL (elapsed " +
                Math.round(elapsedS * 10) / 10 +
                "s)",
              fix:
                "Isolate prompt prefixes or API keys per arm, or wait at least " +
                ANTHROPIC_CACHE_COOLDOWN_SECONDS +
                "s between paired cost-eval arms.",
            };
          }
        }
      }
    }
  }

  if (collisions.length === 0) {
    return {
      ok: true,
      mode: "isolated_concurrent",
      effective_parallel: Math.max(1, input.parallel),
      cooldown_seconds: 0,
      ttl_seconds: ttlSeconds,
      collisions: [],
      note: "Anthropic paired cost arms are prefix- or key-isolated; concurrent interleaved execution permitted",
    };
  }

  const pairSummary = collisions.map((c) => c.arm_a + "<->" + c.arm_b + " (" + c.model + ")").join(", ");
  if (!input.sequentialCooldown) {
    if (input.parallel > 1 || cooldownSeconds < ttlSeconds) {
      return {
        ok: false,
        code: "E_ANTHROPIC_CACHE_TTL_CONTAMINATION",
        ttl_seconds: ttlSeconds,
        cooldown_seconds: cooldownSeconds,
        collisions,
        message:
          "refusing concurrent paired cost-eval on Anthropic arm(s) sharing identical prompt prefix and API key within the " +
          ttlSeconds +
          "s prompt-cache TTL: " +
          pairSummary,
        fix:
          "Pass --sequential-cost-arms with --cache-cooldown-s " +
          ANTHROPIC_CACHE_COOLDOWN_SECONDS +
          " (or isolate separate per-arm ANTHROPIC_API_KEY credentials).",
      };
    }
    return {
      ok: false,
      code: "E_ANTHROPIC_CACHE_TTL_CONTAMINATION",
      ttl_seconds: ttlSeconds,
      cooldown_seconds: cooldownSeconds,
      collisions,
      message:
        "paired cost-eval on Anthropic arm(s) sharing identical prompt prefix and API key requires explicit isolation or sequential " +
        ANTHROPIC_CACHE_COOLDOWN_SECONDS +
        "s cooldown: " +
        pairSummary,
      fix:
        "Pass --sequential-cost-arms with --cache-cooldown-s " +
        ANTHROPIC_CACHE_COOLDOWN_SECONDS +
        " (or isolate separate per-arm ANTHROPIC_API_KEY credentials).",
    };
  }

  if (!Number.isFinite(cooldownSeconds) || cooldownSeconds < ttlSeconds) {
    return {
      ok: false,
      code: "E_ANTHROPIC_CACHE_TTL_CONTAMINATION",
      ttl_seconds: ttlSeconds,
      cooldown_seconds: cooldownSeconds,
      collisions,
      message:
        "sequential Anthropic cost-eval cooldown (" +
        cooldownSeconds +
        "s) is below the " +
        ttlSeconds +
        "s prompt-cache TTL for " +
        pairSummary,
      fix: "Set --cache-cooldown-s to at least " + ANTHROPIC_CACHE_COOLDOWN_SECONDS + " (must exceed " + ttlSeconds + "s TTL).",
    };
  }

  return {
    ok: true,
    mode: "sequential_with_cooldown",
    effective_parallel: 1,
    cooldown_seconds: cooldownSeconds,
    ttl_seconds: ttlSeconds,
    collisions,
    note:
      "switched paired Anthropic cost arms (" +
      pairSummary +
      ") to sequential mode (parallel=1) with " +
      cooldownSeconds +
      "s cooldown",
  };
}

/**
 * Runtime cooldown coordinator for sequential Anthropic paired cost-eval dispatches.
 * Uses injectable nowMs / sleepMs hooks so unit tests verify exact 310s cooldown semantics instantaneously.
 */
export class AnthropicCacheCooldownTracker {
  private readonly lastDispatchByKey = new Map<string, { arm: string; atMs: number }>();
  private readonly cooldownMs: number;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  public readonly sleepsAppliedMs: number[] = [];

  constructor(options: {
    cooldownSeconds?: number;
    nowMs?: () => number;
    sleepMs?: (ms: number) => Promise<void>;
  } = {}) {
    this.cooldownMs = Math.max(0, (options.cooldownSeconds ?? ANTHROPIC_CACHE_COOLDOWN_SECONDS) * 1000);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs = options.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async waitBeforeDispatch(entry: { model: string; arm: string; promptPrefixSha256: string; apiKeyId: string }): Promise<number> {
    if (modelFamily(entry.model) !== "anthropic" || this.cooldownMs === 0) return 0;
    const key = canonicalModelId(entry.model) + "|" + entry.promptPrefixSha256 + "|" + entry.apiKeyId;
    const prev = this.lastDispatchByKey.get(key);
    let waited = 0;
    if (prev && prev.arm !== entry.arm) {
      const elapsed = this.nowMs() - prev.atMs;
      if (elapsed < this.cooldownMs) {
        waited = this.cooldownMs - elapsed;
        this.sleepsAppliedMs.push(waited);
        await this.sleepMs(waited);
      }
    }
    this.lastDispatchByKey.set(key, { arm: entry.arm, atMs: this.nowMs() });
    return waited;
  }

  /**
   * Stamps session completion (the last point a trial could have refreshed Anthropic's 5m prompt cache),
   * so the next arm's full cooldown is conservatively measured from the end of the preceding session.
   */
  recordCompletion(entry: { model: string; arm: string; promptPrefixSha256: string; apiKeyId: string }): void {
    if (modelFamily(entry.model) !== "anthropic") return;
    const key = canonicalModelId(entry.model) + "|" + entry.promptPrefixSha256 + "|" + entry.apiKeyId;
    this.lastDispatchByKey.set(key, { arm: entry.arm, atMs: this.nowMs() });
  }

  exportState(): Record<string, { arm: string; atMs: number }> {
    return Object.fromEntries(this.lastDispatchByKey.entries());
  }

  importState(state: Record<string, { arm?: string; atMs?: number }> | null | undefined): void {
    if (!state || typeof state !== "object") return;
    for (const [key, val] of Object.entries(state)) {
      if (val && typeof val.arm === "string" && typeof val.atMs === "number" && Number.isFinite(val.atMs)) {
        this.lastDispatchByKey.set(key, { arm: val.arm, atMs: val.atMs });
      }
    }
  }
}

// --- Reasoning-Model Reliability Guards ---

export const REASONING_MIN_TIMEOUT_MS = 300_000;
export const GEMINI_4_REASONING_MAX_OUTPUT_TOKENS = 24_576;
export const GEMINI_4_MIN_SAFE_OUTPUT_TOKENS = 16_385;
export const GEMINI_4_MAX_SAFE_OUTPUT_TOKENS = 32_768;

const GEMINI_4_REASONING_MODELS: ReadonlySet<string> = new Set([
  "google/gemini-4-carbon",
  "google/gemini-4-neon",
]);

const REASONING_MODEL_SET: ReadonlySet<string> = new Set([
  "google/gemini-4-carbon",
  "google/gemini-4-neon",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-fable-5-2",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
  "x-ai/grok-4.7",
  "deepseek/deepseek-v4-pro",
]);

export function isGemini4ReasoningModel(model: string): boolean {
  return GEMINI_4_REASONING_MODELS.has(canonicalModelId(model));
}

export function isReasoningModel(model: string): boolean {
  return REASONING_MODEL_SET.has(canonicalModelId(model));
}

export interface ReasoningGuardDecision {
  ok: true;
  model: string;
  is_reasoning: boolean;
  is_gemini_4: boolean;
  timeout_ms: number;
  max_output_tokens: number | null;
  clamped_timeout: boolean;
  clamped_max_output_tokens: boolean;
  warnings: string[];
}

export interface ReasoningGuardError {
  ok: false;
  code: "E_REASONING_GUARD";
  model: string;
  message: string;
  fix: string;
}

/**
 * Enforces safe per-call defaults and bounds for reasoning subject and judge calls:
 * - timeoutMs >= 300_000ms for all reasoning models and judge calls.
 * - Explicit maxOutputTokens cap (default 24,576) for Gemini 4 Carbon & Gemini 4 Neon, avoiding both
 *   the <=16,384 silent empty-200 truncation cliff and uncapped runaway thinking loops.
 */
export function resolveReasoningModelGuards(
  model: string,
  options: {
    role?: "subject" | "judge";
    timeoutMs?: number | null;
    maxOutputTokens?: number | null;
    strict?: boolean;
  } = {},
): ReasoningGuardDecision | ReasoningGuardError {
  const role = options.role ?? "subject";
  const canonical = canonicalModelId(model, role);
  const isGemini4 = isGemini4ReasoningModel(canonical);
  const isReasoning = isReasoningModel(canonical) || role === "judge";
  const warnings: string[] = [];

  let timeoutMs = options.timeoutMs ?? (isReasoning ? REASONING_MIN_TIMEOUT_MS : 120_000);
  let clampedTimeout = false;
  if (isReasoning && timeoutMs < REASONING_MIN_TIMEOUT_MS) {
    if (options.strict) {
      return {
        ok: false,
        code: "E_REASONING_GUARD",
        model: canonical,
        message:
          "per-call timeout " +
          timeoutMs +
          "ms for reasoning/judge model " +
          canonical +
          " is below the safe minimum " +
          REASONING_MIN_TIMEOUT_MS +
          "ms",
        fix: "Set --timeout to at least " + Math.ceil(REASONING_MIN_TIMEOUT_MS / 1000) + " seconds.",
      };
    }
    warnings.push(
      "raised timeout_ms for " + canonical + " from " + timeoutMs + "ms to " + REASONING_MIN_TIMEOUT_MS + "ms floor",
    );
    timeoutMs = REASONING_MIN_TIMEOUT_MS;
    clampedTimeout = true;
  }

  let maxOutputTokens = options.maxOutputTokens ?? null;
  let clampedMaxOutputTokens = false;

  if (isGemini4) {
    if (maxOutputTokens === null) {
      maxOutputTokens = GEMINI_4_REASONING_MAX_OUTPUT_TOKENS;
      clampedMaxOutputTokens = true;
    } else if (maxOutputTokens < GEMINI_4_MIN_SAFE_OUTPUT_TOKENS) {
      if (options.strict) {
        return {
          ok: false,
          code: "E_REASONING_GUARD",
          model: canonical,
          message:
            "maxOutputTokens=" +
            maxOutputTokens +
            " for " +
            canonical +
            " risks silent empty-200 truncation (must be >= " +
            GEMINI_4_MIN_SAFE_OUTPUT_TOKENS +
            ", recommended " +
            GEMINI_4_REASONING_MAX_OUTPUT_TOKENS +
            ")",
          fix: "Set --max-output-tokens " + GEMINI_4_REASONING_MAX_OUTPUT_TOKENS + " for Gemini 4 Carbon/Neon.",
        };
      }
      warnings.push(
        "raised max_output_tokens for " +
          canonical +
          " from " +
          maxOutputTokens +
          " to " +
          GEMINI_4_REASONING_MAX_OUTPUT_TOKENS +
          " to prevent silent empty-200 truncation",
      );
      maxOutputTokens = GEMINI_4_REASONING_MAX_OUTPUT_TOKENS;
      clampedMaxOutputTokens = true;
    } else if (maxOutputTokens > GEMINI_4_MAX_SAFE_OUTPUT_TOKENS) {
      warnings.push(
        "max_output_tokens=" +
          maxOutputTokens +
          " for " +
          canonical +
          " exceeds recommended " +
          GEMINI_4_REASONING_MAX_OUTPUT_TOKENS +
          " bound against runaway thinking loops",
      );
    }
  } else if (role === "judge" && maxOutputTokens === null) {
    maxOutputTokens = GEMINI_4_REASONING_MAX_OUTPUT_TOKENS;
    clampedMaxOutputTokens = true;
  }

  return {
    ok: true,
    model: canonical,
    is_reasoning: isReasoning,
    is_gemini_4: isGemini4,
    timeout_ms: timeoutMs,
    max_output_tokens: maxOutputTokens,
    clamped_timeout: clampedTimeout,
    clamped_max_output_tokens: clampedMaxOutputTokens,
    warnings,
  };
}

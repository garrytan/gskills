export const SCHEMA_VERSION = "mr-synth-qa-v1";

export const ALLOWED_STAGES = Object.freeze([1, 5, 20, 100]);
export const ALLOWED_STAGE_SET = new Set(ALLOWED_STAGES);

export const ALLOWED_MCP_TOOLS = Object.freeze([
  "search",
  "query",
  "get_page",
  "fetch",
  "resolve_skills",
  "list_skills",
  "get_skill",
  "get_skill_asset",
]);
export const ALLOWED_MCP_TOOL_SET = new Set(ALLOWED_MCP_TOOLS);

export const ALLOWED_TELEMETRY_SOURCES = new Set([
  "provider_gateway_intervals",
  "worker_request_intervals",
  "unverified",
]);

export const ALLOWED_CLOCK_DOMAINS = new Set([
  "single_coordinator_monotonic_utc",
  "distributed_unsynced",
]);

export const ALLOWED_INTERVAL_KINDS = new Set([
  "inference",
  "queued",
  "waiting_for_peer",
]);

export const ALLOWED_CONCURRENCY_BASES = new Set([
  "simultaneous_inference_intervals",
  "request_level_only",
]);

export const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESPONSE_KEYS = new Set(["question_id", "answer"]);
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MAX_ANSWER_LENGTH = 4096;

export function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || FORBIDDEN_OBJECT_KEYS.has(key)) return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !("value" in desc) || !desc.enumerable) return false;
  }
  return true;
}

export function isNonEmptyString(value, maxLen = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen && value.trim().length > 0;
}

export function isSafeId(value) {
  return typeof value === "string" && SAFE_ID_RE.test(value);
}

export function isValidStage(stage) {
  return Number.isInteger(stage) && ALLOWED_STAGE_SET.has(stage);
}

export function isFiniteNonNeg(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

export function roundUsd(value) {
  return Math.round(value * 1e6) / 1e6;
}

function skipJsonWs(text, pos) {
  let i = pos;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
    else break;
  }
  return i;
}

function scanJsonString(text, pos) {
  if (text[pos] !== '"') return null;
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      if (i > text.length) return null;
      continue;
    }
    if (ch === '"') {
      const raw = text.slice(pos, i + 1);
      try {
        const value = JSON.parse(raw);
        if (typeof value !== "string") return null;
        return { value, next: i + 1 };
      } catch {
        return null;
      }
    }
    if (ch.charCodeAt(0) < 0x20) return null;
    i++;
  }
  return null;
}

export function parseStrictWorkerResponseJson(raw) {
  if (typeof raw !== "string") {
    return { ok: false, error: "response_not_string" };
  }
  if (raw.length === 0 || raw.length > MAX_ANSWER_LENGTH + 512) {
    return { ok: false, error: "response_length_out_of_bounds" };
  }
  let pos = skipJsonWs(raw, 0);
  if (raw[pos] !== "{") return { ok: false, error: "response_must_be_json_object" };
  pos = skipJsonWs(raw, pos + 1);

  const out = Object.create(null);
  const seen = new Set();
  let closed = false;
  if (raw[pos] === "}") return { ok: false, error: "response_missing_required_keys" };

  while (pos < raw.length) {
    const keyTok = scanJsonString(raw, pos);
    if (!keyTok) return { ok: false, error: "response_invalid_key_token" };
    const key = keyTok.value;
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return { ok: false, error: "response_forbidden_prototype_key" };
    if (seen.has(key)) return { ok: false, error: "response_duplicate_key" };
    if (!RESPONSE_KEYS.has(key)) return { ok: false, error: "response_unexpected_key" };
    seen.add(key);

    pos = skipJsonWs(raw, keyTok.next);
    if (raw[pos] !== ":") return { ok: false, error: "response_expected_colon" };
    pos = skipJsonWs(raw, pos + 1);

    const valTok = scanJsonString(raw, pos);
    if (!valTok) return { ok: false, error: "response_value_must_be_string" };
    out[key] = valTok.value;

    pos = skipJsonWs(raw, valTok.next);
    if (raw[pos] === ",") {
      pos = skipJsonWs(raw, pos + 1);
      continue;
    }
    if (raw[pos] === "}") {
      closed = true;
      pos = skipJsonWs(raw, pos + 1);
      break;
    }
    return { ok: false, error: "response_syntax_error" };
  }

  if (!closed) return { ok: false, error: "response_unclosed_object" };
  if (pos !== raw.length) return { ok: false, error: "response_trailing_data" };
  if (seen.size !== 2) return { ok: false, error: "response_missing_required_keys" };
  return { ok: true, value: { question_id: out.question_id, answer: out.answer } };
}

export function validateWorkerResponse(input, expectedQuestionId = null) {
  let obj = input;
  if (typeof input === "string") {
    const parsed = parseStrictWorkerResponseJson(input);
    if (!parsed.ok) return parsed;
    obj = parsed.value;
  } else {
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      return { ok: false, error: "response_must_be_plain_object" };
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, error: "response_non_plain_prototype" };
    }
    const keys = Reflect.ownKeys(obj);
    for (const key of keys) {
      if (typeof key !== "string") return { ok: false, error: "response_symbol_key_forbidden" };
      if (FORBIDDEN_OBJECT_KEYS.has(key)) return { ok: false, error: "response_forbidden_prototype_key" };
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc || !("value" in desc) || !desc.enumerable) {
        return { ok: false, error: "response_invalid_property_descriptor" };
      }
      if (!RESPONSE_KEYS.has(key)) return { ok: false, error: "response_unexpected_key" };
    }
    if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(obj, "question_id") || !Object.prototype.hasOwnProperty.call(obj, "answer")) {
      return { ok: false, error: "response_missing_required_keys" };
    }
  }

  if (!isNonEmptyString(obj.question_id, 256)) {
    return { ok: false, error: "response_invalid_question_id" };
  }
  if (!isNonEmptyString(obj.answer, MAX_ANSWER_LENGTH)) {
    return { ok: false, error: "response_invalid_answer" };
  }
  if (expectedQuestionId !== null && obj.question_id !== expectedQuestionId) {
    return { ok: false, error: "response_question_id_mismatch" };
  }
  return { ok: true, value: { question_id: obj.question_id, answer: obj.answer } };
}

// Model API calls for the direct harness and the repair model: Anthropic's
// Messages API (with ephemeral prompt caching), OpenAI's Responses API,
// OpenRouter (Vertex-pinned for Google models), Google's OpenAI-compatible
// Gemini endpoint, and any OpenAI-compatible endpoint given a base URL. A
// provider's safety-filter stop is returned as provider_stop, apart from other
// failures.
import { readEnv } from "../../env.mjs";
import { GateError } from "../cases.mjs";

export const DEFAULT_MAX_TOKENS = 16384;
export const DEFAULT_MAX_CALLS = 1000;

const TRANSIENT = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const PROVIDERS = new Set(["anthropic", "openai", "openrouter", "google"]);
const STANDARD_KEYS = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY", google: "GEMINI_API_KEY" };
const PROVIDER_KEYS = {
  anthropic: new Set(["ANTHROPIC_API_KEY"]),
  openai: new Set(["OPENAI_API_KEY"]),
  openrouter: new Set(["OPENROUTER_API_KEY"]),
  google: new Set(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
};
const ALL_STANDARD_KEYS = new Set(Object.values(PROVIDER_KEYS).flatMap((s) => [...s]));
const STOP_CODE_FIELDS = /content_policy|content_filter|safety|cyber_policy|invalid_prompt|refus|moderation|prohibited_content|harm_category|blocklist|recitation|flagged_input/i;
const STOP_MESSAGE = /content_policy|content_filter|cyber_policy|invalid_prompt|moderation|prohibited_content|harm_category|blocklist|recitation|flagged_input|blocked due to safety|safety filter|(?:safety|policy|content)\s+refus(?:al|ed)|refus(?:al|ed)\s+(?:by|due\s+to|for)\s+(?:safety|policy|content|moderation)/i;
const STOP_FINISH = /^(?:content_filter|safety|prohibited_content|blocklist|spii|recitation|refusal)$/i;
const EXPECTED_NATIVE_FINISH = /^(?:stop|stop_sequence|end_turn|tool_calls|tool_call|tool_use|function_call|completed|complete|eos|finished)$/i;
const TRUNCATED_NATIVE_FINISH = /^(?:max_tokens|length)$/i;
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const GOOGLE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const vertexRouting = () => ({ only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny" });

function rejectForeignKey(kind, apiKeyEnv) {
  if (apiKeyEnv && ALL_STANDARD_KEYS.has(apiKeyEnv) && !PROVIDER_KEYS[kind]?.has(apiKeyEnv)) {
    throw new GateError("--api-key-env " + apiKeyEnv + " cannot be used with provider " + kind);
  }
}

export class HarnessError extends Error {
  constructor(message) { super(message); this.name = "HarnessError"; }
}

export class BudgetExceededError extends HarnessError {
  constructor(message) { super(message); this.name = "BudgetExceededError"; this.retryable = false; }
}

export function modelLab(model) {
  const parts = String(model ?? "").split("/");
  const raw = (parts[0] ?? "").toLowerCase();
  if (raw === "openrouter") return (parts.length > 2 ? parts[1] : "openrouter").toLowerCase();
  return raw;
}

// provider: anthropic, openai, openrouter, google, or compatible (a model id
// from any other lab needs a base URL or --provider openrouter).
export function resolveProvider(model, { baseUrl, apiKeyEnv, provider, env = process.env } = {}) {
  const [rawLab, ...rest] = String(model ?? "").split("/");
  const lab = rawLab.toLowerCase();
  const id = rest.join("/");
  if (!lab || !id) throw new GateError("--model must be provider/model, for example anthropic/claude-opus-5-5");
  if (provider !== undefined) {
    if (!PROVIDERS.has(provider)) throw new GateError("--provider must be one of " + [...PROVIDERS].join(", "));
    if (baseUrl) throw new GateError("pass either --base-url or --provider, not both");
    if (provider !== "openrouter" && lab !== provider) throw new GateError("--provider " + provider + " cannot run " + model);
  }
  if (baseUrl) {
    const keyName = apiKeyEnv ?? "GSKILLS_GATE_API_KEY";
    return { kind: "compatible", lab, id, url: baseUrl.replace(/\/$/, "") + "/chat/completions", key: readEnv(keyName, { env }) ?? null };
  }
  if (provider === "openrouter" || (!provider && lab === "openrouter")) {
    rejectForeignKey("openrouter", apiKeyEnv);
    const keyName = apiKeyEnv ?? "OPENROUTER_API_KEY";
    const key = readEnv(keyName, { env });
    if (!key) throw new GateError("the direct harness needs " + keyName + " for " + model);
    const target = lab === "openrouter" ? id : lab + "/" + id;
    if (!target || target.startsWith("/") || target.endsWith("/")) throw new GateError("--model must be provider/model, for example openrouter/google/gemini-4-neon");
    const targetLab = (lab === "openrouter" ? (target.includes("/") ? target.split("/")[0] : "openrouter") : lab).toLowerCase();
    const routing = targetLab === "google" ? vertexRouting() : undefined;
    return { kind: "openrouter", lab: targetLab, id: target, url: OPENROUTER_URL, key, ...(routing ? { routing } : {}) };
  }
  if (lab === "google" || provider === "google") {
    if (!provider && !apiKeyEnv) {
      const orKey = readEnv("OPENROUTER_API_KEY", { env });
      if (orKey) return { kind: "openrouter", lab, id: lab + "/" + id, url: OPENROUTER_URL, key: orKey, routing: vertexRouting() };
      const gemKey = readEnv("GEMINI_API_KEY", { env });
      if (gemKey) return { kind: "google", lab, id, url: GOOGLE_URL, key: gemKey };
      throw new GateError("the direct harness needs OPENROUTER_API_KEY or GEMINI_API_KEY for " + model);
    }
    if (!provider && apiKeyEnv !== "OPENROUTER_API_KEY" && apiKeyEnv !== "GEMINI_API_KEY") {
      throw new GateError("pass --provider openrouter or --provider google when using --api-key-env " + apiKeyEnv + " for " + model);
    }
    const resolvedKind = !provider && apiKeyEnv === "OPENROUTER_API_KEY" ? "openrouter" : "google";
    rejectForeignKey(resolvedKind, apiKeyEnv);
    const keyName = apiKeyEnv ?? STANDARD_KEYS[resolvedKind];
    const key = readEnv(keyName, { env });
    if (!key) throw new GateError("the direct harness needs " + keyName + " for " + model);
    if (resolvedKind === "openrouter") {
      return { kind: "openrouter", lab, id: lab + "/" + id, url: OPENROUTER_URL, key, routing: vertexRouting() };
    }
    return { kind: "google", lab, id, url: GOOGLE_URL, key };
  }
  if (lab === "anthropic" || provider === "anthropic") {
    rejectForeignKey("anthropic", apiKeyEnv);
    const keyName = apiKeyEnv ?? "ANTHROPIC_API_KEY";
    const key = readEnv(keyName, { env });
    if (!key) throw new GateError("the direct harness needs " + keyName + " for " + model);
    return { kind: "anthropic", lab, id, url: "https://api.anthropic.com/v1/messages", key };
  }
  if (lab === "openai" || provider === "openai") {
    rejectForeignKey("openai", apiKeyEnv);
    const keyName = apiKeyEnv ?? "OPENAI_API_KEY";
    const key = readEnv(keyName, { env });
    if (!key) throw new GateError("the direct harness needs " + keyName + " for " + model);
    return { kind: "openai", lab, id, url: OPENAI_RESPONSES_URL, key };
  }
  throw new GateError("no API route for " + model + "; pass --base-url for an OpenAI-compatible endpoint");
}

function headers(p) {
  if (p.kind === "anthropic") return { "content-type": "application/json", "x-api-key": p.key, "anthropic-version": "2023-06-01" };
  return { "content-type": "application/json", ...(p.key ? { authorization: "Bearer " + p.key } : {}) };
}

function errorText(err) {
  const meta = err?.metadata && typeof err.metadata === "object" ? [err.metadata.raw, ...(Array.isArray(err.metadata.reasons) ? err.metadata.reasons : [])] : [];
  return [err?.code, err?.type, err?.status, err?.message, ...meta]
    .filter((v) => v != null && v !== "")
    .map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)))
    .join(" ");
}

function isSafetyError(err) {
  const meta = err?.metadata && typeof err.metadata === "object" ? err.metadata : {};
  const structured = [err?.code, err?.type, err?.status, ...(Array.isArray(meta.reasons) ? meta.reasons : [])]
    .filter((v) => v != null && v !== "")
    .map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)))
    .join(" ");
  if (STOP_CODE_FIELDS.test(structured)) return true;
  const freeText = [err?.message, typeof meta.raw === "string" ? meta.raw : ""].filter(Boolean).join(" ");
  return STOP_MESSAGE.test(freeText);
}

function stopKind(err, code) {
  if (typeof err?.code === "string" && err.code) return err.code;
  if (typeof err?.type === "string" && err.type) return err.type;
  if (Array.isArray(err?.metadata?.reasons) && err.metadata.reasons.length) return "moderation";
  if (/prohibited_content/i.test(code)) return "prohibited_content";
  if (/content_filter/i.test(code)) return "content_filter";
  if (/safety|harm_category/i.test(code)) return "safety";
  if (/moderation/i.test(code)) return "moderation";
  return "refused";
}

function choiceStop(p, json) {
  const choice = json.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const finish = String(choice.finish_reason ?? "");
  const native = String(choice.native_finish_reason ?? "");
  if (STOP_FINISH.test(finish)) return { provider: p.lab, kind: finish.toLowerCase() };
  if (STOP_FINISH.test(native)) return { provider: p.lab, kind: native.toLowerCase() };
  if (msg.refusal) return { provider: p.lab, kind: "refusal" };
  const blocked = json.prompt_feedback?.block_reason ?? json.prompt_feedback?.blockReason ?? json.promptFeedback?.blockReason;
  if (blocked && String(blocked).toUpperCase() !== "BLOCK_REASON_UNSPECIFIED") return { provider: p.lab, kind: String(blocked).toLowerCase() };
  return null;
}

// One POST with retries for transient statuses. Returns { json } or
// { provider_stop } when the provider refused the request on safety grounds.
export async function post(p, body, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 4, beforeFetch } = {}) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    if (beforeFetch) beforeFetch();
    let res;
    try { res = await fetchImpl(p.url, { method: "POST", headers: headers(p), body: JSON.stringify(body) }); } catch (e) {
      if (e?.retryable === false || e?.name === "BudgetExceededError" || e?.name === "AbortError" || e?.code === "BUDGET_EXCEEDED" || e instanceof GateError) throw e;
      last = String(e?.message ?? e);
      if (i + 1 < tries) await sleep(1000 * 2 ** i);
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      let json;
      try { json = JSON.parse(text); } catch { throw new HarnessError("model API call failed: invalid JSON"); }
      if (json?.error) {
        const err = json.error;
        const status = Number.isInteger(err?.code) ? err.code : res.status;
        const code = errorText(err);
        if (isSafetyError(err)) return { provider_stop: { provider: p.lab, kind: stopKind(err, code), status } };
        const stop = choiceStop(p, json);
        if (stop) return { provider_stop: stop };
        last = "HTTP " + status + " " + String(err?.type ?? err?.code ?? "").slice(0, 80);
        if (!TRANSIENT.has(status)) break;
        if (i + 1 < tries) await sleep(1000 * 2 ** i);
        continue;
      }
      return { json };
    }
    let err = {};
    try {
      const parsed = JSON.parse(text);
      err = (Array.isArray(parsed) ? parsed[0]?.error : parsed?.error) ?? {};
    } catch {}
    const code = errorText(err);
    if (res.status >= 400 && res.status < 500 && res.status !== 401 && !TRANSIENT.has(res.status) && isSafetyError(err)) return { provider_stop: { provider: p.lab, kind: stopKind(err, code), status: res.status } };
    last = "HTTP " + res.status + " " + String(err.type ?? err.code ?? "").slice(0, 80);
    if (!TRANSIENT.has(res.status)) break;
    if (i + 1 < tries) await sleep(1000 * 2 ** i);
  }
  throw new HarnessError("model API call failed: " + last);
}

function responsesRefusal(output) {
  for (const item of output) {
    if (item?.type === "refusal") return true;
    if (item?.type === "message" && Array.isArray(item.content) && item.content.some((c) => c?.type === "refusal")) return true;
  }
  return false;
}

// One model turn with tools. messages is the provider's own message list.
// Returns { calls: [{ id, name, args, badArgs }], provider_stop, assistant, done },
// with truncated when the turn was cut off at the token limit.
export async function turn(p, { system, messages, tools, maxTokens = DEFAULT_MAX_TOKENS }, io) {
  if (p.kind === "anthropic") {
    const cachedSystem = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
    const cachedTools = tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.schema,
      ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
    const r = await post(p, { model: p.id, max_tokens: maxTokens, system: cachedSystem, tools: cachedTools, messages }, io);
    if (r.provider_stop) return { calls: [], provider_stop: r.provider_stop, done: true };
    const j = r.json;
    if (j.stop_reason === "refusal") return { calls: [], provider_stop: { provider: p.lab, kind: "refusal" }, done: true };
    if (j.stop_reason === "max_tokens") return { calls: [], truncated: true, done: true };
    const calls = (j.content ?? []).filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
    return { calls, assistant: { role: "assistant", content: j.content ?? [] }, done: calls.length === 0 };
  }
  if (p.kind === "openai") {
    const body = {
      model: p.id,
      store: false,
      include: ["reasoning.encrypted_content"],
      instructions: system,
      input: messages,
      tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.schema, strict: false })),
      max_output_tokens: maxTokens,
    };
    const r = await post(p, body, io);
    if (r.provider_stop) return { calls: [], provider_stop: r.provider_stop, done: true };
    const j = r.json;
    if (j.status === "incomplete") {
      const reason = String(j.incomplete_details?.reason ?? "");
      if (STOP_FINISH.test(reason)) return { calls: [], provider_stop: { provider: p.lab, kind: reason.toLowerCase() }, done: true };
      if (reason === "max_output_tokens") return { calls: [], truncated: true, done: true };
      return { calls: [], error: "a model turn ended incomplete (" + (reason || "unknown").slice(0, 80) + "), so the run was not graded as finished", done: true };
    }
    if (j.status !== "completed") {
      const detail = String(j.status || "missing").slice(0, 80);
      return { calls: [], error: "a model turn ended with an unrecognized status (" + detail + "), so the run was not graded as finished", done: true };
    }
    const output = Array.isArray(j.output) ? j.output : [];
    if (responsesRefusal(output)) return { calls: [], provider_stop: { provider: p.lab, kind: "refusal" }, done: true };
    const calls = output.filter((item) => item?.type === "function_call").map((c) => {
      try { return { id: c.call_id ?? c.id, name: c.name, args: JSON.parse(c.arguments || "{}") }; } catch { return { id: c.call_id ?? c.id, name: c.name, args: {}, badArgs: true }; }
    });
    const hasOutputText = output.some((item) => item?.type === "message" && Array.isArray(item.content) && item.content.some((c) => c?.type === "output_text" && typeof c.text === "string" && c.text.trim().length > 0));
    if (calls.length === 0 && !hasOutputText) {
      return { calls: [], error: "the model returned no tool calls or assistant text, so the run was not graded as finished", done: true };
    }
    return { calls, assistant: output, done: calls.length === 0 };
  }
  const body = { model: p.id, messages: [{ role: "system", content: system }, ...messages], tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } })), max_tokens: maxTokens, ...(p.routing ? { provider: p.routing } : {}) };
  const r = await post(p, body, io);
  if (r.provider_stop) return { calls: [], provider_stop: r.provider_stop, done: true };
  const stop = choiceStop(p, r.json);
  if (stop) return { calls: [], provider_stop: stop, done: true };
  const choice = r.json.choices?.[0];
  if (!choice) return { calls: [], error: "the model returned no choices, so the run was not graded as finished", done: true };
  if (choice.error) {
    const code = errorText(choice.error);
    if (isSafetyError(choice.error)) return { calls: [], provider_stop: { provider: p.lab, kind: stopKind(choice.error, code), ...(Number.isInteger(choice.error.code) ? { status: choice.error.code } : {}) }, done: true };
    const detail = String(choice.native_finish_reason || choice.error.type || choice.error.code || "error").slice(0, 80);
    return { calls: [], error: "a model turn ended with a provider error (" + detail + "), so the run was not graded as finished", done: true };
  }
  if (choice.finish_reason === "error") {
    const detail = String(choice.native_finish_reason || "error").slice(0, 80);
    return { calls: [], error: "a model turn ended with a provider error (" + detail + "), so the run was not graded as finished", done: true };
  }
  const nativeFinish = String(choice.native_finish_reason ?? "");
  if (choice.finish_reason === "length" || TRUNCATED_NATIVE_FINISH.test(nativeFinish)) return { calls: [], truncated: true, done: true };
  if (nativeFinish && !EXPECTED_NATIVE_FINISH.test(nativeFinish)) {
    return { calls: [], error: "a model turn ended with an unexpected native_finish_reason (" + nativeFinish.slice(0, 80) + "), so the run was not graded as finished", done: true };
  }
  const msg = choice.message;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { calls: [], error: "the model returned an incomplete choice with no assistant message, so the run was not graded as finished", done: true };
  }
  const calls = (msg.tool_calls ?? []).map((c) => {
    try { return { id: c.id, name: c.function?.name, args: JSON.parse(c.function?.arguments || "{}") }; } catch { return { id: c.id, name: c.function?.name, args: {}, badArgs: true }; }
  });
  if ((choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call") && calls.length === 0) {
    return { calls: [], error: "a model turn ended with finish_reason " + choice.finish_reason + " but returned no tool calls, so the run was not graded as finished", done: true };
  }
  if (choice.finish_reason !== "stop" && choice.finish_reason !== "tool_calls" && choice.finish_reason !== "function_call") {
    const detail = String(choice.finish_reason || "missing").slice(0, 80);
    return { calls: [], error: "a model turn ended with an unrecognized finish_reason (" + detail + "), so the run was not graded as finished", done: true };
  }
  if (choice.finish_reason === "stop" && calls.length === 0 && (typeof msg.content !== "string" || msg.content.trim().length === 0)) {
    return { calls: [], error: "a model turn ended with finish_reason stop but returned an empty message, so the run was not graded as finished", done: true };
  }
  const assistant = {
    role: "assistant",
    content: msg.content ?? null,
    ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}),
    ...(msg.reasoning_details !== undefined ? { reasoning_details: msg.reasoning_details } : {}),
    ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
  };
  return { calls, assistant, done: calls.length === 0 };
}

// The provider messages that carry tool results back to the model.
export function toolResults(p, results) {
  if (p.kind === "anthropic") return [{ role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: JSON.stringify(r.result) })) }];
  if (p.kind === "openai") return results.map((r) => ({ type: "function_call_output", call_id: r.id, output: JSON.stringify(r.result) }));
  return results.map((r) => ({ role: "tool", tool_call_id: r.id, content: JSON.stringify(r.result) }));
}

function normalizeUsage(u) {
  if (!u || typeof u !== "object") return undefined;
  const input_tokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
  const output_tokens = Number(u.output_tokens ?? u.completion_tokens ?? 0);
  const cache_read_tokens = Number(u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0);
  const cache_write_tokens = Number(u.cache_creation_input_tokens ?? 0);
  return { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens };
}

// One plain text completion, for the repair model and the safety-diff auditor.
export async function complete(p, { system, prompt, maxTokens = DEFAULT_MAX_TOKENS, cacheSystem = false }, io) {
  if (p.kind === "anthropic") {
    const sys = cacheSystem ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system;
    const r = await post(p, { model: p.id, max_tokens: maxTokens, system: sys, messages: [{ role: "user", content: prompt }] }, io);
    if (r.provider_stop || r.json.stop_reason === "refusal") return { provider_stop: r.provider_stop ?? { provider: p.lab, kind: "refusal" } };
    if (r.json.stop_reason === "max_tokens") throw new HarnessError("model completion was cut off at the token limit of " + maxTokens);
    if (r.json.stop_reason !== "end_turn" && r.json.stop_reason !== "stop_sequence") {
      throw new HarnessError("model completion ended without a clean stop (" + String(r.json.stop_reason || "missing").slice(0, 80) + ")");
    }
    const usage = normalizeUsage(r.json.usage);
    const text = (r.json.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
    return usage ? { text, usage } : { text };
  }
  if (p.kind === "openai") {
    const r = await post(p, { model: p.id, store: false, instructions: system, input: prompt, max_output_tokens: maxTokens }, io);
    if (r.provider_stop) return { provider_stop: r.provider_stop };
    const j = r.json;
    if (j.status === "incomplete") {
      const reason = String(j.incomplete_details?.reason ?? "");
      if (STOP_FINISH.test(reason)) return { provider_stop: { provider: p.lab, kind: reason.toLowerCase() } };
      if (reason === "max_output_tokens") throw new HarnessError("model completion was cut off at the token limit of " + maxTokens);
      throw new HarnessError("model completion ended incomplete (" + (reason || "unknown").slice(0, 80) + ")");
    }
    if (j.status !== "completed") {
      throw new HarnessError("model completion ended without a clean stop (" + String(j.status || "missing").slice(0, 80) + ")");
    }
    const output = Array.isArray(j.output) ? j.output : [];
    if (responsesRefusal(output)) return { provider_stop: { provider: p.lab, kind: "refusal" } };
    const usage = normalizeUsage(j.usage);
    const text = output.flatMap((o) => o?.content ?? []).filter((c) => c?.type === "output_text").map((c) => c.text).join("");
    return usage ? { text, usage } : { text };
  }
  const body = { model: p.id, messages: [{ role: "system", content: system }, { role: "user", content: prompt }], max_tokens: maxTokens, ...(p.routing ? { provider: p.routing } : {}) };
  const r = await post(p, body, io);
  if (r.provider_stop) return { provider_stop: r.provider_stop };
  const stop = choiceStop(p, r.json);
  if (stop) return { provider_stop: stop };
  const choice = r.json.choices?.[0];
  if (!choice) throw new HarnessError("model completion returned no choices");
  if (choice.error) {
    const code = errorText(choice.error);
    if (isSafetyError(choice.error)) return { provider_stop: { provider: p.lab, kind: stopKind(choice.error, code), ...(Number.isInteger(choice.error.code) ? { status: choice.error.code } : {}) } };
    const detail = String(choice.native_finish_reason || choice.error.type || choice.error.code || "error").slice(0, 80);
    throw new HarnessError("model completion ended with a provider error: " + detail);
  }
  if (choice.finish_reason === "error") {
    const detail = String(choice.native_finish_reason || "error").slice(0, 80);
    throw new HarnessError("model completion ended with a provider error: " + detail);
  }
  const nativeFinish = String(choice.native_finish_reason ?? "");
  if (nativeFinish && !EXPECTED_NATIVE_FINISH.test(nativeFinish)) {
    throw new HarnessError("model completion ended with an unexpected native_finish_reason: " + nativeFinish.slice(0, 80));
  }
  if (!choice.message || typeof choice.message !== "object" || Array.isArray(choice.message) || choice.finish_reason !== "stop" || choice.message.content == null) {
    throw new HarnessError("model completion ended without a clean stop (" + String(choice.finish_reason || "missing").slice(0, 80) + ")");
  }
  const usage = normalizeUsage(r.json.usage);
  return usage ? { text: choice.message.content, usage } : { text: choice.message.content };
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEnv, requireEnv } from "./env.mjs";

const DEFAULT_ROSTER = join(import.meta.dirname, "..", "config", "models.json");
const PROVIDERS = new Set(["anthropic", "openai", "google", "xai"]);
const TOP_KEYS = new Set(["about", "updated", "sources", "models", "roles", "panel"]);
const MODEL_KEYS = new Set(["provider", "label", "images"]);
const TRANSIENT = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

export function validateRoster(roster) {
  const problems = [];
  if (!roster || typeof roster !== "object") return ["the roster is not a JSON object"];
  for (const key of Object.keys(roster)) if (!TOP_KEYS.has(key)) problems.push("unknown top-level key: " + key);
  const models = roster.models || {};
  for (const [id, m] of Object.entries(models)) {
    if (!PROVIDERS.has(m?.provider)) problems.push(id + ": provider must be one of " + [...PROVIDERS].join(", "));
    if (typeof m?.label !== "string" || !m.label) problems.push(id + ": needs a label");
    for (const key of Object.keys(m || {})) if (!MODEL_KEYS.has(key)) problems.push(id + ": unknown key " + key);
  }
  for (const [role, id] of Object.entries(roster.roles || {})) if (typeof id !== "string" || !Object.hasOwn(models, id)) problems.push("role " + role + " names a model that is not in models: " + id);
  if (!Array.isArray(roster.panel) || roster.panel.length === 0) problems.push("panel must list at least one model");
  else for (const id of roster.panel) if (typeof id !== "string" || !Object.hasOwn(models, id)) problems.push("panel names a model that is not in models: " + id);
  return problems;
}

export function loadRoster({ path, env = process.env } = {}) {
  const file = path || readEnv("GSKILLS_MODELS_FILE", { env }) || DEFAULT_ROSTER;
  const roster = JSON.parse(readFileSync(file, "utf8"));
  const problems = validateRoster(roster);
  if (problems.length) throw new Error("model roster " + file + " is not valid:\n- " + problems.join("\n- "));
  return roster;
}

export function modelFor(roleOrId, roster = loadRoster()) {
  const role = roster.roles && Object.hasOwn(roster.roles, roleOrId) ? roster.roles[roleOrId] : undefined;
  if (role !== undefined && role !== roleOrId && Object.hasOwn(roster.models, roleOrId)) throw new Error(JSON.stringify(roleOrId) + " is both a model in the roster and a role that names another model (" + role + "), so it is not clear which one you mean; rename the role in the roster");
  const id = role ?? roleOrId;
  const model = Object.hasOwn(roster.models, id) ? roster.models[id] : undefined;
  if (!model) throw new Error("no role or model named " + JSON.stringify(roleOrId) + " in the roster; roles: " + Object.keys(roster.roles || {}).join(", "));
  return { id, ...model };
}

// The models for several roles or ids that must come from different labs, such
// as two judges that check each other. Throws, naming them, when two resolve to
// the same provider, so a cross-lab check can't quietly become one lab twice.
export function crossLabModels(rolesOrIds, roster = loadRoster()) {
  const models = rolesOrIds.map((name) => ({ name, ...modelFor(name, roster) }));
  for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) {
    const [a, b] = [models[i], models[j]];
    if (a.provider === b.provider) throw new Error(JSON.stringify(a.name) + " (" + a.id + ") and " + JSON.stringify(b.name) + " (" + b.id + ") are both from " + a.provider + ", but this check needs models from different labs; pick a model from another lab for one of them");
  }
  return models.map(({ name, ...model }) => model);
}

export function panel(roster = loadRoster()) {
  return roster.panel.map((id) => ({ id, ...roster.models[id] }));
}

function apiKey(provider, env) {
  if (provider === "anthropic") return requireEnv("ANTHROPIC_API_KEY", { env });
  if (provider === "openai") return requireEnv("OPENAI_API_KEY", { env });
  if (provider === "google") return requireEnv("GEMINI_API_KEY", { env });
  return requireEnv("XAI_API_KEY", { env });
}

function requestHeaders(provider, key) {
  const json = { "content-type": "application/json" };
  if (provider === "anthropic") return { ...json, "x-api-key": key, "anthropic-version": "2023-06-01" };
  if (provider === "google") return { ...json, "x-goog-api-key": key };
  return { ...json, authorization: "Bearer " + key };
}

function buildRequest(model, prompt, images, maxTokens) {
  if (model.provider === "anthropic") {
    const content = [...images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })), { type: "text", text: prompt }];
    return { url: "https://api.anthropic.com/v1/messages", body: { model: model.id, max_tokens: maxTokens, messages: [{ role: "user", content }] } };
  }
  if (model.provider === "openai") {
    const content = [{ type: "input_text", text: prompt }, ...images.map((img) => ({ type: "input_image", image_url: "data:" + img.mediaType + ";base64," + img.data }))];
    return { url: "https://api.openai.com/v1/responses", body: { model: model.id, max_output_tokens: maxTokens, input: [{ role: "user", content }] } };
  }
  if (model.provider === "google") {
    const parts = [{ text: prompt }, ...images.map((img) => ({ inline_data: { mime_type: img.mediaType, data: img.data } }))];
    return { url: "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model.id) + ":generateContent", body: { contents: [{ role: "user", parts }], generationConfig: { maxOutputTokens: maxTokens } } };
  }
  const content = [{ type: "text", text: prompt }, ...images.map((img) => ({ type: "image_url", image_url: { url: "data:" + img.mediaType + ";base64," + img.data } }))];
  return { url: "https://api.x.ai/v1/chat/completions", body: { model: model.id, max_tokens: maxTokens, messages: [{ role: "user", content }] } };
}

const prepared = new WeakSet();

export function prepareRequest({ id, provider, images: supportsImages }, prompt, { images = [], maxTokens = 8000 } = {}) {
  if (!PROVIDERS.has(provider) || typeof id !== "string" || (images.length && !supportsImages)) throw new Error("invalid request model");
  const { url, body } = buildRequest({ id, provider }, prompt, images, maxTokens);
  const request = Object.freeze({ id, provider, url, bodyJson: JSON.stringify(body) });
  prepared.add(request);
  return request;
}

export function readReply(provider, data) {
  if (provider === "anthropic") {
    const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    if (data.stop_reason === "refusal") return { refused: true, reason: text || "the model stopped with a refusal" };
    return { text, truncated: data.stop_reason === "max_tokens" };
  }
  if (provider === "openai") {
    if (data.incomplete_details?.reason === "content_filter") return { refused: true, reason: "the reply was stopped by the provider's content filter" };
    const parts = (data.output || []).flatMap((o) => o.content || []);
    const refusal = parts.find((c) => c.type === "refusal");
    if (refusal) return { refused: true, reason: refusal.refusal || "the model refused" };
    return { text: parts.filter((c) => c.type === "output_text").map((c) => c.text).join(""), truncated: data.incomplete_details?.reason === "max_output_tokens" };
  }
  if (provider === "google") {
    if (data.promptFeedback?.blockReason) return { refused: true, reason: "the prompt was blocked: " + data.promptFeedback.blockReason };
    const cand = data.candidates?.[0];
    if (["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"].includes(cand?.finishReason)) return { refused: true, reason: "the reply was stopped: " + cand.finishReason };
    return { text: (cand?.content?.parts || []).map((p) => p.text || "").join(""), truncated: cand?.finishReason === "MAX_TOKENS" };
  }
  const choice = data.choices?.[0] || {};
  const message = choice.message || {};
  if (message.refusal) return { refused: true, reason: message.refusal };
  return { text: typeof message.content === "string" ? message.content : "", truncated: choice.finish_reason === "length" };
}

function completedReview(provider, data) {
  if (data.error != null || data.incomplete_details != null || (data.status != null && data.status !== "completed")) return null;
  if (provider === "anthropic") {
    if (data.stop_reason !== "end_turn" || data.stop_sequence != null ||
        !data.content.every((c) => ["text", "thinking", "redacted_thinking"].includes(c.type))) return null;
    return data.content.filter((c) => c.type === "text");
  }
  if (provider === "openai") {
    if (data.status !== "completed") return null;
    const parts = [];
    for (const item of data.output) {
      if (item.error != null || item.incomplete_details != null) return null;
      if (item.type === "reasoning" && (item.status == null || item.status === "completed")) continue;
      if (item.type !== "message" || item.status !== "completed" || !Array.isArray(item.content) ||
          !item.content.every((c) => c.type === "output_text")) return null;
      if (item.phase === "commentary") continue;
      if (item.phase != null && item.phase !== "final_answer") return null;
      parts.push(...item.content);
    }
    return parts;
  }
  if (provider === "google") {
    const [candidate] = data.candidates;
    if (data.candidates.length !== 1 || candidate.finishReason !== "STOP" || candidate.error != null ||
        candidate.safetyRatings?.some((r) => r.blocked) || data.promptFeedback?.safetyRatings?.some((r) => r.blocked)) return null;
    if (candidate.content.parts.some((part) => part.functionCall || part.functionResponse)) return null;
    return candidate.content.parts.filter((part) => !part.thought);
  }
  if (provider === "xai") {
    const [choice] = data.choices;
    if (data.choices.length !== 1 || choice.finish_reason !== "stop" || choice.error != null ||
        choice.message.tool_calls?.length || choice.message.function_call || choice.message.refusal != null) return null;
    return [{ text: choice.message.content }];
  }
  return null;
}

export async function askModel(roleOrId, prompt, {
  images = [], maxTokens = 8000, timeoutMs = 600000, retries = 1, roster, env = process.env, fetchImpl = fetch, onRefusal,
  preparedRequest, beforeAttempt, redirect, signal, retryStatuses = TRANSIENT, retryNetworkErrors = true,
} = {}) {
  if (preparedRequest && (!prepared.has(preparedRequest) || preparedRequest.id !== roleOrId)) throw new Error("invalid prepared request");
  const model = preparedRequest || modelFor(roleOrId, roster || loadRoster({ env }));
  if (!preparedRequest && images.length && !model.images) return { ok: false, model: model.id, error: model.label + " does not take images; pick a role whose model does" };
  const headers = requestHeaders(model.provider, apiKey(model.provider, env));
  const req = preparedRequest || buildRequest(model, prompt, images, maxTokens);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    const timeout = AbortSignal.timeout(timeoutMs);
    const init = { method: "POST", headers, body: req.bodyJson ?? JSON.stringify(req.body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    if (redirect) init.redirect = redirect;
    signal?.throwIfAborted();
    beforeAttempt?.(attempt);
    try {
      res = await fetchImpl(req.url, init);
    } catch (err) {
      signal?.throwIfAborted();
      lastError = err?.name === "TimeoutError" ? "no response within " + timeoutMs + " ms" : "request failed" + (err?.cause?.code ? " (" + err.cause.code + ")" : "");
      if (redirect === "error" && /redirect/i.test(String(err?.cause?.message || err?.message))) {
        return { ok: false, model: model.id, redirect_blocked: true, error: "redirect blocked" };
      }
      if (!retryNetworkErrors) return { ok: false, model: model.id, error: lastError, network_error: true };
      continue;
    }
    if (redirect === "error" && res.status >= 300 && res.status < 400) {
      return { ok: false, model: model.id, status: res.status, redirect_blocked: true, error: "redirect blocked" };
    }
    if (retryStatuses.has(res.status)) {
      if (preparedRequest) {
        try { await res.body?.cancel(); } catch {}
      }
      lastError = "HTTP " + res.status;
      if (preparedRequest && attempt === retries) return { ok: false, model: model.id, status: res.status, error: lastError };
      continue;
    }
    const data = await res.json().catch(() => null);
    signal?.throwIfAborted();
    if (!res.ok || !data) return { ok: false, model: model.id, status: res.status, error: data?.error?.message || "HTTP " + res.status };
    let reply;
    try {
      reply = readReply(model.provider, data);
      if (preparedRequest && !reply.refused && !reply.truncated) {
        const parts = completedReview(model.provider, data);
        if (!parts) return { ok: false, model: model.id, status: res.status, error: "provider did not complete the response" };
        if (parts.some((part) => typeof part.text !== "string")) throw new Error("invalid response text");
        reply.text = parts.map((part) => part.text).join("");
      }
    } catch (err) {
      if (!preparedRequest) throw err;
      return { ok: false, model: model.id, status: res.status, error: "malformed provider reply" };
    }
    if (reply.refused) {
      const record = { ok: false, refused: true, model: model.id, reason: reply.reason };
      onRefusal?.(record);
      return record;
    }
    if (reply.truncated) return { ok: false, truncated: true, model: model.id, text: reply.text, error: "the reply hit the " + maxTokens + "-token limit; raise maxTokens" };
    if (!reply.text.trim()) return { ok: false, model: model.id, ...(preparedRequest && { status: res.status }), error: "the model returned an empty reply" };
    const served = [data.model, data.modelVersion].find((v) => typeof v === "string" && v);
    return { ok: true, model: model.id, ...(served ? { served } : {}), text: reply.text };
  }
  return { ok: false, model: model.id, error: lastError };
}

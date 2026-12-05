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

function buildRequest(model, prompt, images, maxTokens, key) {
  const json = { "content-type": "application/json" };
  if (model.provider === "anthropic") {
    const content = [...images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })), { type: "text", text: prompt }];
    return { url: "https://api.anthropic.com/v1/messages", headers: { ...json, "x-api-key": key, "anthropic-version": "2023-06-01" }, body: { model: model.id, max_tokens: maxTokens, messages: [{ role: "user", content }] } };
  }
  if (model.provider === "openai") {
    const content = [{ type: "input_text", text: prompt }, ...images.map((img) => ({ type: "input_image", image_url: "data:" + img.mediaType + ";base64," + img.data }))];
    return { url: "https://api.openai.com/v1/responses", headers: { ...json, authorization: "Bearer " + key }, body: { model: model.id, max_output_tokens: maxTokens, input: [{ role: "user", content }] } };
  }
  if (model.provider === "google") {
    const parts = [{ text: prompt }, ...images.map((img) => ({ inline_data: { mime_type: img.mediaType, data: img.data } }))];
    return { url: "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model.id) + ":generateContent", headers: { ...json, "x-goog-api-key": key }, body: { contents: [{ role: "user", parts }], generationConfig: { maxOutputTokens: maxTokens } } };
  }
  const content = [{ type: "text", text: prompt }, ...images.map((img) => ({ type: "image_url", image_url: { url: "data:" + img.mediaType + ";base64," + img.data } }))];
  return { url: "https://api.x.ai/v1/chat/completions", headers: { ...json, authorization: "Bearer " + key }, body: { model: model.id, max_tokens: maxTokens, messages: [{ role: "user", content }] } };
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

export async function askModel(roleOrId, prompt, { images = [], maxTokens = 8000, timeoutMs = 600000, retries = 1, roster, env = process.env, fetchImpl = fetch, onRefusal } = {}) {
  const model = modelFor(roleOrId, roster || loadRoster({ env }));
  if (images.length && !model.images) return { ok: false, model: model.id, error: model.label + " does not take images; pick a role whose model does" };
  const req = buildRequest(model, prompt, images, maxTokens, apiKey(model.provider, env));
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetchImpl(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      lastError = err?.name === "TimeoutError" ? "no response within " + timeoutMs + " ms" : "request failed" + (err?.cause?.code ? " (" + err.cause.code + ")" : "");
      continue;
    }
    if (TRANSIENT.has(res.status)) { lastError = "HTTP " + res.status; continue; }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) return { ok: false, model: model.id, status: res.status, error: data?.error?.message || "HTTP " + res.status };
    const reply = readReply(model.provider, data);
    if (reply.refused) {
      const record = { ok: false, refused: true, model: model.id, reason: reply.reason };
      onRefusal?.(record);
      return record;
    }
    if (reply.truncated) return { ok: false, truncated: true, model: model.id, text: reply.text, error: "the reply hit the " + maxTokens + "-token limit; raise maxTokens" };
    if (!reply.text.trim()) return { ok: false, model: model.id, error: "the model returned an empty reply" };
    const served = [data.model, data.modelVersion].find((v) => typeof v === "string" && v);
    return { ok: true, model: model.id, ...(served ? { served } : {}), text: reply.text };
  }
  return { ok: false, model: model.id, error: lastError };
}

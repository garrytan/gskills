import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadRoster, validateRoster, modelFor, panel, askModel, crossLabModels, prepareRequest } from "../../lib/models.mjs";
import { MissingEnvError } from "../../lib/env.mjs";

const roster = loadRoster({ env: {} });
const KEYS = { ANTHROPIC_API_KEY: "test-a", OPENAI_API_KEY: "test-o", GEMINI_API_KEY: "test-g", XAI_API_KEY: "test-x" };

test("prepared requests pin provider, model, URL and bytes without publishing authorization headers", async () => {
  const model = { id: "sample-reader", provider: "anthropic" };
  const preparedRequest = prepareRequest(model, "first", { maxTokens: 12000 });
  expect(Object.isFrozen(preparedRequest)).toBe(true);
  expect(Object.keys(preparedRequest).sort()).toEqual(["bodyJson", "id", "provider", "url"]);
  model.provider = "openai";
  const calls = [], attempts = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init.body, init.headers["x-api-key"], init.redirect]);
    return calls.length === 1 ? new Response(null, { status: 429 }) : Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "read" }] });
  };
  const opts = { preparedRequest, env: KEYS, fetchImpl, redirect: "error", beforeAttempt: (n) => attempts.push(n) };
  expect((await askModel(model.id, "changed", opts)).text).toBe("read");
  expect(attempts).toEqual([0, 1]);
  expect(calls[0]).toEqual(["https://api.anthropic.com/v1/messages", preparedRequest.bodyJson, KEYS.ANTHROPIC_API_KEY, "error"]);
  expect(calls[1]).toEqual(calls[0]);
  await expect(askModel(model.id, "", { ...opts, preparedRequest: { ...preparedRequest } })).rejects.toThrow("invalid prepared request");
  await expect(askModel(model.id, "", { ...opts, beforeAttempt: () => { throw new Error("stop"); } })).rejects.toThrow("stop");
  expect(calls).toHaveLength(2);
});

test("other consumers retain network and HTTP retries, ordinary redirect handling and unmodified provider errors", async () => {
  const calls = [];
  const message = "provider detail ".repeat(30);
  const fetchImpl = async (_, init) => {
    calls.push(Object.hasOwn(init, "redirect"));
    if (calls.length === 1) throw new Error("offline");
    if (calls.length === 2) return new Response(null, { status: 500 });
    return Response.json({ error: { message } }, { status: 400 });
  };
  expect((await askModel("writer", "hello", { env: KEYS, roster, retries: 2, fetchImpl })).error).toBe(message);
  expect(calls).toEqual([false, false, false]);
});

function stub(...replies) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const [status, body] = replies[Math.min(calls.length - 1, replies.length - 1)];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { impl, calls };
}

test("the shipped roster is valid and every role and panel seat is a listed model", () => {
  expect(validateRoster(roster)).toEqual([]);
  for (const id of Object.values(roster.roles)) expect(roster.models[id]).toBeDefined();
  expect(panel(roster).length).toBeGreaterThanOrEqual(3);
  expect(new Set(panel(roster).map((m) => m.provider)).size).toBe(panel(roster).length);
  expect(modelFor("judge", roster)).toEqual({ id: "gpt-6.3-astra", provider: "openai", label: "GPT-6.3 Astra", images: true });
  expect(panel(roster).map((m) => m.id)).toEqual(["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-carbon", "grok-4.7"]);
  expect(modelFor("writer", roster).id).toBe("claude-opus-5-5");
  expect(modelFor("reviewer", roster).id).toBe("gpt-6.2-sol");
  expect(modelFor("vision", roster).id).toBe("gemini-4-carbon");
  expect(modelFor("fast", roster).id).toBe("gemini-4-hydrogen");
  expect(modelFor("gpt-6.2-astra", roster)).toEqual({ id: "gpt-6.2-astra", provider: "openai", label: "GPT-6.2 Astra", images: true });
});

test("the roster format has no place for a second model per role", () => {
  for (const extra of [{ fallback: "x" }, { failover: {} }, { on_refusal: "x" }]) expect(validateRoster({ ...roster, ...extra }).join(" ")).toContain("unknown top-level key");
  const model = { ...roster.models["gpt-6.2-sol"], backup: "grok-4.7" };
  expect(validateRoster({ ...roster, models: { ...roster.models, "gpt-6.2-sol": model } }).join(" ")).toContain("unknown key backup");
  expect(validateRoster({ ...roster, roles: { writer: ["a", "b"] } }).length).toBeGreaterThan(0);
});

test("modelFor takes a role or an id", () => {
  expect(modelFor("writer", roster).id).toBe(roster.roles.writer);
  expect(modelFor("grok-4.7", roster).provider).toBe("xai");
  expect(() => modelFor("nobody", roster)).toThrow("no role or model");
});

test("GSKILLS_MODELS_FILE points at a user's own roster", () => {
  const file = join(mkdtempSync(join(tmpdir(), "gskills-roster-")), "models.json");
  writeFileSync(file, JSON.stringify({ models: { "m-1": { provider: "openai", label: "M1" } }, roles: { writer: "m-1", judge: "m-1" }, panel: ["m-1"] }));
  const custom = loadRoster({ env: { GSKILLS_MODELS_FILE: file } });
  expect(custom.roles.writer).toBe("m-1");
  expect(modelFor("judge", custom).id).toBe("m-1");
  expect(panel(custom).map((m) => m.id)).toEqual(["m-1"]);
  writeFileSync(file, JSON.stringify({ models: {}, roles: { writer: "m-2" }, panel: [] }));
  expect(() => loadRoster({ env: { GSKILLS_MODELS_FILE: file } })).toThrow("not valid");
});

const REFUSALS = {
  "claude-opus-5-5": { stop_reason: "refusal", content: [] },
  "gpt-6.2-sol": { output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't help with that." }] }] },
  "gemini-4-carbon": { candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] },
  "grok-4.7": { choices: [{ message: { content: null, refusal: "Declined." } }] },
};

for (const [id, body] of Object.entries(REFUSALS)) {
  test("a refusal from " + id + " is recorded and ends the call after one request", async () => {
    const { impl, calls } = stub([200, body], [200, {}]);
    const seen = [];
    const r = await askModel(id, "hello", { roster, env: KEYS, fetchImpl: impl, retries: 3, onRefusal: (rec) => seen.push(rec) });
    expect(r).toMatchObject({ ok: false, refused: true, model: id });
    expect(typeof r.reason).toBe("string");
    expect(seen).toEqual([r]);
    expect(calls).toHaveLength(1);
  });
}

test("an OpenAI reply stopped by its content filter counts as a refusal", async () => {
  const { impl, calls } = stub([200, { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }] }]);
  const r = await askModel("judge", "hello", { roster, env: KEYS, fetchImpl: impl, retries: 3 });
  expect(r).toMatchObject({ ok: false, refused: true, model: roster.roles.judge });
  expect(calls).toHaveLength(1);
});

test("network error messages, which can hold request headers, are not passed through", async () => {
  const impl = async () => { throw new TypeError("invalid header value test-a"); };
  const r = await askModel("writer", "hello", { roster, env: KEYS, fetchImpl: impl, retries: 0 });
  expect(r.error).toBe("request failed");
  expect(JSON.stringify(r)).not.toContain("test-a");
});

test("a reply cut off at the token limit, or empty, is not a success", async () => {
  const cases = [
    ["claude-opus-5-5", { stop_reason: "max_tokens", content: [{ type: "text", text: "part" }] }],
    ["gpt-6.2-sol", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }],
    ["gemini-4-carbon", { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }] }],
    ["grok-4.7", { choices: [{ finish_reason: "length", message: { content: "part" } }] }],
  ];
  for (const [id, body] of cases) {
    const { impl } = stub([200, body]);
    expect(await askModel(id, "hello", { roster, env: KEYS, fetchImpl: impl })).toMatchObject({ ok: false, truncated: true, model: id });
  }
  const { impl } = stub([200, { content: [], stop_reason: "end_turn" }]);
  expect((await askModel("writer", "hello", { roster, env: KEYS, fetchImpl: impl })).error).toContain("empty reply");
});

test("role and model lookups ignore inherited object keys", () => {
  expect(() => modelFor("constructor", roster)).toThrow("no role or model");
  expect(validateRoster({ ...roster, roles: { writer: "toString" } }).length).toBeGreaterThan(0);
});

test("a passing outage is retried on the same model only", async () => {
  const { impl, calls } = stub([503, {}], [200, { content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" }]);
  const r = await askModel("writer", "hello", { roster, env: KEYS, fetchImpl: impl });
  expect(r).toEqual({ ok: true, model: roster.roles.writer, text: "hi" });
  expect(calls).toHaveLength(2);
  expect(new Set(calls.map((c) => c.url + " " + c.body.model)).size).toBe(1);
});

test("each provider's reply text is read", async () => {
  const replies = {
    "gpt-6.3-astra": { output: [{ type: "message", content: [{ type: "output_text", text: "o" }] }] },
    "gemini-4-hydrogen": { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "g" }] } }] },
    "grok-4.7": { choices: [{ message: { content: "x" } }] },
  };
  for (const [id, body] of Object.entries(replies)) {
    const { impl } = stub([200, body]);
    expect((await askModel(id, "hello", { roster, env: KEYS, fetchImpl: impl })).text.length).toBe(1);
  }
});

test("ordinary callers still read text without the essay review completion contract", async () => {
  for (const [id, body] of [
    ["claude-opus-5-5", { stop_reason: "pause_turn", content: [{ type: "text", text: "partial" }] }],
    ["gpt-6.3-astra", { status: "in_progress", output: [{ content: [{ type: "output_text", text: "partial" }] }] }],
    ["gemini-4-hydrogen", { candidates: [{ finishReason: "OTHER", content: { parts: [{ text: "partial" }] } }] }],
    ["grok-4.7", { choices: [{ finish_reason: "content_filter", message: { content: "partial" } }] }],
  ]) {
    const { impl, calls } = stub([200, body]);
    expect(await askModel(id, "hello", { roster, env: KEYS, fetchImpl: impl })).toEqual({ ok: true, model: id, text: "partial" });
    expect(calls).toHaveLength(1);
  }
});

test("images are sent in each provider's format", async () => {
  const img = { mediaType: "image/png", data: "iVBORw0KGgo=" };
  const { impl, calls } = stub([200, { candidates: [{ content: { parts: [{ text: "ok" }] } }] }]);
  await askModel("vision", "describe", { images: [img], roster, env: KEYS, fetchImpl: impl });
  expect(JSON.stringify(calls[0].body)).toContain("inline_data");
  for (const [id, mark] of [["claude-opus-5-5", '"type":"image"'], ["gpt-6.2-sol", '"type":"input_image"'], ["grok-4.7", '"type":"image_url"']]) {
    const s = stub([200, {}]);
    await askModel(id, "describe", { images: [img], roster, env: KEYS, fetchImpl: s.impl });
    expect(JSON.stringify(s.calls[0].body)).toContain(mark);
  }
});

test("a missing provider key is named", async () => {
  await expect(askModel("writer", "hello", { roster, env: {}, fetchImpl: stub([200, {}]).impl })).rejects.toBeInstanceOf(MissingEnvError);
});

test("preparedRequest skips the roster image check even when images are passed to askModel", async () => {
  const img = { mediaType: "image/png", data: "iVBORw0KGgo=" };
  const model = { id: "sample-vision", provider: "anthropic", images: true };
  const preparedRequest = prepareRequest(model, "describe", { images: [img], maxTokens: 1024 });
  const { impl, calls } = stub([200, { stop_reason: "end_turn", content: [{ type: "text", text: "seen" }] }]);
  const res = await askModel(model.id, "ignored", { preparedRequest, images: [img], env: KEYS, fetchImpl: impl });
  expect(res).toEqual({ ok: true, model: model.id, text: "seen" });
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0].body)).toContain('"type":"image"');
  const noImgRoster = { models: { "text-only": { provider: "openai", label: "Text Only" } }, roles: { writer: "text-only", judge: "text-only" }, panel: ["text-only"] };
  const rejected = await askModel("text-only", "describe", { images: [img], roster: noImgRoster, env: KEYS, fetchImpl: impl });
  expect(rejected).toEqual({ ok: false, model: "text-only", error: "Text Only does not take images; pick a role whose model does" });
});

test("the roster file and helper hold no second-choice route", () => {
  const text = readFileSync(new URL("../../config/models.json", import.meta.url), "utf8") + readFileSync(new URL("../../lib/models.mjs", import.meta.url), "utf8");
  for (const word of ["fallback", "failover", "backup", "alternate"]) expect(text.toLowerCase()).not.toContain(word);
});

test("a role named like a different model is refused instead of quietly sending work to the role's lab", () => {
  const shadowed = { ...roster, roles: { ...roster.roles, "gpt-6.3-astra": "claude-opus-5-5", "grok-4.7": "grok-4.7" } };
  expect(() => modelFor("gpt-6.3-astra", shadowed)).toThrow("both a model in the roster and a role");
  expect(modelFor("grok-4.7", shadowed).id).toBe("grok-4.7");
  expect(modelFor("writer", shadowed).id).toBe(roster.roles.writer);
});

test("crossLabModels returns models from different labs and names the pair that share one", () => {
  expect(crossLabModels(["writer", "judge"], roster).map((m) => m.provider)).toEqual(["anthropic", "openai"]);
  expect(crossLabModels(["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-carbon"], roster).map((m) => m.id)).toEqual(["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-carbon"]);
  expect(() => crossLabModels(["judge", "reviewer"], roster)).toThrow('"judge" (gpt-6.3-astra) and "reviewer" (gpt-6.2-sol) are both from openai');
  const aliased = { ...roster, roles: { ...roster.roles, judge: "claude-opus-5-5" } };
  expect(() => crossLabModels(["writer", "judge"], aliased)).toThrow("both from anthropic");
});

test("a reply names the model the provider says served it, and nothing when the provider says nothing", async () => {
  const served = stub([200, { model: "provider-model-2026-01", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" }]);
  expect(await askModel("writer", "hello", { roster, env: KEYS, fetchImpl: served.impl, retries: 0 })).toMatchObject({ ok: true, served: "provider-model-2026-01" });
  const silent = stub([200, { content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" }]);
  expect((await askModel("writer", "hello", { roster, env: KEYS, fetchImpl: silent.impl, retries: 0 })).served).toBeUndefined();
});

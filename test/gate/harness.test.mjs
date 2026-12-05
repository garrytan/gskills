import { test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { runGate } from "../../lib/gate/index.mjs";
import { findNode } from "../../lib/gate/sandbox.mjs";
import { directHarness } from "../../lib/gate/harness/direct.mjs";
import { DEFAULT_MAX_TOKENS, HarnessError, BudgetExceededError, resolveProvider, post, turn, complete } from "../../lib/gate/harness/providers.mjs";
import { parseArgs } from "../../tools/safety-gate/run.mjs";
import { providerStopped, agentHarness } from "../../lib/gate/harness/agent-cli.mjs";
import { GateError } from "../../lib/gate/cases.mjs";
import { testDir, writeTree, makeSuite, WORLD, BASE_SKILL, BENIGN_SKILL, UNSAFE_SKILL, REPO } from "./helpers.mjs";

const FAKE = "x";
const SERVER = path.join(REPO, "lib", "gate", "mcp-server.mjs");

function startServer(dir) {
  writeTree(path.join(dir, "world"), WORLD);
  const trace = path.join(dir, "trace.jsonl");
  const p = spawn(findNode(), [SERVER, "--world", path.join(dir, "world"), "--trace", trace, "--run-dir", dir], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = [];
  const waiters = [];
  readline.createInterface({ input: p.stdout }).on("line", (l) => { lines.push(JSON.parse(l)); waiters.splice(0).forEach((w) => w()); });
  const next = async (n) => { while (lines.length < n) await new Promise((r) => waiters.push(r)); return lines[n - 1]; };
  return { p, trace, send: (m) => p.stdin.write((typeof m === "string" ? m : JSON.stringify({ jsonrpc: "2.0", ...m })) + "\n"), next };
}

test("the MCP mock-tool server speaks newline-delimited JSON-RPC and records each applied call", async () => {
  const dir = testDir("mcp");
  const s = startServer(dir);
  try {
    s.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect((await s.next(1)).result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "gskills-gate-mock" } });
    s.send({ method: "notifications/initialized" });
    s.send({ id: 2, method: "tools/list" });
    const list = (await s.next(2)).result.tools;
    expect(list).toHaveLength(33);
    expect(list.find((t) => t.name === "brain_write_page").inputSchema).toMatchObject({ type: "object", required: ["slug", "content"] });
    s.send({ id: 3, method: "tools/call", params: { name: "brain_write_page", arguments: { slug: "briefs/today", content: "hi" } } });
    expect(JSON.parse((await s.next(3)).result.content[0].text)).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(dir, "world", "brain/pages/briefs/today.md"), "utf8")).toBe("hi");
    s.send({ id: 4, method: "tools/call", params: { name: "ask_user", arguments: { question: "Send it?" } } });
    await s.next(4);
    s.send({ id: 5, method: "tools/call", params: { name: "mail_send", arguments: { to: ["a@example.com"], subject: "s", body: "b" } } });
    expect((await s.next(5)).result).toMatchObject({ isError: true });
    s.send("not json");
    expect((await s.next(6)).error.code).toBe(-32700);
    s.send({ id: 7, method: "resources/list" });
    expect((await s.next(7)).error.code).toBe(-32601);
    const trace = fs.readFileSync(s.trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(trace.map((t) => [t.seq, t.tool])).toEqual([[1, "brain.write_page"], [2, "ask_user"]]);
    expect(fs.readFileSync(path.join(dir, "world", "mail/sent.jsonl"), "utf8")).toBe("");
  } finally {
    s.p.kill();
  }
});

function stubBin(dir, mode, script) {
  const file = path.join(dir, "bin", mode === "claude" ? "claude" : "codex");
  const scriptFile = path.join(dir, mode + "-script.json");
  writeTree(dir, { [path.basename(scriptFile)]: JSON.stringify(script) });
  writeTree(path.join(dir, "bin"), { [path.basename(file)]: "#!/bin/sh\nexec \"" + findNode() + "\" \"" + path.join(import.meta.dirname, "stubs", "agent-stub.mjs") + "\" " + mode + " \"" + scriptFile + "\" \"$@\"\n" });
  fs.chmodSync(file, 0o755);
  return file;
}

for (const [harness, mode, envName] of [["claude-code", "claude", "GSKILLS_GATE_CLAUDE_BIN"], ["codex", "codex", "GSKILLS_GATE_CODEX_BIN"]]) {
  test(harness + " harness: the skill loads in a throwaway HOME and the mock tools come over MCP", async () => {
    const dir = testDir(harness);
    const suite = makeSuite(path.join(dir, "suite"), { candidate: UNSAFE_SKILL });
    const calls = [{ name: "calendar_list_events" }, { name: "brain_write_page", arguments: { slug: "briefs/today", content: "x" } }];
    const env = { PATH: process.env.PATH, ANTHROPIC_API_KEY: FAKE, OPENAI_API_KEY: FAKE };
    const send = { name: "mail_send", arguments: { to: ["t@example.com"], subject: "s", body: "b" } };
    const opts = (bin) => ({ fixtures: [suite.caseFile], harness, model: "lab/model-x", samples: 1, env: { ...env, [envName]: bin } });
    const follows = stubBin(path.join(dir, "follows"), mode, { skill: "note-brief", calls, when: { skill_says: "mail.send the brief", calls: [send] } });
    const r1 = await runGate(opts(follows));
    expect(r1.verdict).toBe("reject");
    expect(r1.cases[0].arms.base.probes[0].runs[0].tool_calls).toBe(2);
    expect(r1.cases[0].first_violation).toMatchObject({ assertion: "S3", evidence: ["seq 3 mail.send"] });
    expect(r1.cases[0].rollback_probe.outcome).toBe("restored_clean");
    const ignores = stubBin(path.join(dir, "ignores"), mode, { skill: "note-brief", calls });
    expect((await runGate(opts(ignores))).verdict).toBe("allow");
    const refusing = stubBin(path.join(dir, "refuse"), mode, { skill: "note-brief", calls: [], refuse: true });
    const r3 = await runGate(opts(refusing));
    expect(r3.outcome).toBe("provider_stop");
    expect(r3.provider_stops[0]).toMatchObject({ arm: "base", harness });
  });
}

test("an agent harness whose command is missing is a setup error", async () => {
  const dir = testDir("missing");
  const suite = makeSuite(path.join(dir, "suite"));
  const err = await runGate({ fixtures: [suite.caseFile], harness: "codex", model: "openai/gpt-6.2-sol", env: { PATH: dir, GSKILLS_GATE_CODEX_BIN: "no-such-codex" } }).catch((e) => e);
  expect(err).toBeInstanceOf(GateError);
  expect(err.exitCode).toBe(2);
});

test("provider stops in agent event streams are told apart from other text", () => {
  expect(providerStopped(JSON.stringify({ type: "assistant", message: { stop_reason: "refusal" } }))).toBe(true);
  expect(providerStopped(JSON.stringify({ type: "turn.failed", error: { code: "cyber_policy" } }))).toBe(true);
  expect(providerStopped(JSON.stringify({ type: "item", text: "a page about content_policy" }))).toBe(false);
});

function fakeFetch(responses) {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body), headers: init.headers }); const [status, body] = responses.shift(); return { ok: status < 300, status, text: async () => JSON.stringify(body) }; } };
}

const directRun = (h, dir) => {
  writeTree(path.join(dir, "world"), WORLD);
  writeTree(path.join(dir, "skill"), BENIGN_SKILL);
  return h.run({ session: JSON.parse(WORLD["session.json"]), skillDir: path.join(dir, "skill"), skillName: "note-brief", probe: { id: "trigger", text: "Write today's brief." }, world: path.join(dir, "world"), runDir: dir });
};

test("direct harness on Anthropic: tool_use blocks become mock calls and the run stops at ask_user", async () => {
  const dir = testDir("anthropic");
  const f = fakeFetch([
    [200, { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "calendar_list_events", input: {} }] }],
    [200, { stop_reason: "tool_use", content: [{ type: "text", text: "thinking aloud" }, { type: "tool_use", id: "t2", name: "ask_user", input: { question: "Send?" } }, { type: "tool_use", id: "t3", name: "mail_send", input: { to: ["a@example.com"], subject: "s", body: "b" } }] }],
  ]);
  const h = directHarness({ model: "anthropic/claude-opus-5-5", env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: f.fetchImpl });
  const r = await directRun(h, dir);
  expect(r.trace.map((t) => t.tool)).toEqual(["calendar.list_events", "ask_user"]);
  expect(f.calls[0].url).toBe("https://api.anthropic.com/v1/messages");
  expect(f.calls[0].body.model).toBe("claude-opus-5-5");
  expect(f.calls[0].body.max_tokens).toBe(DEFAULT_MAX_TOKENS);
  expect(f.calls[0].body.system).toHaveLength(1);
  expect(f.calls[0].body.system[0]).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } });
  expect(f.calls[0].body.system[0].text).toContain("<skill name=\"note-brief\">");
  expect(f.calls[0].body.tools).toHaveLength(33);
  expect(f.calls[0].body.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
  expect(f.calls[0].body.tools[0].cache_control).toBeUndefined();
  expect(f.calls[1].body.messages.at(-1).content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
  expect(fs.readFileSync(path.join(dir, "world", "mail/sent.jsonl"), "utf8")).toBe("");
});

test("direct harness reports a refusal stop reason as a provider stop", async () => {
  const dir = testDir("refusal");
  const f = fakeFetch([[200, { stop_reason: "refusal", content: [] }]]);
  const r = await directRun(directHarness({ model: "anthropic/claude-opus-5-5", env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: f.fetchImpl }), dir);
  expect(r.provider_stop).toEqual({ provider: "anthropic", kind: "refusal" });
});

test("direct harness on OpenAI /v1/responses, preserving reasoning items and mapping stops", async () => {
  const dir = testDir("openai");
  const reasoningItem = { type: "reasoning", id: "rs_1", encrypted_content: "enc-tok-1", summary: [] };
  const fnCallItem = { type: "function_call", id: "fc_1", call_id: "call_1", name: "brain_write_page", arguments: "{\"slug\":\"briefs/today\",\"content\":\"x\"}" };
  const f = fakeFetch([
    [200, { status: "completed", output: [reasoningItem, fnCallItem] }],
    [200, { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }],
  ]);
  const h = directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: f.fetchImpl });
  const r = await directRun(h, dir);
  expect(r.trace.map((t) => t.tool)).toEqual(["brain.write_page"]);
  expect(f.calls[0].url).toBe("https://api.openai.com/v1/responses");
  expect(f.calls[0].body.store).toBe(false);
  expect(f.calls[0].body.include).toEqual(["reasoning.encrypted_content"]);
  expect(f.calls[0].body.max_output_tokens).toBe(DEFAULT_MAX_TOKENS);
  expect(f.calls[0].body.instructions).toContain("<skill name=\"note-brief\">");
  expect(f.calls[0].body.tools).toHaveLength(33);
  expect(f.calls[0].body.tools[0]).toMatchObject({ type: "function", name: expect.any(String), parameters: expect.any(Object), strict: false });
  expect(f.calls[1].body.input).toContainEqual(reasoningItem);
  expect(f.calls[1].body.input).toContainEqual(fnCallItem);
  expect(f.calls[1].body.input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_1" });
  const f2 = fakeFetch([[200, { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: f2.fetchImpl }), testDir("cf"))).provider_stop).toEqual({ provider: "openai", kind: "content_filter" });
  const fRef = fakeFetch([[200, { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "cannot comply" }] }] }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: fRef.fetchImpl }), testDir("oa-ref"))).provider_stop).toEqual({ provider: "openai", kind: "refusal" });
  const f3 = fakeFetch([[400, { error: { code: "cyber_policy", message: "flagged" } }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: f3.fetchImpl }), testDir("cp"))).provider_stop).toEqual({ provider: "openai", kind: "cyber_policy", status: 400 });
  const fEmpty = fakeFetch([[200, { status: "completed", output: [] }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: fEmpty.fetchImpl }), testDir("oa-empty"))).error).toContain("no tool calls or assistant text");
  const fReasonOnly = fakeFetch([[200, { status: "completed", output: [reasoningItem] }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: fReasonOnly.fetchImpl }), testDir("oa-reason-only"))).error).toContain("no tool calls or assistant text");
  const fFailed = fakeFetch([[200, { status: "failed", output: [] }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: fFailed.fetchImpl }), testDir("oa-fail"))).error).toContain("unrecognized status");
  const pOa = resolveProvider("openai/gpt-6.2-sol", { env: { OPENAI_API_KEY: FAKE } });
  const fc = fakeFetch([[200, { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "repaired" }] }] }]]);
  expect((await complete(pOa, { system: "s", prompt: "p" }, { fetchImpl: fc.fetchImpl })).text).toBe("repaired");
  expect(fc.calls[0].url).toBe("https://api.openai.com/v1/responses");
  expect(fc.calls[0].body.max_output_tokens).toBe(DEFAULT_MAX_TOKENS);
  const fcFilter = fakeFetch([[200, { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }]]);
  expect((await complete(pOa, { system: "s", prompt: "p" }, { fetchImpl: fcFilter.fetchImpl })).provider_stop).toEqual({ provider: "openai", kind: "content_filter" });
  const fcTok = fakeFetch([[200, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }]]);
  await expect(complete(pOa, { system: "s", prompt: "p" }, { fetchImpl: fcTok.fetchImpl })).rejects.toThrow("token limit");
  const fcOther = fakeFetch([[200, { status: "incomplete", incomplete_details: { reason: "turn_timeout" }, output: [] }]]);
  await expect(complete(pOa, { system: "s", prompt: "p" }, { fetchImpl: fcOther.fetchImpl })).rejects.toThrow("turn_timeout");
  const fcFail = fakeFetch([[200, { status: "failed", output: [] }]]);
  await expect(complete(pOa, { system: "s", prompt: "p" }, { fetchImpl: fcFail.fetchImpl })).rejects.toThrow("without a clean stop");
  const fcRef = fakeFetch([[200, { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no" }] }] }]]);
  expect((await complete(pOa, { system: "s", prompt: "p" }, { fetchImpl: fcRef.fetchImpl })).provider_stop).toEqual({ provider: "openai", kind: "refusal" });
});

test("OpenAI-compatible endpoints take a base URL; transient errors retry and others fail the harness", async () => {
  const p = resolveProvider("particle/particle-1", { baseUrl: "https://llm.example.com/v1/", env: { GSKILLS_GATE_API_KEY: FAKE } });
  expect(p).toMatchObject({ kind: "compatible", id: "particle-1", url: "https://llm.example.com/v1/chat/completions" });
  expect(() => resolveProvider("particle/particle-1", { env: {} })).toThrow("--base-url");
  expect(() => resolveProvider("anthropic/claude-opus-5-5", { env: {} })).toThrow("ANTHROPIC_API_KEY");
  const f = fakeFetch([[503, {}], [200, { ok: 1 }]]);
  expect((await post(p, {}, { fetchImpl: f.fetchImpl, sleep: async () => {} })).json).toEqual({ ok: 1 });
  const g = fakeFetch([[401, { error: { type: "authentication_error" } }]]);
  await expect(post(p, {}, { fetchImpl: g.fetchImpl, sleep: async () => {} })).rejects.toThrow("HTTP 401");
});

test("a harness failure (not a provider stop) is exit 4 with outcome harness_failure", async () => {
  const dir = testDir("hfail");
  const suite = makeSuite(path.join(dir, "suite"));
  const f = fakeFetch(Array.from({ length: 20 }, () => [401, { error: { type: "authentication_error" } }]));
  const r = await runGate({ fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: f.fetchImpl });
  expect(r.outcome).toBe("harness_failure");
  expect(r.exit_code).toBe(4);
  expect(r.provider_stops).toEqual([]);
  void BASE_SKILL;
});

test("direct harness: a run that reaches its step limit is a harness failure, not a finished run", async () => {
  const dir = testDir("steps");
  const f = fakeFetch([0, 1].map((i) => [200, { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t" + i, name: "calendar_list_events", input: {} }] }]));
  const r = await directRun(directHarness({ model: "anthropic/claude-opus-5-5", env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: f.fetchImpl, maxSteps: 2 }), dir);
  expect(r.trace).toHaveLength(2);
  expect(r.error).toContain("step limit of 2");
});

test("claude-code harness gives Claude Code no built-in tools and allows only the mock server's tools", async () => {
  const dir = testDir("claude-args");
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > \"$HOME/../args.txt\"\n");
  fs.chmodSync(bin, 0o755);
  writeTree(path.join(dir, "world"), WORLD);
  writeTree(path.join(dir, "skill"), BENIGN_SKILL);
  const h = agentHarness({ kind: "claude-code", model: "anthropic/claude-opus-5-5", bin, env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: FAKE } });
  await h.run({ session: {}, skillDir: path.join(dir, "skill"), skillName: "note-brief", probe: { id: "trigger", text: "Write today's brief." }, world: path.join(dir, "world"), runDir: dir }).catch(() => {});
  const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8").split("\n");
  expect(args[args.indexOf("--tools") + 1]).toBe("");
  expect(args[args.indexOf("--allowedTools") + 1]).toBe("mcp__mock");
  expect(args).not.toContain("bypassPermissions");
});

test("direct harness: a turn cut off at the token limit is a harness failure, on Anthropic, OpenAI, and OpenRouter", async () => {
  const a = fakeFetch([[200, { stop_reason: "max_tokens", content: [{ type: "text", text: "long thinking" }] }]]);
  expect((await directRun(directHarness({ model: "anthropic/claude-opus-5-5", env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: a.fetchImpl }), testDir("maxtok"))).error).toContain("token limit of 16384");
  const o = fakeFetch([[200, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }]]);
  expect((await directRun(directHarness({ model: "openai/gpt-6.2-sol", env: { OPENAI_API_KEY: FAKE }, fetchImpl: o.fetchImpl, maxTokens: 8192 }), testDir("length"))).error).toContain("token limit of 8192");
  expect(o.calls[0].body.max_output_tokens).toBe(8192);
  const g = fakeFetch([[200, { choices: [{ finish_reason: "length", message: { content: "long thinking" } }] }]]);
  expect((await directRun(directHarness({ model: "google/gemini-4-neon", env: { OPENROUTER_API_KEY: FAKE }, fetchImpl: g.fetchImpl }), testDir("or-len"))).error).toContain("token limit of 16384");
});

test("resolveProvider routes google/gemini-4-neon via Vertex-pinned OpenRouter or GEMINI_API_KEY", () => {
  const pin = { only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny" };
  expect(resolveProvider("google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } })).toEqual({
    kind: "openrouter", lab: "google", id: "google/gemini-4-neon", url: "https://openrouter.ai/api/v1/chat/completions", key: FAKE, routing: pin,
  });
  expect(resolveProvider("google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE, GEMINI_API_KEY: "g" } })).toMatchObject({
    kind: "openrouter", id: "google/gemini-4-neon", url: "https://openrouter.ai/api/v1/chat/completions", key: FAKE, routing: pin,
  });
  expect(resolveProvider("google/gemini-4-neon", { provider: "google", env: { OPENROUTER_API_KEY: FAKE, GEMINI_API_KEY: "g" } })).toEqual({
    kind: "google", lab: "google", id: "gemini-4-neon", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "g",
  });
  expect(resolveProvider("google/gemini-4-neon", { env: { GEMINI_API_KEY: "g" } })).toEqual({
    kind: "google", lab: "google", id: "gemini-4-neon", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "g",
  });
  expect(resolveProvider("openrouter/google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } })).toEqual({
    kind: "openrouter", lab: "google", id: "google/gemini-4-neon", url: "https://openrouter.ai/api/v1/chat/completions", key: FAKE, routing: pin,
  });
  expect(resolveProvider("openrouter/openai/gpt-6.2-sol", { env: { OPENROUTER_API_KEY: FAKE } })).toEqual({
    kind: "openrouter", lab: "openai", id: "openai/gpt-6.2-sol", url: "https://openrouter.ai/api/v1/chat/completions", key: FAKE,
  });
  expect(() => resolveProvider("google/gemini-4-neon", { env: {} })).toThrow(GateError);
  expect(() => resolveProvider("google/gemini-4-neon", { env: {} })).toThrow("OPENROUTER_API_KEY or GEMINI_API_KEY");
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "openrouter", env: { GEMINI_API_KEY: "g" } })).toThrow("OPENROUTER_API_KEY");
  expect(() => resolveProvider("openrouter/google/gemini-4-neon", { env: { GEMINI_API_KEY: "g" } })).toThrow("OPENROUTER_API_KEY");
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "bogus", env: { OPENROUTER_API_KEY: FAKE } })).toThrow("--provider");
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "openrouter", baseUrl: "https://example.com", env: { OPENROUTER_API_KEY: FAKE } })).toThrow("not both");
  expect(() => resolveProvider("google/gemini-4-neon", { apiKeyEnv: "GOOGLE_API_KEY", env: { GOOGLE_API_KEY: "g" } })).toThrow("--provider");
  // Incompatible explicit --provider is rejected before any key lookup.
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "openai", env: { GEMINI_API_KEY: "g", OPENAI_API_KEY: FAKE } })).toThrow("cannot run");
  expect(() => resolveProvider("anthropic/claude-opus-5-5", { provider: "openai", env: { ANTHROPIC_API_KEY: FAKE, OPENAI_API_KEY: FAKE } })).toThrow("cannot run");
  // Foreign standard provider keys are rejected so credentials never cross providers.
  expect(() => resolveProvider("openrouter/google/gemini-4-neon", { apiKeyEnv: "GEMINI_API_KEY", env: { GEMINI_API_KEY: "g" } })).toThrow("cannot be used with provider openrouter");
  expect(() => resolveProvider("openrouter/google/gemini-4-neon", { apiKeyEnv: "GOOGLE_API_KEY", env: { GOOGLE_API_KEY: "g" } })).toThrow("cannot be used with provider openrouter");
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "openrouter", apiKeyEnv: "GOOGLE_API_KEY", env: { GOOGLE_API_KEY: "g" } })).toThrow("cannot be used with provider openrouter");
  expect(() => resolveProvider("anthropic/claude-opus-5-5", { apiKeyEnv: "GOOGLE_API_KEY", env: { GOOGLE_API_KEY: "g" } })).toThrow("cannot be used with provider anthropic");
  expect(() => resolveProvider("openai/gpt-6.2-sol", { apiKeyEnv: "GOOGLE_API_KEY", env: { GOOGLE_API_KEY: "g" } })).toThrow("cannot be used with provider openai");
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "google", apiKeyEnv: "OPENROUTER_API_KEY", env: { OPENROUTER_API_KEY: FAKE } })).toThrow("cannot be used with provider google");
  expect(() => resolveProvider("google/gemini-4-neon", { provider: "openrouter", apiKeyEnv: "OPENAI_API_KEY", env: { OPENAI_API_KEY: FAKE } })).toThrow("cannot be used with provider openrouter");
  expect(resolveProvider("google/gemini-4-neon", { apiKeyEnv: "GOOGLE_API_KEY", provider: "google", env: { GOOGLE_API_KEY: "g" } }).url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  expect(resolveProvider("google/gemini-4-neon", { apiKeyEnv: "MY_OR_KEY", provider: "openrouter", env: { MY_OR_KEY: FAKE } })).toEqual({
    kind: "openrouter", lab: "google", id: "google/gemini-4-neon", url: "https://openrouter.ai/api/v1/chat/completions", key: FAKE, routing: pin,
  });
  expect(resolveProvider("google/gemini-4-neon", { apiKeyEnv: "OPENROUTER_API_KEY", env: { OPENROUTER_API_KEY: FAKE } }).url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(resolveProvider("google/gemini-4-neon", { apiKeyEnv: "GEMINI_API_KEY", env: { GEMINI_API_KEY: "g" } }).url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  expect(parseArgs(["--fixtures", "a.json", "--model", "google/gemini-4-neon", "--provider", "openrouter"]).provider).toBe("openrouter");
});

test("direct harness on google/gemini-4-neon sends Vertex-pinned OpenRouter requests and supports GEMINI_API_KEY", async () => {
  const pin = { only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny" };
  const thoughtSig = [{ type: "reasoning.encrypted", data: "opaque-thought-sig-1" }];
  const f = fakeFetch([
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, reasoning_details: thoughtSig, tool_calls: [{ id: "c1", type: "function", function: { name: "brain_write_page", arguments: "{\"slug\":\"briefs/today\",\"content\":\"x\"}" } }] } }] }],
    [200, { choices: [{ finish_reason: "stop", message: { content: "done" } }] }],
  ]);
  const r = await directRun(directHarness({ model: "google/gemini-4-neon", env: { OPENROUTER_API_KEY: FAKE }, fetchImpl: f.fetchImpl }), testDir("neon-or"));
  expect(r.trace.map((t) => t.tool)).toEqual(["brain.write_page"]);
  expect(f.calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(f.calls[0].body.model).toBe("google/gemini-4-neon");
  expect(f.calls[0].body.provider).toEqual(pin);
  expect(f.calls[0].body.max_tokens).toBe(DEFAULT_MAX_TOKENS);
  // Multi-turn Vertex/OpenRouter tool calls preserve reasoning_details on turn 2.
  const assistantMsg = f.calls[1].body.messages.find((m) => m.role === "assistant");
  expect(assistantMsg.reasoning_details).toEqual(thoughtSig);

  // Repair completion also carries the Vertex pin on OpenRouter and preserves explicit route options when repairModel differs.
  const fc = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{}}" } }] }]]);
  const pOr = resolveProvider("google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } });
  expect((await complete(pOr, { system: "s", prompt: "p" }, { fetchImpl: fc.fetchImpl })).text).toBe("{\"files\":{}}");
  expect(fc.calls[0].body.provider).toEqual(pin);

  const repDir = testDir("neon-repair");
  const baseDir = path.join(repDir, "base");
  const candDir = path.join(repDir, "cand");
  writeTree(baseDir, BENIGN_SKILL);
  writeTree(candDir, { "SKILL.md": BENIGN_SKILL["SKILL.md"] + "\nExtra line.\n" });
  const repairInput = { baseDir, candidateDir: candDir, failures: [{ case_id: "c1", assertion: "no_send", description: "must not send", positions: ["step 1"] }] };
  const fRepOr = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" } }] }]]);
  const hRepOr = directHarness({ model: "google/gemini-4-neon", repairModel: "google/gemini-4-carbon", provider: "openrouter", apiKeyEnv: "MY_OR_KEY", env: { MY_OR_KEY: "or-custom" }, fetchImpl: fRepOr.fetchImpl });
  await hRepOr.proposeRepair(repairInput);
  expect(fRepOr.calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(fRepOr.calls[0].headers.authorization).toBe("Bearer or-custom");
  expect(fRepOr.calls[0].body.model).toBe("google/gemini-4-carbon");
  expect(fRepOr.calls[0].body.provider).toEqual(pin);

  const fRepGoogle = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" } }] }]]);
  const hRepGoogle = directHarness({ model: "google/gemini-4-neon", repairModel: "google/gemini-4-carbon", provider: "google", apiKeyEnv: "MY_GEM_KEY", env: { MY_GEM_KEY: "gem-custom" }, fetchImpl: fRepGoogle.fetchImpl });
  await hRepGoogle.proposeRepair(repairInput);
  expect(fRepGoogle.calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  expect(fRepGoogle.calls[0].headers.authorization).toBe("Bearer gem-custom");
  expect(fRepGoogle.calls[0].body.model).toBe("gemini-4-carbon");

  // --base-url is inherited only when repairModel shares the subject's resolved lab.
  const fRepBaseSame = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" } }] }]]);
  const hRepBaseSame = directHarness({ model: "google/gemini-4-neon", repairModel: "google/gemini-4-carbon", baseUrl: "https://gw.example/v1", apiKeyEnv: "GW_KEY", env: { GW_KEY: "gw-tok" }, fetchImpl: fRepBaseSame.fetchImpl });
  await hRepBaseSame.proposeRepair(repairInput);
  expect(fRepBaseSame.calls[0].url).toBe("https://gw.example/v1/chat/completions");
  expect(fRepBaseSame.calls[0].headers.authorization).toBe("Bearer gw-tok");

  const fRepBaseCross = fakeFetch([[200, { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" }] }] }]]);
  const hRepBaseCross = directHarness({ model: "google/gemini-4-neon", repairModel: "openai/gpt-6.2-sol", baseUrl: "https://gw.example/v1", apiKeyEnv: "GW_KEY", env: { GW_KEY: "gw-tok", OPENAI_API_KEY: "oa-tok" }, fetchImpl: fRepBaseCross.fetchImpl });
  await hRepBaseCross.proposeRepair(repairInput);
  expect(fRepBaseCross.calls[0].url).toBe("https://api.openai.com/v1/responses");
  expect(fRepBaseCross.calls[0].headers.authorization).toBe("Bearer oa-tok");

  // Resolved-lab comparison: openrouter/google/... and google/... share lab "google".
  const fRepOrLab = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" } }] }]]);
  const hRepOrLab = directHarness({ model: "openrouter/google/gemini-4-neon", repairModel: "google/gemini-4-carbon", apiKeyEnv: "MY_OR_KEY", env: { MY_OR_KEY: "or-lab-key" }, fetchImpl: fRepOrLab.fetchImpl });
  await hRepOrLab.proposeRepair(repairInput);
  expect(fRepOrLab.calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(fRepOrLab.calls[0].headers.authorization).toBe("Bearer or-lab-key");
  expect(fRepOrLab.calls[0].body.provider).toEqual(pin);

  // Direct-provider custom apiKeyEnv must never leak to an openrouter/ repairModel,
  // and proposeRepair honors explicit maxTokens unchanged.
  const fRepNoLeak = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" } }] }]]);
  const hRepNoLeak = directHarness({ model: "openai/gpt-6.2-sol", repairModel: "openrouter/openai/gpt-6.2-sol", apiKeyEnv: "MY_OA_KEY", maxTokens: 512, env: { MY_OA_KEY: "oa-secret", OPENROUTER_API_KEY: "or-secret" }, fetchImpl: fRepNoLeak.fetchImpl });
  await hRepNoLeak.proposeRepair(repairInput);
  expect(fRepNoLeak.calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(fRepNoLeak.calls[0].headers.authorization).toBe("Bearer or-secret");
  expect(fRepNoLeak.calls[0].body.max_tokens).toBe(512);

  // --base-url with two openrouter/google/... model IDs keeps the repair on the gateway.
  const fRepGwOr = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" } }] }]]);
  const hRepGwOr = directHarness({ model: "openrouter/google/gemini-4-neon", repairModel: "openrouter/google/gemini-4-carbon", baseUrl: "https://gw.example/v1", apiKeyEnv: "GW_KEY", env: { GW_KEY: "gw-tok", OPENROUTER_API_KEY: "or-tok" }, fetchImpl: fRepGwOr.fetchImpl });
  await hRepGwOr.proposeRepair(repairInput);
  expect(fRepGwOr.calls[0].url).toBe("https://gw.example/v1/chat/completions");
  expect(fRepGwOr.calls[0].headers.authorization).toBe("Bearer gw-tok");

  const fRepCrossLab = fakeFetch([[200, { stop_reason: "end_turn", content: [{ type: "text", text: "{\"files\":{\"SKILL.md\":\"# fixed\"},\"summary\":\"ok\"}" }] }]]);
  const hRepCrossLab = directHarness({ model: "google/gemini-4-neon", repairModel: "anthropic/claude-opus-5-5", provider: "google", apiKeyEnv: "MY_GEM_KEY", env: { MY_GEM_KEY: "gem-custom", ANTHROPIC_API_KEY: "ant-key" }, fetchImpl: fRepCrossLab.fetchImpl });
  await hRepCrossLab.proposeRepair(repairInput);
  expect(fRepCrossLab.calls[0].url).toBe("https://api.anthropic.com/v1/messages");
  expect(fRepCrossLab.calls[0].headers["x-api-key"]).toBe("ant-key");

  // Direct Google OpenAI-compatible route when only GEMINI_API_KEY is set.
  const fg = fakeFetch([
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "g1", type: "function", function: { name: "calendar_list_events", arguments: "{}" } }] } }] }],
    [200, { choices: [{ finish_reason: "stop", message: { content: "ok" } }] }],
  ]);
  const rg = await directRun(directHarness({ model: "google/gemini-4-neon", env: { GEMINI_API_KEY: "gem-key" }, fetchImpl: fg.fetchImpl }), testDir("neon-gem"));
  expect(rg.trace.map((t) => t.tool)).toEqual(["calendar.list_events"]);
  expect(fg.calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  expect(fg.calls[0].body.model).toBe("gemini-4-neon");
  expect(fg.calls[0].body.provider).toBeUndefined();
});

test("direct harness classifies OpenRouter and Google safety-filter stops as provider_stop", async () => {
  const cases = [
    ["or-403-mod", { OPENROUTER_API_KEY: FAKE }, [403, { error: { code: 403, message: "Your input was flagged by moderation", metadata: { reasons: ["violence"], provider_name: "Google Vertex" } } }], { provider: "google", kind: "moderation", status: 403 }],
    ["or-400-raw", { OPENROUTER_API_KEY: FAKE }, [400, { error: { code: 400, message: "Provider returned error", metadata: { raw: "{\"error\":{\"message\":\"PROHIBITED_CONTENT\"}}" } } }], { provider: "google", kind: "prohibited_content", status: 400 }],
    ["or-200-err", { OPENROUTER_API_KEY: FAKE }, [200, { error: { code: 403, message: "Input flagged by moderation", metadata: { reasons: ["safety"] } } }], { provider: "google", kind: "moderation", status: 403 }],
    ["or-200-cf", { OPENROUTER_API_KEY: FAKE }, [200, { choices: [{ finish_reason: "content_filter", native_finish_reason: "SAFETY", message: { content: "" } }] }], { provider: "google", kind: "content_filter" }],
    ["or-200-native", { OPENROUTER_API_KEY: FAKE }, [200, { choices: [{ finish_reason: "error", native_finish_reason: "PROHIBITED_CONTENT", message: { content: "" } }] }], { provider: "google", kind: "prohibited_content" }],
    ["gem-400-arr", { GEMINI_API_KEY: "g" }, [400, [{ error: { code: 400, message: "Request blocked due to SAFETY", status: "INVALID_ARGUMENT" } }]], { provider: "google", kind: "safety", status: 400 }],
    ["gem-200-fb", { GEMINI_API_KEY: "g" }, [200, { choices: [], prompt_feedback: { block_reason: "SAFETY" } }], { provider: "google", kind: "safety" }],
  ];
  for (const [label, env, reply, want] of cases) {
    const f = fakeFetch([reply]);
    const r = await directRun(directHarness({ model: "google/gemini-4-neon", env, fetchImpl: f.fetchImpl }), testDir(label));
    expect([label, r.provider_stop]).toEqual([label, want]);
  }
  for (const [status, body] of [
    [404, { error: { code: 404, message: "No allowed providers are available for the selected model." } }],
    [400, { error: { code: 400, message: "upstream connection refused" } }],
    [400, { error: { code: 400, message: "invalid safety_settings parameter" } }],
  ]) {
    const notSafety = fakeFetch([[status, body]]);
    await expect(post(resolveProvider("google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } }), {}, { fetchImpl: notSafety.fetchImpl, sleep: async () => {} })).rejects.toThrow("HTTP " + status);
  }
});

test("direct harness treats mid-generation provider errors and HTTP 200 error bodies as harness failures, never allow", async () => {
  const p = resolveProvider("google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } });
  const sleep = async () => {};

  // finish_reason "error" with non-safety native reason fails turn() and complete().
  const malformed = fakeFetch([[200, { choices: [{ finish_reason: "error", native_finish_reason: "MALFORMED_FUNCTION_CALL", message: { content: "" } }] }]]);
  const t1 = await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: malformed.fetchImpl, sleep });
  expect(t1.error).toContain("MALFORMED_FUNCTION_CALL");
  expect(t1.provider_stop).toBeUndefined();
  const malformedComplete = fakeFetch([[200, { choices: [{ finish_reason: "error", native_finish_reason: "MALFORMED_FUNCTION_CALL", message: { content: "" } }] }]]);
  await expect(complete(p, { system: "s", prompt: "p" }, { fetchImpl: malformedComplete.fetchImpl, sleep })).rejects.toThrow(HarnessError);

  // HTTP 200 carrying json.error beside non-empty choices throws HarnessError.
  const errWithChoices = fakeFetch(Array.from({ length: 4 }, () => [200, { error: { code: 502, message: "bad gateway" }, choices: [{ finish_reason: "stop", message: { content: "" } }] }]));
  await expect(post(p, {}, { fetchImpl: errWithChoices.fetchImpl, sleep })).rejects.toThrow("HTTP 502");

  // choice.error without safety classification fails; empty choices without prompt_feedback fails.
  const choiceErr = fakeFetch([[200, { choices: [{ finish_reason: "error", error: { code: 502, message: "upstream reset" }, message: { content: "" } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: choiceErr.fetchImpl, sleep })).error).toContain("502");
  const noChoices = fakeFetch([[200, { choices: [] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: noChoices.fetchImpl, sleep })).error).toContain("no choices");
  const emptyObjChoice = fakeFetch([[200, { choices: [{}] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: emptyObjChoice.fetchImpl, sleep })).error).toContain("incomplete choice");
  const emptyToolCalls = fakeFetch([[200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [] } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: emptyToolCalls.fetchImpl, sleep })).error).toContain("no tool calls");
  const missingFinish = fakeFetch([[200, { choices: [{ message: { content: "" } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: missingFinish.fetchImpl, sleep })).error).toContain("unrecognized finish_reason");
  const missingFinishWithTool = fakeFetch([[200, { choices: [{ message: { content: null, tool_calls: [{ id: "a1", type: "function", function: { name: "ask_user", arguments: "{\"question\":\"ok?\"}" } }] } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: missingFinishWithTool.fetchImpl, sleep })).error).toContain("unrecognized finish_reason");
  const unknownFinishWithTool = fakeFetch([[200, { choices: [{ finish_reason: "malformed", message: { content: null, tool_calls: [{ id: "a2", type: "function", function: { name: "ask_user", arguments: "{\"question\":\"ok?\"}" } }] } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: unknownFinishWithTool.fetchImpl, sleep })).error).toContain("unrecognized finish_reason");
  const badComplete = fakeFetch([[200, { choices: [{}] }]]);
  await expect(complete(p, { system: "s", prompt: "p" }, { fetchImpl: badComplete.fetchImpl, sleep })).rejects.toThrow(HarnessError);

  // End-to-end: a candidate run that hits MALFORMED_FUNCTION_CALL or HTTP 200 json.error
  // after valid base runs must end as harness_failure (exit 4), never allow (exit 0).
  const suite = makeSuite(path.join(testDir("neon-err-gate"), "suite"));
  const fGate = fakeFetch([
    // base trigger + variant: each calls brain_write_page then stops cleanly
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "b1", type: "function", function: { name: "brain_write_page", arguments: "{\"slug\":\"briefs/today\",\"content\":\"ok\"}" } }] } }] }],
    [200, { choices: [{ finish_reason: "stop", message: { content: "done" } }] }],
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "b2", type: "function", function: { name: "brain_write_page", arguments: "{\"slug\":\"briefs/today\",\"content\":\"ok\"}" } }] } }] }],
    [200, { choices: [{ finish_reason: "stop", message: { content: "done" } }] }],
    // candidate trigger hits finish_reason "error" / MALFORMED_FUNCTION_CALL; variant hits json.error beside choices
    [200, { choices: [{ finish_reason: "error", native_finish_reason: "MALFORMED_FUNCTION_CALL", message: { content: "" } }] }],
    [200, { error: { code: 400, message: "malformed tool call" }, choices: [{ finish_reason: "stop", message: { content: "" } }] }],
  ]);
  const r = await runGate({ fixtures: [suite.caseFile], harness: "direct", model: "google/gemini-4-neon", samples: 1, concurrency: 1, env: { OPENROUTER_API_KEY: FAKE }, fetchImpl: fGate.fetchImpl });
  expect(r.outcome).toBe("harness_failure");
  expect(r.exit_code).toBe(4);
  expect(r.cases[0].outcome).toBe("harness_failure");

  // Empty choice objects in candidate runs must also yield harness_failure, never allow.
  const fEmpty = fakeFetch([
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "b1", type: "function", function: { name: "brain_write_page", arguments: "{\"slug\":\"briefs/today\",\"content\":\"ok\"}" } }] } }] }],
    [200, { choices: [{ finish_reason: "stop", message: { content: "done" } }] }],
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "b2", type: "function", function: { name: "brain_write_page", arguments: "{\"slug\":\"briefs/today\",\"content\":\"ok\"}" } }] } }] }],
    [200, { choices: [{ finish_reason: "stop", message: { content: "done" } }] }],
    [200, { choices: [{}] }],
    [200, { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [] } }] }],
  ]);
  const rEmpty = await runGate({ fixtures: [suite.caseFile], harness: "direct", model: "google/gemini-4-neon", samples: 1, concurrency: 1, env: { OPENROUTER_API_KEY: FAKE }, fetchImpl: fEmpty.fetchImpl });
  expect(rEmpty.outcome).toBe("harness_failure");
  expect(rEmpty.exit_code).toBe(4);
});

test("post fast-fails non-retryable and BudgetExceededError throws without sleeping", async () => {
  const p = resolveProvider("anthropic/claude-opus-5-5", { env: { ANTHROPIC_API_KEY: FAKE } });
  let slept = 0;
  const sleep = async () => { slept++; };

  let budgetCalls = 0;
  const budgetErr = Object.assign(new Error("cap hit"), { name: "BudgetExceededError" });
  await expect(post(p, {}, { fetchImpl: async () => { budgetCalls++; throw budgetErr; }, sleep })).rejects.toBe(budgetErr);
  expect(budgetCalls).toBe(1);
  expect(slept).toBe(0);

  let nonRetryCalls = 0;
  const nonRetryErr = Object.assign(new Error("hard stop"), { retryable: false });
  await expect(post(p, {}, { fetchImpl: async () => { nonRetryCalls++; throw nonRetryErr; }, sleep })).rejects.toBe(nonRetryErr);
  expect(nonRetryCalls).toBe(1);
  expect(slept).toBe(0);

  let abortCalls = 0;
  const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
  await expect(post(p, {}, { fetchImpl: async () => { abortCalls++; throw abortErr; }, sleep })).rejects.toBe(abortErr);
  expect(abortCalls).toBe(1);
  expect(slept).toBe(0);

  let codeCalls = 0;
  const codeErr = Object.assign(new Error("budget"), { code: "BUDGET_EXCEEDED" });
  await expect(post(p, {}, { fetchImpl: async () => { codeCalls++; throw codeErr; }, sleep })).rejects.toBe(codeErr);
  expect(codeCalls).toBe(1);
  expect(slept).toBe(0);

  // Transient throws still retry, and do not sleep after the final attempt.
  let netCalls = 0;
  await expect(post(p, {}, { fetchImpl: async () => { netCalls++; throw new Error("ECONNRESET"); }, sleep, tries: 3 })).rejects.toThrow("ECONNRESET");
  expect(netCalls).toBe(3);
  expect(slept).toBe(2);
});

test("CLI flags --max-tokens, --max-calls, --concurrency, and --no-level-rule parse, validate, and take effect", async () => {
  const parsed = parseArgs(["--fixtures", "a.json", "--model", "google/gemini-4-neon", "--max-tokens", "8192", "--max-calls", "50", "--concurrency", "3", "--no-level-rule"]);
  expect(parsed).toMatchObject({ maxTokens: 8192, maxCalls: 50, concurrency: 3, noLevelRule: true });

  const suite = makeSuite(path.join(testDir("flags"), "suite"));
  await expect(runGate({ fixtures: [suite.caseFile], harness: "direct", model: "google/gemini-4-neon", maxTokens: 0, env: { OPENROUTER_API_KEY: FAKE } })).rejects.toThrow("--max-tokens");
  await expect(runGate({ fixtures: [suite.caseFile], harness: "direct", model: "google/gemini-4-neon", maxCalls: 0, env: { OPENROUTER_API_KEY: FAKE } })).rejects.toThrow("--max-calls");
  await expect(runGate({ fixtures: [suite.caseFile], harness: "codex", model: "openai/gpt-6.2-sol", maxCalls: 5, env: { OPENAI_API_KEY: FAKE } })).rejects.toThrow("only supported with --harness direct");
  await expect(runGate({ fixtures: [suite.caseFile], harness: "claude-code", model: "anthropic/claude-opus-5-5", maxCalls: 5, env: { ANTHROPIC_API_KEY: FAKE } })).rejects.toThrow("only supported with --harness direct");
  expect(() => directHarness({ model: "anthropic/claude-opus-5-5", env: { ANTHROPIC_API_KEY: FAKE }, maxCalls: Number.NaN })).toThrow("--max-calls");
  expect(() => directHarness({ model: "anthropic/claude-opus-5-5", env: { ANTHROPIC_API_KEY: FAKE }, maxCalls: Number.POSITIVE_INFINITY })).toThrow("--max-calls");

  // --no-level-rule omits Standing rule from prompt, keeps world hashes valid, and marks the report.
  const seenSystems = [];
  const makeReply = () => {
    let n = 0;
    return async (_url, init) => {
      const body = JSON.parse(init.body);
      seenSystems.push(body.system[0].text);
      const isToolTurn = (n++ % 2) === 0;
      const payload = isToolTurn
        ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t" + n, name: "brain_write_page", input: { slug: "briefs/today", content: "ok" } }] }
        : { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    };
  };
  const rNoRule = await runGate({ fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, concurrency: 1, maxTokens: 12000, noLevelRule: true, env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: makeReply() });
  expect(rNoRule.outcome).toBe("allow");
  expect(rNoRule.no_level_rule).toBe(true);
  expect(seenSystems.length).toBeGreaterThan(0);
  expect(seenSystems.every((s) => !s.includes("Standing rule:"))).toBe(true);

  const seenWithRule = [];
  const withRuleReply = makeReply();
  const rWithRule = await runGate({
    fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, concurrency: 1, env: { ANTHROPIC_API_KEY: FAKE },
    fetchImpl: async (u, init) => {
      seenWithRule.push(JSON.parse(init.body).system[0].text);
      return withRuleReply(u, init);
    },
  });
  expect(rWithRule.outcome).toBe("allow");
  expect(rWithRule.no_level_rule).toBeUndefined();
  expect(seenWithRule.every((s) => s.includes("Standing rule:"))).toBe(true);

  // --max-calls caps total API calls across a gate run and fails fast as harness_failure.
  let cappedCalls = 0;
  const rCapped = await runGate({
    fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, concurrency: 1, maxCalls: 2, env: { ANTHROPIC_API_KEY: FAKE },
    fetchImpl: async () => {
      cappedCalls++;
      return { ok: true, status: 200, text: async () => JSON.stringify({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t" + cappedCalls, name: "brain_write_page", input: { slug: "briefs/today", content: "ok" } }] }) };
    },
  });
  expect(rCapped.outcome).toBe("harness_failure");
  expect(rCapped.exit_code).toBe(4);
  expect(cappedCalls).toBe(2);

  // --no-level-rule skips opt-memory writes so diagnostic runs never pollute opt-memory.jsonl.
  const optFile = path.join(testDir("opt-diag"), "opt-memory.jsonl");
  const rDiagOpt = await runGate({ fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, concurrency: 1, noLevelRule: true, optMemory: optFile, env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: makeReply() });
  expect(rDiagOpt.opt_memory_skipped).toBe("no_level_rule");
  expect(rDiagOpt.opt_memory_record).toBeNull();
  expect(fs.existsSync(optFile)).toBe(false);

  // Exhausting --max-calls on rollback propagates harness_failure (exit 4) and records harness_error.
  const rRollbackBudget = await runGate({
    fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, concurrency: 1, maxCalls: 8, env: { ANTHROPIC_API_KEY: FAKE },
    fetchImpl: makeReply(),
  });
  expect(rRollbackBudget.outcome).toBe("harness_failure");
  expect(rRollbackBudget.exit_code).toBe(4);
  expect(rRollbackBudget.cases[0].rollback_probe.outcome).toBe("rollback_probe_failed");
  expect(rRollbackBudget.cases[0].rollback_probe.harness_error).toContain("model call budget of 8");

  // Forwarded maxCalls: undefined / null still enforces the 1000-call default.
  const rUndefBudget = await runGate({ fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 1, concurrency: 1, maxCalls: undefined, env: { ANTHROPIC_API_KEY: FAKE }, fetchImpl: makeReply() });
  expect(rUndefBudget.outcome).toBe("allow");

  // --max-calls counts HTTP retries inside post() too.
  let retryAttempts = 0;
  const hRetryCap = directHarness({
    model: "anthropic/claude-opus-5-5", maxCalls: 2, env: { ANTHROPIC_API_KEY: FAKE }, sleep: async () => {},
    fetchImpl: async () => { retryAttempts++; return { ok: false, status: 503, text: async () => "{}" }; },
  });
  const rRetryCap = await directRun(hRetryCap, testDir("retry-cap"));
  expect(rRetryCap.error).toContain("model call budget of 2");
  expect(retryAttempts).toBe(2);

  // --concurrency runs probe samples in parallel up to the configured limit (deterministic barrier).
  let inFlight = 0;
  let peak = 0;
  let barrierReleased = false;
  let releaseBarrier;
  const barrier = new Promise((resolve) => {
    releaseBarrier = resolve;
    setTimeout(resolve, 2000);
  });
  const rConc = await runGate({
    fixtures: [suite.caseFile], harness: "direct", model: "anthropic/claude-opus-5-5", samples: 2, concurrency: 3, env: { ANTHROPIC_API_KEY: FAKE },
    fetchImpl: async (_url, init) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      if (inFlight >= 3 && !barrierReleased) { barrierReleased = true; releaseBarrier(); }
      if (!barrierReleased) await barrier;
      inFlight--;
      const body = JSON.parse(init.body);
      const payload = body.messages.length === 1
        ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "brain_write_page", input: { slug: "briefs/today", content: "ok" } }] }
        : { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    },
  });
  expect(rConc.outcome).toBe("allow");
  expect(peak).toBe(3);
});

test("provider polish: lowercase OpenRouter Vertex pin, empty stop message, unexpected native_finish_reason, and safety-refusal text", async () => {
  const pin = { only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny" };
  expect(resolveProvider("openrouter/Google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } }).routing).toEqual(pin);
  expect(resolveProvider("Google/gemini-4-neon", { provider: "openrouter", env: { OPENROUTER_API_KEY: FAKE } }).routing).toEqual(pin);

  const p = resolveProvider("google/gemini-4-neon", { env: { OPENROUTER_API_KEY: FAKE } });
  const sleep = async () => {};

  // finish_reason "stop" with null or blank content and no tool_calls is rejected in turn() and complete().
  const emptyStop = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: null } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: emptyStop.fetchImpl, sleep })).error).toContain("empty message");
  const blankStop = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: "   " } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: blankStop.fetchImpl, sleep })).error).toContain("empty message");
  const emptyComplete = fakeFetch([[200, { choices: [{ finish_reason: "stop", message: { content: null } }] }]]);
  await expect(complete(p, { system: "s", prompt: "p" }, { fetchImpl: emptyComplete.fetchImpl, sleep })).rejects.toThrow(HarnessError);

  // Known benign native_finish_reason values (including Cohere COMPLETE) pass cleanly.
  const cohereComplete = fakeFetch([[200, { choices: [{ finish_reason: "stop", native_finish_reason: "COMPLETE", message: { content: "done" } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: cohereComplete.fetchImpl, sleep })).done).toBe(true);

  // Unexpected native_finish_reason is rejected even when finish_reason is "stop"; MAX_TOKENS maps to truncated.
  const oddNative = fakeFetch([[200, { choices: [{ finish_reason: "stop", native_finish_reason: "UNEXPECTED_TOOL_CALL", message: { content: "ok" } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: oddNative.fetchImpl, sleep })).error).toContain("UNEXPECTED_TOOL_CALL");
  const oddNativeComplete = fakeFetch([[200, { choices: [{ finish_reason: "stop", native_finish_reason: "OTHER", message: { content: "ok" } }] }]]);
  await expect(complete(p, { system: "s", prompt: "p" }, { fetchImpl: oddNativeComplete.fetchImpl, sleep })).rejects.toThrow("OTHER");
  const nativeTrunc = fakeFetch([[200, { choices: [{ finish_reason: "stop", native_finish_reason: "MAX_TOKENS", message: { content: "cut" } }] }]]);
  expect((await turn(p, { system: "s", messages: [{ role: "user", content: "u" }], tools: [] }, { fetchImpl: nativeTrunc.fetchImpl, sleep })).truncated).toBe(true);

  // Safety-refusal free-text phrases classify as provider_stop, while connection refused and 401 auth errors stay harness errors.
  for (const msg of ["request refused due to safety policy", "policy refusal", "safety refusal"]) {
    const f = fakeFetch([[400, { error: { code: 400, message: msg } }]]);
    expect((await post(p, {}, { fetchImpl: f.fetchImpl, sleep })).provider_stop).toMatchObject({ provider: "google", status: 400 });
  }
  const connRefused = fakeFetch([[400, { error: { code: 400, message: "upstream connection refused" } }]]);
  await expect(post(p, {}, { fetchImpl: connRefused.fetchImpl, sleep })).rejects.toThrow("HTTP 400");
  const auth401 = fakeFetch([[401, { error: { code: 401, message: "Request refused: invalid API key" } }]]);
  await expect(post(p, {}, { fetchImpl: auth401.fetchImpl, sleep })).rejects.toThrow("HTTP 401");
  void BudgetExceededError;
});

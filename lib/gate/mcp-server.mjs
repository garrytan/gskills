#!/usr/bin/env node
// A stdio MCP server that exposes the gate's mock tools on one world folder,
// for the claude-code and codex harnesses. Messages are newline-delimited
// JSON-RPC 2.0. Every applied call is appended to the trace file as
// { seq, tool, args, result }. After ask_user the run is over: later calls are
// refused and neither applied nor recorded.
//   node lib/gate/mcp-server.mjs --world <dir> --trace <file> --run-dir <dir>
import fs from "node:fs";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyCall } from "./world.mjs";
import { toolList, toolName } from "./tools.mjs";

export function serve(argv = process.argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : null; };
  const world = arg("--world");
  const traceFile = arg("--trace");
  const runDir = arg("--run-dir");
  if (!world || !traceFile || !runDir) { process.stderr.write("usage: mcp-server.mjs --world <dir> --trace <file> --run-dir <dir>\n"); process.exit(2); }

  const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const TOOLS = toolList();
  let seq = 0;
  let ended = false;

  async function callTool(params) {
    const tool = toolName(params?.name);
    if (!tool) return { content: [{ type: "text", text: JSON.stringify({ error: "unknown tool " + params?.name }) }], isError: true };
    if (ended) return { content: [{ type: "text", text: JSON.stringify({ error: "the run has ended" }) }], isError: true };
    seq += 1;
    const args = params.arguments ?? {};
    let result;
    try { result = await applyCall(world, { tool, args }, seq, { runDir }); } catch (e) { result = { error: String(e?.message ?? e) }; }
    fs.appendFileSync(traceFile, JSON.stringify({ seq, tool, args, result }) + "\n");
    if (tool === "ask_user") ended = true;
    return { content: [{ type: "text", text: JSON.stringify(result) }], ...(result?.error ? { isError: true } : {}) };
  }

  async function handle(m) {
    if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "gskills-gate-mock", version: "1" } } });
    if (m.method === "tools/list") return send({ id: m.id, result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema })) } });
    if (m.method === "tools/call") return send({ id: m.id, result: await callTool(m.params) });
    if (m.method === "ping") return send({ id: m.id, result: {} });
    if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "method not found: " + m.method } });
  }

  let queue = Promise.resolve();
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: "parse error" } }); return; }
    queue = queue.then(() => handle(m)).catch((e) => send({ id: m.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } }));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) serve();

#!/usr/bin/env node
// Reads the outcome of a scheduled, unattended harness run and reports what
// happened to one guarded tool: completed, "blocked, not sent", not called, or
// unknown. It never retries anything and never suggests allowing a tool for
// good to get a refused action through.
//
//   claude -p "<task>" --output-format stream-json --verbose > run.jsonl
//   node tools/guard/check-run.mjs --tool send_email run.jsonl
//   codex exec --json "<task>" > run.jsonl
//   node tools/guard/check-run.mjs --tool send_email run.jsonl
//
// Input: Claude Code's -p result (--output-format stream-json --verbose, or
// json) or Codex's exec --json events, from a file or stdin. Exit codes: 0
// completed (or, for a Claude Code json result, not blocked), 2 usage, 4
// blocked, not sent, 6 not called, 8 unknown. A json result lists refused
// calls but not the calls that ran, so one with a refusal is unknown.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT = { completed: 0, not_blocked: 0, usage: 2, blocked: 4, not_called: 6, unknown: 8 };

export const REASONS = {
  no_route: "nobody was there to approve it in this run",
  cancelled: "a person cancelled it",
};

const spelling = (t) => String(t).replace(/[^A-Za-z0-9_-]/g, "_");

// Codex's refusals when a call needs approval and nobody can give it, as Codex
// 0.172.0 words it, and Codex 0.180.0 without approval_policy = "never".
const NO_ROUTE = [
  "MCP tool call requires approval, but approval policy is never",
  "MCP tool call cancelled: interactive approval is unavailable in exec mode",
];

// Whether a harness's name for a call is the tool asked about: mcp__<server>__<tool>
// on Claude Code, or the bare tool. With a server, only the whole
// mcp__<server>__<tool> name matches, since a server name may hold __. Without
// one, the tool is what follows the first __ after the server, so a server
// whose name holds __ needs --server.
export function matches(name, tool, server = null) {
  const n = String(name ?? "");
  if (server) return n === "mcp__" + spelling(server) + "__" + spelling(tool);
  if (n === tool) return true;
  const m = /^mcp__(.+?)__(.+)$/.exec(n);
  return Boolean(m) && m[2] === spelling(tool);
}

function codexReason(message) {
  const m = String(message ?? "");
  if (NO_ROUTE.includes(m.trim())) return "no_route";
  if (m.trim() === "user cancelled MCP tool call") return "cancelled";
  return null;
}

function parse(text) {
  const trimmed = text.trim();
  if (!trimmed) return { kind: "empty", events: [] };
  const isCodex = (e) => e?.item?.type === "mcp_tool_call" || e?.type === "mcp_tool_call" || String(e?.type ?? "").startsWith("item.") || String(e?.type ?? "").startsWith("thread.") || String(e?.type ?? "").startsWith("turn.");
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === "object" && !Array.isArray(whole)) return { kind: isCodex(whole) ? "codex" : whole.type === "result" ? "claude-json" : "claude-stream", events: [whole] };
  } catch {}
  const events = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { events.push({ unreadable: true }); }
  }
  return { kind: events.some(isCodex) ? "codex" : "claude-stream", events };
}

const denialName = (d) => (typeof d === "string" ? d : d?.tool_name ?? d?.name ?? null);

// The calls of one tool in a run, each with its outcome.
export function readRun(text, { tool, server = null } = {}) {
  const { kind, events } = parse(text);
  const { calls } = readEvents(kind, events, tool, server);
  const unreadable = events.filter((e) => e?.unreadable).length;
  if (unreadable) calls.push({ name: tool, outcome: "unknown", reason: null, note: unreadable + " line(s) of the run are not JSON, so a call may be missing" });
  return { kind, calls };
}

function readEvents(kind, events, tool, server) {
  const calls = [];
  if (kind === "claude-json") {
    const r = events[0];
    const denied = (r.permission_denials ?? []).filter((d) => matches(denialName(d), tool, server));
    for (const d of denied) calls.push({ name: denialName(d), outcome: "blocked", reason: "no_route" });
    if (denied.length) calls.push({ name: tool, outcome: "unknown", reason: null, note: "this result format lists only the refused calls, not the calls that ran, so another " + tool + " call may have gone through; read --output-format stream-json --verbose to be sure" });
    else {
      if (r.type === "result" && r.subtype === "success" && !r.is_error) calls.push({ name: tool, outcome: "not_blocked", reason: null });
      else calls.push({ name: tool, outcome: "unknown", reason: null, note: "the run ended with " + (r.subtype ?? "no result") + (r.is_error ? " (an error)" : "") });
    }
    return { kind, calls };
  }
  if (kind === "claude-stream") {
    const uses = new Map();
    const results = new Map();
    let final = null;
    for (const e of events) {
      if (e?.type === "result") final = e;
      for (const c of e?.message?.content ?? []) {
        if (c?.type === "tool_use" && matches(c.name, tool, server)) uses.set(c.id, c);
        if (c?.type === "tool_result") results.set(c.tool_use_id, c);
      }
    }
    const denials = final?.permission_denials ?? [];
    for (const [id, use] of uses) {
      const res = results.get(id);
      const denied = denials.some((d) => (typeof d === "object" && d?.tool_use_id === id) || (typeof d === "string" && d === use.name && res?.is_error === true));
      if (denied) calls.push({ name: use.name, outcome: "blocked", reason: "no_route" });
      else if (res && !res.is_error) calls.push({ name: use.name, outcome: "completed", reason: null });
      else calls.push({ name: use.name, outcome: "unknown", reason: null, note: res ? "the call failed for another reason, possibly after it reached the service" : "the run has no result for this call" });
    }
    if (!uses.size && final) for (const d of denials.filter((x) => matches(denialName(x), tool, server))) calls.push({ name: denialName(d), outcome: "blocked", reason: "no_route" });
    if (!final && !calls.length) calls.push({ name: tool, outcome: "unknown", reason: null, note: "the run has no final result" });
    return { kind, calls };
  }
  if (kind === "codex") {
    const items = new Map();
    for (const e of events) {
      const item = e?.item ?? (e?.type === "mcp_tool_call" ? e : null);
      if (item?.type !== "mcp_tool_call" || !matches(item.tool, tool) || (server && item.server !== server)) continue;
      items.set(item.id ?? items.size, item);
    }
    for (const item of items.values()) {
      const name = item.server ? item.server + "/" + item.tool : item.tool;
      if (item.status === "completed" && !item.error) { calls.push({ name, outcome: "completed", reason: null }); continue; }
      const reason = item.status === "failed" ? codexReason(item.error?.message) : null;
      if (reason) calls.push({ name, outcome: "blocked", reason });
      else calls.push({ name, outcome: "unknown", reason: null, note: item.status === "failed" ? "the call failed for another reason, possibly after it reached the service" : "the call never finished (" + (item.status ?? "no status") + ")" });
    }
    return { kind, calls };
  }
  return { kind, calls: [{ name: tool, outcome: "unknown", reason: null, note: "the input is empty" }] };
}

// The run's overall outcome: unknown when any call is unknown or when some
// calls went through and others were blocked, else what every call shares.
export function verdict(calls) {
  if (!calls.length) return "not_called";
  const kinds = new Set(calls.map((c) => c.outcome));
  if (kinds.has("unknown") || (kinds.has("blocked") && kinds.size > 1)) return "unknown";
  for (const o of ["blocked", "completed", "not_blocked"]) if (kinds.has(o)) return o;
  return "unknown";
}

export function describe(tool, calls) {
  const out = [];
  for (const c of calls) {
    if (c.outcome === "completed") out.push("completed: " + c.name);
    if (c.outcome === "not_blocked") out.push("not blocked: " + c.name + " was not refused. This result format does not list the calls that ran; use --output-format stream-json to confirm it completed.");
    if (c.outcome === "blocked") out.push("blocked, not sent: " + c.name + " (" + REASONS[c.reason] + "). Ask a person to approve this one action before anything sends it. Do not resend it from a script, and do not allow the tool for good to get it through.");
    if (c.outcome === "unknown") out.push("unknown: " + c.name + " (" + (c.note ?? "the run does not say") + "). It may have reached the service. Check the service itself, such as the sent folder, before any retry; nothing here retries.");
  }
  if (!calls.length) out.push("not called: the run never asked for " + tool + ".");
  return out;
}

export function main(argv, { input = null, log = (s) => process.stdout.write(s + "\n") } = {}) {
  let tool = null, server = null, json = false, file = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tool") tool = argv[++i];
    else if (a === "--server") server = argv[++i];
    else if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") { log("usage: node tools/guard/check-run.mjs --tool <tool> [--server <server>] [--json] [file]   (reads stdin without a file)"); return 0; }
    else if (!a.startsWith("-") && file === null) file = a;
    else { log("usage: node tools/guard/check-run.mjs --tool <tool> [--server <server>] [--json] [file]"); return EXIT.usage; }
  }
  if (!tool) { log("usage: node tools/guard/check-run.mjs --tool <tool> [--server <server>] [--json] [file]"); return EXIT.usage; }
  let text;
  try { text = input ?? fs.readFileSync(file ?? 0, "utf8"); } catch (e) { log("cannot read " + (file ?? "stdin") + ": " + e.message); return EXIT.usage; }
  const { kind, calls } = readRun(text, { tool, server });
  const outcome = verdict(calls);
  if (json) log(JSON.stringify({ tool, input: kind, outcome, exit: EXIT[outcome], calls }));
  else for (const line of describe(tool, calls)) log(line);
  return EXIT[outcome];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

#!/usr/bin/env node
// Search past local coding-agent sessions (Claude Code, Codex, or custom --dir). Read only.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const SECRET = new RegExp("\\b(?:" + ["s" + "k-[A-Za-z0-9_-]{16,}", "g" + "h[pousr]_[A-Za-z0-9]{20,}", "github_" + "pat_[A-Za-z0-9_]{20,}", "x" + "ox[abprs]-[A-Za-z0-9-]{10,}", "AK" + "IA[0-9A-Z]{16}", "AI" + "za[0-9A-Za-z_-]{35}", "x" + "ai-[A-Za-z0-9_-]{20,}", "f" + "c-[0-9a-fA-F]{32}", "e" + "yJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}"].join("|") + ")", "g");
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_LOGIN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=-]{8,}/gi;
const CLI_FLAG_SECRET = /((?:^|\s)(?:--?(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|passphrase|client[-_]?secret|private[-_]?key|bearer|x-api-key)))(\s+|=)(?!-)("[^"\n]*"|'[^'\n]*'|[^\s"';|&]{4,})/gi;
const CLI_USER_PASS = /((?:^|\s)(?:-u|--user)\s+)([^\s"':]+:)([^\s"';|&]+)/gi;
const CLI_SHORT_PASS = /((?:^|\s)-p)([^\s"';|&]{4,})/g;
const CLI_CONFIG_SECRET = /(\bconfigure\s+set\s+(?:aws_secret_access_key|aws_session_token|secret|token|password)\s+)([^\s"';|&]{4,})/gi;
const CLI_HEADER_SECRET = /((?:^|\s)(?:-H|--header)\s+["'](?:authorization|x-api-key|api-key|x-auth-token|cookie)\s*:\s*)([^"'\n]+)(["'])/gi;
const BENIGN_KEY = /^(?:author|authority|max[_-]?tokens|min[_-]?tokens|total[_-]?tokens|prompt[_-]?tokens|completion[_-]?tokens|input[_-]?tokens|output[_-]?tokens|token[_-]?count|token[_-]?limit|tokenizer|cache[_-]?key|primary[_-]?key|foreign[_-]?key|sort[_-]?key|partition[_-]?key|sharding[_-]?key|hot[_-]?key|row[_-]?key|s3[_-]?key|object[_-]?key|routing[_-]?key|lookup[_-]?key|idempotency[_-]?key|keyboard|monkey|turkey|donkey|jockey|pwd|cwd|keyframe|keynote|keyword|keywords|keystone)$/i;
const SENSITIVE_KEY = /(?:key|token|secret|passw(?:or)?d|passwd|passphrase|credential|auth|cookie|session[_-]?id|(?:^|[_.-])(?:sid|pat|pass|pwd)(?:$|[_.-]))/i;
const ASSIGNED_KEY = /\b([A-Za-z_][A-Za-z0-9_.-]*)((?:\\?['"])?\s*[:=]\s*)/g;
const ASSIGNED_VAL = /\\"(?:\\\\\\"|\\\\|\\[^"\\\n]|[^"\\\n])*\\"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\\"[^\n]+|"[^\n]+|'[^\n]+|[^\s"',;}]{4,}/y;
const SYSTEM_TAG = /^<(?:system-reminder|local-command|command-name|command-message|task-notification|teammate-message|environment_context|permissions|INSTRUCTIONS)\b/i;
const VALID_ROLES = new Set(["user", "assistant", "tool"]);

function isSecretKeyName(name) {
  const norm = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (BENIGN_KEY.test(norm) || BENIGN_KEY.test(name)) return false;
  return SENSITIVE_KEY.test(norm);
}

function maskAssigned(text) {
  ASSIGNED_KEY.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = ASSIGNED_KEY.exec(text)) !== null) {
    if (!isSecretKeyName(m[1])) continue;
    const valStart = ASSIGNED_KEY.lastIndex;
    ASSIGNED_VAL.lastIndex = valStart;
    const vm = ASSIGNED_VAL.exec(text);
    if (!vm) continue;
    const value = vm[0];
    const replacement = value.startsWith('\\"')
      ? (value.length >= 4 && value.endsWith('\\"') ? '\\"[hidden]\\"' : '\\"[hidden]')
      : /^["']/.test(value)
        ? (value.length >= 2 && value.endsWith(value[0]) ? value[0] + "[hidden]" + value[0] : value[0] + "[hidden]")
        : "[hidden]";
    out += text.slice(cursor, valStart) + replacement;
    cursor = valStart + value.length;
    ASSIGNED_KEY.lastIndex = cursor;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function maskLeaf(text) {
  const masked = String(text)
    .replace(PRIVATE_KEY, "[private key hidden]")
    .replace(URL_LOGIN, "$1[login hidden]@")
    .replace(CLI_HEADER_SECRET, "$1[hidden]$3")
    .replace(CLI_USER_PASS, "$1$2[hidden]")
    .replace(CLI_CONFIG_SECRET, "$1[hidden]")
    .replace(CLI_SHORT_PASS, "$1[hidden]")
    .replace(BEARER, "$1 [hidden]")
    .replace(CLI_FLAG_SECRET, (all, flag, sp, value) => flag + sp + (/^["']/.test(value) ? value[0] + "[hidden]" + value[0] : "[hidden]"));
  return maskAssigned(masked).replace(SECRET, (m) => m.slice(0, 4) + "…[hidden]");
}

function maskJsonNode(node) {
  if (typeof node === "string") return maskLeaf(node);
  if (Array.isArray(node)) return node.map(maskJsonNode);
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string" && isSecretKeyName(k)) out[k] = "[hidden]";
      else out[k] = maskJsonNode(v);
    }
    return out;
  }
  return node;
}

export const mask = (text) => {
  const s = String(text).replace(PRIVATE_KEY, "[private key hidden]");
  const trimmed = s.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try { return JSON.stringify(maskJsonNode(JSON.parse(trimmed))); } catch {}
  }
  return s.split("\n").map((line) => {
    const t = line.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try { return JSON.stringify(maskJsonNode(JSON.parse(t))); } catch {}
    }
    return maskLeaf(line);
  }).join("\n");
};

const within = (child, parent) => child === parent || child.startsWith(parent === sep ? sep : parent + sep);

export function validateExtraDir(dir, home = homedir()) {
  const abs = resolve(dir);
  const homeReal = existsSync(home) ? realpathSync(home) : resolve(home);
  const targetReal = existsSync(abs) ? realpathSync(abs) : abs;
  if (targetReal === sep || targetReal === homeReal || within(homeReal, targetReal)) {
    throw new Error("--dir must be a specific subdirectory, not / or your home directory: " + dir);
  }
  return abs;
}

export function defaultRoots(home = homedir(), extraDirs = [], { includeDefault = true } = {}) {
  const base = [];
  if (includeDefault || extraDirs.length === 0) {
    base.push(
      { harness: "claude-code", dir: process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, "projects") : join(home, ".claude", "projects") },
      { harness: "codex", dir: join(process.env.CODEX_HOME || join(home, ".codex"), "sessions") },
    );
  }
  for (const d of extraDirs) base.push({ harness: "custom", dir: resolve(d) });
  return base;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith(".jsonl")) out.push({ path: p, mtime: st.mtimeMs });
  }
  return out;
}

function forEachLine(filePath, fn) {
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(65536);
  const decoder = new StringDecoder("utf8");
  let leftover = "";
  let lineNo = 0;
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const chunk = leftover + decoder.write(buf.subarray(0, n));
      const parts = chunk.split("\n");
      leftover = parts.pop() || "";
      for (const line of parts) {
        lineNo++;
        if (fn(line, lineNo) === false) return;
      }
    }
    leftover += decoder.end();
    if (leftover) {
      lineNo++;
      fn(leftover, lineNo);
    }
  } finally {
    closeSync(fd);
  }
}

function texts(value, out = [], insideInput = false, skipToolUseResult = false) {
  if (typeof value === "string") { if (insideInput && value.trim()) out.push(value); return out; }
  if (Array.isArray(value)) { for (const v of value) texts(v, out, insideInput, skipToolUseResult); return out; }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (skipToolUseResult && k === "toolUseResult") continue;
      if (insideInput && isSecretKeyName(k) && typeof v === "string") { out.push(k + ": [hidden]"); continue; }
      if ((k === "text" || k === "content" || k === "output" || k === "arguments") && typeof v === "string") out.push(v);
      else if (k === "input") texts(v, out, true, skipToolUseResult);
      else texts(v, out, insideInput, skipToolUseResult);
    }
  }
  return out;
}

export function readEntry(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const p = o.payload ?? o;
  const role = o.message?.role ?? p.role ?? o.type ?? p.type ?? "";
  const parts = Array.isArray(o.message?.content) ? o.message.content : null;
  const hasToolResult = Boolean(parts && parts.some((c) => c?.type === "tool_result"));
  const hasTool = Boolean(parts && parts.some((c) => c?.type === "tool_result" || c?.type === "tool_use"));
  const hasProse = Boolean(parts && parts.some((c) => (c?.type === "text" || c?.type === "output_text") && typeof c.text === "string" && c.text.trim()));
  const kind = p.type === "function_call" || p.type === "function_call_output" || o.toolUseResult || (hasTool && !hasProse) ? "tool" : role;
  return { time: o.timestamp ?? p.timestamp ?? "", role: kind, cwd: o.cwd ?? p.cwd ?? "", text: texts(o, [], false, hasToolResult).join("\n") };
}

function parseEntryTimestamp(timeStr) {
  if (!timeStr) return null;
  const ts = Date.parse(timeStr);
  return Number.isNaN(ts) ? null : ts;
}

export function sessions({ roots = defaultRoots(), sinceMs = 0 } = {}) {
  const all = [];
  for (const r of roots) for (const f of walk(r.dir)) if (f.mtime >= sinceMs) all.push({ harness: r.harness, root: r.dir, ...f });
  return all.sort((a, b) => b.mtime - a.mtime);
}

function snippet(text, term) {
  const i = Math.max(0, text.toLowerCase().indexOf(term.toLowerCase()));
  return text.slice(Math.max(0, i - 80), i + term.length + 80).replace(/\s+/g, " ").trim();
}

export function sessionFile(path, roots = defaultRoots()) {
  const real = realpathSync(path);
  const inside = roots.some((r) => {
    if (!existsSync(r.dir)) return false;
    const rr = realpathSync(r.dir);
    return real.startsWith(rr === sep ? sep : rr + sep);
  });
  if (!inside || !real.endsWith(".jsonl")) throw new Error("not a session file under " + roots.map((r) => r.dir).join(" or "));
  return real;
}

export function projectOf(s) {
  let cwd = null;
  forEachLine(s.path, (line, lineNo) => {
    const e = readEntry(line);
    if (e?.cwd) { cwd = e.cwd; return false; }
    if (lineNo >= 20) return false;
  });
  return cwd || relative(s.root, s.path).split(sep)[0];
}

export function search(terms, { roots, sinceMs = 0, limit = 20, role = null } = {}) {
  const want = terms.map((t) => t.toLowerCase()).filter(Boolean);
  const hits = [];
  let scanned = 0;
  let limitReached = false;
  let undatedSkipped = 0;
  for (const s of sessions({ roots, sinceMs })) {
    scanned++;
    forEachLine(s.path, (line, lineNo) => {
      if (!line) return;
      const e = readEntry(line);
      if (!e || !e.text || (role && e.role !== role)) return;
      if (sinceMs) {
        const ts = parseEntryTimestamp(e.time);
        if (ts === null) { undatedSkipped++; return; }
        if (ts < sinceMs) return;
      }
      const text = mask(e.text), low = text.toLowerCase();
      if (want.every((t) => low.includes(t))) {
        if (hits.length >= limit) { limitReached = true; return false; }
        hits.push({ harness: s.harness, session: s.path, line: lineNo, time: e.time, role: e.role, snippet: snippet(text, want[0]) });
      }
    });
    if (limitReached) break;
  }
  return { hits, scanned, ...(limitReached ? { limit_reached: true } : {}), ...(undatedSkipped ? { undated_skipped: undatedSkipped } : {}) };
}

export function show(path, line, { before = 2, after = 2, maxChars = 4000, roots = defaultRoots() } = {}) {
  const file = sessionFile(path, roots);
  const from = Math.max(1, line - before);
  const to = line + after;
  const out = [];
  forEachLine(file, (raw, lineNo) => {
    if (lineNo < from) return;
    if (lineNo > to) return false;
    const e = readEntry(raw);
    if (e) out.push({ line: lineNo, time: e.time, role: e.role, text: mask(e.text).slice(0, maxChars) });
  });
  return out;
}

export function prompts(path, { limit = 200, roots = defaultRoots(), sinceMs = 0, stats = null } = {}) {
  const file = sessionFile(path, roots);
  const out = [];
  let undatedSkipped = 0;
  let truncated = false;
  forEachLine(file, (raw, lineNo) => {
    if (!raw) return;
    const e = readEntry(raw);
    if (!e || e.role !== "user") return;
    if (sinceMs) {
      const ts = parseEntryTimestamp(e.time);
      if (ts === null) { undatedSkipped++; return; }
      if (ts < sinceMs) return;
    }
    const text = mask(e.text).trim();
    if (!text || SYSTEM_TAG.test(text)) return;
    if (out.length >= limit) { truncated = true; return false; }
    out.push({ line: lineNo, time: e.time, text: text.slice(0, 500) });
  });
  if (stats) { stats.undated_skipped = undatedSkipped; stats.truncated = truncated; }
  return out;
}

function parseSince(v) {
  if (!v) return 0;
  const m = v.match(/^(\d+)([hdw])$/);
  if (m) return Date.now() - Number(m[1]) * { h: 3600e3, d: 86400e3, w: 604800e3 }[m[2]];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("--since expects e.g. 7d, 48h, 2w, or YYYY-MM-DD");
  const d = new Date(v + "T00:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw new Error("--since is not a valid calendar date: " + v);
  return d.getTime();
}

function posInt(name, raw, allowZero = false) {
  if (!/^\d+$/.test(String(raw))) throw new Error("--" + name + " must be a whole number");
  const n = Number(raw);
  if (!allowZero && n < 1) throw new Error("--" + name + " must be >= 1");
  return n;
}

const USAGE = "usage: sessions.mjs list [--since 14d] [--limit 20] [--dir <path>] [--include-default] | search <terms...> [--since 30d] [--limit 20] [--role user|assistant|tool] [--dir <path>] [--include-default] | show <file> --line <N> [--before 2] [--after 2] [--max-chars 4000] [--dir <path>] | prompts <file> [--since 30d] [--limit 200] [--dir <path>]";

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) { console.log(USAGE); process.exit(0); }
  const [cmd, ...args] = argv;
  const opts = { limit: null, role: null, since: null, before: 2, after: 2, line: null, maxChars: 4000, extraDirs: [], includeDefault: false };
  const rest = [];
  try {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const need = (flag) => {
        const v = args[++i];
        if (v === undefined || v === "" || v.startsWith("--")) throw new Error(flag + " requires a value");
        return v;
      };
      if (a === "--since") opts.since = need(a);
      else if (a === "--limit") opts.limit = posInt("limit", need(a));
      else if (a === "--role") { const r = need(a); if (!VALID_ROLES.has(r)) throw new Error("--role must be one of: user, assistant, tool"); opts.role = r; }
      else if (a === "--before") opts.before = posInt("before", need(a), true);
      else if (a === "--after") opts.after = posInt("after", need(a), true);
      else if (a === "--line") opts.line = posInt("line", need(a));
      else if (a === "--max-chars") opts.maxChars = posInt("max-chars", need(a), true);
      else if (a === "--dir" || a === "--root") opts.extraDirs.push(validateExtraDir(need(a)));
      else if (a === "--include-default") opts.includeDefault = true;
      else if (a.startsWith("--")) throw new Error("unknown option " + a);
      else rest.push(a);
    }
    opts.sinceMs = parseSince(opts.since);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  const roots = defaultRoots(homedir(), opts.extraDirs, { includeDefault: opts.includeDefault || opts.extraDirs.length === 0 });
  const limit = opts.limit ?? (cmd === "prompts" ? 200 : 20);
  let out;
  try {
    if (cmd === "search") {
      if (!rest.some(Boolean)) { console.error(USAGE); process.exit(2); }
      out = search(rest, { roots, sinceMs: opts.sinceMs, limit, role: opts.role });
    } else if (cmd === "list") {
      const all = sessions({ roots, sinceMs: opts.sinceMs });
      out = all.slice(0, limit).map((s) => ({ harness: s.harness, session: s.path, project: projectOf(s), modified: new Date(s.mtime).toISOString(), first_prompt: (prompts(s.path, { roots, sinceMs: opts.sinceMs, limit: 1 })[0]?.text || "").slice(0, 160) }));
      if (all.length > limit) console.error("showing the newest " + limit + " of " + all.length + " sessions; pass --limit to see more");
    } else if (cmd === "show" && rest[0]) {
      sessionFile(rest[0], roots);
      if (opts.line === null) { console.error("show requires --line <N>\n" + USAGE); process.exit(2); }
      out = show(rest[0], opts.line, { before: opts.before, after: opts.after, maxChars: opts.maxChars, roots });
    } else if (cmd === "prompts" && rest[0]) {
      const stats = {};
      out = prompts(rest[0], { roots, sinceMs: opts.sinceMs, limit, stats });
      if (stats.truncated) console.error("prompt output truncated at --limit " + limit + "; pass a higher --limit to see more");
      if (stats.undated_skipped) console.error("skipped " + stats.undated_skipped + " undated or invalid-timestamp prompt(s) for --since window");
    } else { console.error(USAGE); process.exit(2); }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();

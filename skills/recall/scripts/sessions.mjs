#!/usr/bin/env node
// Search past Claude Code and Codex sessions on this machine. Read only: it never writes to the session folders.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_LOGIN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=-]{8,}/gi;
const ASSIGNED = /\b([A-Za-z0-9_.-]*(?:key|token|secret|passw(?:or)?d|pwd|credential|auth)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;}]{4,})/gi;
export const mask = (text) => text
  .replace(PRIVATE_KEY, "[private key hidden]")
  .replace(URL_LOGIN, "$1[login hidden]@")
  .replace(BEARER, "$1 [hidden]")
  .replace(ASSIGNED, (all, name, sep, value) => name + sep + (/^["']/.test(value) ? value[0] + "[hidden]" + value[0] : "[hidden]"))
  .replace(SECRET, (m) => m.slice(0, 4) + "…[hidden]");

export function defaultRoots(home = homedir()) {
  return [
    { harness: "claude-code", dir: process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, "projects") : join(home, ".claude", "projects") },
    { harness: "codex", dir: join(process.env.CODEX_HOME || join(home, ".codex"), "sessions") },
  ];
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

function texts(value, out = []) {
  if (typeof value === "string") return out;
  if (Array.isArray(value)) { for (const v of value) texts(v, out); return out; }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if ((k === "text" || k === "content" || k === "output" || k === "arguments") && typeof v === "string") out.push(v);
      else texts(v, out);
    }
  }
  return out;
}

export function readEntry(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const p = o.payload ?? o;
  const role = o.message?.role ?? p.role ?? o.type ?? p.type ?? "";
  const toolResult = Array.isArray(o.message?.content) && o.message.content.some((c) => c?.type === "tool_result" || c?.type === "tool_use");
  const kind = p.type === "function_call" || p.type === "function_call_output" || o.toolUseResult || toolResult ? "tool" : role;
  return { time: o.timestamp ?? p.timestamp ?? "", role: kind, cwd: o.cwd ?? p.cwd ?? "", text: texts(o).join("\n") };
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
  const inside = roots.some((r) => existsSync(r.dir) && real.startsWith(realpathSync(r.dir) + sep));
  if (!inside || !real.endsWith(".jsonl")) throw new Error("not a session file under " + roots.map((r) => r.dir).join(" or "));
  return real;
}

export function projectOf(s) {
  for (const line of readFileSync(s.path, "utf8").split("\n", 20)) { const e = readEntry(line); if (e?.cwd) return e.cwd; }
  return relative(s.root, s.path).split(sep)[0];
}

export function search(terms, { roots, sinceMs = 0, limit = 20, role = null } = {}) {
  const want = terms.map((t) => t.toLowerCase()).filter(Boolean);
  const hits = [];
  let scanned = 0;
  for (const s of sessions({ roots, sinceMs })) {
    scanned++;
    const lines = readFileSync(s.path, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!line || hits.length >= limit) return;
      const e = readEntry(line);
      if (!e || !e.text || (role && e.role !== role)) return;
      if (sinceMs && e.time && Date.parse(e.time) < sinceMs) return;
      const text = mask(e.text), low = text.toLowerCase();
      if (want.every((t) => low.includes(t))) hits.push({ harness: s.harness, session: s.path, line: i + 1, time: e.time, role: e.role, snippet: snippet(text, want[0]) });
    });
    if (hits.length >= limit) break;
  }
  return { hits, scanned };
}

export function show(path, line, { before = 3, after = 3, roots } = {}) {
  const lines = readFileSync(sessionFile(path, roots), "utf8").split("\n");
  const out = [];
  for (let i = Math.max(1, line - before); i <= Math.min(lines.length, line + after); i++) {
    const e = readEntry(lines[i - 1]);
    if (e && e.text) out.push({ line: i, time: e.time, role: e.role, text: mask(e.text) });
  }
  return out;
}

export function prompts(path, { roots } = {}) {
  return readFileSync(sessionFile(path, roots), "utf8").split("\n").map((l, i) => ({ i: i + 1, e: readEntry(l) })).filter(({ e }) => e && e.role === "user" && e.text && !e.text.startsWith("<")).map(({ i, e }) => ({ line: i, time: e.time, text: mask(e.text) }));
}

const since = (v) => { const m = /^(\d+)([hd])$/.exec(v || ""); return m ? Date.now() - Number(m[1]) * (m[2] === "h" ? 3600e3 : 86400e3) : 0; };

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (name) => { const i = rest.indexOf("--" + name); return i < 0 ? undefined : rest.splice(i, 2)[1]; };
  const sinceMs = since(flag("since")), limit = Number(flag("limit") || 20), role = flag("role") || null;
  const before = Number(flag("before") || 3), after = Number(flag("after") || 3), line = Number(flag("line") || 1);
  let out;
  const usage = () => { console.error("usage: sessions.mjs search <words...> [--since 7d] [--role user] | list [--since 7d] | show <file> --line N | prompts <file>"); process.exit(2); };
  try {
    if (cmd === "search") {
      if (!rest.some(Boolean)) usage();
      out = search(rest, { sinceMs, limit, role });
    } else if (cmd === "list") {
      out = sessions({ sinceMs }).slice(0, limit).map((s) => ({ harness: s.harness, session: s.path, project: projectOf(s), modified: new Date(s.mtime).toISOString(), first_prompt: (prompts(s.path)[0]?.text || "").slice(0, 160) }));
      if (out.length === limit) console.error("showing the newest " + limit + " sessions; pass --limit to see more");
    } else if ((cmd === "show" || cmd === "prompts") && rest[0]) {
      out = cmd === "show" ? show(rest[0], line, { before, after }) : prompts(rest[0]);
    } else usage();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();

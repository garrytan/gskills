#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SMALL_LINES = 50;

const BUILT = /(^|\/)(dist|build|out|coverage|\.next|node_modules)\/|\.min\.(js|css)$|\.map$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

export function hasLoginUrl(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/([^\s/?#()<>"'\]]+)/gi)) {
    const at = m[2].lastIndexOf("@");
    if (at <= 0) continue;
    let user = m[2].slice(0, at);
    try { user = decodeURIComponent(user); } catch {}
    if (!/^(ssh|git|git\+ssh|sftp)$/i.test(m[1] || "") || !/^[\w.-]+$/.test(user)) return true;
  }
  return false;
}

export function parseDiff(diff) {
  const files = [];
  let file = null, line = 0, inHunk = false, parents = 1;
  for (const raw of String(diff).split("\n")) {
    const combined = raw.match(/^diff --(?:cc|combined) (.+)$/);
    if (raw.startsWith("diff --git ") || combined) { file = { path: combined ? combined[1] : raw.split(" b/").pop(), added: [], removed: 0 }; files.push(file); inHunk = false; continue; }
    if (!file) continue;
    if (!inHunk && (raw.startsWith("+++ ") || raw.startsWith("--- "))) continue;
    const hunk = raw.match(/^(@@+) (?:-\d+(?:,\d+)? )+\+(\d+)/);
    if (hunk) { parents = hunk[1].length - 1; line = Number(hunk[2]); inHunk = true; continue; }
    const mark = raw.slice(0, parents);
    if (mark.length === parents && /^\++$/.test(mark)) { file.added.push({ line, text: raw.slice(parents) }); line++; }
    else if (mark.includes("-")) file.removed++;
    else line++;
  }
  return files;
}

export function scrub({ diff, history = "", messages = "", branch = "" }) {
  const blocking = [], warnings = [];
  const login = "an address carries a login (a name or password before the @)";
  const files = parseDiff(diff);
  for (const f of files) {
    if (BUILT.test(f.path)) warnings.push(f.path + ": built or generated output; change the source and rebuild instead, unless the repository keeps this file by hand");
    for (const a of f.added) if (hasLoginUrl(a.text)) blocking.push(f.path + ":" + a.line + ": " + login);
  }
  for (const f of parseDiff(history)) {
    if (blocking.some((x) => x.startsWith(f.path + ":"))) continue;
    if (f.added.some((a) => hasLoginUrl(a.text))) { const line = f.path + " (in an earlier commit on this branch): " + login; if (!blocking.includes(line)) blocking.push(line); }
  }
  if (hasLoginUrl(messages)) blocking.push("commit message: " + login);
  if (hasLoginUrl(branch)) blocking.push("branch name: " + login);
  const changed = files.reduce((n, f) => n + f.added.length + f.removed, 0);
  const tier = changed <= SMALL_LINES && files.length <= 3 ? "small" : "large";
  return { ok: blocking.length === 0, tier, files: files.length, lines_changed: changed, blocking, warnings };
}

function git(args, cwd) { return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); }

export function scrubRepo({ base = "origin/main", cwd = process.cwd() } = {}) {
  const range = base + "...HEAD";
  return scrub({ diff: git(["diff", "--no-color", "--no-ext-diff", range], cwd), history: git(["log", "-p", "--cc", "--no-color", "--no-ext-diff", "--format=", base + "..HEAD"], cwd), messages: git(["log", "--format=%B", base + "..HEAD"], cwd), branch: git(["rev-parse", "--abbrev-ref", "HEAD"], cwd).trim() });
}

function main() {
  const argv = process.argv.slice(2);
  let base = "origin/main";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base" && argv[i + 1]) base = argv[++i];
    else { console.error("usage: prepush.mjs [--base origin/main]"); process.exit(2); }
  }
  const r = scrubRepo({ base });
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  process.exit(r.ok ? (r.warnings.length ? 3 : 0) : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}

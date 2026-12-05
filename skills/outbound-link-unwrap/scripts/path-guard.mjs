#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

const MAX_PATH = 200;

export function poisoned(arg) {
  const s = String(arg ?? "");
  if (!s.trim()) return "empty";
  if (s.includes("\n")) return "contains a line break";
  if (s.includes("](")) return "contains a Markdown link: ](";
  if (/^\s*\[/.test(s)) return "starts with [ (a Markdown link label)";
  if (/https?:\/?\//i.test(s)) return "contains a web address";
  if (/(^|\/)(www\.)?github\.com\//i.test(s)) return "contains github.com";
  if (s.includes("`")) return "contains a backtick";
  if (s.length > MAX_PATH) return "is " + s.length + " characters long; a file path that long has usually swallowed a link";
  return null;
}

function peel(s) {
  let t = s.trim();
  for (let i = 0; i < 5; i++) {
    const before = t;
    t = t.replace(/^`+|`+$/g, "").replace(/^<(.+)>$/, "$1").replace(/^\*\*(.+)\*\*$/, "$1").replace(/^["'](.+)["']$/, "$1").trim();
    if (t === before) break;
  }
  return t;
}

function stripTrailing(s) {
  let t = s;
  while (/[.,;:!?]$/.test(t) || (t.endsWith(")") && (t.match(/\(/g) || []).length < (t.match(/\)/g) || []).length)) t = t.slice(0, -1);
  return t;
}

export function parseRef(ref) {
  let s = peel(String(ref));
  const md = s.match(/^\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/);
  let label = null;
  if (md) {
    label = md[1].trim();
    s = md[2];
  } else s = peel(stripTrailing(s));
  s = s.replace(/^(https?):\/(?!\/)/i, "$1://");
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { return { error: "not a readable address" }; }
    if (u.username || u.password) return { error: "the address carries a login; remove it and try again" };
    const parts = u.pathname.split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    let repo = null, path = null, refAndPath = null;
    if (/^raw\.githubusercontent\.com$/i.test(u.hostname) && parts.length >= 4) {
      repo = parts[0] + "/" + parts[1];
      refAndPath = parts.slice(2);
      path = parts.slice(3).join("/");
    } else {
      const dash = parts.indexOf("-");
      const at = parts.findIndex((p, i) => (p === "blob" || p === "tree" || p === "raw") && i >= 2);
      const src = parts.indexOf("src");
      if (at >= 2) {
        repo = parts.slice(0, dash >= 0 && dash < at ? dash : at).join("/");
        refAndPath = parts.slice(at + 1);
        path = parts.slice(at + 2).join("/");
      } else if (src >= 2 && parts[src + 1] === "branch") {
        repo = parts.slice(0, src).join("/");
        refAndPath = parts.slice(src + 2);
        path = parts.slice(src + 3).join("/");
      }
    }
    if (!path) return label && !poisoned(label) && /[/.]/.test(label) ? { path: label, repo: null, host: u.hostname, via: "label" } : { error: "the address does not point at a file in a repository" };
    const anchor = /^#L(\d+)/.exec(u.hash);
    return { path, refAndPath, repo, host: u.hostname.toLowerCase(), line: anchor ? Number(anchor[1]) : null, via: "url" };
  }
  const plain = s.split("#")[0].split("?")[0];
  const lineMatch = plain.match(/:(\d+)(?::\d+)?$/);
  return { path: plain.replace(/:(\d+)(:\d+)?$/, ""), repo: null, host: null, line: lineMatch ? Number(lineMatch[1]) : null, via: md ? "link" : "path" };
}

export function parseRoots(text = "") {
  const map = {};
  for (const pair of text.split(/[;\n]/).map((x) => x.trim()).filter(Boolean)) {
    const i = pair.indexOf("=");
    if (i > 0) map[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim();
  }
  return map;
}

function gitRepoOf(dir) {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd: top, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = remote.match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](?:\d+\/)?(.+?)(?:\.git)?\/?$/i);
    return { top, host: m ? m[1].toLowerCase() : null, repo: m ? m[2].toLowerCase() : null };
  } catch {
    return null;
  }
}

function inside(root, full) {
  const r = resolve(root);
  return full === r || full.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function unwrap(ref, { roots = parseRoots(readEnv("GSKILLS_LINK_ROOTS") || ""), cwd = process.cwd(), here = gitRepoOf } = {}) {
  const parsed = parseRef(ref);
  if (parsed.error) return { ok: false, error: parsed.error };
  if (!parsed.repo) {
    const full = isAbsolute(parsed.path) ? parsed.path : resolve(cwd, parsed.path);
    const why = poisoned(full);
    if (why) return { ok: false, error: "could not get a clean path: it " + why };
    return { ok: true, path: full, repo: null, line: parsed.line ?? null, via: parsed.via, exists: existsSync(full) };
  }
  const repo = parsed.repo.toLowerCase();
  let root = roots[parsed.host + "/" + repo] || (parsed.host === "github.com" || parsed.host === "raw.githubusercontent.com" ? roots[repo] : null) || null;
  if (!root) {
    const local = here(cwd);
    const hostOk = local && (local.host === parsed.host || (parsed.host === "raw.githubusercontent.com" && local.host === "github.com"));
    if (local && hostOk && local.repo === repo) root = local.top;
  }
  if (!root) return { ok: false, repo: parsed.repo, host: parsed.host, error: "no local folder is known for " + parsed.host + "/" + parsed.repo + "; run from its checkout or add " + parsed.host + "/" + parsed.repo + "=/path/to/checkout to GSKILLS_LINK_ROOTS" };
  const segments = parsed.refAndPath || [];
  const choices = [];
  for (let k = 1; k < segments.length; k++) {
    const full = resolve(root, segments.slice(k).join("/"));
    if (inside(root, full)) choices.push({ ref: segments.slice(0, k).join("/"), full });
  }
  if (!choices.length) return { ok: false, repo: parsed.repo, error: "the link points outside the checkout for " + parsed.repo };
  const existing = choices.filter((c) => existsSync(c.full));
  if (existing.length > 1) return { ok: false, repo: parsed.repo, error: "the branch name may contain slashes and more than one file matches (" + existing.map((c) => relative(root, c.full)).join(", ") + "); give the local path instead" };
  const pick = existing[0] || choices[0];
  const why = poisoned(pick.full);
  if (why) return { ok: false, error: "could not get a clean path: it " + why };
  const SEP_RE = sep === "\\" ? /[\\/]/ : /\//;
  const real = (p) => {
    let cur = parse(p).root;
    const queue = p.slice(cur.length).split(SEP_RE).filter(Boolean);
    let hops = 0;
    while (queue.length) {
      const c = queue.shift();
      if (c === ".") continue;
      if (c === "..") { cur = dirname(cur); continue; }
      const next = join(cur, c);
      let st;
      try {
        st = lstatSync(next);
      } catch (err) {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return join(next, ...queue);
        return null;
      }
      if (!st.isSymbolicLink()) { cur = next; continue; }
      if (++hops > 40) return null;
      const t = readlinkSync(next);
      if (isAbsolute(t)) cur = parse(t).root;
      queue.unshift(...t.slice(isAbsolute(t) ? parse(t).root.length : 0).split(SEP_RE).filter(Boolean));
    }
    return cur;
  };
  const target = real(pick.full);
  if (!target || !inside(real(root), target)) return { ok: false, repo: parsed.repo, error: "the link resolves through a symlink to a path outside the checkout for " + parsed.repo };
  const note = !existing.length && choices.length > 1 ? "the branch name may contain slashes; no candidate exists yet, so the shortest reading of the branch was used" : null;
  return { ok: true, path: pick.full, repo: parsed.repo, host: parsed.host, ref: pick.ref, line: parsed.line ?? null, via: parsed.via, exists: existing.length > 0, ...(note ? { note } : {}) };
}

export function scanJunk(dir, { maxDepth = 6 } = {}) {
  const found = [];
  const bad = (name) => name.startsWith("[") || /^https?:$/i.test(name) || name.includes("](") || /^(www\.)?github\.com$/i.test(name);
  const walk = (d, depth, inJunk) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const p = join(d, e.name);
      const junk = inJunk || bad(e.name);
      if (e.isDirectory()) walk(p, depth + 1, junk);
      else if (junk) {
        let bytes = null;
        try { bytes = lstatSync(p).size; } catch {}
        found.push({ path: p, relative: relative(dir, p), bytes, link: e.isSymbolicLink() });
      }
    }
  };
  walk(dir, 0, false);
  return found;
}

function main(argv) {
  const [cmd, arg] = argv;
  const json = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
  if (cmd === "check" && arg !== undefined) {
    const why = poisoned(arg);
    json(why ? { ok: false, reason: why, advice: "do not retry with this string; unwrap it or rebuild the path from its folder and file name" } : { ok: true });
    return why ? 1 : 0;
  }
  if (cmd === "unwrap" && arg) {
    const r = unwrap(arg);
    if (argv.includes("--json")) json(r);
    else if (r.ok) process.stdout.write(r.path + "\n");
    else process.stderr.write("path-guard: " + r.error + "\n");
    return r.ok ? 0 : 1;
  }
  if (cmd === "scan-junk") {
    const found = scanJunk(resolve(arg || "."));
    json({ found: found.length, files: found });
    return 0;
  }
  process.stderr.write("usage: path-guard.mjs check <arg> | unwrap <link-or-path> [--json] | scan-junk [folder]\n");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

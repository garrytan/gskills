#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_PATH = 200;
const MAX_EXISTING_PATH = 4096;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const FILE_LINE_RE = /^[a-z0-9._-]+:\d+(?::\d+)?$/i;

function hasNonPathScheme(s) {
  return URI_SCHEME_RE.test(s) && !WIN_DRIVE_RE.test(s) && !FILE_LINE_RE.test(s);
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

export function poisoned(arg) {
  const s = String(arg ?? "");
  if (!s.trim()) return "empty";
  if (s.includes("\n") || s.includes("\r")) return "contains a line break";
  if (s.includes("](")) return "contains a Markdown link: ](";
  if (/^\s*\[[^\]]*$/.test(s)) return "starts with an unclosed [ (a broken Markdown link label)";
  if (/https?:\/?\//i.test(s)) return "contains a web address";
  if (hasNonPathScheme(s.trim())) return "contains a URI scheme (" + s.trim().slice(0, s.trim().indexOf(":") + 1) + ")";
  if (/(^|\/)(www\.)?github\.com\//i.test(s) && !existsSync(s)) return "contains github.com";
  if (s.includes("`")) return "contains a backtick";
  const limit = existsSync(s) ? MAX_EXISTING_PATH : MAX_PATH;
  if (s.length > limit) return "is " + s.length + " characters long; a file path that long has usually swallowed a link";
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

function parseMarkdownLink(s) {
  if (!s.startsWith("[")) return null;
  const closeBracket = s.indexOf("](");
  if (closeBracket < 0) return null;
  const label = s.slice(1, closeBracket);
  let i = closeBracket + 2;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (s[i] === "<") {
    const closeAngle = s.indexOf(">", i + 1);
    if (closeAngle < 0) return null;
    const closeParen = s.indexOf(")", closeAngle + 1);
    if (closeParen < 0) return null;
    const dest = s.slice(i + 1, closeAngle).trim();
    if (!dest) return null;
    return { label: label.trim(), dest };
  }
  const destStart = i;
  let depth = 1;
  let inTitle = false;
  let destEnd = -1;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (!inTitle && /\s/.test(ch)) {
      destEnd = i;
      inTitle = true;
    } else if (ch === "(" && !inTitle) {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        if (destEnd < 0) destEnd = i;
        break;
      }
    }
    i++;
  }
  if (depth !== 0 || destEnd < 0) return null;
  const dest = s.slice(destStart, destEnd).trim();
  if (!dest) return null;
  return { label: label.trim(), dest };
}

function decodeSegments(p) {
  return p.split("/").map((seg) => { try { return decodeURIComponent(seg); } catch { return seg; } }).join("/");
}

export function parseRef(ref) {
  let s = peel(String(ref ?? ""));
  const md = parseMarkdownLink(s);
  if (md) {
    s = md.dest;
  } else {
    s = peel(stripTrailing(s));
  }
  if (!s) return { error: "empty" };
  s = s.replace(/^(https?):\/(?!\/)/i, "$1://");
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { return { error: "not a readable address" }; }
    if (u.username || u.password) return { error: "the address carries a login; remove it and try again" };
    const parts = u.pathname.split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    let repo = null, path = null, refAndPath = null;
    if (/^raw\.githubusercontent\.com$/i.test(u.hostname) && parts.length >= 4) {
      repo = parts[0] + "/" + parts[1];
      let rest = parts.slice(2);
      if (rest.length >= 4 && rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags")) {
        rest = rest.slice(2);
      }
      refAndPath = rest;
      path = rest.slice(1).join("/");
    } else {
      const dash = parts.indexOf("-");
      const at = parts.findIndex((p, i) => (p === "blob" || p === "tree" || p === "raw") && i >= 2);
      const src = parts.indexOf("src");
      if (at >= 2) {
        repo = parts.slice(0, dash >= 0 && dash < at ? dash : at).join("/");
        refAndPath = parts.slice(at + 1);
        path = parts.slice(at + 2).join("/");
      } else if (src >= 2 && parts[src + 1] === "branch" && parts.length >= src + 4) {
        // Gitea / Forgejo /src/branch/<ref>/<path>
        repo = parts.slice(0, src).join("/");
        refAndPath = parts.slice(src + 2);
        path = parts.slice(src + 3).join("/");
      } else if (src >= 2 && parts.length >= src + 3) {
        // Bitbucket Cloud /<workspace>/<repo>/src/<ref>/<path>
        repo = parts.slice(0, src).join("/");
        refAndPath = parts.slice(src + 1);
        path = parts.slice(src + 2).join("/");
      }
    }
    if (!path) return { error: "the address does not point at a file in a repository" };
    const anchor = /^#L(\d+)/.exec(u.hash);
    return { path, refAndPath, repo, host: u.hostname.toLowerCase(), line: anchor ? Number(anchor[1]) : null, via: "url" };
  }
  if (/^file:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { return { error: "not a readable file:// URL" }; }
    const anchor = /^#L?(\d+)/.exec(u.hash);
    try {
      const localPath = fileURLToPath(u);
      return { path: localPath, rawPath: localPath, repo: null, host: null, line: anchor ? Number(anchor[1]) : null, via: "file-url", fromLink: true };
    } catch {
      return { error: "not a valid local file:// URL" };
    }
  }
  if (hasNonPathScheme(s)) {
    return { error: "unsupported URI scheme (" + s.slice(0, s.indexOf(":") + 1) + "); give a local path or supported repository URL" };
  }
  if (md) {
    const hashIdx = s.indexOf("#");
    const qIdx = s.indexOf("?");
    const cutAt = [hashIdx, qIdx].filter((i) => i >= 0).sort((a, b) => a - b)[0];
    const beforeFrag = cutAt === undefined ? s : s.slice(0, cutAt);
    const decodedBase = decodeSegments(beforeFrag);
    const lineMatch = decodedBase.match(/:(\d+)(?::\d+)?$/);
    const hashAnchor = hashIdx >= 0 ? /^#L?(\d+)/.exec(s.slice(hashIdx)) : null;
    const cleanPath = decodedBase.replace(/:(\d+)(:\d+)?$/, "");
    return {
      path: cleanPath,
      rawPath: cleanPath,
      repo: null,
      host: null,
      line: lineMatch ? Number(lineMatch[1]) : hashAnchor ? Number(hashAnchor[1]) : null,
      via: "link",
      fromLink: true,
    };
  }
  const lastSlash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  const hashInBase = s.indexOf("#", lastSlash + 1);
  const qInBase = s.indexOf("?", lastSlash + 1);
  const tailCut = [hashInBase, qInBase].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  const baseForLine = tailCut === undefined ? s : s.slice(0, tailCut);
  const lineMatch = baseForLine.match(/:(\d+)(?::\d+)?$/);
  const hashAnchor = hashInBase >= 0 ? /^#L?(\d+)/.exec(s.slice(hashInBase)) : null;
  const cleanPath = baseForLine.replace(/:(\d+)(:\d+)?$/, "");
  const rawPath = s.replace(/:(\d+)(:\d+)?$/, "");
  return {
    path: cleanPath,
    rawPath,
    repo: null,
    host: null,
    line: lineMatch ? Number(lineMatch[1]) : hashAnchor ? Number(hashAnchor[1]) : null,
    via: "path",
    fromLink: false,
  };
}

export function parseRoots(text = "") {
  const map = {};
  for (const pair of text.split(/[;\n]/).map((x) => x.trim()).filter(Boolean)) {
    const i = pair.indexOf("=");
    if (i > 0) map[pair.slice(0, i).trim().toLowerCase()] = expandHome(pair.slice(i + 1).trim());
  }
  return map;
}

function parseRemoteSpec(remote) {
  const m = String(remote || "").trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](?:\d+\/)?(.+?)(?:\.git)?\/?$/i);
  return m ? { host: m[1].toLowerCase(), repo: m[2].toLowerCase() } : null;
}

function gitRepoOf(dir) {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const remotes = [];
    try {
      const raw = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: top, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const p = parseRemoteSpec(raw);
      if (p) remotes.push(p);
    } catch {}
    try {
      const eff = execFileSync("git", ["remote", "get-url", "origin"], { cwd: top, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const p = parseRemoteSpec(eff);
      if (p && !remotes.some((r) => r.host === p.host && r.repo === p.repo)) remotes.push(p);
    } catch {}
    const primary = remotes[0] || { host: null, repo: null };
    return { top, host: primary.host, repo: primary.repo, remotes };
  } catch {
    return null;
  }
}

function gitRefExists(root, refName) {
  if (!refName || refName.startsWith("-")) return false;
  if (/^[0-9a-f]{7,40}$/i.test(refName)) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", refName + "^{commit}"], { cwd: root, stdio: ["ignore", "ignore", "ignore"] });
      return true;
    } catch { return false; }
  }
  const candidates = [
    "refs/heads/" + refName,
    "refs/remotes/origin/" + refName,
    "refs/tags/" + refName,
    refName,
  ];
  for (const c of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", c + "^{commit}"], { cwd: root, stdio: ["ignore", "ignore", "ignore"] });
      return true;
    } catch {}
  }
  return false;
}

function isGitRepo(root) {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], { cwd: root, stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function inside(root, full) {
  const r = resolve(root);
  return full === r || full.startsWith(r.endsWith(sep) ? r : r + sep);
}

const SEP_RE = sep === "\\" ? /[\\/]/ : /\//;
function realResolve(p) {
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
}

export function unwrap(ref, { roots = parseRoots(process.env.GSKILLS_LINK_ROOTS?.trim() || ""), cwd = process.cwd(), here = gitRepoOf } = {}) {
  const parsed = parseRef(ref);
  if (parsed.error) return { ok: false, error: parsed.error };
  if (!parsed.repo) {
    // Preserve literal '#' / '?' in plain local paths when that exact path exists on disk (e.g. src/C#/Program.cs).
    let chosenPath = parsed.path;
    if (!parsed.fromLink && parsed.rawPath && parsed.rawPath !== parsed.path) {
      const rawFull = isAbsolute(parsed.rawPath) ? parsed.rawPath : resolve(cwd, parsed.rawPath);
      if (existsSync(rawFull)) chosenPath = parsed.rawPath;
    }
    const full = isAbsolute(chosenPath) ? chosenPath : resolve(cwd, chosenPath);
    const why = poisoned(full);
    if (why) return { ok: false, error: "could not get a clean path: it " + why };
    if (parsed.fromLink) {
      // Link-derived local destinations must stay inside cwd (or an authorized root) after symlink resolution.
      const allowedRoots = [cwd, ...Object.values(roots).filter(Boolean)];
      const target = realResolve(full);
      const contained = target && allowedRoots.some((r) => {
        const rr = realResolve(resolve(r));
        return rr && inside(rr, target);
      });
      if (!contained) {
        return { ok: false, error: "the link destination resolves outside the current workspace or authorized roots" };
      }
    }
    return { ok: true, path: full, repo: null, line: parsed.line ?? null, via: parsed.via, exists: existsSync(full) };
  }
  const repo = parsed.repo.toLowerCase();
  const canonicalHost = parsed.host === "raw.githubusercontent.com" ? "github.com" : parsed.host;
  let root = roots[parsed.host + "/" + repo]
    || roots[canonicalHost + "/" + repo]
    || (canonicalHost === "github.com" ? roots[repo] : null)
    || null;
  if (!root) {
    const local = here(cwd);
    const list = local?.remotes?.length ? local.remotes : local ? [{ host: local.host, repo: local.repo }] : [];
    const matched = list.some((r) => (r.host === parsed.host || r.host === canonicalHost) && r.repo === repo);
    if (local && matched) root = local.top;
  }
  if (!root) return { ok: false, repo: parsed.repo, host: parsed.host, error: "no local folder is known for " + canonicalHost + "/" + parsed.repo + "; run from its checkout or add " + canonicalHost + "/" + parsed.repo + "=/path/to/checkout to GSKILLS_LINK_ROOTS" };
  const segments = parsed.refAndPath || [];
  const choices = [];
  for (let k = 1; k < segments.length; k++) {
    const full = resolve(root, segments.slice(k).join("/"));
    if (inside(root, full)) choices.push({ ref: segments.slice(0, k).join("/"), full });
  }
  if (!choices.length) return { ok: false, repo: parsed.repo, error: "the link points outside the checkout for " + parsed.repo };

  // When root is a real git checkout, prefer candidates whose ref exists in git so a missing file
  // under a real branch (e.g. main/missing-dir/README.md) never gets misattributed to a fake branch main/missing-dir.
  const hasGit = isGitRepo(root);
  const refChecked = hasGit ? choices.filter((c) => gitRefExists(root, c.ref)) : [];
  const pool = refChecked.length > 0 ? refChecked : choices;
  const existing = pool.filter((c) => existsSync(c.full));
  if (existing.length > 1) return { ok: false, repo: parsed.repo, error: "the branch name may contain slashes and more than one file matches (" + existing.map((c) => relative(root, c.full)).join(", ") + "); give the local path instead" };
  const pick = existing[0] || pool[0];
  const why = poisoned(pick.full);
  if (why) return { ok: false, error: "could not get a clean path: it " + why };
  const target = realResolve(pick.full);
  if (!target || !inside(realResolve(resolve(root)), target)) return { ok: false, repo: parsed.repo, error: "the link resolves through a symlink to a path outside the checkout for " + parsed.repo };
  const note = !existing.length && pool.length > 1 ? "the branch name may contain slashes; no candidate exists yet, so the shortest reading of the branch was used" : null;
  return { ok: true, path: pick.full, repo: parsed.repo, host: parsed.host, ref: pick.ref, line: parsed.line ?? null, via: parsed.via, exists: existing.length > 0, ...(note ? { note } : {}) };
}

export function scanJunk(dir, { maxDepth = 6, meta = null } = {}) {
  const found = [];
  const state = { depthLimited: false, unreadableDirs: 0 };
  const bad = (name) => /^[a-z][a-z0-9+.-]*:$/i.test(name) || name.includes("](") || /^(www\.)?github\.com$/i.test(name) || (name.startsWith("[") && !name.includes("]"));
  const walk = (d, depth, inJunk) => {
    if (depth > maxDepth) { state.depthLimited = true; return; }
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { state.unreadableDirs++; return; }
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
  if (meta && typeof meta === "object") Object.assign(meta, state);
  return found;
}

const USAGE = "usage: path-guard.mjs check (<arg> | --stdin) | unwrap (<link-or-path> | --stdin) [--json] | scan-junk [folder]\n";

export function main(argv = process.argv.slice(2), { readStdin = () => readFileSync(0, "utf8") } = {}) {
  const flags = new Set();
  const pos = [];
  let literalOnly = false;
  for (const a of argv) {
    if (!literalOnly && a === "--") { literalOnly = true; continue; }
    if (!literalOnly && (a === "--json" || a === "--stdin" || a === "-h" || a === "--help")) flags.add(a);
    else if (!literalOnly && a.startsWith("-")) {
      if (argv.includes("--json")) process.stdout.write(JSON.stringify({ ok: false, error: "unknown option: " + a }, null, 2) + "\n");
      else process.stderr.write("unknown option: " + a + "\n" + USAGE);
      return 2;
    } else {
      pos.push(a);
    }
  }
  const [cmd, rawArg] = pos;
  const json = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
  if (flags.has("-h") || flags.has("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const hasArg = flags.has("--stdin") || rawArg !== undefined;
  const arg = flags.has("--stdin") ? String(readStdin()).replace(/\r?\n$/, "") : rawArg;
  if (cmd === "check" && hasArg) {
    const why = poisoned(arg);
    json(why ? { ok: false, reason: why, advice: "do not retry with this string; unwrap it or rebuild the path from its folder and file name" } : { ok: true });
    return why ? 1 : 0;
  }
  if (cmd === "unwrap" && hasArg) {
    const r = unwrap(arg);
    if (flags.has("--json")) json(r);
    else if (r.ok) process.stdout.write(r.path + "\n");
    else process.stderr.write("path-guard: " + r.error + "\n");
    return r.ok ? 0 : 1;
  }
  if (cmd === "scan-junk") {
    const target = resolve(rawArg || ".");
    let st;
    try { st = statSync(target); } catch {
      json({ ok: false, error: "folder does not exist or cannot be read: " + target });
      return 1;
    }
    if (!st.isDirectory()) {
      json({ ok: false, error: "not a directory: " + target });
      return 1;
    }
    const meta = {};
    const found = scanJunk(target, { meta });
    json({
      ok: true,
      found: found.length,
      ...(meta.depthLimited || meta.unreadableDirs ? { incomplete: true, depthLimited: meta.depthLimited, unreadableDirs: meta.unreadableDirs } : {}),
      files: found,
    });
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();

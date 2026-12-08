#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SMALL_LINES = 50;

const BUILT = /(^|\/)(dist|build|out|coverage|\.next|node_modules)\/|\.min\.(js|css)$|\.map$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;
const STRICT_SECRET_PARAM = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|apikey|x-(?:amz|goog)-(?:signature|credential|security-token)|password|passwd|pwd|authorization|credentials?)$/i;
const GENERIC_SECRET_PARAM = /^(?:key|auth|sig|signature)$/i;
const TEMPLATE_VALUE = /^(?:\$\{?|\{\{|:[a-z_]|<[a-z_]|YOUR_|REPLACE_|EXAMPLE_|REDACTED)/i;

function isSecretParam(k, v) {
  const val = String(v || "").trim();
  if (!val || TEMPLATE_VALUE.test(val)) return false;
  if (STRICT_SECRET_PARAM.test(k)) return true;
  if (GENERIC_SECRET_PARAM.test(k) && val.length >= 16) return true;
  return false;
}

export function loginUrlKind(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  let foundSecretParam = false;
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/((?:[^\s)<>"'`\/]*\[[^\]\s]+\][^\s)<>"'\]`]*|[^\s)<>"'\]`]+))/gi)) {
    const scheme = m[1] || "";
    const rawTarget = m[2].replace(/[.,;:!?'"\)\]`]+$/, "");
    const clean = (scheme ? m[0] : "https://" + m[2]).replace(/[.,;:!?'"\)\]`]+$/, "");
    const authority = rawTarget.split(/[/?#]/, 1)[0];
    const rest = rawTarget.slice(authority.length);
    const at = authority.lastIndexOf("@");
    if (at > 0) {
      let user = authority.slice(0, at);
      try { user = decodeURIComponent(user); } catch {}
      if (scheme) {
        if (!/^(ssh|git|git\+ssh|sftp)$/i.test(scheme) || !/^[\w.-]+$/.test(user)) return "userinfo";
      } else if (user.includes(":") || rest.startsWith("/")) {
        return "userinfo";
      }
    }
    try {
      const u = new URL(clean);
      if (scheme && (u.username || u.password)) {
        if (!/^(ssh|git|git\+ssh|sftp)$/i.test(scheme) || u.password || !/^[\w.-]+$/.test(decodeURIComponent(u.username))) return "userinfo";
      }
      if (!scheme && (u.password || (u.username && rest.startsWith("/")))) {
        return "userinfo";
      }
      const pairs = [...u.searchParams, ...(u.hash.includes("=") ? new URLSearchParams(u.hash.slice(1)) : [])];
      if (pairs.some(([k, v]) => isSecretParam(k, v))) foundSecretParam = true;
    } catch {}
  }
  return foundSecretParam ? "secret_param" : null;
}

export function hasLoginUrl(text) {
  return loginUrlKind(text) !== null;
}

export function parseDiff(diff) {
  const files = [];
  let file = null, line = 0, inHunk = false, parents = 1;
  for (const raw of String(diff).split("\n")) {
    const combined = raw.match(/^diff --(?:cc|combined) (.+)$/);
    if (raw.startsWith("diff --git ") || combined) {
      file = { path: combined ? combined[1] : raw.split(" b/").pop(), added: [], removed: 0 };
      files.push(file);
      inHunk = false;
      parents = 1;
      continue;
    }
    if (!file) continue;
    const hunk = raw.match(/^(@@+) (?:-\d+(?:,\d+)? )+\+(\d+)/);
    if (hunk) { parents = hunk[1].length - 1; line = Number(hunk[2]); inHunk = true; continue; }
    if (!inHunk) continue;
    if (raw.startsWith("\\ ")) continue;
    const mark = raw.slice(0, parents);
    if (mark.length === parents && /^\++$/.test(mark)) { file.added.push({ line, text: raw.slice(parents) }); line++; }
    else if (mark.includes("-")) file.removed++;
    else line++;
  }
  return files;
}

function loginReason(kind) {
  return kind === "secret_param"
    ? "an address carries a secret query or fragment parameter (token, api_key, or signed credential)"
    : "an address carries a login (a name or password before the @)";
}

export function scrub({ diff, history = "", messages = "", branch = "", defaultBranch = "", scanOnly = false }) {
  const blocking = [], warnings = [];
  if (!scanOnly && branch) {
    if (branch === "HEAD") blocking.push("branch: detached HEAD; check out a topic branch before pushing (or pass --scan-only)");
    else if (defaultBranch && branch === defaultBranch) blocking.push("branch: currently on default branch " + JSON.stringify(branch) + "; create a topic branch before pushing (or pass --scan-only)");
  }
  const files = parseDiff(diff);
  for (const f of files) {
    if (BUILT.test(f.path)) warnings.push(f.path + ": built or generated output; change the source and rebuild instead, unless the repository keeps this file by hand");
    for (const a of f.added) {
      const k = loginUrlKind(a.text);
      if (k) blocking.push(f.path + ":" + a.line + ": " + loginReason(k));
    }
  }
  for (const f of parseDiff(history)) {
    if (blocking.some((x) => x.startsWith(f.path + ":"))) continue;
    const hit = f.added.map((a) => loginUrlKind(a.text)).find(Boolean);
    if (hit) {
      const line = f.path + " (in an earlier commit on this branch): " + loginReason(hit);
      if (!blocking.includes(line)) blocking.push(line);
    }
  }
  const msgKind = loginUrlKind(messages);
  if (msgKind) blocking.push("commit message: " + loginReason(msgKind));
  const brKind = loginUrlKind(branch);
  if (brKind) blocking.push("branch name: " + loginReason(brKind));
  const changed = files.reduce((n, f) => n + f.added.length + f.removed, 0);
  const tier = changed <= SMALL_LINES && files.length <= 3 ? "small" : "large";
  return { ok: blocking.length === 0, tier, files: files.length, lines_changed: changed, blocking, warnings };
}

function git(args, cwd) { return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }

export function detectBase(cwd = process.cwd()) {
  try {
    const ref = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd).trim();
    if (ref) return ref;
  } catch {}
  for (const candidate of ["origin/main", "origin/master"]) {
    try { git(["rev-parse", "--verify", candidate + "^{commit}"], cwd); return candidate; } catch {}
  }
  return "origin/main";
}

export function scrubRepo({ base, cwd = process.cwd(), scanOnly = false } = {}) {
  const resolvedBase = base || detectBase(cwd);
  try {
    git(["rev-parse", "--verify", resolvedBase + "^{commit}"], cwd);
  } catch {
    const err = new Error("base ref " + JSON.stringify(resolvedBase) + " not found in " + cwd + "; run git fetch or pass --base <ref>");
    err.exitCode = 2;
    throw err;
  }
  const range = resolvedBase + "...HEAD";
  const currentBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd).trim();
  const detectedDefault = detectBase(cwd).replace(/^origin\//, "");
  const baseBranch = resolvedBase.replace(/^origin\//, "");
  const defaultBranch = currentBranch === detectedDefault ? detectedDefault : baseBranch;
  const result = scrub({
    diff: git(["diff", "--no-color", "--no-ext-diff", range], cwd),
    history: git(["log", "-p", "--cc", "--no-color", "--no-ext-diff", "--format=", resolvedBase + "..HEAD"], cwd),
    messages: git(["log", "--format=%B", resolvedBase + "..HEAD"], cwd),
    branch: currentBranch,
    defaultBranch,
    scanOnly,
  });
  const dirty = git(["status", "--porcelain"], cwd).trim();
  if (dirty) result.warnings.push("working tree has uncommitted or untracked changes that are not included in the committed branch scan");
  result.base = resolvedBase;
  return result;
}

function main() {
  const argv = process.argv.slice(2);
  let base;
  let cwd = process.cwd();
  let scanOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base" && argv[i + 1] && !argv[i + 1].startsWith("--")) base = argv[++i];
    else if (argv[i] === "--repo" && argv[i + 1] && !argv[i + 1].startsWith("--")) cwd = argv[++i];
    else if (argv[i] === "--scan-only") scanOnly = true;
    else if (argv[i] === "--help" || argv[i] === "-h") { console.log("usage: prepush.mjs [--base <ref>] [--repo <dir>] [--scan-only]"); process.exit(0); }
    else { console.error("usage: prepush.mjs [--base <ref>] [--repo <dir>] [--scan-only]"); process.exit(2); }
  }
  const r = scrubRepo({ base, cwd, scanOnly });
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  process.exit(r.ok ? (r.warnings.length ? 3 : 0) : 1);
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { main(); } catch (e) {
    const code = e.exitCode || 2;
    process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + "\n");
    process.exit(code);
  }
}

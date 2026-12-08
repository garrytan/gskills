#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_PARAM = /^(?:(?:access|id|refresh|auth|share|session|csrf|oauth|client|api|user|app|private|public|signing|verify|reset|magic)[_-]?)?(?:token|apikey|key|secret|sig|signature|password|passwd|pwd|auth|auth[_-]?code|otp|jwt|bearer|sid|sess|session|session[_-]?id|phpsessid|jsessionid|credential|x-amz-[a-z0-9-]+|x-goog-[a-z0-9-]+|code)$/i;
const KNOWN_SCP_HOSTS = /^(?:github\.com|gitlab\.com|bitbucket\.org|(?:[a-z0-9-]+\.)+gitlab\.[a-z]{2,})$/i;

function defaultRun(file, args, { cwd, timeoutMs = 120000 } = {}) {
  return new Promise((done) => execFile(file, args, { cwd, timeout: timeoutMs }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
}

function hasSecretParamInUrl(u) {
  const raw = (u.search || "") + (u.hash || "");
  const re = /(?:^|[?&#;])([^=?&#;\s]+)=/g;
  let m;
  while ((m = re.exec(raw))) {
    let key = m[1];
    try { key = decodeURIComponent(key); } catch {}
    if (SECRET_PARAM.test(key.trim())) return true;
  }
  return false;
}

function stripGitSuffix(pathname) {
  return pathname.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
}

export function normalizeWebBase(raw, { allowArbitraryScpHost = false } = {}) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const scp = s.match(/^(?:[^@\s]+@)?([A-Za-z0-9.-]+):([^/\s][^\s]*)$/);
  if (scp && !/^https?:\/\//i.test(s) && !/^ssh:\/\//i.test(s)) {
    const host = scp[1];
    if (!allowArbitraryScpHost && !KNOWN_SCP_HOSTS.test(host)) return null;
    return "https://" + host + "/" + stripGitSuffix(scp[2]);
  }
  if (/^ssh:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (!u.hostname) return null;
      return "https://" + u.hostname + stripGitSuffix(u.pathname);
    } catch { return null; }
  }
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (!u.hostname) return null;
      return u.protocol + "//" + u.host + stripGitSuffix(u.pathname);
    } catch { return null; }
  }
  return null;
}

export function checkRemoteClean(remote, { requireHttp = false, rejectUserinfo = false } = {}) {
  const r = String(remote || "").trim();
  if (!r) return { ok: false, error: "empty remote URL" };
  if (requireHttp && !/^https?:\/\//i.test(r)) {
    return { ok: false, error: "--web-url must use http:// or https://" };
  }
  if (!/^https?:\/\//i.test(r)) return { ok: true };
  let u;
  try { u = new URL(r); } catch { return { ok: false, error: "remote URL is not valid" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: "remote URL must use http:// or https://" };
  }
  if (!u.hostname) return { ok: false, error: "remote URL has no hostname" };
  if (rejectUserinfo && (u.username || u.password)) {
    return { ok: false, error: "--web-url must not contain credentials (user:token@); pass a clean https://host/owner/repo URL" };
  }
  if (hasSecretParamInUrl(u) || u.search || u.hash) {
    return { ok: false, error: "remote carries a query string or fragment; strip query parameters and pass a clean --web-url instead" };
  }
  return { ok: true };
}

export function buildBlobUrl(base, commit, relPath, hostStyle = null) {
  const cleanBase = base.replace(/\/+$/, "");
  const cleanPath = String(relPath).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
  let style = hostStyle ? String(hostStyle).toLowerCase() : null;
  if (!style) {
    let host = "";
    try { host = new URL(cleanBase).hostname.toLowerCase(); } catch {}
    if (/(?:^|\.)bitbucket\.org$/i.test(host)) style = "bitbucket";
    else if (/(?:^|\.)gitlab\./i.test(host)) style = "gitlab";
    else style = "github";
  }
  if (style === "bitbucket") return cleanBase + "/src/" + commit + "/" + cleanPath;
  if (style === "gitlab") return cleanBase + "/-/blob/" + commit + "/" + cleanPath;
  return cleanBase + "/blob/" + commit + "/" + cleanPath;
}

export async function verifiedFileLinks({ repo, files, webUrl, remote: remoteName, hostStyle, run = defaultRun }) {
  const git = (args) => run("git", ["-C", repo, ...args]);
  if (hostStyle && !["github", "gitlab", "bitbucket"].includes(String(hostStyle).toLowerCase())) {
    return { ok: false, error: "--host-style must be github, gitlab, or bitbucket" };
  }
  let baseUrl = null;
  let targetRemote = remoteName || "origin";

  if (webUrl !== undefined) {
    const clean = checkRemoteClean(webUrl, { requireHttp: true, rejectUserinfo: true });
    if (!clean.ok) return clean;
    baseUrl = normalizeWebBase(webUrl);
    if (!baseUrl) return { ok: false, error: "--web-url is not a valid repository address" };
    // Match strictly against remote fetch URLs (tracking branches come from fetch, never push-only URLs)
    const remotesOut = await git(["remote", "-v"]);
    let matchedRemote = null;
    const fetchUrlByRemote = new Map();
    if (remotesOut.code === 0) {
      for (const line of remotesOut.stdout.split("\n")) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
        if (!m) continue;
        fetchUrlByRemote.set(m[1], m[2]);
        const norm = normalizeWebBase(m[2], { allowArbitraryScpHost: true });
        if (!matchedRemote && norm && norm.toLowerCase() === baseUrl.toLowerCase()) {
          matchedRemote = m[1];
        }
      }
    }
    if (remoteName) {
      if (!fetchUrlByRemote.has(remoteName)) return { ok: false, unpushed: true, error: "remote " + remoteName + " is not configured" };
      const fetchUrl = fetchUrlByRemote.get(remoteName);
      const normFetch = normalizeWebBase(fetchUrl, { allowArbitraryScpHost: false });
      if (normFetch && normFetch.toLowerCase() !== baseUrl.toLowerCase()) {
        return { ok: false, unpushed: true, error: "remote " + remoteName + " fetch URL (" + normFetch + ") does not match --web-url (" + baseUrl + ")" };
      }
      targetRemote = remoteName;
    } else if (matchedRemote) {
      targetRemote = matchedRemote;
    } else {
      return { ok: false, unpushed: true, error: "no configured git remote fetch URL matches --web-url; pass --remote <name> explicitly for SSH host aliases or local remotes" };
    }
  } else {
    const remote = await git(["config", "--get", "remote." + targetRemote + ".url"]);
    if (remote.code !== 0 || !remote.stdout.trim()) {
      return { ok: false, error: "no " + targetRemote + " remote configured; pass --web-url <https://host/owner/repo>" };
    }
    const clean = checkRemoteClean(remote.stdout, { requireHttp: false, rejectUserinfo: false });
    if (!clean.ok) return clean;
    baseUrl = normalizeWebBase(remote.stdout);
    if (!baseUrl) {
      return { ok: false, error: "cannot derive a verified web URL from " + targetRemote + " (unrecognized SSH host alias or local path); pass --web-url <https://host/owner/repo>" };
    }
  }

  const head = await git(["rev-parse", "HEAD"]);
  if (head.code !== 0 || !head.stdout.trim()) return { ok: false, error: repo + " is not a git checkout with a commit" };
  const commit = head.stdout.trim();
  const topOut = await git(["rev-parse", "--show-toplevel"]);
  const topLevel = topOut.code === 0 && topOut.stdout.trim() ? topOut.stdout.trim() : resolve(repo);
  const repoAbs = resolve(repo);

  const published = await git(["branch", "-r", "--contains", commit, "--list", targetRemote + "/*"]);
  if (published.code !== 0 || !published.stdout.trim()) {
    return { ok: false, unpushed: true, error: "HEAD is not on any remote-tracking branch of " + targetRemote + "; write the reference without a link until the user asks to push" };
  }

  const links = [];
  const dirtyFiles = [];
  for (const f of files) {
    let relPath = String(f);
    if (isAbsolute(relPath)) {
      relPath = relative(topLevel, relPath);
    } else if (repoAbs !== topLevel) {
      const fromTop = relative(topLevel, resolve(repoAbs, relPath));
      if (!fromTop.startsWith("..")) relPath = fromTop;
    }
    const cleanFile = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleanFile || cleanFile.startsWith("..")) {
      return { ok: false, error: f + " is outside the git repository" };
    }
    const objType = await git(["cat-file", "-t", commit + ":" + cleanFile]);
    if (objType.code !== 0) {
      return { ok: false, error: cleanFile + " is not committed at HEAD; write the reference without a link" };
    }
    if (objType.stdout.trim() !== "blob") {
      return { ok: false, error: cleanFile + " is a " + objType.stdout.trim() + ", not a file blob; pass a file path" };
    }
    const st = await run("git", ["-C", topLevel, "status", "--porcelain", "--", cleanFile]);
    if (st.code === 0 && st.stdout.trim()) dirtyFiles.push(cleanFile);
    const url = buildBlobUrl(baseUrl, commit, cleanFile, hostStyle);
    const check = checkRemoteClean(url, { requireHttp: true, rejectUserinfo: true });
    if (!check.ok) return { ok: false, error: "generated link failed safety verification and was withheld" };
    links.push({ path: cleanFile, url });
  }
  if (dirtyFiles.length) {
    return { ok: false, dirty: true, dirty_files: dirtyFiles, error: "local changes differ from HEAD for: " + dirtyFiles.join(", ") + "; commit/push before linking or omit the web link" };
  }
  return { ok: true, commit, remote: targetRemote, links };
}

async function main() {
  const args = process.argv.slice(2);
  let webUrl, remote, hostStyle;
  const pos = [];
  const USAGE = "usage: file-links.mjs [--web-url <https://host/owner/repo>] [--remote <name>] [--host-style github|gitlab|bitbucket] <checkout> <file> [...]";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") { console.error(USAGE); process.exit(2); }
    if (a === "--web-url" || a === "--remote" || a === "--host-style") {
      if (i + 1 >= args.length || !args[i + 1].trim() || args[i + 1].startsWith("--")) {
        console.error("missing value for " + a);
        process.exit(2);
      }
      if (a === "--web-url") webUrl = args[++i];
      else if (a === "--remote") remote = args[++i];
      else hostStyle = args[++i];
      continue;
    }
    if (a.startsWith("--")) { console.error("unknown option: " + a); process.exit(2); }
    pos.push(a);
  }
  if (pos.length < 2) { console.error(USAGE); process.exit(2); }
  const [repo, ...files] = pos;
  const r = await verifiedFileLinks({ repo, files, webUrl, remote, hostStyle });
  if (!r.ok) { console.error(r.error); process.exit(1); }
  console.log(r.links.map((l) => l.path + "  " + l.url).join("\n"));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

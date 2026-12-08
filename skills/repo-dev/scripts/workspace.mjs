#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function expand(p) {
  const s = String(p || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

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

export function redactUrl(text) {
  return String(text).replace(/((?:[a-z][a-z0-9+.-]*:)?\/\/)[^\s/?#()<>"'\]]+@/gi, "$1[redacted]@");
}

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function repoName(repo) {
  return basename(String(repo).replace(/\/+$/, "")).replace(/\.git$/, "");
}

export function slug(task) {
  const s = String(task).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!s) throw new Error("name the task in a few words, such as fix-login-redirect");
  return s;
}

export function portFor(name) {
  return 4000 + (parseInt(createHash("md5").update(name).digest("hex").slice(0, 4), 16) % 1000);
}

function hook(dir, which) {
  const f = join(dir, "conductor.json");
  if (!existsSync(f)) return null;
  let parsed;
  try { parsed = JSON.parse(readFileSync(f, "utf8")); } catch { throw new Error("conductor.json in " + dir + " is not valid JSON"); }
  const cmd = parsed?.scripts?.[which];
  if (cmd == null || cmd === "") return null;
  if (typeof cmd !== "string") throw new Error("conductor.json scripts." + which + " must be a string");
  return cmd;
}

const isRemoteRepo = (s) => /^[a-z][a-z0-9+.-]*:\/\//i.test(String(s)) || /^[^/\s]+@[^/\s]+:/.test(String(s));
const normalizeRepoInput = (s) => (isRemoteRepo(s) ? String(s) : expand(s));

const sameRepo = (a, b) => {
  const norm = (s) => { const p = normalizeRepoInput(s).replace(/\/+$/, ""); return existsSync(p) ? realpathSync(p) : p.replace(/\.git$/, ""); };
  return norm(a) === norm(b);
};

function runHook(dir, which, extraEnv) {
  const cmd = hook(dir, which);
  if (!cmd) return null;
  const env = Object.fromEntries(["PATH", "HOME", "USER", "SHELL", "LANG", "TERM", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const r = spawnSync("bash", ["-c", cmd], { cwd: dir, stdio: ["ignore", 2, 2], env: { ...env, ...extraEnv } });
  if (r.error) throw new Error("the " + which + " step (" + cmd + ") could not start bash: " + r.error.message);
  if (r.status !== 0) throw new Error("the " + which + " step (" + cmd + ") failed with " + (r.signal ? "signal " + r.signal : "exit " + r.status));
  return cmd;
}

function defaultBase(bare) {
  try {
    const sym = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], bare);
    if (sym.startsWith("origin/")) return sym.slice(7);
  } catch {}
  return git(["symbolic-ref", "--short", "HEAD"], bare);
}

export function create({ repo, task, root = process.cwd(), base, setup = false, reuseBranch = false }) {
  if (String(repo).startsWith("-")) throw new Error("a repository address cannot start with a dash");
  if (hasLoginUrl(repo)) throw new Error("the repository address carries a login; use the address without it and let your own git sign-in (SSH key or credential helper) do the rest");
  const repoSpec = normalizeRepoInput(repo);
  const rootDir = resolve(expand(root));
  const name = repoName(repoSpec);
  const bare = resolve(rootDir, name + ".git");
  if (!existsSync(bare)) {
    git(["clone", "--bare", "--quiet", "--", repoSpec, bare]);
    git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], bare);
  } else {
    const origin = git(["config", "--get", "remote.origin.url"], bare);
    if (!sameRepo(origin, repoSpec)) throw new Error(bare + " is a clone of " + redactUrl(origin) + ", not " + redactUrl(repoSpec) + "; use another --root for this repository");
  }
  git(["fetch", "--quiet", "--prune", "origin"], bare);
  try { git(["remote", "set-head", "origin", "--auto"], bare); } catch {}
  const from = base || defaultBase(bare);
  const branch = slug(task);
  const workspace = resolve(rootDir, name + "-" + branch);
  if (existsSync(workspace)) throw new Error(workspace + " already exists; pick another task name or remove that workspace first");
  let branchExists = false;
  try { git(["rev-parse", "--verify", "refs/heads/" + branch], bare); branchExists = true; } catch {}
  if (branchExists) {
    if (!reuseBranch) throw new Error("branch " + JSON.stringify(branch) + " already exists in " + bare + "; pass --reuse-branch to attach it, or pick another task name");
    git(["worktree", "add", "--quiet", workspace, branch], bare);
  } else {
    git(["worktree", "add", "--quiet", "-b", branch, workspace, "origin/" + from], bare);
  }
  const port = portFor(name + "-" + branch);
  let ran = null;
  if (setup) {
    try {
      ran = runHook(workspace, "setup", { WORKSPACE_NAME: name + "-" + branch, PORT: String(port) });
    } catch (err) {
      throw new Error(err.message + " (worktree created at " + workspace + ", branch " + branch + ", port " + port + "; inspect or remove it before retrying)");
    }
  }
  return { workspace, branch, base: from, port, setup: ran };
}

export function runSetup({ workspace }) {
  const dir = resolve(expand(workspace));
  if (!existsSync(dir)) throw new Error(dir + " does not exist");
  const common = resolve(dir, git(["rev-parse", "--git-common-dir"], dir));
  const own = resolve(dir, git(["rev-parse", "--git-dir"], dir));
  const top = resolve(git(["rev-parse", "--show-toplevel"], dir));
  if (own === common || git(["rev-parse", "--is-bare-repository"], common) !== "true" || realpathSync(dir) !== realpathSync(top)) {
    throw new Error(dir + " is not the root of a task worktree made from a bare clone; refusing to run setup hook outside a task worktree");
  }
  const port = portFor(basename(dir));
  const ran = runHook(dir, "setup", { WORKSPACE_NAME: basename(dir), PORT: String(port) });
  return { workspace: dir, port, setup: ran };
}

export function list({ root = process.cwd() } = {}) {
  const rootDir = resolve(expand(root));
  if (!existsSync(rootDir)) return [];
  const out = [];
  for (const entry of readdirSync(rootDir)) {
    if (!entry.endsWith(".git")) continue;
    const bare = resolve(rootDir, entry);
    try { if (!statSync(bare).isDirectory()) continue; } catch { continue; }
    let realBare = bare;
    try { realBare = realpathSync(bare); } catch {}
    let wtOut;
    try { wtOut = git(["worktree", "list", "--porcelain"], bare); } catch { continue; }
    let item = null;
    for (const line of wtOut.split("\n")) {
      if (line.startsWith("worktree ")) {
        const p = line.slice(9);
        let realP = p;
        try { realP = realpathSync(p); } catch {}
        item = { repo: entry.replace(/\.git$/, ""), path: p };
        if (realP !== realBare) out.push(item);
      } else if (item && line.startsWith("branch ")) {
        item.branch = line.slice(7).replace("refs/heads/", "");
      }
    }
  }
  return out;
}

const IGNORED_DEP = /(^|\/)(node_modules|\.venv|venv|__pycache__)(\/|$)/;
const IGNORED_TOP_BUILD = /^(dist|build|target|\.next|\.nuxt|\.svelte-kit|\.turbo|\.parcel-cache|coverage)(\/|$)/;

function listKeptIgnored(dir) {
  return git(["status", "--porcelain", "-z", "--ignored"], dir)
    .split("\0")
    .filter((l) => l.startsWith("!! "))
    .map((l) => l.slice(3))
    .filter((p) => !IGNORED_DEP.test(p) && !IGNORED_TOP_BUILD.test(p));
}

export function remove({ workspace, force = false, deleteIgnored = false, archive = false, skipArchive = false }) {
  const dir = resolve(expand(workspace));
  if (!existsSync(dir)) throw new Error(dir + " does not exist");
  const common = resolve(dir, git(["rev-parse", "--git-common-dir"], dir));
  const own = resolve(dir, git(["rev-parse", "--git-dir"], dir));
  if (own === common || git(["rev-parse", "--is-bare-repository"], common) !== "true") throw new Error(dir + " is not a task worktree made from a bare clone; this command only removes those, never an everyday checkout");
  const dirty = git(["status", "--porcelain", "-z"], dir);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
  // Refresh remote refs when reachable so unpushed checks reflect current origin state.
  try { git(["fetch", "--quiet", "--prune", "origin"], common); } catch {}
  let unpushed = 0;
  let unpushedError = null;
  try {
    unpushed = Number(git(["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], dir));
    if (!Number.isFinite(unpushed)) throw new Error("unexpected rev-list output");
  } catch (err) {
    unpushedError = err.message || "could not verify remote commits";
  }
  if (!force && (dirty || unpushed || unpushedError)) {
    const parts = [];
    if (dirty) parts.push("uncommitted changes");
    if (unpushed) parts.push(unpushed + " commit(s) not on the remote");
    if (unpushedError) parts.push("could not verify remote commits (" + unpushedError + ")");
    throw new Error("kept " + dir + ": it has " + parts.join(" and ") + "; push or discard them, or pass --force to throw them away");
  }
  const teardown = hook(dir, "archive");
  if (teardown && !archive && !skipArchive) throw new Error(dir + " has a teardown step (" + teardown + "); pass --archive to run it first, or --skip-archive to remove the workspace without it");
  const ignoredBefore = listKeptIgnored(dir);
  if (!force && !deleteIgnored && ignoredBefore.length) {
    throw new Error("kept " + dir + ": it holds files git ignores, which removing it would delete: " + ignoredBefore.slice(0, 10).join(", ") + (ignoredBefore.length > 10 ? " and " + (ignoredBefore.length - 10) + " more" : "") + "; move them out, or pass --delete-ignored (or --force) to delete them too");
  }
  const ran = archive ? runHook(dir, "archive", { WORKSPACE_NAME: basename(dir), PORT: String(portFor(basename(dir))) }) : null;
  if (!force && ran) {
    const postDirty = git(["status", "--porcelain", "-z"], dir);
    if (postDirty) throw new Error("kept " + dir + ": the archive hook left uncommitted or untracked changes; inspect them or rerun with --skip-archive --force to discard");
    const ignoredAfter = listKeptIgnored(dir);
    if (!deleteIgnored && ignoredAfter.length) {
      throw new Error("kept " + dir + ": the archive hook left files git ignores: " + ignoredAfter.slice(0, 10).join(", ") + (ignoredAfter.length > 10 ? " and " + (ignoredAfter.length - 10) + " more" : "") + "; move them out, or rerun with --skip-archive --delete-ignored (or --force) so the archive hook does not run twice");
    }
  }
  if (!force) {
    const finalDirty = git(["status", "--porcelain", "-z"], dir);
    if (finalDirty) throw new Error("kept " + dir + ": uncommitted or untracked changes appeared before removal; inspect them or pass --force to discard");
    if (deleteIgnored) git(["clean", "-fdX"], dir);
  }
  git(["worktree", "remove", ...(force ? ["--force"] : []), dir], common);
  git(["worktree", "prune"], common);
  return { removed: dir, branch, archive: ran, branch_kept: true };
}

function main() {
  const usage = "usage: workspace.mjs new <repo address or path> <task> [--root dir] [--base main] [--setup] [--reuse-branch]\n       workspace.mjs setup <workspace folder>\n       workspace.mjs list [--root dir]\n       workspace.mjs remove <workspace folder> [--archive | --skip-archive] [--delete-ignored] [--force]";
  const raw = process.argv.slice(2);
  if (raw.includes("--help") || raw.includes("-h")) { console.log(usage); return; }
  const [cmd, ...argv] = raw;
  const o = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" || a === "--base") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) { console.error(a + " needs a value\n" + usage); process.exit(2); }
      o[a.slice(2)] = argv[++i];
    } else if (a === "--setup") o.setup = true;
    else if (a === "--no-setup") o.setup = false;
    else if (a === "--reuse-branch") o.reuseBranch = true;
    else if (a === "--archive") o.archive = true;
    else if (a === "--skip-archive") o.skipArchive = true;
    else if (a === "--delete-ignored") o.deleteIgnored = true;
    else if (a === "--force") o.force = true;
    else if (a.startsWith("-")) { console.error("unknown option " + a + "\n" + usage); process.exit(2); }
    else rest.push(a);
  }
  let r;
  if (cmd === "new" && rest.length >= 2) r = create({ ...o, repo: rest[0], task: rest.slice(1).join(" ") });
  else if (cmd === "setup" && rest.length === 1) r = runSetup({ workspace: rest[0] });
  else if (cmd === "list" && rest.length === 0) r = list(o);
  else if (cmd === "remove" && rest.length === 1) r = remove({ ...o, workspace: rest[0] });
  else { console.error(usage); process.exit(2); }
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { main(); } catch (e) { console.error(redactUrl(String(e.stderr || "").trim() || e.message)); process.exit(1); }
}

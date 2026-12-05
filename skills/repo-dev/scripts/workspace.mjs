#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  try { return JSON.parse(readFileSync(f, "utf8")).scripts?.[which] || null; } catch { throw new Error("conductor.json in " + dir + " is not valid JSON"); }
}

const sameRepo = (a, b) => {
  const norm = (s) => { const p = String(s).replace(/\/+$/, ""); return existsSync(p) ? realpathSync(p) : p.replace(/\.git$/, ""); };
  return norm(a) === norm(b);
};

function runHook(dir, which, extraEnv) {
  const cmd = hook(dir, which);
  if (!cmd) return null;
  const env = Object.fromEntries(["PATH", "HOME", "USER", "SHELL", "LANG", "TERM", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const r = spawnSync("bash", ["-c", cmd], { cwd: dir, stdio: ["inherit", 2, 2], env: { ...env, ...extraEnv } });
  if (r.status !== 0) throw new Error("the " + which + " step (" + cmd + ") failed with exit " + r.status);
  return cmd;
}

export function create({ repo, task, root = process.cwd(), base, setup = false }) {
  if (String(repo).startsWith("-")) throw new Error("a repository address cannot start with a dash");
  if (hasLoginUrl(repo)) throw new Error("the repository address carries a login; use the address without it and let your own git sign-in (SSH key or credential helper) do the rest");
  const name = repoName(repo);
  const bare = resolve(root, name + ".git");
  if (!existsSync(bare)) {
    git(["clone", "--bare", "--quiet", "--", repo, bare]);
    git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], bare);
  } else {
    const origin = git(["config", "--get", "remote.origin.url"], bare);
    if (!sameRepo(origin, repo)) throw new Error(bare + " is a clone of " + origin + ", not " + repo + "; use another --root for this repository");
  }
  git(["fetch", "--quiet", "--prune", "origin"], bare);
  const from = base || git(["symbolic-ref", "--short", "HEAD"], bare);
  const branch = slug(task);
  const workspace = resolve(root, name + "-" + branch);
  if (existsSync(workspace)) throw new Error(workspace + " already exists; pick another task name or remove that workspace first");
  git(["worktree", "add", "--quiet", "-b", branch, workspace, "origin/" + from], bare);
  const port = portFor(name + "-" + branch);
  const ran = setup ? runHook(workspace, "setup", { WORKSPACE_NAME: name + "-" + branch, PORT: String(port) }) : null;
  return { workspace, branch, base: from, port, setup: ran };
}

export function list({ root = process.cwd() }) {
  const out = [];
  for (const entry of readdirSync(resolve(root))) {
    if (!entry.endsWith(".git")) continue;
    const bare = resolve(root, entry);
    let item = null;
    for (const line of git(["worktree", "list", "--porcelain"], bare).split("\n")) {
      if (line.startsWith("worktree ")) { item = { repo: entry.replace(/\.git$/, ""), path: line.slice(9) }; if (item.path !== bare) out.push(item); }
      else if (item && line.startsWith("branch ")) item.branch = line.slice(7).replace("refs/heads/", "");
    }
  }
  return out;
}

export function remove({ workspace, force = false, archive = false, skipArchive = false }) {
  const dir = resolve(workspace);
  if (!existsSync(dir)) throw new Error(dir + " does not exist");
  const common = resolve(dir, git(["rev-parse", "--git-common-dir"], dir));
  const own = resolve(dir, git(["rev-parse", "--git-dir"], dir));
  if (own === common || git(["rev-parse", "--is-bare-repository"], common) !== "true") throw new Error(dir + " is not a task worktree made from a bare clone; this command only removes those, never an everyday checkout");
  const dirty = git(["status", "--porcelain", "-z"], dir);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
  let unpushed = 0;
  try { unpushed = Number(git(["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], dir)); } catch {}
  if (!force && (dirty || unpushed)) throw new Error("kept " + dir + ": it has " + (dirty ? "uncommitted changes" : "") + (dirty && unpushed ? " and " : "") + (unpushed ? unpushed + " commit(s) not on the remote" : "") + "; push or discard them, or pass --force to throw them away");
  const ignored = git(["status", "--porcelain", "-z", "--ignored"], dir).split("\0").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3)).filter((p) => !/(^|\/)(node_modules|\.venv|venv|__pycache__)\/$/.test(p) && !/^(dist|build|target|\.next|\.nuxt|\.svelte-kit|\.turbo|\.parcel-cache|coverage)\/$/.test(p));
  if (!force && ignored.length) throw new Error("kept " + dir + ": it holds files git ignores, which removing it would delete: " + ignored.slice(0, 10).join(", ") + (ignored.length > 10 ? " and " + (ignored.length - 10) + " more" : "") + "; move them out, or pass --force to delete them too");
  const teardown = hook(dir, "archive");
  if (teardown && !archive && !skipArchive) throw new Error(dir + " has a teardown step (" + teardown + "); pass --archive to run it first, or --skip-archive to remove the workspace without it");
  const ran = archive ? runHook(dir, "archive", { WORKSPACE_NAME: basename(dir), PORT: String(portFor(basename(dir))) }) : null;
  git(["worktree", "remove", ...(force ? ["--force"] : []), dir], common);
  git(["worktree", "prune"], common);
  return { removed: dir, branch, archive: ran, branch_kept: true };
}

function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" || a === "--base") o[a.slice(2)] = argv[++i];
    else if (a === "--setup") o.setup = true;
    else if (a === "--no-setup") o.setup = false;
    else if (a === "--archive") o.archive = true;
    else if (a === "--skip-archive") o.skipArchive = true;
    else if (a === "--force") o.force = true;
    else if (a.startsWith("--")) throw new Error("unknown option " + a);
    else rest.push(a);
  }
  let r;
  if (cmd === "new" && rest.length >= 2) r = create({ ...o, repo: rest[0], task: rest.slice(1).join(" ") });
  else if (cmd === "list") r = list(o);
  else if (cmd === "remove" && rest.length === 1) r = remove({ ...o, workspace: rest[0] });
  else { console.error("usage: workspace.mjs new <repo address or path> <task> [--root dir] [--base main] [--setup]\n       workspace.mjs list [--root dir]\n       workspace.mjs remove <workspace folder> [--archive | --skip-archive] [--force]"); process.exit(2); }
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(String(e.stderr || "").trim() || e.message); process.exit(1); }
}

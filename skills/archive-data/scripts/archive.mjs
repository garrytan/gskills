#!/usr/bin/env node
// Move a folder or file off this machine into the user's own restic repository and prove it with a full test restore
// compared entry by entry against the listing taken at backup time. --run never deletes; --remove <id> is the only
// way to delete, and it re-checks the snapshot, the source and the guards first. Dry run by default.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sweep, withTestRestore } from "./test-restore.mjs";

export const home = () => process.env.GSKILLS_HOME || join(homedir(), ".gskills");
export const manifestPath = () => process.env.GSKILLS_ARCHIVE_MANIFEST || join(home(), "archive", "manifest.jsonl");
const testRestoreRecords = () => join(home(), "archive", "test-restores");
// Only an id restic could have printed for a snapshot: never "latest", a path or an option.
const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/;
export const stageBaseDir = (stageDir) => resolve(stageDir || process.env.GSKILLS_ARCHIVE_STAGE_DIR || join(home(), "archive"));
function freeBytesAt(dir) { try { let p = dir; while (!existsSync(p) && dirname(p) !== p) p = dirname(p); const s = statfsSync(p); return Number(s.bavail) * Number(s.bsize); } catch { return null; } }

export function real(p) {
  p = resolve(p);
  if (existsSync(p)) return realpathSync(p);
  return dirname(p) === p ? p : join(real(dirname(p)), basename(p));
}

export function protectedPaths(h = homedir(), extra = []) {
  const deep = [join(h, ".ssh"), join(h, ".gnupg"), join(h, ".config"), join(h, ".claude"), join(h, ".codex"), join(h, ".agents"), join(h, ".gbrain"), join(h, ".gskills"), join(h, ".aws"), home(), dirname(manifestPath()), "/etc", "/usr", "/bin", "/sbin", "/boot", "/proc", "/sys"];
  return { roots: ["/", h, "/home", "/Users", "/var", "/opt"].map(real), deep: deep.concat((process.env.GSKILLS_ARCHIVE_PROTECT || "").split(":").filter(Boolean), extra).map(real) };
}

const within = (p, path) => p === path || p.startsWith(path === "/" ? "/" : path + sep);

export function refusal(path, { roots, deep }) {
  for (const p of roots.concat(deep)) {
    if (path === p) return "it is a protected path (" + p + ")";
    if (within(p, path)) return "it contains a protected path (" + p + ")";
  }
  for (const p of deep) if (path.startsWith(p + sep)) return "it is inside a protected path (" + p + ")";
  return null;
}

const commandFile = (cmd) => {
  const s = String(cmd || "").trim();
  let word = "", quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ""; else word += c; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "\\" && i + 1 < s.length) word += s[++i];
    else if (/\s/.test(c)) break;
    else word += c;
  }
  if (!word) return "";
  if (word.includes("/")) return resolve(word.replace(/^~(?=\/)/, homedir()));
  return (process.env.PATH || "").split(":").map((d) => d && join(d, word)).find((p) => p && existsSync(p)) || "";
};

export function lifeline(path) {
  let repo = "";
  try { repo = repoAddress(); } catch {}
  const scheme = /^([a-z0-9]+):/.exec(repo)?.[1];
  const keys = [["the restic password file", process.env.RESTIC_PASSWORD_FILE], ["the program RESTIC_PASSWORD_COMMAND runs", commandFile(process.env.RESTIC_PASSWORD_COMMAND)], ["the storage credentials file", process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), ".aws")], ["the Google credentials file", process.env.GOOGLE_APPLICATION_CREDENTIALS], ["the restic repository file", process.env.RESTIC_REPOSITORY_FILE], ["the restic repository", !scheme ? repo : scheme === "local" ? repo.slice(6) : ""], ["the restic cache", process.env.RESTIC_CACHE_DIR]];
  for (const [what, p] of keys) {
    if (!p) continue;
    const rp = real(p);
    if (within(rp, path)) return "refused: " + what + " is inside it, and deleting it would lose the way into the archive";
    if (within(path, rp)) return "refused: it is inside " + what + ", and archiving or deleting it would damage the archive";
  }
  return null;
}

export function walk(root) {
  const out = [];
  const add = (abs, rel) => {
    const s = lstatSync(abs);
    const mode = s.mode & 0o7777, mtime = s.mtimeMs;
    if (s.isSymbolicLink()) out.push({ path: rel, type: "symlink", target: readlinkSync(abs), mtime });
    else if (s.isFile()) out.push({ path: rel, type: "file", size: s.size, mode, abs, mtime });
    else if (s.isDirectory()) { out.push({ path: rel, type: "dir", mode, mtime }); for (const n of readdirSync(abs).sort()) add(join(abs, n), join(rel, n)); }
    else out.push({ path: rel, type: "other", mode, mtime });
  };
  add(root, ".");
  return out;
}

export async function fileHash(abs) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(abs)) h.update(chunk);
  return h.digest("hex");
}

export async function tree(root, hash = fileHash) {
  const lines = [];
  let files = 0;
  const entries = walk(root);
  for (const { abs, mtime, ...e } of entries) {
    if (abs) files++;
    lines.push(JSON.stringify(abs ? { ...e, sha256: await hash(abs) } : e));
  }
  const text = lines.join("\n") + "\n";
  return { text, files, digest: createHash("sha256").update(text).digest("hex"), seen: JSON.stringify(entries) };
}

export function firstDiff(a, b) {
  const x = a.split("\n"), y = b.split("\n");
  for (let i = 0; ; i++) if (x[i] !== y[i]) { try { return JSON.parse(x[i] || y[i]).path; } catch { return "an unreadable listing line"; } }
}

const GIT_NULL_DEV = process.platform === "win32" ? "NUL" : "/dev/null";
const GIT_FLAGS = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + GIT_NULL_DEV, "-c", "core.sshCommand=false", "-c", "protocol.allow=never"];
const GIT_STRIP_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_SHALLOW_FILE", "GIT_PREFIX", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]);
const GIT_BASE_CFG = [
  ["core.fsmonitor", "false"], ["core.hooksPath", GIT_NULL_DEV], ["core.sshCommand", "false"],
  ["core.pager", "cat"], ["core.askPass", ""], ["core.editor", "false"], ["core.alternateRefsCommand", ""],
  ["credential.helper", ""], ["protocol.allow", "never"], ["maintenance.auto", "false"],
  ["gc.auto", "0"], ["log.showSignature", "false"], ["gpg.program", "false"], ["diff.external", ""],
];

function gitEnv(extra = []) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_STRIP_ENV.has(k) && !/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(k)) env[k] = v;
  }
  const pairs = [...GIT_BASE_CFG, ...extra];
  Object.assign(env, {
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_SSH_COMMAND: "false", GIT_PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: String(pairs.length),
  });
  pairs.forEach(([k, v], i) => { env["GIT_CONFIG_KEY_" + i] = k; env["GIT_CONFIG_VALUE_" + i] = v; });
  return env;
}

function repoConfigOverrides(repo, run) {
  const r = run("git", [...GIT_FLAGS, "-C", repo, "config", "--includes", "--null", "--show-scope", "--name-only", "--get-regexp", "^(filter|diff)\\."], { env: gitEnv() });
  if (r.code !== 0) return null;
  const raw = String(r.stdout || "");
  if (raw.includes("\uFFFD")) return null;
  if (raw && !raw.includes("command\0diff.external\0")) return null;
  const filters = new Set(), diffs = new Set();
  const parts = raw.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i], key = parts[i + 1];
    if (scope === "command") continue;
    const dot = key.lastIndexOf(".");
    if (key.startsWith("filter.") && dot >= 7) filters.add(key.slice(7, dot));
    else if (key.startsWith("diff.") && dot >= 5) diffs.add(key.slice(5, dot));
  }
  const out = [];
  for (const n of filters) out.push(["filter." + n + ".clean", ""], ["filter." + n + ".smudge", ""], ["filter." + n + ".process", ""], ["filter." + n + ".required", "false"]);
  for (const n of diffs) out.push(["diff." + n + ".textconv", ""], ["diff." + n + ".command", ""]);
  return out;
}

export function gitWork(root, run = sh) {
  const found = [];
  const checked = new Set();
  const check = (repo) => {
    const key = real(repo);
    if (checked.has(key)) return null;
    checked.add(key);
    const extra = repoConfigOverrides(repo, run);
    if (!extra) return { repo, problem: "git could not check it" };
    const env = gitEnv(extra);
    const git = (...a) => run("git", [...GIT_FLAGS, "-C", repo, ...a], { env });
    const head = git("symbolic-ref", "-q", "HEAD");
    if (head.code === 1) return { repo, problem: "detached HEAD" };
    const status = git("status", "--porcelain", "--ignore-submodules=dirty");
    const log = git("log", "--branches", "--not", "--remotes", "--oneline");
    if (head.code || status.code || log.code) return { repo, problem: "git could not check it" };
    const dirty = status.stdout.trim(), unpushed = log.stdout.trim();
    return dirty || unpushed ? { repo, uncommitted: dirty ? dirty.split("\n").length : 0, unpushed: unpushed ? unpushed.split("\n").length : 0 } : null;
  };
  const isDir = lstatSync(root).isDirectory();
  const startDir = isDir ? root : dirname(root);
  const top = run("git", [...GIT_FLAGS, "-C", startDir, "rev-parse", "--show-toplevel"], { env: gitEnv() });
  if (top.code === 0 && top.stdout.trim()) found.push(check(top.stdout.trim()));
  else for (let d = startDir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) {
      if (!isDir || real(d) !== real(root)) { checked.add(real(d)); found.push({ repo: d, problem: "git could not check it" }); }
      break;
    }
    if (d === dirname(d)) break;
  }
  if (!isDir) return found.filter(Boolean);
  const visit = (dir) => {
    const names = readdirSync(dir);
    if (["HEAD", "objects", "refs"].every((n) => names.includes(n))) return found.push({ repo: dir, problem: "bare repository" });
    if (names.includes(".git")) found.push(check(dir));
    for (const n of names) if (n !== ".git" && lstatSync(join(dir, n)).isDirectory()) visit(join(dir, n));
  };
  visit(root);
  return found.filter(Boolean);
}

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  return { code: r.error ? 127 : r.status, stdout: r.stdout || "", stderr: r.stderr || (r.error ? String(r.error.message) : "") };
}

const repoAddress = () => process.env.RESTIC_REPOSITORY || (process.env.RESTIC_REPOSITORY_FILE ? readFileSync(process.env.RESTIC_REPOSITORY_FILE, "utf8").trim() : "");

export function repoKind() {
  let repo;
  try { repo = repoAddress(); } catch { return "other"; }
  if (!repo) return null;
  const scheme = /^([a-z0-9]+):/.exec(repo)?.[1];
  return !scheme ? "local" : ["s3", "b2", "sftp", "local", "rest"].includes(scheme) ? scheme : "other";
}

export function resticError(stderr) {
  const classes = [["restic not installed", /ENOENT/], ["wrong password", /wrong password|no key found/i], ["repository locked", /(already|repository) locked/i], ["repository not found", /does not exist|unable to open config|is there a repository/i], ["network", /connect|timeout|timed out|no such host|network|dial/i], ["access denied", /permission denied|access denied|forbidden|unauthori[sz]ed|\b403\b/i], ["out of space", /no space/i]];
  return (classes.find(([, re]) => re.test(stderr)) || ["other"])[0];
}

// The error class in brackets, with what to do about a lock. A killed restic leaves its lock behind; only the user can
// know that no other backup, here or on another machine, still needs it.
const cause = (stderr) => { const c = resticError(stderr); return "(" + c + ")" + (c === "repository locked" ? "; once no other backup is using this repository, from this or any other machine, run `restic unlock` and try again" : ""); };

export function readManifestStrict(file = manifestPath()) {
  if (!existsSync(file)) return { items: [], invalidLines: [], missing: true, file };
  const latest = new Map();
  const invalidLines = [];
  const lines = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id) { invalidLines.push(i + 1); continue; }
      latest.set(r.id, { ...(latest.get(r.id) || {}), ...r });
    } catch { invalidLines.push(i + 1); }
  }
  return { items: [...latest.values()], invalidLines, missing: false, file };
}

export function readManifest(file = manifestPath()) {
  return readManifestStrict(file).items;
}

export function appendManifestRecord(record, file = manifestPath(), opts) {
  let prefix = "";
  if (existsSync(file)) {
    const cur = readFileSync(file, "utf8");
    if (cur.length > 0 && !cur.endsWith("\n")) prefix = "\n";
  }
  appendFileSync(file, prefix + JSON.stringify(record) + "\n", opts);
}

export const list = () => readManifest().map((r) => (r.verified ? r : { ...r, unverified: true }));

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

export function plan(opts, { run = sh } = {}) {
  if (!opts.path) return { ok: false, error: "name the folder or file with --path" };
  if (!existsSync(opts.path)) return { ok: false, error: "nothing at " + opts.path };
  const path = realpathSync(opts.path);
  const why = refusal(path, protectedPaths(homedir(), opts.protect || []));
  if (why) return { ok: false, error: "refused: " + why };
  const lost = lifeline(path);
  if (lost) return { ok: false, error: lost };
  const baseSlug = opts.id ? slug(opts.id) : slug(path.split(sep).pop());
  if (!baseSlug) return { ok: false, error: "--id or folder name must contain at least one letter or digit" };
  const id = opts.id ? baseSlug : baseSlug + "-" + new Date().toISOString().slice(0, 10);
  if (readManifest().some((r) => r.id === id && r.verified)) return { ok: false, error: "an archived item already has the id " + id + "; pass another --id" };
  const files = walk(path).filter((e) => e.type === "file");
  const git = gitWork(path, run);
  let repoFingerprint = null;
  try { const addr = repoAddress(); if (addr) repoFingerprint = createHash("sha256").update(addr).digest("hex").slice(0, 12); } catch {}
  const bytes = files.reduce((n, f) => n + f.size, 0);
  const stageDir = stageBaseDir(opts.stageDir);
  const stageFree = freeBytesAt(stageDir);
  return { ok: true, id, path, files: files.length, bytes, stage_dir: stageDir, stage_free_bytes: stageFree, git_with_unsaved_work: git, repository: repoKind(), repo_fingerprint: repoFingerprint, password_set: Boolean(process.env.RESTIC_PASSWORD_FILE || process.env.RESTIC_PASSWORD || process.env.RESTIC_PASSWORD_COMMAND), can_remove: git.length === 0 };
}

export async function archive(opts, { run = sh, now = () => new Date() } = {}) {
  const p = plan(opts, { run });
  if (!p.ok) return p;
  if (!p.repository || !p.password_set) return { ...p, ok: false, error: "set RESTIC_REPOSITORY (or RESTIC_REPOSITORY_FILE) and RESTIC_PASSWORD_FILE to the user's own restic repository first" };
  if (!opts.run) return { ...p, dry_run: true };
  const swept = sweep(testRestoreRecords(), p.stage_dir);
  const leftovers = { ...(swept.removed.length && { leftovers_removed: swept.removed }), ...(swept.kept.length && { leftovers_kept: swept.kept }) };
  if (swept.removed.length) p.stage_free_bytes = freeBytesAt(p.stage_dir);
  return { ...(await backUp(p, opts, { run, now })), ...leftovers };
}

async function backUp(p, opts, { run, now }) {
  if (p.stage_free_bytes !== null && p.bytes > 0 && p.stage_free_bytes < p.bytes) return { ...p, ok: false, error: "not enough free disk space in staging directory " + p.stage_dir + " (" + p.stage_free_bytes + " bytes free, need at least " + p.bytes + "); pass --stage-dir or set GSKILLS_ARCHIVE_STAGE_DIR to a larger volume before uploading" };
  const before = await tree(p.path);
  const listFile = join(home(), "archive", "listings", p.id + ".jsonl");
  mkdirSync(dirname(listFile), { recursive: true, mode: 0o700 });
  writeFileSync(listFile, before.text, { mode: 0o600 });
  const limit = opts.limitUpload ? ["--limit-upload", String(opts.limitUpload)] : [];
  const backup = run("restic", ["backup", "--json", ...limit, "--tag", "gskills-archive", "--tag", "id=" + p.id, p.path, listFile]);
  if (backup.code !== 0) return { ok: false, id: p.id, error: "restic backup failed " + cause(backup.stderr) + "; nothing was removed" };
  const summary = backup.stdout.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((o) => o && o.message_type === "summary");
  const snapshot = summary?.snapshot_id;
  if (typeof snapshot !== "string" || !SNAPSHOT_ID.test(snapshot)) return { ok: false, id: p.id, error: "restic did not report a usable snapshot id, so the new backup was not tested and no older one was tried; nothing was removed" };
  const after = await tree(p.path);
  const v = after.digest !== before.digest ? { ok: false, error: "the source changed during the backup; archive it again when nothing is writing to it" } : await verify({ snapshot, path: p.path, listFile, want: before, stageDir: opts.stageDir, bytes: p.bytes }, { run });
  const record = { id: p.id, title: opts.title || p.id, aliases: opts.aliases || [], reason: opts.reason || "", path: p.path, host: hostname(), files: p.files, bytes: p.bytes, tree_sha256: before.digest, listing: listFile, protect: (opts.protect || []).map((x) => resolve(x)), snapshot, repository: p.repository, archived_at: now().toISOString(), verified: v.ok, removed: false };
  mkdirSync(dirname(manifestPath()), { recursive: true, mode: 0o700 });
  appendManifestRecord(record, manifestPath(), { mode: 0o600 });
  if (!v.ok) return { ...record, ok: false, error: "verification failed: " + v.error + "; the local copy is untouched" };
  return { ...record, ok: true, note: "verified; once the user says yes, delete the local copy with --remove " + p.id };
}

export async function verify({ snapshot, path, listFile, want, stageDir, bytes = 0 }, { run = sh } = {}) {
  const base = stageBaseDir(stageDir);
  const free = freeBytesAt(base);
  if (free !== null && bytes > 0 && free < bytes) return { ok: false, error: "not enough free disk space in staging directory " + base + " (" + free + " bytes free, need at least " + bytes + "); pass --stage-dir or set GSKILLS_ARCHIVE_STAGE_DIR to a larger volume" };
  const check = run("restic", ["check"]);
  if (check.code !== 0) return { ok: false, error: "restic check failed " + cause(check.stderr) };
  const restore = run === sh ? undefined : (id, target) => run("restic", ["restore", id, "--target", target]);
  return withTestRestore({ base, registry: testRestoreRecords(), snapshot, restore }, async (r, stage) => {
    if (r.code !== 0) return { ok: false, error: "test restore failed " + cause(r.stderr) };
    const listing = join(stage, listFile);
    if (!existsSync(listing) || readFileSync(listing, "utf8") !== want.text) return { ok: false, error: "the restored listing differs from the one taken at backup" };
    const got = existsSync(join(stage, path)) ? await tree(join(stage, path)) : null;
    if (!got) return { ok: false, error: "the item is missing from the test restore" };
    if (got.text !== want.text) return { ok: false, error: "the test restore differs at " + firstDiff(want.text, got.text) };
    return { ok: true };
  });
}

export async function remove({ id, protect = [], stageDir }, { run = sh, now = () => new Date(), hash = fileHash, rm = rmSync } = {}) {
  const manifest = readManifestStrict();
  if (manifest.invalidLines.length) {
    return { ok: false, id, manifest: manifest.file, invalid_lines: manifest.invalidLines, error: "manifest at " + manifest.file + " has malformed JSON on line(s) " + manifest.invalidLines.join(", ") + "; fix the manifest before removing so restore-data can read it" };
  }
  const rec = manifest.items.find((r) => r.id === id);
  if (!rec) return { ok: false, error: "no archived item with id " + id };
  if (rec.removed) return { ok: true, id, removed: true, note: "already removed" };
  if (!rec.verified) return { ok: false, id, error: "not verified; the local copy stays" };
  if (!existsSync(rec.path) || realpathSync(rec.path) !== rec.path) return { ok: false, id, error: "nothing at " + rec.path + " any more, or it now leads somewhere else" };
  const why = refusal(rec.path, protectedPaths(homedir(), [...(rec.protect || []), ...protect]));
  if (why) return { ok: false, id, error: "refused: " + why };
  const lost = lifeline(rec.path);
  if (lost) return { ok: false, id, error: lost };
  const snaps = run("restic", ["snapshots", rec.snapshot, "--json"]);
  let kept = false;
  try { kept = JSON.parse(snaps.stdout).some((s) => (s.id === rec.snapshot || s.short_id === rec.snapshot) && (s.paths || []).includes(rec.path)); } catch {}
  if (snaps.code !== 0 || !kept) return { ok: false, id, error: "can't confirm snapshot " + rec.snapshot + " is still in the repository" + (snaps.code ? " " + cause(snaps.stderr) : "") + "; the local copy stays" };
  const git = gitWork(rec.path, run);
  if (git.length) return { ok: false, id, git_with_unsaved_work: git, error: "a git repository inside has uncommitted, unpushed, or unknown work; push it, resolve it, or make a git bundle stored outside the folder first" };
  if (!existsSync(rec.listing)) return { ok: false, id, error: "the listing taken at archive time is missing; the local copy stays" };
  const v = await verify({ snapshot: rec.snapshot, path: rec.path, listFile: rec.listing, want: { text: readFileSync(rec.listing, "utf8") }, stageDir, bytes: rec.bytes || 0 }, { run });
  if (!v.ok) return { ok: false, id, error: "the archive no longer passes a full test restore: " + v.error + "; the local copy stays" };
  const now1 = await tree(rec.path, hash);
  if (now1.digest !== rec.tree_sha256 || now1.seen !== JSON.stringify(walk(rec.path))) return { ok: false, id, error: "the folder changed since it was archived; archive it again before removing" };
  const aside = rec.path + ".removing-" + id;
  const listing = (p) => JSON.stringify(walk(p).map(({ abs, ...e }) => e));
  const before = JSON.stringify(JSON.parse(now1.seen).map(({ abs, ...e }) => e));
  if (existsSync(aside)) return { ok: false, id, error: aside + " already exists, probably left by an earlier run; look inside and move it away first" };
  try { renameSync(rec.path, aside); } catch (e) { return { ok: false, id, error: "couldn't move the folder aside to remove it (" + e.code + "); nothing was deleted" }; }
  if (listing(aside) !== before) {
    try { renameSync(aside, rec.path); } catch (e) { return { ok: false, id, error: "the folder changed while it was being removed and moving it back failed (" + e.code + "); everything is at " + aside }; }
    return { ok: false, id, error: "the folder changed while it was being removed; archive it again before removing" };
  }
  const mw = (d) => { try { const st = lstatSync(d); if (st.isDirectory()) { chmodSync(d, (st.mode & 0o7777) | 0o700); for (const n of readdirSync(d)) mw(join(d, n)); } } catch {} };
  mw(aside);
  rm(aside, { recursive: true, force: true });
  appendManifestRecord({ id, removed: true, removed_at: now().toISOString() });
  return { ok: true, id, removed: true, path: rec.path, bytes_freed: rec.bytes };
}

export function parseCliArgs(a) {
  const opts = { aliases: [], protect: [] };
  const need = (k, i) => {
    const v = a[i + 1];
    if (v === undefined || v === "" || v.startsWith("--")) throw new Error(k + " requires a value");
    return v;
  };
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === "--path") { opts.path = need(k, i); i++; }
    else if (k === "--id") { opts.id = need(k, i); i++; }
    else if (k === "--title") { opts.title = need(k, i); i++; }
    else if (k === "--alias") { opts.aliases.push(need(k, i)); i++; }
    else if (k === "--reason") { opts.reason = need(k, i); i++; }
    else if (k === "--protect") { opts.protect.push(need(k, i)); i++; }
    else if (k === "--limit-upload") { opts.limitUpload = need(k, i); i++; }
    else if (k === "--stage-dir") { opts.stageDir = need(k, i); i++; }
    else if (k === "--remove") { opts.removeId = need(k, i); i++; }
    else if (k === "--run") opts.run = true;
    else if (k === "--list") opts.listOnly = true;
    else throw new Error("unknown option " + k);
  }
  if (opts.limitUpload !== undefined && !/^[1-9]\d*$/.test(opts.limitUpload)) throw new Error("--limit-upload takes a whole number of KiB/s");
  if (opts.removeId !== undefined && (opts.run || opts.path)) throw new Error("--remove <id> runs on its own, after a verified --run");
  return opts;
}

async function main() {
  let opts;
  try { opts = parseCliArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (opts.listOnly) { console.log(JSON.stringify(list(), null, 2)); return; }
  const out = opts.removeId !== undefined ? await remove({ id: opts.removeId, protect: opts.protect, stageDir: opts.stageDir }) : await archive(opts);
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

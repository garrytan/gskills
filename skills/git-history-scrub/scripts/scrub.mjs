#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FILTER_REPO_VERSION = "2.47.0";
export const FILTER_REPO_BUILD = "a40bce548d2c";

export function parseRules(text) {
  const rules = [], errors = [];
  text.split("\n").forEach((raw, i) => {
    let line = raw.replace(/\r$/, "");
    if (!line.trim() || line.startsWith("#")) return;
    if (/^(regex|glob):/.test(line)) { errors.push("line " + (i + 1) + ": only literal rules are supported, so every rule can be counted before and after"); return; }
    if (line.startsWith("literal:")) line = line.slice(8);
    const at = line.lastIndexOf("==>");
    const literal = at < 0 ? line : line.slice(0, at);
    const replacement = at < 0 ? "***REMOVED***" : line.slice(at + 3);
    if (literal.length < 6) { errors.push("line " + (i + 1) + ": a secret shorter than 6 characters would match ordinary text"); return; }
    if (replacement.includes(literal)) { errors.push("line " + (i + 1) + ": the replacement contains the secret"); return; }
    rules.push({ n: rules.length + 1, literal, replacement });
  });
  return { rules, errors };
}

export function unsafeSource(src) {
  const bad = "the source address may carry credentials; use a plain address with a credential helper or SSH key, never a token in the address";
  if (src.startsWith("-")) return "the source address can't start with \"-\", which git would read as an option";
  if (/[?#\s]/.test(src)) return bad;
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/@]*)@/i.exec(src);
  if (!m) return null;
  if (/^https?$/i.test(m[1]) || m[2].includes(":")) return bad;
  return null;
}

export function scanRepo(gitDir, rules) {
  return new Promise((done, fail) => {
    const p = spawn("git", ["--git-dir", gitDir, "cat-file", "--batch-all-objects", "--batch"], { stdio: ["ignore", "pipe", "pipe"] });
    const hits = rules.map((r) => ({ rule: r.n, objects: 0, byType: {} }));
    const needles = rules.map((r) => Buffer.from(r.literal));
    let buf = Buffer.alloc(0), want = null, type = null, err = "";
    p.stderr.on("data", (d) => { err += d; });
    p.stdout.on("data", (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (want == null) {
          const nl = buf.indexOf(10);
          if (nl < 0) break;
          const head = buf.subarray(0, nl).toString().split(" ");
          buf = buf.subarray(nl + 1);
          if (head[1] === "missing") continue;
          type = head[1];
          want = Number(head[2]);
        }
        if (buf.length < want + 1) break;
        const data = buf.subarray(0, want);
        needles.forEach((nd, i) => { if (data.indexOf(nd) >= 0) { hits[i].objects++; hits[i].byType[type] = (hits[i].byType[type] || 0) + 1; } });
        buf = buf.subarray(want + 1);
        want = null;
      }
    });
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? done(hits) : fail(new Error("git cat-file failed: " + err.trim()))));
  });
}

function git(args, opts = {}) {
  const r = spawnSync("git", args, { encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error("git " + args[0] + " failed: " + String(r.stderr || r.error?.message || "").trim().split("\n").slice(-2).join(" "));
  return r.stdout;
}

export function filterRepoCommand() {
  return process.env.GSKILLS_FILTER_REPO ? [process.env.GSKILLS_FILTER_REPO] : ["git", "filter-repo"];
}

export function checkFilterRepo(cmd = filterRepoCommand()) {
  const r = spawnSync(cmd[0], [...cmd.slice(1), "--version"], { encoding: "utf8" });
  const v = String(r.stdout || "").trim();
  if (r.status !== 0) return { ok: false, error: "git-filter-repo is not installed: pip install git-filter-repo==" + FILTER_REPO_VERSION + " (or point GSKILLS_FILTER_REPO at it)" };
  if (v !== FILTER_REPO_BUILD) return { ok: false, error: "git-filter-repo reports build " + v + "; this skill is tested with " + FILTER_REPO_VERSION + " (build " + FILTER_REPO_BUILD + "): pip install git-filter-repo==" + FILTER_REPO_VERSION };
  return { ok: true, version: FILTER_REPO_VERSION };
}

function statusLog(work) {
  const file = join(work, "scrub.status");
  return (msg) => {
    const line = "[" + new Date().toISOString() + "] " + msg + "\n";
    process.stderr.write(line);
    appendFileSync(file, line, { mode: 0o600 });
    const fd = openSync(file, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
}

function loadRules(path, work) {
  if (!path || !existsSync(path)) throw new Error("--rules must name your rules file");
  if (work && !relative(resolve(work), resolve(path)).startsWith("..")) throw new Error("keep the rules file outside the work folder");
  if (process.platform !== "win32" && (statSync(path).mode & 0o077)) throw new Error("the rules file is readable by other users; chmod 600 " + path);
  const { rules, errors } = parseRules(readFileSync(path, "utf8"));
  if (errors.length) throw new Error(errors.join("; "));
  if (!rules.length) throw new Error("the rules file has no rules");
  return rules;
}

const fmt = (hits) => hits.map((h) => "rule " + h.rule + ": " + h.objects + (h.objects ? " (" + Object.entries(h.byType).map(([t, n]) => n + " " + t).join(", ") + ")" : "")).join("; ");
const total = (hits) => hits.reduce((a, h) => a + h.objects, 0);

export async function run(cmd, opt) {
  const work = opt.work && resolve(opt.work);
  if (cmd === "count") {
    const rules = loadRules(opt.rules);
    const dir = opt.repo || ".";
    const gitDir = git(["-C", dir, "rev-parse", "--absolute-git-dir"]).trim();
    const hits = await scanRepo(gitDir, rules);
    return { ok: total(hits) === 0, clean: total(hits) === 0, report: fmt(hits) };
  }
  if (!work) throw new Error("--work <folder> is required: a new folder outside any checkout, on a disk with room for the whole repository");
  const mark = join(work, ".gskills-scrub");
  const mirror = join(work, "repo.git");
  const state = join(work, "state.json");
  const mirrorRefs = () => git(["--git-dir", mirror, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]).trim();
  let rules, fr;
  if (cmd === "rewrite") {
    rules = loadRules(opt.rules, work);
    if (!opt.source) throw new Error("--source <remote address> is required");
    const bad = unsafeSource(opt.source);
    if (bad) throw new Error(bad);
    if (existsSync(work) && readdirSync(work).length) throw new Error("the work folder must be new or empty; give a fresh one for each attempt");
    fr = checkFilterRepo();
    if (!fr.ok) throw new Error(fr.error);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    chmodSync(work, 0o700);
    writeFileSync(mark, "work folder of git-history-scrub\n", { mode: 0o600 });
  } else if (!existsSync(mark)) throw new Error("that folder isn't a work folder made by rewrite");
  const log = statusLog(work);
  if (cmd === "rewrite") {
    log("cloning a fresh mirror");
    git(["clone", "--quiet", "--no-local", "--mirror", "--", opt.source, mirror]);
    const before = git(["--git-dir", mirror, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]);
    const pre = await scanRepo(mirror, rules);
    log("before rewrite: " + fmt(pre));
    if (!total(pre)) { log("nothing to do: no object contains any rule's secret"); return { ok: true, clean: true, report: fmt(pre), nothingToDo: true }; }
    const ruleFile = join(work, "filter-repo-rules.txt");
    writeFileSync(ruleFile, rules.map((r) => "literal:" + r.literal + "==>" + r.replacement).join("\n") + "\n", { mode: 0o600 });
    try {
      log("rewriting history with git-filter-repo " + fr.version);
      const c = filterRepoCommand();
      const r = spawnSync(c[0], [...c.slice(1), "--replace-text", ruleFile, "--replace-message", ruleFile, "--force"], { cwd: mirror, encoding: "utf8" });
      if (r.status !== 0) throw new Error("git-filter-repo failed: " + String(r.stderr).trim().split("\n").slice(-2).join(" "));
    } finally {
      rmSync(ruleFile, { force: true });
    }
    git(["--git-dir", mirror, "remote", "add", "origin", opt.source]);
    const post = await scanRepo(mirror, rules);
    log("after rewrite: " + fmt(post));
    writeFileSync(state, JSON.stringify({ source: opt.source, before, scanned: mirrorRefs(), rewrittenAt: new Date().toISOString(), clean: total(post) === 0 }, null, 2));
    const refs = before.trim().split("\n").filter(Boolean).length;
    return { ok: total(post) === 0, clean: total(post) === 0, report: fmt(post), refs, next: total(post) === 0 ? "review, then push with: push --work " + work + " --yes" : "secrets remain after the rewrite; do not push" };
  }
  if (cmd === "push") {
    if (!existsSync(state)) throw new Error("run rewrite first");
    const s = JSON.parse(readFileSync(state, "utf8"));
    if (!s.clean) throw new Error("the rewrite did not come out clean; refusing to push");
    if (mirrorRefs() !== s.scanned) throw new Error("the rewritten copy changed after its scan; run rewrite again");
    const now = git(["ls-remote", "--heads", "--tags", s.source]).trim().split("\n").filter(Boolean).map((l) => { const [sha, ref] = l.split("\t"); return ref + " " + sha; }).filter((l) => !l.includes("^{}")).sort().join("\n");
    const was = s.before.trim().split("\n").filter(Boolean).sort().join("\n");
    if (now !== was) throw new Error("the remote changed since the clone (something pushed in the meantime); pause whatever writes to it and run rewrite again");
    if (!opt.yes) return { ok: false, needsYes: true, message: "this force-pushes every branch and tag of " + s.source + ", replacing its history; everyone must re-clone afterwards. Get the user's yes, then rerun with --yes" };
    log("force-pushing branches and tags");
    const leases = s.before.trim().split("\n").filter(Boolean).map((l) => { const [ref, sha] = l.split(" "); return "--force-with-lease=" + ref + ":" + sha; });
    git(["--git-dir", mirror, "push", "--atomic", ...leases, s.source, "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"]);
    log("pushed; now verify from a fresh clone");
    return { ok: true, next: "verify --work " + work + " --rules <file>" };
  }
  if (cmd === "verify") {
    const rules = loadRules(opt.rules, work);
    const src = opt.source || (existsSync(state) ? JSON.parse(readFileSync(state, "utf8")).source : null);
    if (!src) throw new Error("--source is required");
    const bad = unsafeSource(src);
    if (bad) throw new Error(bad);
    const fresh = join(work, "verify.git");
    rmSync(fresh, { recursive: true, force: true });
    log("verifying from a fresh clone");
    git(["clone", "--quiet", "--no-local", "--mirror", src, fresh]);
    const hits = await scanRepo(fresh, rules);
    log("fresh clone: " + fmt(hits));
    rmSync(fresh, { recursive: true, force: true });
    return { ok: total(hits) === 0, clean: total(hits) === 0, report: fmt(hits) };
  }
  throw new Error("unknown command " + cmd);
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--rules") opt.rules = rest[++i];
    else if (a === "--repo") opt.repo = rest[++i];
    else if (a === "--source") opt.source = rest[++i];
    else if (a === "--work") opt.work = rest[++i];
    else if (a === "--yes") opt.yes = true;
    else { console.error("unknown option (not shown; secrets go in the rules file, never on the command line)"); return 2; }
  }
  if (!["count", "rewrite", "push", "verify"].includes(cmd)) {
    console.error("usage: scrub.mjs count --rules FILE [--repo DIR]\n       scrub.mjs rewrite --rules FILE --source ADDRESS --work DIR\n       scrub.mjs push --work DIR [--yes]\n       scrub.mjs verify --rules FILE --work DIR [--source ADDRESS]");
    return 2;
  }
  try {
    const r = await run(cmd, opt);
    console.log(JSON.stringify(r, null, 2));
    return r.ok ? 0 : r.needsYes ? 3 : 1;
  } catch (err) {
    console.error(err.message);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => (process.exitCode = c));

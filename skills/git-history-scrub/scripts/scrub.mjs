#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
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
    if (literal !== literal.trim()) { errors.push("line " + (i + 1) + ": literal rule has leading or trailing whitespace (remove stray spaces so it does not silently miss)"); return; }
    if (literal.length < 6) { errors.push("line " + (i + 1) + ": a secret shorter than 6 characters would match ordinary text"); return; }
    if (replacement.includes(literal)) { errors.push("line " + (i + 1) + ": the replacement contains the secret"); return; }
    rules.push({ n: rules.length + 1, literal, replacement });
  });
  return { rules, errors };
}

function rulesFingerprint(rules) {
  const canonical = rules.map((r) => r.literal + "==>" + r.replacement).sort().join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

export function canonicalSource(src) {
  if (!src) return src;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(src)) return src;
  if (/^[^/\s:]+:/.test(src) && !/^[A-Za-z]:[\\/]/.test(src)) return src;
  return resolve(src);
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

export function scanRefNames(gitDir, rules) {
  const r = spawnSync("git", ["--git-dir", gitDir, "for-each-ref", "--format=%(refname)"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("git for-each-ref failed; refusing to certify ref names without a complete scan");
  const refs = String(r.stdout || "").split("\n").filter(Boolean);
  const matched = [];
  for (const rule of rules) {
    const count = refs.filter((ref) => ref.includes(rule.literal)).length;
    if (count > 0) matched.push({ rule: rule.n, refs: count });
  }
  return matched;
}

export function scanRepo(gitDir, rules, { refFilter = null } = {}) {
  return new Promise((done, fail) => {
    const args = refFilter
      ? ["--git-dir", gitDir, "rev-list", "--objects", ...refFilter]
      : ["--git-dir", gitDir, "cat-file", "--batch-all-objects", "--batch"];
    const p = refFilter
      ? spawn("git", ["--git-dir", gitDir, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "pipe"] })
      : spawn("git", args, { stdio: ["ignore", "pipe", "pipe"] });
    if (refFilter) {
      const revs = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      if (revs.status !== 0) { p.kill(); fail(new Error("git rev-list failed")); return; }
      const shas = revs.stdout.split("\n").map((l) => l.split(" ")[0]).filter(Boolean);
      p.stdin.end(shas.join("\n") + (shas.length ? "\n" : ""));
    }
    const hits = rules.map((r) => ({ rule: r.n, objects: 0, byType: {} }));
    const needles = rules.map((r) => Buffer.from(r.literal));
    let buf = Buffer.alloc(0), want = null, type = null, err = "";
    p.stderr.on("data", (d) => { err += d; });
    p.stdout.on("data", (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (true) {
        if (want === null) {
          const nl = buf.indexOf(10);
          if (nl < 0) return;
          const head = buf.subarray(0, nl).toString("utf8").split(" ");
          buf = buf.subarray(nl + 1);
          if (head[1] === "missing") continue;
          type = head[1];
          want = Number(head[2]);
        }
        if (buf.length < want + 1) return;
        const body = buf.subarray(0, want);
        buf = buf.subarray(want + 1);
        want = null;
        needles.forEach((needle, idx) => {
          if (body.includes(needle)) { hits[idx].objects++; hits[idx].byType[type] = (hits[idx].byType[type] || 0) + 1; }
        });
      }
    });
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? done(hits) : fail(new Error(err.trim() || "git cat-file exited " + code))));
  });
}

function git(args, opts = {}) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error("git " + args[0] + " failed: " + String(r.stderr || r.stdout || "").trim().split("\n").slice(-2).join(" "));
  return r.stdout;
}

function filterRepoCommand() {
  return process.env.GSKILLS_FILTER_REPO ? [process.env.GSKILLS_FILTER_REPO] : ["git", "filter-repo"];
}

export function checkFilterRepo(cmd = filterRepoCommand()) {
  const r = spawnSync(cmd[0], [...cmd.slice(1), "--version"], { encoding: "utf8" });
  const v = String(r.stdout || "").trim();
  if (r.status !== 0) return { ok: false, error: "git-filter-repo is not installed: pipx install git-filter-repo==" + FILTER_REPO_VERSION + " (or uv tool install git-filter-repo==" + FILTER_REPO_VERSION + ", or point GSKILLS_FILTER_REPO at it)" };
  if (v !== FILTER_REPO_BUILD) return { ok: false, error: "git-filter-repo reports build " + v + "; this skill is tested with " + FILTER_REPO_VERSION + " (build " + FILTER_REPO_BUILD + "): pipx install git-filter-repo==" + FILTER_REPO_VERSION + " (or uv tool install git-filter-repo==" + FILTER_REPO_VERSION + ")" };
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
  if (work) {
    const rel = relative(resolve(work), resolve(path));
    if (rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel))) {
      throw new Error("keep the rules file outside the work folder");
    }
  }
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
    const refHits = scanRefNames(gitDir, rules);
    const clean = total(hits) === 0 && refHits.length === 0;
    return { ok: clean, clean, report: fmt(hits), ...(refHits.length ? { ref_name_hits: refHits } : {}) };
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
    opt = { ...opt, source: canonicalSource(opt.source) };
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
    const refHitsPre = scanRefNames(mirror, rules);
    log("before rewrite: " + fmt(pre) + (refHitsPre.length ? " (ref-name hits on rules: " + refHitsPre.map((h) => "#" + h.rule + ":" + h.refs).join(", ") + ")" : ""));
    if (!total(pre) && !refHitsPre.length) { log("nothing to do: no object or ref name contains any rule's secret"); return { ok: true, clean: true, report: fmt(pre), nothingToDo: true }; }
    if (!total(pre) && refHitsPre.length) { return { ok: false, clean: false, report: fmt(pre), ref_name_hits: refHitsPre, error: "secret literal appears in branch/tag ref name(s); rename or delete the matching ref(s) with user approval before pushing" }; }
    if (rules.some((r) => r.literal.includes("==>"))) {
      throw new Error("git-filter-repo splits rules on the first '==>', so a literal containing '==>' cannot be safely passed to --replace-text; rewrite that secret via a dedicated git-filter-repo blob callback");
    }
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
    const refHitsPost = scanRefNames(mirror, rules);
    const isClean = total(post) === 0 && refHitsPost.length === 0;
    log("after rewrite: " + fmt(post) + (refHitsPost.length ? " (ref-name hits remain)" : ""));
    writeFileSync(state, JSON.stringify({ source: opt.source, rules_sha256: rulesFingerprint(rules), before, scanned: mirrorRefs(), rewrittenAt: new Date().toISOString(), clean: isClean }, null, 2), { mode: 0o600 });
    const refs = before.trim().split("\n").filter(Boolean).length;
    return { ok: isClean, clean: isClean, report: fmt(post), ...(refHitsPost.length ? { ref_name_hits: refHitsPost } : {}), refs, next: isClean ? "review, then run: push --work " + work + " (shows what will be replaced and asks for confirmation)" : "secrets remain in objects or ref names after the rewrite; do not push" };
  }
  if (cmd === "push") {
    if (!existsSync(state)) throw new Error("run rewrite first");
    const s = JSON.parse(readFileSync(state, "utf8"));
    if (!s.clean) throw new Error("the rewrite did not come out clean; refusing to push");
    if (mirrorRefs() !== s.scanned) throw new Error("the rewritten copy changed after its scan; run rewrite again");
    const now = git(["ls-remote", "--heads", "--tags", s.source]).trim().split("\n").filter(Boolean).map((l) => { const [sha, ref] = l.split("\t"); return ref + " " + sha; }).filter((l) => !l.includes("^{}")).sort().join("\n");
    const was = s.before.trim().split("\n").filter(Boolean).sort().join("\n");
    if (now !== was) throw new Error("the remote changed since the clone (something pushed in the meantime); pause whatever writes to it and run rewrite again");
    const beforeEntries = s.before.trim().split("\n").filter(Boolean).map((l) => l.split(" "));
    const afterSet = new Set(String(s.scanned || "").trim().split("\n").filter(Boolean).map((l) => l.split(" ")[0]));
    const prunedRefs = beforeEntries.filter(([ref]) => !afterSet.has(ref)).map(([ref]) => ref);
    const prunedDeletes = prunedRefs.map((ref) => ":" + ref);
    if (!opt.yes) return {
      ok: false,
      needsYes: true,
      ...(prunedRefs.length ? { pruned_refs: prunedRefs } : {}),
      message: "this force-pushes every branch and tag of " + s.source + ", replacing its history" + (prunedRefs.length ? " and deleting " + prunedRefs.length + " pruned ref(s): " + prunedRefs.join(", ") : "") + "; everyone must re-clone afterwards. Get the user's yes, then rerun with --yes",
    };
    log("force-pushing branches and tags");
    const leases = beforeEntries.map(([ref, sha]) => "--force-with-lease=" + ref + ":" + sha);
    git(["--git-dir", mirror, "push", "--atomic", ...leases, s.source, "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*", ...prunedDeletes]);
    log("pushed; now verify from a fresh clone");
    return { ok: true, next: "verify --work " + work + " --rules <file>" };
  }
  if (cmd === "verify") {
    const rules = loadRules(opt.rules, work);
    const saved = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : null;
    if (!saved && !opt.diagnostic) {
      throw new Error("no completed rewrite state.json found in " + work + "; run rewrite first (or pass --diagnostic --source <address> for an unbound diagnostic scan)");
    }
    const missingFingerprint = Boolean(saved && !saved.rules_sha256);
    if (missingFingerprint && !opt.diagnostic) {
      throw new Error("state.json has no rules_sha256 fingerprint (created by an older version); run rewrite again, or pass --diagnostic for an unbound scan");
    }
    if (saved?.rules_sha256 && rulesFingerprint(rules) !== saved.rules_sha256) {
      throw new Error("--rules does not match the rules used during rewrite; pass the original rules file");
    }
    const optSourceCanon = opt.source ? canonicalSource(opt.source) : null;
    const savedSourceCanon = saved?.source ? canonicalSource(saved.source) : null;
    const isAlternateSource = Boolean(optSourceCanon && savedSourceCanon && optSourceCanon !== savedSourceCanon);
    if (isAlternateSource && !opt.diagnostic) {
      throw new Error("--source differs from the rewritten remote saved in state.json; omit --source to verify the rewritten remote (or pass --diagnostic for an alternate-source scan)");
    }
    const isDiagnostic = Boolean(!saved || missingFingerprint || isAlternateSource || opt.diagnostic);
    const src = optSourceCanon || savedSourceCanon || null;
    if (!src) throw new Error("--source is required");
    const bad = unsafeSource(src);
    if (bad) throw new Error(bad);
    const fresh = join(work, "verify.git");
    rmSync(fresh, { recursive: true, force: true });
    log("verifying from a fresh clone");
    git(["clone", "--quiet", "--no-local", "--mirror", "--", src, fresh]);
    const hits = await scanRepo(fresh, rules);
    const refNameHits = scanRefNames(fresh, rules);
    const branchTagHits = total(hits) > 0 ? await scanRepo(fresh, rules, { refFilter: ["--branches", "--tags"] }) : hits;
    const hostOnlyHits = total(hits) > 0 && total(branchTagHits) === 0;
    const allClean = total(hits) === 0 && refNameHits.length === 0;
    log("fresh clone: " + fmt(hits));
    rmSync(fresh, { recursive: true, force: true });
    return {
      ok: !isDiagnostic && allClean,
      clean: allClean,
      diagnostic: isDiagnostic || undefined,
      report: fmt(hits),
      ...(refNameHits.length ? { ref_name_hits: refNameHits } : {}),
      branches_and_tags_clean: total(branchTagHits) === 0 && refNameHits.length === 0,
      host_only_refs_note: hostOnlyHits ? "all remaining hits are outside refs/heads/* and refs/tags/* (such as host-retained refs/pull/* or refs/notes/*); contact host support for garbage collection or scrub non-branch refs" : undefined,
    };
  }
  throw new Error("unknown command " + cmd);
}

const USAGE = "usage: scrub.mjs count --rules FILE [--repo DIR]\n       scrub.mjs rewrite --rules FILE --source ADDRESS --work DIR\n       scrub.mjs push --work DIR [--yes]\n       scrub.mjs verify --rules FILE --work DIR [--source ADDRESS] [--diagnostic]";

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); return 0; }
  const [cmd, ...rest] = argv;
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => {
      if (i + 1 >= rest.length || rest[i + 1].startsWith("--")) throw new Error(a + " needs a value");
      return rest[++i];
    };
    try {
      if (a === "--rules") opt.rules = next();
      else if (a === "--repo") opt.repo = next();
      else if (a === "--source") opt.source = next();
      else if (a === "--work") opt.work = next();
      else if (a === "--yes") opt.yes = true;
      else if (a === "--diagnostic") opt.diagnostic = true;
      else { console.error("unknown option (not shown; secrets go in the rules file, never on the command line)"); return 2; }
    } catch (e) {
      console.error(e.message + "\n" + USAGE);
      return 2;
    }
  }
  if (!["count", "rewrite", "push", "verify"].includes(cmd)) {
    console.error(USAGE);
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

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).then((c) => (process.exitCode = c));

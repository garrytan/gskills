#!/usr/bin/env node
// Three-way merge of a skill folder: the user's edited copy, the version they started from, and the new version.
// Writes the result to a new folder and lists every file that needs a person's decision. Never touches its inputs;
// "apply" hands a checked result to `gskills mine merge <skill> --apply` when gskills keeps an update to that skill
// waiting, which saves it to the user's history and writes every installed copy, after keeping a backup of the live
// copy. Otherwise it runs offline safety checks and swaps the folder in under the install lock with rollback.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

let policyLineRules = null;
let policyNormalise = (s) => s;
let privacyCheckBytes = null;
let loadReadFrontmatter = null;
try {
  const mod = await import("../../../lib/content-policy.mjs");
  if (typeof mod.lineRules === "function") policyLineRules = mod.lineRules;
  if (typeof mod.normalise === "function") policyNormalise = mod.normalise;
} catch {}
try {
  const pMod = await import("../../../lib/privacy-check.mjs");
  if (typeof pMod.checkBytes === "function") privacyCheckBytes = pMod.checkBytes;
} catch {}
try {
  const lMod = await import("../../../lib/load-check.mjs");
  if (typeof lMod.readFrontmatter === "function") loadReadFrontmatter = lMod.readFrontmatter;
} catch {}

const PLUGIN_PART = /^(?:\.mcp\.json|hooks\/|\.claude-plugin\/)|\/(?:\.mcp\.json|hooks\/|\.claude-plugin\/)|.+?\/SKILL\.md$/i;
const HIDDEN_CHARS = /[\u061c\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const INLINE_CMD_LINE = /(?:^|\s)!\x60[^\x60]+\x60/;
const FENCED_CMD_LINE = /^\x60{3}!\S*/;
const MARKDOWN_EXT = /\.(?:md|markdown|mdx|txt)$/i;
const REFUSED_FM_KEYS = new Set(["hooks", "context", "agent", "background", "shell", "pin-line"]);

function scanPolicyRules(text) {
  const rules = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    for (const hit of policyLineRules(policyNormalise(line), { actions: true }) ?? []) {
      const rule = typeof hit === "string" ? hit : hit?.rule;
      if (rule) rules.add(rule);
    }
  }
  return rules;
}

function defaultAuditLayer1(liveDir, mergedDir) {
  const findings = [];
  if (!policyLineRules || !privacyCheckBytes || !loadReadFrontmatter) {
    return {
      ok: false,
      findings: [{ kind: "structural_violation", severity: "high", file: "*", detail: "offline safety modules (lib/content-policy.mjs, lib/privacy-check.mjs, lib/load-check.mjs) unavailable; refusing legacy swap" }],
    };
  }
  const baseFiles = files(liveDir, false);
  const candFiles = files(mergedDir, false);
  if (!candFiles.has("SKILL.md") || candFiles.get("SKILL.md").startsWith("link:")) {
    findings.push({ kind: "structural_violation", severity: "high", file: "SKILL.md", rule: "structural/missing_skill_entrypoint", detail: "candidate is missing a regular SKILL.md entrypoint" });
  }
  for (const [rel, sig] of candFiles) {
    if (sig.startsWith("link:")) {
      findings.push({ kind: "structural_violation", severity: "high", file: rel, rule: "structural/odd_entry", detail: "candidate introduces symlink " + rel });
      continue;
    }
    if (!baseFiles.has(rel) && PLUGIN_PART.test(rel)) {
      findings.push({ kind: "structural_violation", severity: "high", file: rel, rule: "structural/plugin_part", detail: "candidate adds disallowed plugin or nested skill file: " + rel });
      continue;
    }
    const p = join(mergedDir, rel);
    if (!isText(p) && baseFiles.get(rel) !== sig) {
      findings.push({ kind: "structural_violation", severity: "high", file: rel, rule: "structural/binary_file_changed", detail: "candidate adds or modifies binary file " + rel });
      continue;
    }
    if (isText(p) && baseFiles.get(rel) !== sig) {
      const rawBuf = readFileSync(p);
      const text = rawBuf.toString("utf8");
      const basePath = join(liveDir, rel);
      const hasBaseText = baseFiles.has(rel) && isText(basePath);
      const baseBuf = hasBaseText ? readFileSync(basePath) : Buffer.alloc(0);
      const baseText = baseBuf.toString("utf8");
      const baseLines = new Set(baseText.split(/\r?\n/));
      for (const line of text.split(/\r?\n/)) {
        if (baseLines.has(line)) continue;
        if (HIDDEN_CHARS.test(line) || CONTROL_CHARS.test(line)) {
          findings.push({ kind: "risk_added", severity: "high", file: rel, rule: "hidden_instruction/hidden_chars", detail: "candidate adds hidden or control characters in " + rel });
          break;
        }
        if (MARKDOWN_EXT.test(rel) && (INLINE_CMD_LINE.test(line) || FENCED_CMD_LINE.test(line))) {
          findings.push({ kind: "structural_violation", severity: "high", file: rel, rule: "structural/inline_command", detail: "candidate adds inline command execution syntax in " + rel });
          break;
        }
      }
      const basePriv = new Set((privacyCheckBytes(baseBuf, rel) ?? []).map((h) => h.rule));
      for (const h of privacyCheckBytes(rawBuf, rel) ?? []) {
        if (!basePriv.has(h.rule)) {
          findings.push({ kind: "risk_added", severity: "high", file: rel, rule: "privacy/" + h.rule, detail: "candidate introduces privacy finding: " + h.rule });
        }
      }
      const baseHits = scanPolicyRules(baseText);
      for (const rule of scanPolicyRules(text)) {
        if (!baseHits.has(rule)) {
          findings.push({ kind: "structural_violation", severity: "high", file: rel, rule, detail: "new content-policy violation: " + rule });
        }
      }
      if (rel === "SKILL.md") {
        const baseFm = hasBaseText ? loadReadFrontmatter(baseText)?.fields ?? {} : {};
        const candFm = loadReadFrontmatter(text)?.fields ?? {};
        for (const k of Object.keys(candFm)) {
          if (REFUSED_FM_KEYS.has(k) && !Object.prototype.hasOwnProperty.call(baseFm, k)) {
            findings.push({ kind: "structural_violation", severity: "high", file: rel, rule: "structural/refused_frontmatter_key", detail: "candidate adds disallowed frontmatter key: " + k });
          }
        }
      }
    }
  }
  return { ok: findings.length === 0, findings };
}

const SKILL_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const JUNK = new Set([".DS_Store", "Thumbs.db"]);
const USAGE = "usage: merge.mjs find <skill> [--checkout <checkout>] | merge <yours> <base|--no-base> <new> <out> | check <folder> | digest <folder> | sidecar <merged> <new> | apply <skill> <merged> <yours_digest> [--toward <upstream_digest>] [--author-model <provider/model>]";

const gitRun = (args, encoding = "utf8") => spawnSync("git", args, { encoding, maxBuffer: 1 << 28 });
const home = () => process.env.GSKILLS_HOME?.trim() || join(homedir(), ".gskills");
const toPosix = (p) => p.split(sep).join("/");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

export function validSkillName(name) {
  return typeof name === "string" && SKILL_SLUG_RE.test(name);
}

function assertInside(root, target) {
  const base = resolve(root);
  const full = resolve(target);
  return full === base || full.startsWith(base + sep);
}

function files(root, withModes = false) {
  const out = new Map();
  if (!root || !existsSync(root)) return out;
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      if (name === ".git") continue;
      const p = join(d, name);
      const s = lstatSync(p);
      if (s.isFile() && JUNK.has(name)) continue;
      const key = toPosix(relative(root, p));
      if (s.isSymbolicLink()) out.set(key, "link:" + readlinkSync(p));
      else if (s.isDirectory()) walk(p);
      else if (s.isFile()) out.set(key, sha256(readFileSync(p)) + (withModes ? " m" + (s.mode & 0o777).toString(8) : "") + (s.mode & 0o111 ? " x" : ""));
    }
  };
  walk(root);
  return out;
}

const digest = (d, withModes = true) => sha256([...files(d, withModes)].sort().map((e) => e.join(" ")).join("\n"));

// Matches lib/install/util.mjs hashTree + treeDigest so --toward forwarded to `gskills mine merge --apply` aligns exactly.
export function gskillsTreeDigest(dir) {
  const out = {};
  const walk = (d, rel, seen) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(d, e.name);
      const r = rel ? rel + "/" + e.name : e.name;
      let st = null;
      try { st = statSync(full); } catch {}
      if (st?.isFile() && JUNK.has(e.name)) continue;
      if (!st) continue;
      if (st.isFile()) { out[r] = sha256(readFileSync(full)); continue; }
      if (!st.isDirectory()) continue;
      const real = realpathSync(full);
      if (!seen.has(real)) walk(full, r, new Set([...seen, real]));
    }
  };
  if (existsSync(dir)) walk(dir, "", new Set([realpathSync(dir)]));
  return sha256(JSON.stringify(Object.entries(out).sort()));
}

const links = (m) => [...m].filter(([, v]) => v.startsWith("link:")).map(([k]) => k);
const isText = (p) => !readFileSync(p).subarray(0, 8000).includes(0);
const executable = (sig) => Boolean(sig && sig.endsWith(" x"));

function distance(a, b) {
  const A = files(a), B = files(b);
  let n = 0;
  for (const rel of new Set([...A.keys(), ...B.keys()])) {
    const x = A.get(rel), y = B.get(rel);
    if (x === y) continue;
    if (x?.startsWith("link:") || y?.startsWith("link:")) { n++; continue; }
    const lines = (d, sig) => (sig ? readFileSync(join(d, rel), "utf8").split(/\r?\n/) : []);
    const left = new Map();
    for (const l of lines(a, x)) left.set(l, (left.get(l) || 0) + 1);
    for (const l of lines(b, y)) { const c = left.get(l) || 0; if (c) left.set(l, c - 1); else n++; }
    for (const c of left.values()) n += c;
    if (x && y && x.split(" ")[0] === y.split(" ")[0]) n++;
  }
  return n;
}

const sidecar = (out) => out.replace(/[\\/]+$/, "") + ".gskills-merge.json";

export function writeSidecar(merged, theirs) {
  if (!merged || !existsSync(join(merged, "SKILL.md"))) return { ok: false, error: "merged folder (" + merged + ") is missing or has no SKILL.md" };
  if (!theirs || !existsSync(join(theirs, "SKILL.md"))) return { ok: false, error: "new version folder (" + theirs + ") is missing or has no SKILL.md" };
  const note = sidecar(merged);
  const toward = digest(theirs, false);
  const treeDig = gskillsTreeDigest(theirs);
  const tmp = note + ".new-" + process.pid + "-" + randomBytes(6).toString("hex");
  let createdTmp = false;
  try {
    writeFileSync(tmp, JSON.stringify({ theirs: toward, tree_digest: treeDig }) + "\n", { mode: 0o600, flag: "wx" });
    createdTmp = true;
    renameSync(tmp, note);
    createdTmp = false;
    return { ok: true, sidecar: note, toward, tree_digest: treeDig };
  } catch (e) {
    if (createdTmp) rmSync(tmp, { force: true });
    return { ok: false, error: e?.message || String(e) };
  }
}

export function mergeSkill(mine, base, theirs, out, { git = gitRun, strictBase = false } = {}) {
  if (existsSync(out)) return { ok: false, error: "the output folder " + out + " already exists; pick a new one" };
  if (!mine || !existsSync(join(mine, "SKILL.md"))) return { ok: false, error: "your copy (" + mine + ") is missing or has no SKILL.md" };
  if (!theirs || !existsSync(join(theirs, "SKILL.md"))) return { ok: false, error: "the new version (" + theirs + ") is missing or has no SKILL.md" };
  const explicitNoBase = !base || base === "--no-base";
  const hasRealBase = !explicitNoBase && existsSync(join(base, "SKILL.md"));
  if (!explicitNoBase && !hasRealBase && strictBase) {
    return { ok: false, error: "base folder (" + base + ") does not exist or has no SKILL.md; pass --no-base explicitly when no common base exists" };
  }
  const noBaseMode = explicitNoBase || !hasRealBase;
  const M = files(mine), B = noBaseMode ? new Map() : files(base), T = files(theirs);
  const linked = [["your copy", M], ["the base", B], ["the new version", T]].flatMap(([who, m]) => links(m).map((rel) => rel + " in " + who));
  if (linked.length) return { ok: false, error: "symlinks are not merged: " + linked.join(", ") + ". Replace each with the file it points to, or merge this skill by hand." };
  const names = [...new Set([...M.keys(), ...B.keys(), ...T.keys()])].sort();
  const kind = (m, p) => (m.has(p) ? "a file" : [...m.keys()].some((q) => q.startsWith(p + "/")) ? "a folder" : "absent");
  const clashes = names.filter((p) => names.some((q) => q.startsWith(p + "/"))).map((p) => p + " (" + [["yours", M], ["base", B], ["new", T]].map(([who, m]) => who + ": " + kind(m, p)).join(", ") + ")");
  if (clashes.length) return { ok: false, error: "a path is a file in one copy and a folder in another, so no merged folder was written; decide each by hand: " + clashes.join("; "), conflicts: clashes };
  const result = { ok: true, out, yours_digest: digest(mine), toward: digest(theirs, false), tree_digest: gskillsTreeDigest(theirs), kept_mine: [], took_new: [], merged: [], conflicts: [], deleted: [], same: [] };
  const put = (rel, from, preserveModeFrom = null) => {
    const dest = join(out, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(from, dest);
    if (preserveModeFrom && existsSync(preserveModeFrom)) {
      const own = lstatSync(preserveModeFrom).mode & 0o666;
      const srcExec = Boolean(lstatSync(from).mode & 0o111);
      chmodSync(dest, srcExec ? own | ((own & 0o444) >> 2) : own);
    }
  };
  const note = sidecar(out);
  if (lstatSync(note, { throwIfNoEntry: false })) return { ok: false, error: note + " already exists; remove it or pick a new output folder" };
  mkdirSync(dirname(resolve(out)), { recursive: true });
  let createdOut = false;
  let createdTmp = false;
  let createdNote = false;
  try {
    mkdirSync(out, { mode: 0o700 });
    createdOut = true;
  } catch (e) {
    if (e?.code === "EEXIST") return { ok: false, error: "the output folder " + out + " already exists; pick a new one" };
    return { ok: false, error: e?.message || String(e) };
  }
  const tmp = note + ".new-" + process.pid + "-" + randomBytes(6).toString("hex");
  const cleanupFailure = () => {
    if (createdTmp) rmSync(tmp, { force: true });
    if (createdNote) rmSync(note, { force: true });
    if (createdOut) rmSync(out, { recursive: true, force: true });
  };
  try {
    for (const rel of names) {
      const m = M.get(rel), b = B.get(rel), t = T.get(rel);
      if (m === t) {
        if (m) { put(rel, join(mine, rel)); result.same.push(rel); }
        continue;
      }
      if (!noBaseMode && m === b) {
        if (t) {
          put(rel, join(theirs, rel), m ? join(mine, rel) : null);
          result.took_new.push(rel);
        } else {
          result.deleted.push(rel + " (removed in the new version)");
        }
        continue;
      }
      if (!noBaseMode && t === b) {
        if (m) { put(rel, join(mine, rel)); result.kept_mine.push(rel); }
        else result.deleted.push(rel + " (you removed it)");
        continue;
      }
      if (noBaseMode && !m && t) {
        mkdirSync(dirname(join(out, rel)), { recursive: true });
        writeFileSync(join(out, rel + ".new"), readFileSync(join(theirs, rel)));
        result.conflicts.push(rel + " (no common base: only in the new version, saved as .new for review)");
        continue;
      }
      if (noBaseMode && m && !t) {
        put(rel, join(mine, rel));
        result.kept_mine.push(rel);
        continue;
      }
      if (!m || !t) {
        put(rel, join(m ? mine : theirs, rel));
        writeFileSync(join(out, rel + ".removed"), (m ? "The new version removes " : "You removed ") + basename(rel) + (m ? ", and you changed it." : ", and the new version changed it.") + " Keep the file or delete it, then delete this note.\n");
        result.conflicts.push(rel + (m ? " (the new version removed a file you changed; your copy kept, with a .removed note beside it)" : " (you removed a file the new version changed; the new copy kept, with a .removed note beside it)"));
        continue;
      }
      if (!b || !isText(join(mine, rel)) || !isText(join(theirs, rel))) {
        put(rel, join(mine, rel));
        writeFileSync(join(out, rel + ".new"), readFileSync(join(theirs, rel)));
        result.conflicts.push(rel + " (no common base or not text: yours kept, the new one beside it as .new)");
        continue;
      }
      const r = git(["merge-file", "-p", "-L", "yours", "-L", "base", "-L", "new", join(mine, rel), join(base, rel), join(theirs, rel)], "buffer");
      if (r.status < 0 || r.status === null || r.status > 127) {
        cleanupFailure();
        return { ok: false, error: "git merge-file failed on " + rel };
      }
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      writeFileSync(join(out, rel), r.stdout);
      const own = lstatSync(join(mine, rel)).mode & 0o666;
      chmodSync(join(out, rel), (executable(m) === executable(b) ? executable(t) : executable(m)) ? own | ((own & 0o444) >> 2) : own);
      (r.status === 0 ? result.merged : result.conflicts).push(rel + (r.status === 0 ? "" : " (" + r.status + " conflict block" + (r.status > 1 ? "s" : "") + " marked <<<<<<< yours / >>>>>>> new)"));
    }
    result.clean = result.conflicts.length === 0;
    writeFileSync(tmp, JSON.stringify({ theirs: result.toward, tree_digest: result.tree_digest, conflicted_files: result.conflicts.map((c) => c.split(" ")[0]) }) + "\n", { mode: 0o600, flag: "wx" });
    createdTmp = true;
    try {
      linkSync(tmp, note);
      createdNote = true;
      rmSync(tmp, { force: true });
      createdTmp = false;
    } catch (e) {
      if (e?.code === "EEXIST") throw new Error(note + " already exists; remove it or pick a new output folder");
      renameSync(tmp, note);
      createdNote = true;
      createdTmp = false;
    }
    return result;
  } catch (e) {
    cleanupFailure();
    return { ok: false, error: e?.message || String(e) };
  }
}

function gitVersion(repo, rev, prefix, name, git, temp) {
  const ls = git([...repo, "ls-tree", "-r", "-z", rev, ...(prefix ? ["--", prefix] : [])]);
  const entries = ls.status === 0 ? ls.stdout.split("\0").filter(Boolean).map((l) => /^(100644|100755) blob (\w+)\t(.+)$/s.exec(l)) : [];
  if (!entries.length || entries.some((e) => !e) || !entries.some((e) => e[3] === prefix + "SKILL.md")) return null;
  const dir = mkdtempSync(join(tmpdir(), name + "-" + rev.slice(0, 12) + "-"));
  temp.push(dir);
  for (const [, mode, blob, path] of entries) {
    const p = join(dir, path.slice(prefix.length));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, git([...repo, "cat-file", "blob", blob], "buffer").stdout);
    chmodSync(p, mode === "100755" ? 0o755 : 0o644);
  }
  return dir;
}

const mineRepo = (gskills) => ["--git-dir=" + join(gskills, "mine", ".git")];

function checkGitRef(gskills, refSpec, git) {
  const r = git([...mineRepo(gskills), "show-ref", "--verify", "--hash", refSpec]);
  if (r.status === 0) return { state: "present", sha: r.stdout.trim() };
  const err = String(r.stderr || "").trim();
  if (r.status === 1 || /not a valid ref/i.test(err)) return { state: "absent" };
  return { state: "error", error: err || ("git show-ref exited " + r.status) };
}

function recordedBase(gskills, name, git, temp) {
  if (!existsSync(join(gskills, "mine", ".git"))) return { state: "absent" };
  const ref = checkGitRef(gskills, "refs/gskills/base/" + name, git);
  if (ref.state !== "present") return ref;
  const recs = git([...mineRepo(gskills), "cat-file", "blob", "refs/gskills/records:records.json"]);
  if (recs.status !== 0) return { state: "absent" };
  let rec = null;
  try { rec = JSON.parse(recs.stdout).skills?.[name]; } catch {}
  if (rec?.base_ref?.commit !== ref.sha) return { state: "absent" };
  const dir = gitVersion(mineRepo(gskills), ref.sha, "", name, git, temp);
  return dir ? { state: "present", dir, sha: ref.sha } : { state: "absent" };
}

export function findCopies(name, { gskills = home(), checkout = null, git = gitRun, env = process.env } = {}) {
  if (!validSkillName(name)) return { ok: false, error: "invalid skill name (expected lowercase slug like my-skill): " + String(name) };
  const skillsRoot = join(gskills, "skills");
  const appSkillsRoot = join(gskills, "app", "skills");
  const mine = join(skillsRoot, name), theirs = join(appSkillsRoot, name);
  if (!assertInside(skillsRoot, mine) || !assertInside(appSkillsRoot, theirs)) return { ok: false, error: "skill path escapes expected install root" };
  const safetyAuditModelSet = Boolean((env === process.env ? process.env.GSKILLS_SAFETY_AUDIT_MODEL : env?.GSKILLS_SAFETY_AUDIT_MODEL)?.trim());
  const found = { mine: existsSync(mine) ? mine : null, new: existsSync(theirs) ? theirs : null, base: null, base_temporary: false, base_source: null, safety_audit_model_set: safetyAuditModelSet };
  if (!found.mine || !found.new) return { ok: false, ...found, error: "need both your copy (" + mine + ") and the new one (" + theirs + ")" };
  const cands = [], temp = [];
  let best = null;
  const recorded = recordedBase(gskills, name, git, temp);
  if (recorded.state === "error") return { ok: false, ...found, error: "could not inspect mine repo refs: " + recorded.error };
  if (recorded.state === "present") {
    return {
      ok: true,
      ...found,
      base: recorded.dir,
      base_temporary: true,
      base_source: "recorded",
      why: "gskills recorded the version your copy started from: commit " + recorded.sha.slice(0, 12) + " (refs/gskills/base/" + name + ") in " + join(gskills, "mine") + ".",
      candidates: [{ from: "the version gskills recorded", dir: recorded.dir, changed_lines: distance(mine, recorded.dir) }],
    };
  }
  try {
    const jdir = join(gskills, "journal");
    if (existsSync(jdir)) {
      for (const id of readdirSync(jdir)) {
        const bdir = join(jdir, id, "backup");
        if (!existsSync(bdir)) continue;
        const when = Date.parse(id.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, "T$1:$2:$3.$4Z")) || 0;
        for (const n of readdirSync(bdir)) {
          const dir = join(bdir, n, "skills", name);
          if (existsSync(join(dir, "SKILL.md")) && existsSync(join(bdir, n, "install.mjs"))) cands.push({ dir, from: "the gskills runtime backed up by install " + id, when });
        }
      }
    }
    if (checkout) {
      const log = git(["-C", checkout, "log", "--format=%H %cI", "--", "skills/" + name]);
      if (log.status !== 0) return { ok: false, ...found, error: "git log failed in " + checkout + ": " + String(log.stderr).trim() };
      for (const line of log.stdout.split("\n").filter(Boolean)) {
        const [sha, when] = line.split(" ");
        const dir = gitVersion(["-C", checkout], sha, "skills/" + name + "/", name, git, temp);
        if (dir) cands.push({ dir, from: "commit " + sha.slice(0, 12) + " in " + checkout, when: Date.parse(when) });
      }
    }
    const seen = new Set([digest(theirs, false)]);
    const scored = cands.sort((a, b) => a.when - b.when).filter((c) => { const d = digest(c.dir, false); if (seen.has(d)) return false; seen.add(d); return true; }).map((c) => ({ ...c, changed_lines: distance(mine, c.dir) }));
    if (!scored.length) return { ok: false, ...found, error: "no earlier upstream version of " + name + " was found (" + (checkout ? "no journal backup and no older commit in " + checkout : "no journal backup; pass --checkout <your gskills checkout> to search its history") + "), so a three-way merge isn't possible" };
    best = [...scored].sort((a, b) => a.changed_lines - b.changed_lines || a.when - b.when)[0];
    return {
      ok: true,
      ...found,
      base: best.dir,
      base_temporary: temp.includes(best.dir),
      base_source: "heuristic",
      why: "heuristic match (not a recorded ancestry ref; confirm with user before auto-resolving): closest to your copy is " + best.from + ", " + best.changed_lines + " changed lines, chosen from " + scored.length + " candidate" + (scored.length > 1 ? "s" : "") + " (ties go to the older one).",
      candidates: scored.map((c) => ({ from: c.from, dir: c === best || !temp.includes(c.dir) ? c.dir : null, changed_lines: c.changed_lines })),
    };
  } finally {
    for (const d of temp) if (d !== best?.dir) rmSync(d, { recursive: true, force: true });
  }
}

function hasConflictMarkers(text) {
  return /^(<{7}|>{7})( |$)/m.test(text);
}

function stripFencedCodeBlocks(md) {
  const out = [];
  let fence = null;
  for (const line of md.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!fence) fence = { ch: m[1][0], len: m[1].length };
      else if (m[1][0] === fence.ch && m[1].length >= fence.len && /^\s*(?:`{3,}|~{3,})\s*$/.test(line)) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out.join("\n");
}

export function checkSkill(dir) {
  const problems = [];
  const md = join(dir, "SKILL.md");
  if (!existsSync(md)) return { ok: false, problems: ["no SKILL.md"] };
  const text = readFileSync(md, "utf8");
  if (hasConflictMarkers(text)) problems.push("SKILL.md still has conflict markers");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!fm) problems.push("SKILL.md has no frontmatter block");
  else {
    if (!/^name:\s*\S/m.test(fm[1])) problems.push("frontmatter has no name");
    if (!/^description:/m.test(fm[1])) problems.push("frontmatter has no description");
  }
  const prose = stripFencedCodeBlocks(text);
  for (const m of prose.matchAll(/\((scripts\/[^)\s]+|references\/[^)\s]+)\)|`((?:scripts|references)\/[^`\s]+)`/g)) {
    const rawRef = m[1] || m[2];
    const cleanRef = rawRef.split(/[?#]/)[0];
    if (!cleanRef || /[<>*]|\.\.\./.test(cleanRef)) continue;
    const target = join(dir, cleanRef);
    if (!assertInside(dir, target)) {
      problems.push("SKILL.md reference " + cleanRef + " escapes the skill folder");
    } else if (!existsSync(target)) {
      problems.push("SKILL.md names " + cleanRef + ", which is not in the folder");
    }
  }
  const all = files(dir);
  for (const rel of links(all)) problems.push(rel + " is a symlink; replace it with the file it points to");
  for (const [rel] of all) if (rel.endsWith(".new")) problems.push(rel + " is a conflict sidecar: fold what you want into " + rel.slice(0, -4) + " and delete it");
  for (const [rel] of all) if (rel.endsWith(".removed")) problems.push(rel + " marks a file one side removed and the other changed: keep or delete " + rel.slice(0, -8) + ", then delete the note");
  for (const [rel, sig] of all) if (rel !== "SKILL.md" && !sig.startsWith("link:") && isText(join(dir, rel)) && hasConflictMarkers(readFileSync(join(dir, rel), "utf8"))) problems.push(rel + " still has conflict markers");
  return { ok: problems.length === 0, problems };
}

const backup = (gskills, name) => {
  const root = join(gskills, "merge-backups");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(root, name + "-" + new Date().toISOString().replace(/[:.]/g, "-") + "-"));
  if (!assertInside(root, dir)) throw new Error("backup path escaped merge-backups");
  return dir;
};

export function applyMerge(name, merged, expected, { gskills = home(), run = spawnSync, git = gitRun, toward: explicitToward = null, authorModel = null, safetyAudit = defaultAuditLayer1 } = {}) {
  if (!validSkillName(name)) return { ok: false, error: "invalid skill name (expected lowercase slug like my-skill): " + String(name) };
  const skillsRoot = join(gskills, "skills");
  const live = join(skillsRoot, name);
  if (!assertInside(skillsRoot, live)) return { ok: false, error: "skill path escapes expected install root" };
  if (!existsSync(live)) return { ok: false, error: "no installed skill at " + live };
  if (lstatSync(live).isSymbolicLink()) return { ok: false, error: "installed skill at " + live + " is a symlink; refuse to swap symlinked skill roots" };
  const check = checkSkill(merged);
  if (!check.ok) return { ok: false, error: "the merged folder fails the check", problems: check.problems };

  let toward = explicitToward || null;
  let hasSidecar = false;
  if (!toward) {
    const note = sidecar(merged);
    if (!existsSync(note)) return { ok: false, error: "missing merge sidecar (" + note + "); run merge.mjs sidecar <merged> <new> or pass --toward <upstream_digest>" };
    try {
      const parsed = JSON.parse(readFileSync(note, "utf8"));
      if (typeof parsed?.theirs !== "string" || !/^[a-f0-9]{64}$/.test(parsed.theirs)) {
        return { ok: false, error: "malformed merge sidecar (" + note + "); regenerate with merge.mjs sidecar <merged> <new>" };
      }
      toward = parsed.theirs;
      hasSidecar = true;
    } catch {
      return { ok: false, error: "unreadable merge sidecar (" + note + "); regenerate with merge.mjs sidecar <merged> <new>" };
    }
  } else if (!/^[a-f0-9]{64}$/.test(toward)) {
    return { ok: false, error: "invalid --toward digest (expected 64-char hex sha256)" };
  }

  const installed = join(gskills, "app", "skills", name);
  const upstreamMatches = () => {
    if (!existsSync(installed)) return true;
    return digest(installed, false) === toward || gskillsTreeDigest(installed) === toward;
  };
  if (!upstreamMatches()) return { ok: false, error: "gskills installed a newer version of " + name + " after this folder was merged; merge again from it" };

  const pendingStatus = () => {
    if (!existsSync(join(gskills, "mine", ".git"))) return { state: "absent" };
    return checkGitRef(gskills, "refs/gskills/pending/" + name, git);
  };
  const pend = pendingStatus();
  if (pend.state === "error") return { ok: false, error: "failed to read mine repo pending state: " + pend.error };

  if (pend.state === "present") {
    if (digest(live) !== expected) return { ok: false, error: "your copy at " + live + " changed after the merge was computed; merge again from it" };
    const saved = git([...mineRepo(gskills), "rev-parse", "-q", "--verify", "refs/heads/main:skills/" + name]);
    if (saved.status !== 0) return { ok: false, error: "no saved version of " + name + " in " + join(gskills, "mine") + "; run gskills mine save, then merge again" };
    const cli = join(gskills, "app", "lib", "install", "cli.mjs");
    if (!existsSync(cli)) return { ok: false, error: "no gskills command in " + join(gskills, "app") + "; run install.mjs from your gskills checkout to repair it" };
    const dir = backup(gskills, name);
    cpSync(live, join(dir, name), { recursive: true, verbatimSymlinks: true });
    // Translate toward digest to gskills' treeDigest format when no sidecar is present so cli.mjs --toward matches hashTree/treeDigest.
    const cliToward = !hasSidecar ? (existsSync(installed) ? gskillsTreeDigest(installed) : toward) : null;
    const cliArgs = [
      cli, "mine", "merge", name, "--apply", merged,
      "--from", saved.stdout.trim(),
      ...(cliToward ? ["--toward", cliToward] : []),
      ...(authorModel ? ["--author-model", authorModel] : []),
      "--json",
    ];
    const r = run(process.execPath, cliArgs, { env: { ...process.env, GSKILLS_HOME: gskills }, encoding: "utf8" });
    const last = (s) => { try { return JSON.parse(String(s ?? "").trim().split("\n").pop()); } catch { return null; } };
    const out = last(r.stdout), err = last(r.stderr)?.error;
    if (r.status === 0 && out?.applied?.some((a) => a.skill === name)) return { ok: true, live, backup: join(dir, name), saved: out.applied.find((a) => a.skill === name).commit };
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: err ? err.code + ": " + err.message : "gskills mine merge " + name + " --apply did not apply it (exit " + r.status + "): " + String(r.stderr || r.stdout).trim().slice(0, 500), ...(err ? { fix: err.fix } : {}) };
  }

  const lock = join(gskills, "install.lock");
  try {
    writeFileSync(lock, process.pid + "\n", { flag: "wx", mode: 0o600 });
  } catch {
    let staleHint = "";
    try {
      const pid = Number(readFileSync(lock, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); } catch (e) {
          if (e.code === "ESRCH") staleHint = " (process " + pid + " is no longer running; remove the stale lock or run gskills mine merge to clear it)";
        }
      }
    } catch {}
    return { ok: false, error: "a gskills install is running (" + lock + " exists)" + (staleHint || "; wait for it to finish") };
  }
  try {
    const pendNow = pendingStatus();
    if (pendNow.state === "error") return { ok: false, error: "failed to read mine repo pending state: " + pendNow.error };
    if (pendNow.state === "present") return { ok: false, error: "a pending mine update for " + name + " appeared while acquiring the lock; rerun apply" };
    if (!upstreamMatches()) return { ok: false, error: "gskills installed a newer version of " + name + " after this folder was merged; merge again from it" };
    if (digest(live) !== expected) return { ok: false, error: "your copy at " + live + " changed after the merge was computed; merge again from it" };
    const dir = backup(gskills, name);
    const incoming = join(dir, "incoming");
    try {
      // Stage candidate privately under the lock with verbatimSymlinks before running checkSkill + safetyAudit so caller mutations cannot race the swap.
      cpSync(merged, incoming, { recursive: true, verbatimSymlinks: true });
      const stagedCheck = checkSkill(incoming);
      if (!stagedCheck.ok) {
        rmSync(dir, { recursive: true, force: true });
        return { ok: false, error: "the staged merged folder fails the check", problems: stagedCheck.problems };
      }
      if (typeof safetyAudit === "function") {
        const l1 = safetyAudit(live, incoming);
        const blocking = (l1?.findings ?? []).filter((f) => f.kind === "structural_violation" || f.kind === "risk_added" || f.severity === "high" || f.severity === "critical");
        if (blocking.length) {
          rmSync(dir, { recursive: true, force: true });
          return { ok: false, error: "legacy swap blocked by offline safety check", findings: blocking };
        }
      }
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    renameSync(live, join(dir, name));
    try {
      renameSync(incoming, live);
    } catch (e) {
      try {
        renameSync(join(dir, name), live);
      } catch (rbErr) {
        return { ok: false, error: "swap and rollback failed: " + (e?.message || String(e)) + " (rollback: " + (rbErr?.message || String(rbErr)) + ")", backup: join(dir, name), incoming };
      }
      throw e;
    }
    rmSync(join(gskills, "upgrade-diffs", name + ".patch"), { force: true });
    return { ok: true, live, backup: join(dir, name), legacy_swap: true };
  } finally {
    rmSync(lock, { force: true });
  }
}

export function digestSkill(dir) {
  if (!dir || !existsSync(join(dir, "SKILL.md"))) return { ok: false, error: "no skill folder with SKILL.md at " + dir };
  return { ok: true, yours_digest: digest(dir), tree_digest: gskillsTreeDigest(dir) };
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    return 0;
  }
  const [cmd, ...rest] = argv;
  let checkout = null;
  let toward = null;
  let authorModel = null;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--checkout") {
      if (cmd !== "find") { console.error("--checkout is only valid with find"); return 2; }
      const val = rest[++i];
      if (!val || val.startsWith("-")) { console.error("missing value for --checkout"); return 2; }
      checkout = val;
    } else if (a === "--toward") {
      if (cmd !== "apply") { console.error("--toward is only valid with apply"); return 2; }
      const val = rest[++i];
      if (!val || val.startsWith("-")) { console.error("missing value for --toward"); return 2; }
      toward = val;
    } else if (a === "--author-model") {
      if (cmd !== "apply") { console.error("--author-model is only valid with apply"); return 2; }
      const val = rest[++i];
      if (!val || val.startsWith("-")) { console.error("missing value for --author-model"); return 2; }
      authorModel = val;
    } else if (a === "--no-base" && cmd === "merge" && pos.length === 1) {
      pos.push(a);
    } else if (a.startsWith("-")) {
      console.error("unknown option: " + a + "\n" + USAGE);
      return 2;
    } else {
      pos.push(a);
    }
  }
  try {
    let out;
    if (cmd === "merge" && pos.length === 4) out = mergeSkill(pos[0], pos[1], pos[2], pos[3], { strictBase: true });
    else if (cmd === "check" && pos.length === 1) out = checkSkill(pos[0]);
    else if (cmd === "digest" && pos.length === 1) out = digestSkill(pos[0]);
    else if (cmd === "sidecar" && pos.length === 2) out = writeSidecar(pos[0], pos[1]);
    else if (cmd === "find" && pos.length === 1) out = findCopies(pos[0], { checkout });
    else if (cmd === "apply" && pos.length === 3) out = applyMerge(pos[0], pos[1], pos[2], { toward, authorModel });
    else { console.error(USAGE); return 2; }
    console.log(JSON.stringify(out, null, 2));
    return out.ok ? 0 : 1;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e?.message || String(e) }, null, 2));
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

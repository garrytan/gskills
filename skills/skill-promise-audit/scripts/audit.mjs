#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 86400000;
const CODE_EXT = /\.(mjs|cjs|js|ts|sh|bash|py)$/;
const DOC_EXT = /\.(md|txt|json|ya?ml|toml|jsonl|csv|sql)$/i;
const SKIP_HEADINGS = /^(changelog|history|deprecated|superseded)\b/i;
const WRITE_VERB = /\b(writes?|saves?|appends?|creates?|outputs?|stores?|records?|logs? to|lands? in)\b/i;
const REF_VERB = /\b(read(?!-only)|see|per|follow|consult|load)\b/i;
const SCHEDULE_WORD = /\b(?:runs?|scheduled)\b.*?\b(?:daily|hourly|weekly|nightly|every (?:day|hour|week|morning|night|\d+ ?(?:minutes?|hours?)))\b|\bon a schedule\b/i;
const PROSE_NON_SCHEDULE = /\b(?:someone|you|people|users?|checkout|copy)\s+runs?\s+every\s+day\b/i;
const RUNS = /(^|[\s;&|(])(node|bun|deno|bash|sh|python3?|source)\s|\bimport\b|\bfrom\s+["']/;
const SHELL_VAR_ASSIGN = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:["'])?([^\s"';#]+\.(?:mjs|cjs|js|ts|sh|bash|py))(?:["'])?(?:\s|#|$)/;
const RANK = { unimplemented: 3, "stale-doc": 2, kept: 1, unverifiable: 0 };

export function body(text) {
  const norm = String(text).replace(/\r\n/g, "\n");
  const m = /^---\n[\s\S]*?\n---\n/.exec(norm);
  const lines = (m ? norm.slice(m[0].length) : norm).split("\n");
  const offset = m ? m[0].split("\n").length - 1 : 0;
  const out = [];
  let skipLevel = 0, fence = false;
  lines.forEach((l, i) => {
    const marker = /^\s*```/.test(l);
    if (marker) fence = !fence;
    const h = !fence && /^(#+)\s+(.*)/.exec(l);
    if (h) {
      if (skipLevel && h[1].length <= skipLevel) skipLevel = 0;
      if (!skipLevel && SKIP_HEADINGS.test(h[2])) skipLevel = h[1].length;
    }
    if (!skipLevel && !marker) out.push({ n: i + 1 + offset, text: l, fence });
  });
  return out;
}

function pathsIn(line, { allowBareRef = false } = {}) {
  const found = [];
  for (const m of line.matchAll(/`([^`\s]+)`|(?<![\w\/.~$>-])((?:(?:<this-skill-dir>|<skill-dir>|\$\{?(?:SKILL_DIR|CLAUDE_SKILL_DIR)\}?)\/|~\/|\.{0,2}\/)?[\w.-]+\/[\w.\/<>{}$*-]*[\w>}*-])|(?<=\s)([\w.-]+\.(?:mjs|cjs|js|ts|sh|bash|py))(?=\s|$)/g)) {
    const p = (m[1] || m[2] || m[3]).replace(/[),.:;]+$/, "");
    if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("--") || /^\d/.test(p)) continue;
    const bareDoc = allowBareRef && !p.includes("/") && DOC_EXT.test(p);
    if (!p.includes("/") && !(CODE_EXT.test(p) && RUNS.test(line)) && !bareDoc) continue;
    if (!/\.[a-z0-9]+$/i.test(p) && !p.endsWith("/") && !/^(~|\.{1,2})?\//.test(p)) continue;
    found.push(p);
  }
  const uniq = [...new Set(found)];
  // Drop sub-path fragments already contained inside a longer captured path on the same line.
  return uniq.filter((p) => !uniq.some((q) => q !== p && q.endsWith(p) && (q.includes("<this-skill-dir>") || q.includes("<skill-dir>") || q.includes("$SKILL_DIR") || q.startsWith("../") || q.startsWith("./"))));
}

const SKILL_DIR_PREFIX = /^(?:<this-skill-dir>|<skill-dir>|\$\{?(?:SKILL_DIR|CLAUDE_SKILL_DIR)\}?)\//;
function normalizeSkillTarget(p) {
  return p.replace(SKILL_DIR_PREFIX, "");
}

export function extractClaims(text) {
  const claims = [];
  for (const { n, text: line, fence } of body(text)) {
    // Capture shell variable assignments pointing to scripts inside code fences (e.g. P=skills/.../audit.mjs or "<this-skill-dir>/scripts/audit.mjs").
    if (fence) {
      const assign = SHELL_VAR_ASSIGN.exec(line);
      if (assign) {
        const p = normalizeSkillTarget(assign[1]);
        claims.push({ type: "code", target: p, line: n, templated: /[<{$*]/.test(p) });
        continue;
      }
    }
    const isTableRow = /^\s*\|/.test(line);
    for (const l of line.split(/(?<=[.!?])\s+/)) {
      if (fence && !RUNS.test(l)) continue;
      const hasRef = !fence && REF_VERB.test(l);
      for (const rawP of pathsIn(l, { allowBareRef: hasRef })) {
        const p = normalizeSkillTarget(rawP);
        const templated = /[<{$*]/.test(p);
        if (CODE_EXT.test(p)) claims.push({ type: "code", target: p, line: n, templated });
        else if (fence) continue;
        else if (WRITE_VERB.test(l)) claims.push({ type: "write-path", target: p, line: n, templated });
        else if (hasRef && (/\.[a-z0-9]+$/i.test(p) || /^(~|\.{1,2})?\//.test(p))) claims.push({ type: "ref-path", target: p, line: n, templated });
      }
      if (!fence && !isTableRow && SCHEDULE_WORD.test(l) && !PROSE_NON_SCHEDULE.test(l)) {
        // Skip documentation lines that merely quote schedule phrases in double quotes as examples.
        const unquoted = l.replace(/"[^"]*"/g, "");
        if (SCHEDULE_WORD.test(unquoted)) claims.push({ type: "schedule", target: l.trim().slice(0, 80), line: n });
      }
    }
  }
  const seen = new Set();
  return claims.filter((c) => { const k = c.type + "|" + c.target; if (seen.has(k)) return false; seen.add(k); return true; });
}

function expand(p) { return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p; }

function isInside(base, target) {
  try {
    const rb = realpathSync(base);
    const rest = [];
    let cur = resolve(target);
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      rest.unshift(basename(cur));
      cur = parent;
    }
    const rt = rest.length ? join(realpathSync(cur), ...rest) : realpathSync(cur);
    return rt === rb || rt.startsWith(rb + sep);
  } catch {
    return false;
  }
}

export function listFiles(root, depth = 6) {
  const out = [];
  const go = (d, k) => {
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.isSymbolicLink()) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) { if (k > 0) go(p, k - 1); }
      else out.push(p);
    }
  };
  go(root, depth);
  return out;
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

function gitForRoot(root) {
  const cfg = spawnSync("git", [...GIT_FLAGS, "-C", root, "config", "--includes", "--null", "--show-scope", "--name-only", "--get-regexp", "^(filter|diff)\\."], { encoding: "utf8", env: gitEnv() });
  if (cfg.status !== 0) return null;
  const raw = String(cfg.stdout || "");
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
  const extra = [];
  for (const n of filters) extra.push(["filter." + n + ".clean", ""], ["filter." + n + ".smudge", ""], ["filter." + n + ".process", ""], ["filter." + n + ".required", "false"]);
  for (const n of diffs) extra.push(["diff." + n + ".textconv", ""], ["diff." + n + ".command", ""]);
  const env = gitEnv(extra);
  return (...args) => spawnSync("git", [...GIT_FLAGS, "-C", root, ...args], { encoding: "utf8", env });
}

function lastChange(path, root) {
  let gitMs = null;
  const git = gitForRoot(root);
  if (git) {
    const r = git("log", "-1", "--format=%ct", "--", path);
    const t = Number(String(r.stdout || "").trim());
    if (r.status === 0 && t > 0) gitMs = t * 1000;
  }
  const newest = (p, k) => {
    let st;
    try {
      const lst = lstatSync(p);
      if (lst.isSymbolicLink()) return null;
      st = statSync(p);
    } catch { return null; }
    if (!st.isDirectory() || k === 0) return st.mtimeMs;
    let best = st.mtimeMs;
    try {
      for (const e of readdirSync(p)) {
        const m = newest(join(p, e), k - 1);
        if (m != null && m > best) best = m;
      }
    } catch {}
    return best;
  };
  const fsMs = newest(path, 2);
  if (git && gitMs != null) {
    // For a clean tracked path, use Git commit time so a fresh checkout never looks newly written;
    // use filesystem mtime only when local modifications or untracked files exist under the path.
    const st = git("status", "--porcelain", "--ignore-submodules=dirty", "--", path);
    if (st.status === 0 && !String(st.stdout || "").trim()) return gitMs;
    if (fsMs != null) return Math.max(gitMs, fsMs);
    return gitMs;
  }
  return fsMs;
}

function locate(target, skillDir, root, { wantFile = false } = {}) {
  const isAbsOrHome = target.startsWith("/") || target.startsWith("~/");
  if (isAbsOrHome) {
    const p = resolve(expand(target));
    if (isInside(skillDir, p) || isInside(root, p)) {
      if (!existsSync(p)) return { path: null, outside: false };
      if (wantFile && !statSync(p).isFile()) return { path: null, outside: false };
      return { path: p, outside: false };
    }
    return { path: null, outside: true };
  }
  for (const base of [skillDir, root]) {
    const p = resolve(base, target);
    if (existsSync(p) && (isInside(base, p) || isInside(root, p))) {
      if (wantFile && !statSync(p).isFile()) continue;
      return { path: p, outside: false };
    }
  }
  return { path: null, outside: false };
}

function staticPrefixDir(templatedTarget) {
  const before = templatedTarget.split(/[<{$*]/)[0];
  if (!before || !before.includes("/")) return null;
  const dir = before.replace(/\/[^/]*$/, "");
  if (!dir || dir === "." || dir === "/" || dir === "~") return null;
  return dir;
}

export function checkClaim(c, { skillDir, root, files, scheduled, days, now }) {
  if (c.type === "schedule") return scheduled == null ? { verdict: "unverifiable", evidence: "no job list given" } : scheduled ? { verdict: "kept", evidence: "a scheduled job runs this skill" } : { verdict: "stale-doc", evidence: "says it runs on a schedule, but no job in the job list runs it" };
  if (c.templated) {
    const parent = staticPrefixDir(c.target);
    if (!parent) return { verdict: "unverifiable", evidence: "path begins with a placeholder and has no concrete parent folder inside the workspace" };
    const locParent = locate(parent, skillDir, root);
    if (locParent.outside) return { verdict: "unverifiable", evidence: "path is outside the workspace, not checked" };
    const hitParent = locParent.path;
    if (c.type === "code" || c.type === "ref-path") {
      if (!hitParent) return { verdict: c.type === "code" ? "unimplemented" : "stale-doc", evidence: "parent folder " + parent + " is missing" };
      return { verdict: "unverifiable", evidence: "parent folder " + parent + " exists (target filename is templated)" };
    }
    if (!hitParent) return scheduled ? { verdict: "unimplemented", evidence: "nothing at " + parent + " although a scheduled job runs this skill" } : { verdict: "unverifiable", evidence: "nothing at " + parent + " yet (it may appear on first run)" };
    const t = lastChange(hitParent, root);
    if (t != null && now - t <= days * DAY) return { verdict: "kept", evidence: "parent folder " + parent + " changed " + Math.round((now - t) / DAY) + " days ago" };
    return scheduled ? { verdict: "unimplemented", evidence: "a scheduled job runs this skill but nothing changed under " + parent + " in " + days + " days" } : { verdict: "unverifiable", evidence: "last change in " + parent + " was " + (t == null ? "unknown" : Math.round((now - t) / DAY) + " days ago") + "; may only change when there is something to do" };
  }
  const wantFile = c.type === "code" || (c.type === "ref-path" && !c.target.endsWith("/"));
  const loc = locate(c.target, skillDir, root, { wantFile });
  if (loc.outside) return { verdict: "unverifiable", evidence: "path is outside the workspace, not checked" };
  const hit = loc.path;
  if (c.type === "code") {
    if (hit) return { verdict: "kept", evidence: "exists" };
    const moved = files.filter((f) => basename(f) === basename(c.target));
    return moved.length ? { verdict: "stale-doc", evidence: "moved? found at " + moved.slice(0, 2).map((f) => f.slice(root.length + 1)).join(", ") } : { verdict: "unimplemented", evidence: "no such file" };
  }
  if (c.type === "ref-path") return hit ? { verdict: "kept", evidence: "exists" } : { verdict: "stale-doc", evidence: "referenced file is missing" };
  if (!hit) return scheduled ? { verdict: "unimplemented", evidence: "nothing at " + c.target + " although a scheduled job runs this skill" } : { verdict: "unverifiable", evidence: "nothing at " + c.target + " yet (it may appear on first run)" };
  const t = lastChange(hit, root);
  if (t != null && now - t <= days * DAY) return { verdict: "kept", evidence: "changed " + Math.round((now - t) / DAY) + " days ago" };
  return scheduled ? { verdict: "unimplemented", evidence: "a scheduled job runs this skill but nothing changed here in " + days + " days" } : { verdict: "unverifiable", evidence: "last change " + (t == null ? "unknown" : Math.round((now - t) / DAY) + " days ago") + "; may only change when there is something to do" };
}

export function activeJobText(jobsText) {
  const t = jobsText.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    let data;
    try { data = JSON.parse(t); } catch (err) { throw new Error("jobs file looks like JSON but failed to parse: " + err.message); }
    const jobs = Array.isArray(data) ? data : Array.isArray(data?.jobs) ? data.jobs : [data];
    return jobs
      .filter((j) => j && typeof j === "object" && j.enabled !== false)
      .map((j) => JSON.stringify(j))
      .join("\n");
  }
  return jobsText.split("\n").filter((l) => !/^\s*(#|\/\/)/.test(l)).join("\n");
}

export function scheduledSkills(jobsText, known = []) {
  const text = activeJobText(jobsText);
  const names = new Set();
  for (const m of text.matchAll(/skills\/([a-z0-9][a-z0-9._-]*)\//gi)) names.add(m[1]);
  for (const n of known) {
    const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("(^|[^\\w-])" + escaped + "([^\\w-]|$)", "i").test(text)) names.add(n);
  }
  return names;
}

export function skillNames(skillsDir) {
  return readdirSync(skillsDir).filter((n) => existsSync(join(skillsDir, n, "SKILL.md"))).sort();
}

export function audit({ skillsDir, root, only = [], jobsText = null, days = 14, now = Date.now() }) {
  const all = skillNames(skillsDir);
  const allSet = new Set(all);
  const sched = jobsText == null ? null : scheduledSkills(jobsText, all);
  const files = listFiles(root);
  const names = only.length ? [...new Set(only)] : all;
  return names.map((name) => {
    if (!allSet.has(name)) {
      const claim = { type: "code", target: "skills/" + name + "/SKILL.md", line: 0, templated: false, verdict: "unimplemented", evidence: "scheduled or requested skill folder is missing on disk" };
      return { skill: name, scheduled: sched == null ? null : sched.has(name), verdict: "unimplemented", counts: { unimplemented: 1, "stale-doc": 0, kept: 0, unverifiable: 0 }, claims: [claim] };
    }
    const skillDir = join(skillsDir, name);
    const scheduled = sched == null ? null : sched.has(name);
    const claims = extractClaims(readFileSync(join(skillDir, "SKILL.md"), "utf8")).map((c) => ({ ...c, ...checkClaim(c, { skillDir, root, files, scheduled, days, now }) }));
    const verdict = claims.reduce((w, c) => (RANK[c.verdict] > RANK[w] ? c.verdict : w), "unverifiable");
    return { skill: name, scheduled, verdict, counts: Object.fromEntries(Object.keys(RANK).map((k) => [k, claims.filter((c) => c.verdict === k).length])), claims };
  });
}

export function section(date, results) {
  const total = (v) => results.filter((r) => r.verdict === v).length;
  const queue = results.flatMap((r) => r.claims.filter((c) => c.verdict === "unimplemented" || c.verdict === "stale-doc").map((c) => "- " + r.skill + " SKILL.md:" + c.line + " " + c.verdict + " " + c.type + " `" + c.target + "`: " + c.evidence));
  return ["## " + date, "", "Skills: " + results.length + ". Unimplemented " + total("unimplemented") + ", stale doc " + total("stale-doc") + ", kept " + total("kept") + ", unverifiable " + total("unverifiable") + ".", "", "### To fix (code or doc)", "", ...(queue.length ? queue : ["None."]), "", "### All skills", "", "| Skill | Verdict | Unimplemented | Stale doc | Kept | Unverifiable |", "|---|---|---|---|---|---|", ...results.map((r) => "| " + [r.skill, r.verdict, r.counts.unimplemented, r.counts["stale-doc"], r.counts.kept, r.counts.unverifiable].join(" | ") + " |"), ""].join("\n");
}

export function updateLedger(existing, date, text) {
  const parts = (existing || "").split(/^(?=## \d{4}-\d{2}-\d{2}\b)/m);
  const head = parts[0].startsWith("## ") ? "# Skill promise audit\n\n" : parts.shift() || "# Skill promise audit\n\n";
  const kept = parts.filter((p) => !new RegExp("^## " + date.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:\\s|$)").test(p));
  return head + [text, ...kept].join("\n").replace(/\n{3,}/g, "\n\n");
}

function canon(p) {
  const abs = resolve(expand(p));
  try { return realpathSync(abs); } catch {
    try { return join(realpathSync(dirname(abs)), basename(abs)); } catch { return abs; }
  }
}

function main(argv) {
  const usage = "usage: audit.mjs [--root DIR] [--skills DIR] [--skill NAME...] [--jobs FILE] [--from-jobs] [--days N] [--date YYYY-MM-DD] [--ledger FILE] [--json FILE]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); return 0; }
  const opt = { only: [], days: 14, root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--skills") opt.skillsDir = next();
    else if (a === "--root") opt.root = next();
    else if (a === "--skill") opt.only.push(next());
    else if (a === "--jobs") opt.jobs = next();
    else if (a === "--from-jobs") opt.fromJobs = true;
    else if (a === "--days") opt.days = Number(next());
    else if (a === "--date") opt.date = next();
    else if (a === "--ledger") opt.ledger = next();
    else if (a === "--json") opt.json = next();
    else { console.error("unknown option " + a + "\n" + usage); return 2; }
  }
  if (!Number.isFinite(opt.days) || opt.days < 0) { console.error("--days must be a finite non-negative number"); return 2; }
  if (opt.date && !/^\d{4}-\d{2}-\d{2}$/.test(opt.date)) { console.error("--date must use YYYY-MM-DD format"); return 2; }
  opt.root = resolve(expand(opt.root));
  const skillsDir = resolve(opt.skillsDir ? expand(opt.skillsDir) : join(opt.root, "skills"));
  if (!existsSync(skillsDir)) { console.error("no skills folder at " + skillsDir + " (use --skills)"); return 2; }
  const known = skillNames(skillsDir);
  if (opt.only.length && !opt.fromJobs) {
    const missing = opt.only.filter((n) => !known.includes(n));
    if (missing.length) { console.error("unknown skill(s): " + missing.join(", ")); return 2; }
  }
  const jobsPath = opt.jobs ? resolve(expand(opt.jobs)) : null;
  const jobsText = jobsPath ? readFileSync(jobsPath, "utf8") : null;
  if (opt.fromJobs) {
    if (!jobsText) { console.error("--from-jobs needs --jobs <crontab or job-list file>"); return 2; }
    opt.only.push(...scheduledSkills(jobsText, known));
    if (!opt.only.length) { console.error("no active job in " + opt.jobs + " mentions a skill by name or skills/<name>/ path"); return 2; }
  }
  const ledgerPath = opt.ledger ? canon(opt.ledger) : null;
  const jsonPath = opt.json ? canon(opt.json) : null;
  if (ledgerPath && jsonPath && ledgerPath === jsonPath) { console.error("--ledger and --json must be different files"); return 2; }
  const canonSkills = canon(skillsDir);
  const protectedJobs = jobsPath ? canon(jobsPath) : null;
  for (const [flag, outPath] of [["--ledger", ledgerPath], ["--json", jsonPath]]) {
    if (!outPath) continue;
    if ((protectedJobs && outPath === protectedJobs) || outPath === canonSkills || outPath.startsWith(canonSkills + sep)) {
      console.error(flag + " cannot write inside the audited skills folder or overwrite --jobs: " + outPath);
      return 2;
    }
  }
  const results = audit({ skillsDir, root: opt.root, only: opt.only, jobsText, days: opt.days });
  const date = opt.date || new Date().toISOString().slice(0, 10);
  const text = section(date, results);
  if (ledgerPath) writeFileSync(ledgerPath, updateLedger(existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "", date, text), { mode: 0o600 });
  if (jsonPath) writeFileSync(jsonPath, JSON.stringify({ date, results }, null, 2) + "\n", { mode: 0o600 });
  console.log(text);
  return 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

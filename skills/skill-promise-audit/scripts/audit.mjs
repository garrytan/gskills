#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 86400000;
const CODE_EXT = /\.(mjs|cjs|js|ts|sh|bash|py)$/;
const SKIP_HEADINGS = /^(changelog|history|deprecated|superseded)\b/i;
const WRITE_VERB = /\b(writes?|saves?|appends?|creates?|outputs?|stores?|records?|logs? to|lands? in)\b/i;
const REF_VERB = /\b(read|see|per|follow|consult|load)\b/i;
const SCHEDULE_WORD = /\b(runs?|scheduled)\b.*?\b(daily|hourly|weekly|nightly|every (day|hour|week|morning|night|\d+ ?(minutes?|hours?)))\b|\bon a schedule\b/i;
const RUNS = /(^|[\s;&|(])(node|bun|deno|bash|sh|python3?|source)\s|\bimport\b|\bfrom\s+["']/;
const RANK = { unimplemented: 3, "stale-doc": 2, kept: 1, unverifiable: 0 };

export function body(text) {
  const m = /^---\n[\s\S]*?\n---\n/.exec(text);
  const lines = (m ? text.slice(m[0].length) : text).split("\n");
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

function pathsIn(line) {
  const found = [];
  for (const m of line.matchAll(/`([^`\s]+)`|(?<![\w\/.~$-])((?:~\/|\.{0,2}\/)?[\w.-]+\/[\w.\/<>{}$*-]*[\w>}*-])|(?<=\s)([\w.-]+\.(?:mjs|cjs|js|ts|sh|bash|py))(?=\s|$)/g)) {
    const p = (m[1] || m[2] || m[3]).replace(/[),.:;]+$/, "");
    if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("--") || /^\d/.test(p)) continue;
    if (!p.includes("/") && !(CODE_EXT.test(p) && RUNS.test(line))) continue;
    if (!/\.[a-z0-9]+$/i.test(p) && !p.endsWith("/") && !/^(~|\.{1,2})?\//.test(p)) continue;
    found.push(p);
  }
  return [...new Set(found)];
}

export function extractClaims(text) {
  const claims = [];
  for (const { n, text: line, fence } of body(text)) for (const l of line.split(/(?<=[.!?])\s+/)) {
    if (fence && !RUNS.test(l)) continue;
    for (const p of pathsIn(l)) {
      const templated = /[<{$*]/.test(p);
      if (CODE_EXT.test(p)) claims.push({ type: "code", target: p, line: n, templated });
      else if (fence) continue;
      else if (WRITE_VERB.test(l)) claims.push({ type: "write-path", target: p, line: n, templated });
      else if (REF_VERB.test(l) && (/\.[a-z0-9]+$/i.test(p) || /^(~|\.{1,2})?\//.test(p))) claims.push({ type: "ref-path", target: p, line: n, templated });
    }
    if (SCHEDULE_WORD.test(l)) claims.push({ type: "schedule", target: l.trim().slice(0, 80), line: n });
  }
  const seen = new Set();
  return claims.filter((c) => { const k = c.type + "|" + c.target; if (seen.has(k)) return false; seen.add(k); return true; });
}

function expand(p) { return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p; }

export function listFiles(root, depth = 6) {
  const out = [];
  const go = (d, k) => {
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) { if (k > 0) go(p, k - 1); }
      else out.push(p);
    }
  };
  go(root, depth);
  return out;
}

function lastChange(path, root) {
  const r = spawnSync("git", ["-C", root, "log", "-1", "--format=%ct", "--", path], { encoding: "utf8" });
  const t = Number(String(r.stdout || "").trim());
  if (r.status === 0 && t > 0) return t * 1000;
  const newest = (p, k) => { let st; try { st = statSync(p); } catch { return null; } if (!st.isDirectory() || k === 0) return st.mtimeMs; let best = st.mtimeMs; for (const e of readdirSync(p)) { const m = newest(join(p, e), k - 1); if (m != null && m > best) best = m; } return best; };
  return newest(path, 2);
}

function locate(target, skillDir, root) {
  for (const base of [skillDir, root]) { const p = resolve(base, expand(target)); if (existsSync(p)) return p; }
  return null;
}

export function checkClaim(c, { skillDir, root, files, scheduled, days, now }) {
  if (c.type === "schedule") return scheduled == null ? { verdict: "unverifiable", evidence: "no job list given" } : scheduled ? { verdict: "kept", evidence: "a scheduled job runs this skill" } : { verdict: "stale-doc", evidence: "says it runs on a schedule, but no job in the job list runs it" };
  if (c.templated && c.type !== "write-path") return { verdict: "unverifiable", evidence: "path has a placeholder" };
  const target = c.templated ? c.target.split(/[<{$*]/)[0].replace(/\/[^/]*$/, "") || "." : c.target;
  const hit = locate(target, skillDir, root);
  if (c.type === "code") {
    if (hit) return { verdict: "kept", evidence: "exists" };
    const moved = files.filter((f) => basename(f) === basename(target));
    return moved.length ? { verdict: "stale-doc", evidence: "moved? found at " + moved.slice(0, 2).map((f) => f.slice(root.length + 1)).join(", ") } : { verdict: "unimplemented", evidence: "no such file" };
  }
  if (c.type === "ref-path") return hit ? { verdict: "kept", evidence: "exists" } : { verdict: "stale-doc", evidence: "referenced file is missing" };
  if (!hit) return scheduled ? { verdict: "unimplemented", evidence: "nothing at " + target + " although a scheduled job runs this skill" } : { verdict: "unverifiable", evidence: "nothing at " + target + " yet (it may appear on first run)" };
  const t = lastChange(hit, root);
  if (t != null && now - t <= days * DAY) return { verdict: "kept", evidence: "changed " + Math.round((now - t) / DAY) + " days ago" };
  return scheduled ? { verdict: "unimplemented", evidence: "a scheduled job runs this skill but nothing changed here in " + days + " days" } : { verdict: "unverifiable", evidence: "last change " + (t == null ? "unknown" : Math.round((now - t) / DAY) + " days ago") + "; may only change when there is something to do" };
}

export function activeJobText(jobsText) {
  const t = jobsText.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      const data = JSON.parse(t);
      const jobs = Array.isArray(data) ? data : Array.isArray(data.jobs) ? data.jobs : [data];
      return jobs.filter((j) => j && j.enabled !== false).map((j) => JSON.stringify(j)).join("\n");
    } catch {}
  }
  return jobsText.split("\n").filter((l) => !/^\s*(#|\/\/)/.test(l)).join("\n");
}

export function scheduledSkills(jobsText, known = []) {
  const text = activeJobText(jobsText);
  const names = new Set();
  for (const m of text.matchAll(/skills\/([a-z0-9][a-z0-9._-]*)\//gi)) names.add(m[1]);
  for (const n of known) if (new RegExp("(^|[^\\w-])" + n.replace(/[.]/g, "\\.") + "([^\\w-]|$)", "i").test(text)) names.add(n);
  return names;
}

export function skillNames(skillsDir) {
  return readdirSync(skillsDir).filter((n) => existsSync(join(skillsDir, n, "SKILL.md"))).sort();
}

export function audit({ skillsDir, root, only = [], jobsText = null, days = 14, now = Date.now() }) {
  const all = skillNames(skillsDir);
  const sched = jobsText == null ? null : scheduledSkills(jobsText, all);
  const files = listFiles(root);
  const names = all.filter((n) => !only.length || only.includes(n));
  return names.map((name) => {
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
  const kept = parts.filter((p) => !p.startsWith("## " + date));
  return head + [text, ...kept].join("\n").replace(/\n{3,}/g, "\n\n");
}

function main(argv) {
  const opt = { only: [], days: 14, root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--skills") opt.skillsDir = argv[++i];
    else if (a === "--root") opt.root = argv[++i];
    else if (a === "--skill") opt.only.push(argv[++i]);
    else if (a === "--jobs") opt.jobs = argv[++i];
    else if (a === "--from-jobs") opt.fromJobs = true;
    else if (a === "--days") opt.days = Number(argv[++i]);
    else if (a === "--date") opt.date = argv[++i];
    else if (a === "--ledger") opt.ledger = argv[++i];
    else if (a === "--json") opt.json = argv[++i];
    else { console.error("unknown option " + a); return 2; }
  }
  opt.root = resolve(opt.root);
  const skillsDir = resolve(opt.skillsDir || join(opt.root, "skills"));
  if (!existsSync(skillsDir)) { console.error("no skills folder at " + skillsDir + " (use --skills)"); return 2; }
  const jobsText = opt.jobs ? readFileSync(opt.jobs, "utf8") : null;
  if (opt.fromJobs) {
    if (!jobsText) { console.error("--from-jobs needs --jobs <crontab or job-list file>"); return 2; }
    opt.only.push(...scheduledSkills(jobsText, skillNames(skillsDir)));
    if (!opt.only.length) { console.error("no active job in " + opt.jobs + " mentions a skill by name or skills/<name>/ path"); return 2; }
  }
  if (opt.ledger && opt.json && resolve(opt.ledger) === resolve(opt.json)) { console.error("--ledger and --json must be different files"); return 2; }
  const results = audit({ skillsDir, root: opt.root, only: opt.only, jobsText, days: opt.days });
  const date = opt.date || new Date().toISOString().slice(0, 10);
  const text = section(date, results);
  if (opt.ledger) writeFileSync(opt.ledger, updateLedger(existsSync(opt.ledger) ? readFileSync(opt.ledger, "utf8") : "", date, text));
  if (opt.json) writeFileSync(opt.json, JSON.stringify({ date, results }, null, 2) + "\n");
  console.log(text);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

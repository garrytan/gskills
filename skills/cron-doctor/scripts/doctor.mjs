#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOUR = 3600000;
export const UNFINISHED_HOURS = 6;
export const RECENT_RUNS = 20;

export function logDir() {
  return process.env.GSKILLS_RUN_LOG_DIR || join(homedir(), ".local", "state", "gskills", "run-logs");
}

export function readRuns(file) {
  if (!existsSync(file)) return null;
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  const starts = new Map(), runs = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    if (typeof r?.runId !== "string" || !Number.isFinite(Date.parse(r.t))) continue;
    if (r.event === "start") starts.set(r.runId, { runId: r.runId, start: Date.parse(r.t) });
    else if (r.event === "finish") { const s = starts.get(r.runId) || { runId: r.runId }; starts.delete(r.runId); runs.push({ ...s, end: Date.parse(r.t), ok: r.ok === true, summary: r.summary || "", errors: r.errors || 0 }); }
  }
  for (const s of starts.values()) runs.push({ ...s, unfinished: true });
  return runs.sort((a, b) => (a.start ?? a.end) - (b.start ?? b.end));
}

export function expand(path) {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function newestMtime(path, depth = 2) {
  path = expand(path);
  let st;
  try { st = statSync(path); } catch { return null; }
  if (!st.isDirectory()) return st.mtimeMs;
  let best = null;
  let ents = [];
  try { ents = readdirSync(path); } catch {}
  if (depth > 0) for (const e of ents) {
    if (e.startsWith(".")) continue;
    const m = newestMtime(join(path, e), depth - 1);
    if (m != null && (best == null || m > best)) best = m;
  }
  return best;
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function outputFinding(job, now) {
  if (!job.output || job.outputMaxAgeHours == null) return null;
  const m = newestMtime(job.output);
  if (m == null) return "output missing: " + job.output;
  if (now - m > job.outputMaxAgeHours * HOUR) return "stale output: newest file in " + job.output + " is " + Math.round((now - m) / HOUR) + "h old (limit " + job.outputMaxAgeHours + "h)";
  return null;
}

export function checkJob(job, runs, now) {
  const findings = [];
  if (job.enabled === false) return { job: job.name, status: "disabled", findings };
  const out = outputFinding(job, now);
  if (runs == null || !runs.length) {
    findings.push(job.script ? "no run log: give " + job.script + " a run log with cron-retrofit" : "no run log for this job name (a prompt-only job can't be checked from logs)");
    if (out) findings.push(out);
    return { job: job.name, status: job.script ? "missing-logging" : out ? "attention" : "unknown", findings };
  }
  const recent = runs.slice(-RECENT_RUNS);
  const done = recent.filter((r) => !r.unfinished);
  const stuck = recent.slice(recent.findLastIndex((r) => !r.unfinished) + 1).filter((r) => now - r.start > UNFINISHED_HOURS * HOUR);
  let streak = 0;
  for (let i = done.length - 1; i >= 0 && !done[i].ok; i--) streak++;
  if (streak) findings.push(streak + " failed run" + (streak > 1 ? "s" : "") + " in a row; last: " + (done[done.length - 1].summary || "no summary"));
  if (stuck.length) findings.push(stuck.length + " run" + (stuck.length > 1 ? "s" : "") + " started but never finished (crashed or killed before finish())");
  const starts = runs.map((r) => r.start ?? r.end).filter(Number.isFinite);
  if (!starts.length) return { job: job.name, status: "attention", findings: ["run log has no readable times"] };
  const last = starts[starts.length - 1];
  const gaps = starts.slice(1).map((t, i) => t - starts[i]).filter((g) => g > 0);
  const limit = job.maxSilentHours != null ? job.maxSilentHours * HOUR : gaps.length >= 2 ? 3 * median(gaps) : null;
  if (limit != null && now - last > limit) findings.push("silent: last run " + Math.round((now - last) / HOUR) + "h ago, expected within " + Math.round(limit / HOUR * 10) / 10 + "h");
  const okRuns = done.filter((r) => r.ok);
  if (okRuns.length >= 3 && okRuns.slice(-3).every((r) => !r.summary)) findings.push("ghost: the last 3 successful runs reported no summary; check the job still does something");
  if (out) findings.push(out);
  const broken = streak > 0 || stuck.length > 0;
  return { job: job.name, status: broken ? "broken" : findings.length ? "attention" : "healthy", lastRun: new Date(last).toISOString(), findings };
}

export function checkSource(src, now) {
  const m = newestMtime(src.path);
  if (m == null) return { source: src.name, status: "error", detail: "nothing at " + src.path };
  const age = (now - m) / HOUR;
  return { source: src.name, status: age > src.slaHours ? "stale" : "ok", ageHours: Math.round(age * 10) / 10, slaHours: src.slaHours };
}

export function doctor({ jobs = [], sources = [], dir = logDir(), now = Date.now(), name } = {}) {
  const pick = (n) => !name || n.includes(name);
  return {
    jobs: jobs.filter((j) => pick(j.name)).map((j) => checkJob(j, readRuns(join(dir, j.name, "runs.jsonl")), now)),
    sources: sources.filter((s) => pick(s.name)).map((s) => checkSource(s, now)),
  };
}

const MARK = { healthy: "OK", attention: "CHECK", broken: "BROKEN", "missing-logging": "NO LOG", unknown: "UNKNOWN", disabled: "OFF", ok: "OK", stale: "STALE", error: "ERROR" };

export function render(report, { brokenOnly = false } = {}) {
  const out = [];
  const jobs = report.jobs.filter((j) => !brokenOnly || j.status === "broken");
  const order = ["broken", "missing-logging", "attention", "unknown", "healthy", "disabled"];
  for (const st of order) {
    const g = jobs.filter((j) => j.status === st);
    if (!g.length) continue;
    out.push("## " + MARK[st] + " (" + g.length + ")");
    for (const j of g) out.push("- " + j.job + (j.findings.length ? ": " + j.findings.join("; ") : j.lastRun ? ": last run " + j.lastRun : ""));
    out.push("");
  }
  const srcs = report.sources.filter((s) => !brokenOnly || s.status !== "ok");
  if (srcs.length) {
    out.push("## Data freshness");
    for (const s of srcs) out.push("- " + MARK[s.status] + " " + s.source + ": " + (s.detail || s.ageHours + "h old, limit " + s.slaHours + "h"));
  }
  return out.join("\n").trim();
}

function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--jobs") opt.jobs = argv[++i];
    else if (a === "--sources") opt.sources = argv[++i];
    else if (a === "--logs") opt.dir = argv[++i];
    else if (a === "--name") opt.name = argv[++i];
    else if (a === "--json") opt.json = true;
    else if (a === "--broken") opt.brokenOnly = true;
  }
  if (!opt.jobs && !opt.sources) { console.error("usage: doctor.mjs --jobs jobs.json [--sources sources.json] [--logs dir] [--name part] [--broken] [--json]"); return 2; }
  const list = (file, key) => {
    const v = JSON.parse(readFileSync(file, "utf8"));
    const l = Array.isArray(v) ? v : v?.[key];
    if (!Array.isArray(l)) throw new Error(file + ' has no "' + key + '" list');
    return l;
  };
  let jobs, sources;
  try { jobs = opt.jobs ? list(opt.jobs, "jobs") : []; sources = opt.sources ? list(opt.sources, "sources") : []; } catch (err) { console.error(err.message); return 2; }
  const report = doctor({
    jobs,
    sources,
    dir: opt.dir || logDir(),
    name: opt.name,
  });
  console.log(opt.json ? JSON.stringify(report, null, 2) : render(report, opt) || "Nothing to report.");
  const bad = report.jobs.some((j) => j.status !== "healthy" && j.status !== "disabled" && j.status !== "unknown") || report.sources.some((s) => s.status !== "ok");
  return bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

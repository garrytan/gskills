#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOUR = 3600000;
const JOB_NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const UNFINISHED_HOURS = 6;
export const CRASH_GRACE_MS = 5 * 60 * 1000;
export const RECENT_RUNS = 20;

export function expand(path) {
  const s = String(path || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

export function logDir() {
  return expand(process.env.GSKILLS_RUN_LOG_DIR || join(homedir(), ".local", "state", "gskills", "run-logs"));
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
    else if (r.event === "finish") { const s = starts.get(r.runId) || { runId: r.runId }; starts.delete(r.runId); const sum = typeof r.summary === "string" ? r.summary : r.summary == null ? "" : String(r.summary); runs.push({ ...s, end: Date.parse(r.t), ok: r.ok === true, summary: sum, errors: r.errors || 0 }); }
  }
  for (const s of starts.values()) runs.push({ ...s, unfinished: true });
  return runs.sort((a, b) => (a.start ?? a.end) - (b.start ?? b.end));
}

export function newestMtime(path, depth = 2) {
  if (typeof path !== "string" || !path.trim()) return null;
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
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function outputFinding(job, now) {
  if (!job.output || job.outputMaxAgeHours == null) return null;
  if (typeof job.outputMaxAgeHours !== "number" || !Number.isFinite(job.outputMaxAgeHours) || job.outputMaxAgeHours < 0) {
    return "invalid outputMaxAgeHours: must be a finite non-negative number";
  }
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
    const expectsLog = Boolean(job.script || job.hasScript);
    findings.push(expectsLog ? "no run log: give " + (job.script || job.name) + " a run log with cron-retrofit" : "no run log for this job name (a prompt-only job can't be checked from logs)");
    if (out) findings.push(out);
    return { job: job.name, status: expectsLog ? "missing-logging" : out ? "attention" : "unknown", findings };
  }
  const lastDoneIdx = runs.findLastIndex((r) => !r.unfinished);
  const trailingUnfinished = runs.slice(lastDoneIdx + 1).filter((r) => r.unfinished);
  const stuckOld = trailingUnfinished.filter((r) => now - r.start > UNFINISHED_HOURS * HOUR);
  const repeatedCrash = trailingUnfinished.filter((r) => now - r.start >= CRASH_GRACE_MS).length >= 2;
  const recent = runs.slice(-RECENT_RUNS);
  const done = recent.filter((r) => !r.unfinished);
  let streak = 0;
  for (let i = done.length - 1; i >= 0 && !done[i].ok; i--) streak++;
  if (streak) findings.push(streak + " failed run" + (streak > 1 ? "s" : "") + " in a row; last: " + (done[done.length - 1].summary || "no summary"));
  if (stuckOld.length) findings.push(stuckOld.length + " run" + (stuckOld.length > 1 ? "s" : "") + " started but never finished (crashed or killed before finish())");
  else if (repeatedCrash) findings.push(trailingUnfinished.length + " consecutive runs started but never finished (repeated crash before finish())");
  const allDone = runs.filter((r) => !r.unfinished);
  const recentStarts = recent.map((r) => r.start ?? r.end).filter(Number.isFinite);
  if (!recentStarts.length) return { job: job.name, status: "attention", findings: ["run log has no readable times"] };
  const maxOf = (xs) => xs.reduce((a, b) => (b > a ? b : a), -Infinity);
  const doneTimes = allDone.map((r) => r.end ?? r.start).filter(Number.isFinite);
  const lastFinished = doneTimes.length ? maxOf(doneTimes) : null;
  const last = lastFinished ?? maxOf(recentStarts);
  const cadenceStarts = (allDone.length >= 2 ? allDone.slice(-RECENT_RUNS) : recent).map((r) => r.start ?? r.end).filter(Number.isFinite);
  const gaps = cadenceStarts.slice(1).map((t, i) => t - cadenceStarts[i]).filter((g) => g > 0);
  if (job.maxSilentHours != null && (typeof job.maxSilentHours !== "number" || !Number.isFinite(job.maxSilentHours) || job.maxSilentHours < 0)) {
    findings.push("invalid maxSilentHours: must be a finite non-negative number");
  } else {
    const limit = job.maxSilentHours != null ? job.maxSilentHours * HOUR : gaps.length >= 2 ? 3 * median(gaps) : null;
    if (limit != null && now - last > limit) findings.push("silent: last run " + Math.round((now - last) / HOUR) + "h ago, expected within " + Math.round(limit / HOUR * 10) / 10 + "h");
    else if (limit == null && now - last > 24 * HOUR) findings.push("too few runs (" + cadenceStarts.length + ") to judge silence and last run was " + Math.round((now - last) / HOUR) + "h ago; set maxSilentHours");
  }
  const lastThree = done.slice(-3);
  if (lastThree.length === 3 && lastThree.every((r) => r.ok && !r.summary.trim())) findings.push("ghost: last 3 runs succeeded with no summary (check it still finds work)");
  if (out) findings.unshift(out);
  const broken = streak > 0 || stuckOld.length > 0 || repeatedCrash;
  return { job: job.name, status: broken ? "broken" : findings.length ? "attention" : "healthy", lastRun: new Date(last).toISOString(), findings };
}

export function checkSource(src, now) {
  const label = typeof src?.name === "string" && src.name.trim() ? src.name : "(unnamed)";
  if (typeof src?.path !== "string" || !src.path.trim()) return { source: label, status: "error", detail: "invalid source config: missing path" };
  if (typeof src?.slaHours !== "number" || !Number.isFinite(src.slaHours) || src.slaHours < 0) return { source: label, status: "error", detail: "invalid source config: slaHours must be a finite non-negative number" };
  const m = newestMtime(src.path);
  if (m == null) return { source: label, status: "error", detail: "nothing at " + src.path };
  const age = (now - m) / HOUR;
  return { source: label, status: age > src.slaHours ? "stale" : "ok", ageHours: Math.round(age * 10) / 10, slaHours: src.slaHours };
}

export function doctor({ jobs = [], sources = [], dir = logDir(), now = Date.now(), name } = {}) {
  const resolvedDir = expand(dir);
  const pick = (n) => !name || String(n || "").includes(name);
  return {
    jobs: jobs.filter((j) => pick(j?.name)).map((j) => {
      if (typeof j?.name !== "string" || !JOB_NAME.test(j.name)) {
        return { job: String(j?.name ?? ""), status: "broken", findings: ["invalid job name: must match /^[a-z0-9][a-z0-9._-]{0,79}$/ (put display labels in schedulerName)"] };
      }
      return checkJob(j, readRuns(join(resolvedDir, j.name, "runs.jsonl")), now);
    }),
    sources: sources.filter((s) => pick(s?.name)).map((s) => checkSource(s, now)),
  };
}

const MARK = { healthy: "OK", attention: "CHECK", broken: "BROKEN", "missing-logging": "NO LOG", unknown: "UNKNOWN", disabled: "OFF", ok: "OK", stale: "STALE", error: "ERROR" };

export function render(report, { brokenOnly = false } = {}) {
  const out = [];
  const jobs = report.jobs.filter((j) => !brokenOnly || (j.status !== "healthy" && j.status !== "disabled" && j.status !== "unknown"));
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

function validateEntries(jobs, sources) {
  jobs.forEach((j, i) => {
    if (!j || typeof j !== "object" || typeof j.name !== "string" || !JOB_NAME.test(j.name)) {
      throw new Error("jobs[" + i + "].name must match /^[a-z0-9][a-z0-9._-]{0,79}$/ (use lower-case run-log key; put display labels in schedulerName)");
    }
  });
  sources.forEach((s, i) => {
    if (!s || typeof s !== "object" || typeof s.name !== "string" || !s.name.trim()) throw new Error("sources[" + i + "] must have a non-empty string name");
    if (typeof s.path !== "string" || !s.path.trim()) throw new Error("sources[" + i + "] (" + s.name + ") must have a non-empty string path");
    if (typeof s.slaHours !== "number" || !Number.isFinite(s.slaHours) || s.slaHours < 0) throw new Error("sources[" + i + "] (" + s.name + ") must have a finite non-negative numeric slaHours");
  });
}

async function main(argv) {
  const opt = {};
  const usage = "usage: doctor.mjs [--repo OWNER/NAME]... [--openclaw-dir dir] [--logs dir] [--name part] [--broken] [--all] [--no-names] [--json]\n"
    + "         finds the scheduled jobs by itself; --repo adds the scheduled workflows of a GitHub repository\n"
    + "       doctor.mjs --jobs jobs.json [--sources sources.json] [--logs dir] [--name part] [--broken] [--json]\n"
    + "         checks the jobs and files in your own lists";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); return 0; }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--jobs") opt.jobs = next();
    else if (a === "--sources") opt.sources = next();
    else if (a === "--logs") opt.dir = next();
    else if (a === "--name") opt.name = next();
    else if (a === "--json") opt.json = true;
    else if (a === "--broken") opt.brokenOnly = true;
    else if (a === "--repo") { const repo = next(); if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("--repo needs OWNER/NAME"); (opt.repos ||= []).push(repo); }
    else if (a === "--openclaw-dir") opt.openclawDir = next();
    else if (a === "--all") opt.all = true;
    else if (a === "--no-names") opt.names = false;
    else throw new Error("unknown option " + a);
  }
  if (!opt.jobs && !opt.sources) {
    const { run } = await import("./audit.mjs");
    console.log(await run({
      ...opt, broken: opt.brokenOnly, readRuns, repos: [...new Set(opt.repos)],
      logs: opt.dir ? expand(opt.dir) : logDir(),
      openclawDir: expand(opt.openclawDir || process.env.OPENCLAW_STATE_DIR || "~/.openclaw"),
    }));
    return 0;
  }
  const own = [["--repo", opt.repos], ["--openclaw-dir", opt.openclawDir], ["--all", opt.all], ["--no-names", opt.names === false]].find(([, used]) => used);
  if (own) throw new Error(own[0] + " works only without --jobs and --sources, when the jobs are found automatically");
  const list = (file, key) => {
    const p = expand(file);
    const v = JSON.parse(readFileSync(p, "utf8"));
    const l = Array.isArray(v) ? v : v?.[key];
    if (!Array.isArray(l)) throw new Error(p + ' has no "' + key + '" list');
    return l;
  };
  const jobs = opt.jobs ? list(opt.jobs, "jobs") : [];
  const sources = opt.sources ? list(opt.sources, "sources") : [];
  validateEntries(jobs, sources);
  const report = doctor({
    jobs,
    sources,
    dir: opt.dir ? expand(opt.dir) : logDir(),
    name: opt.name,
  });
  if (opt.name && report.jobs.length === 0 && report.sources.length === 0) {
    console.error("no jobs or sources matched --name " + JSON.stringify(opt.name));
    return 2;
  }
  console.log(opt.json ? JSON.stringify(report, null, 2) : render(report, opt) || "Nothing to report.");
  const bad = report.jobs.some((j) => j.status !== "healthy" && j.status !== "disabled" && j.status !== "unknown") || report.sources.some((s) => s.status !== "ok");
  return bad ? 1 : 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

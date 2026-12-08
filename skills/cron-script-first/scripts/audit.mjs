#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function expand(p) {
  const s = String(p || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

export const IDLE_TOKENS = 1000;
export const CANDIDATE_RUNS_PER_DAY = 6;
export const CANDIDATE_IDLE_SHARE = 0.8;
export const MIN_SAMPLE_RUNS = 20;

function field(spec, min, max, names = {}) {
  const set = new Set();
  for (const part of spec.toLowerCase().split(",")) {
    if (!part) throw new Error("empty field item in " + spec);
    const slashParts = part.split("/");
    if (slashParts.length > 2) throw new Error("bad step in " + spec);
    const [range, stepText] = slashParts;
    if (!range) throw new Error("empty range in " + spec);
    if (stepText !== undefined && !/^\d+$/.test(stepText)) throw new Error("bad step in " + spec);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error("bad step in " + spec);
    let lo, hi;
    const val = (t) => {
      if (!t || (!/^[a-z]+$/.test(t) && !/^\d+$/.test(t))) throw new Error("bad value " + JSON.stringify(t) + " in " + spec);
      const v = Object.prototype.hasOwnProperty.call(names, t) ? names[t] : (/^\d+$/.test(t) ? Number(t) : NaN);
      if (!Number.isInteger(v)) throw new Error("bad value " + t + " in " + spec);
      return v;
    };
    if (range === "*") { lo = min; hi = max; }
    else if (range.includes("-")) {
      const dashParts = range.split("-");
      if (dashParts.length !== 2) throw new Error("bad range in " + spec);
      lo = val(dashParts[0]);
      hi = val(dashParts[1]);
    } else { lo = val(range); hi = stepText === undefined ? lo : max; }
    if (lo < min || hi > max || lo > hi) throw new Error("value out of range in " + spec);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MACROS = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

export function parseCron(expr) {
  const trimmed = String(expr ?? "").trim();
  const parts = (MACROS[trimmed.toLowerCase()] ?? trimmed).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("expected 5 fields: " + expr);
  const dow = new Set([...field(parts[4], 0, 7, DOW)].map((d) => d % 7));
  return { min: field(parts[0], 0, 59), hour: field(parts[1], 0, 23), dom: field(parts[2], 1, 31), mon: field(parts[3], 1, 12, MON), dow, domAny: parts[2] === "*", dowAny: parts[4] === "*" };
}

export function firesPerDay(expr, { days = 365, start = Date.UTC(2026, 0, 1) } = {}) {
  const c = parseCron(expr);
  let n = 0;
  for (let t = start; t < start + days * 86400000; t += 60000) {
    const d = new Date(t);
    if (!c.min.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours()) || !c.mon.has(d.getUTCMonth() + 1)) continue;
    const domOk = c.dom.has(d.getUTCDate()), dowOk = c.dow.has(d.getUTCDay());
    if (c.domAny || c.dowAny ? domOk && dowOk : domOk || dowOk) n++;
  }
  return n / days;
}

export function isIdle(run, idleTokens = IDLE_TOKENS) {
  if (run.status !== "ok") return false;
  if (typeof run.outputTokens !== "number" || typeof run.delivered !== "boolean") return null;
  return !run.delivered && run.outputTokens <= idleTokens;
}

export function waste(jobs, runs, { idleTokens = IDLE_TOKENS } = {}) {
  return jobs.map((j) => {
    const disabled = j.enabled === false;
    const matchNames = new Set([j.name, j.schedulerName].filter(Boolean));
    const mine = runs.filter((r) => matchNames.has(r.job));
    const known = mine.map((r) => isIdle(r, idleTokens)).filter((x) => x !== null);
    const idleShare = known.length ? known.filter(Boolean).length / known.length : null;
    let perDay = null, error;
    if (disabled) perDay = 0;
    else if (typeof j.runsPerDay === "number") perDay = j.runsPerDay;
    else if (j.schedule) { try { perDay = firesPerDay(j.schedule); } catch (err) { error = err.message; } }
    const idlePerDay = !disabled && perDay != null && idleShare != null ? perDay * idleShare : disabled ? 0 : null;
    const candidate = !disabled && j.model !== false && perDay != null && idleShare != null && perDay >= CANDIDATE_RUNS_PER_DAY && idleShare >= CANDIDATE_IDLE_SHARE;
    const lowSample = !disabled && known.length > 0 && known.length < MIN_SAMPLE_RUNS;
    return { job: j.name, enabled: !disabled, runsPerDay: perDay, runsRead: mine.length, runsClassified: known.length, idleShare, idleRunsPerDay: idlePerDay, candidate, lowSample, ...(error ? { error } : {}) };
  }).sort((a, b) => (b.idleRunsPerDay ?? -1) - (a.idleRunsPerDay ?? -1));
}

export function prompts(jobs) {
  return jobs.filter((j) => typeof j.prompt === "string").map((j) => {
    const chars = j.prompt.length;
    return { job: j.name, chars, flag: chars > 3000 ? "priority" : chars > 2000 ? "candidate" : "" };
  }).sort((a, b) => b.chars - a.chars);
}

function pct(x) { return x == null ? "?" : Math.round(x * 100) + "%"; }
function num(x) { return x == null ? "?" : (Math.round(x * 10) / 10).toString(); }

function loadJobs(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const list = Array.isArray(raw) ? raw : raw?.jobs;
  if (!Array.isArray(list)) throw new Error(file + ': expected a JSON array or {"jobs": [...]}');
  return list;
}

function loadRuns(file) {
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() && !l.trimStart().startsWith("//"));
  const out = [];
  let retrofitLike = 0;
  for (let i = 0; i < lines.length; i++) {
    let row;
    try { row = JSON.parse(lines[i]); } catch (err) { throw new Error(file + ":" + (i + 1) + ": invalid JSON (" + err.message + ")"); }
    if (row && typeof row === "object" && typeof row.runId === "string" && (row.event === "start" || row.event === "finish") && !("job" in row)) retrofitLike++;
    out.push(row);
  }
  if (out.length > 0 && retrofitLike === out.length) {
    throw new Error(file + ' looks like a cron-retrofit run log (start/finish events without "job"/"status"); pass a scheduler runs export (e.g. scheduler-runs.jsonl) with {job, status, delivered, outputTokens}');
  }
  return out;
}

function main(argv) {
  const usage = "usage: audit.mjs waste --jobs jobs.json --runs scheduler-runs.jsonl [--idle-tokens 1000] [--json]\n       audit.mjs prompts --jobs jobs.json [--json]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); return 0; }
  const [cmd, ...rest] = argv;
  const opt = { idleTokens: IDLE_TOKENS };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => { if (i + 1 >= rest.length || rest[i + 1].startsWith("--")) throw new Error(a + " needs a value"); return rest[++i]; };
    if (a === "--jobs") opt.jobs = expand(next());
    else if (a === "--runs") opt.runs = expand(next());
    else if (a === "--idle-tokens") opt.idleTokens = Number(next());
    else if (a === "--json") opt.json = true;
    else throw new Error("unknown option " + a);
  }
  if (!["waste", "prompts"].includes(cmd) || !opt.jobs || (cmd === "waste" && !opt.runs)) {
    console.error(usage);
    return 2;
  }
  if (!Number.isFinite(opt.idleTokens) || opt.idleTokens < 0) {
    console.error("--idle-tokens must be a finite non-negative number");
    return 2;
  }
  const jobs = loadJobs(opt.jobs);
  if (cmd === "prompts") {
    const rows = prompts(jobs);
    if (opt.json) console.log(JSON.stringify(rows, null, 2));
    else for (const r of rows) console.log([r.job, r.chars, r.flag].join("\t"));
    return 0;
  }
  const runs = loadRuns(opt.runs);
  const rows = waste(jobs, runs, opt);
  if (opt.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
  console.log("| Job | Runs/day | Runs read | Idle | Idle runs/day | Gate it? |");
  console.log("|---|---|---|---|---|---|");
  for (const r of rows) {
    const verdict = !r.enabled ? "disabled" : r.error ? "schedule error: " + r.error : r.candidate ? "yes" : "";
    console.log("| " + [r.job, num(r.runsPerDay), r.runsRead + (r.runsClassified < r.runsRead ? " (" + (r.runsRead - r.runsClassified) + " without token counts)" : ""), pct(r.idleShare), num(r.idleRunsPerDay), verdict].join(" | ") + " |");
  }
  const low = rows.filter((r) => r.candidate && r.lowSample);
  if (low.length) {
    const note = "note: low sample (<" + MIN_SAMPLE_RUNS + " classified runs) for: " + low.map((r) => r.job + " (" + r.runsClassified + ")").join(", ");
    console.log("\n" + note);
    console.error(note);
  }
  return 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

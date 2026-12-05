#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const IDLE_TOKENS = 1000;
export const CANDIDATE_RUNS_PER_DAY = 6;
export const CANDIDATE_IDLE_SHARE = 0.8;

function field(spec, min, max, names = {}) {
  const set = new Set();
  for (const part of spec.toLowerCase().split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error("bad step in " + spec);
    let lo, hi;
    const val = (t) => { const v = names[t] ?? Number(t); if (!Number.isInteger(v)) throw new Error("bad value " + t + " in " + spec); return v; };
    if (range === "*") { lo = min; hi = max; }
    else if (range.includes("-")) { const [a, b] = range.split("-"); lo = val(a); hi = val(b); }
    else { lo = val(range); hi = stepText === undefined ? lo : max; }
    if (lo < min || hi > max || lo > hi) throw new Error("value out of range in " + spec);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MACROS = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *" };

export function parseCron(expr) {
  const parts = (MACROS[expr.trim()] ?? expr).trim().split(/\s+/);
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
    const mine = runs.filter((r) => r.job === j.name);
    const known = mine.map((r) => isIdle(r, idleTokens)).filter((x) => x !== null);
    const idleShare = known.length ? known.filter(Boolean).length / known.length : null;
    let perDay = null, error;
    if (typeof j.runsPerDay === "number") perDay = j.runsPerDay;
    else if (j.schedule) { try { perDay = firesPerDay(j.schedule); } catch (err) { error = err.message; } }
    const idlePerDay = perDay != null && idleShare != null ? perDay * idleShare : null;
    const candidate = j.model !== false && perDay != null && idleShare != null && perDay >= CANDIDATE_RUNS_PER_DAY && idleShare >= CANDIDATE_IDLE_SHARE;
    return { job: j.name, runsPerDay: perDay, runsRead: mine.length, runsClassified: known.length, idleShare, idleRunsPerDay: idlePerDay, candidate, ...(error ? { error } : {}) };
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

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = { idleTokens: IDLE_TOKENS };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--jobs") opt.jobs = rest[++i];
    else if (rest[i] === "--runs") opt.runs = rest[++i];
    else if (rest[i] === "--idle-tokens") opt.idleTokens = Number(rest[++i]);
    else if (rest[i] === "--json") opt.json = true;
  }
  if (!["waste", "prompts"].includes(cmd) || !opt.jobs || (cmd === "waste" && !opt.runs)) {
    console.error("usage: audit.mjs waste --jobs jobs.json --runs runs.jsonl [--idle-tokens 1000] [--json]\n       audit.mjs prompts --jobs jobs.json [--json]");
    return 2;
  }
  const jobs = JSON.parse(readFileSync(opt.jobs, "utf8")).jobs ?? [];
  if (cmd === "prompts") {
    const rows = prompts(jobs);
    if (opt.json) console.log(JSON.stringify(rows, null, 2));
    else for (const r of rows) console.log([r.job, r.chars, r.flag].join("\t"));
    return 0;
  }
  const runs = readFileSync(opt.runs, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("//")).map((l) => JSON.parse(l));
  const rows = waste(jobs, runs, opt);
  if (opt.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
  console.log("| Job | Runs/day | Runs read | Idle | Idle runs/day | Gate it? |");
  console.log("|---|---|---|---|---|---|");
  for (const r of rows) console.log("| " + [r.job, num(r.runsPerDay), r.runsRead + (r.runsClassified < r.runsRead ? " (" + (r.runsRead - r.runsClassified) + " without token counts)" : ""), pct(r.idleShare), num(r.idleRunsPerDay), r.error ? "schedule error: " + r.error : r.candidate ? "yes" : ""].join(" | ") + " |");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

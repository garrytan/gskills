#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INPUT_MAX = 500;
const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/i;

export function logDir() {
  return process.env.GSKILLS_FALLBACK_LOG_DIR || join(homedir(), ".local", "state", "gskills", "fallbacks");
}

function folder(dir, skill) {
  if (!NAME.test(skill)) throw new Error("skill name: letters, digits, dots, dashes, underscores");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, skill), { recursive: true, mode: 0o700 });
  return join(dir, skill);
}

function append(dir, skill, file, rec) {
  appendFileSync(join(folder(dir, skill), file), JSON.stringify(rec) + "\n", { mode: 0o600 });
}

function clip(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? null);
  return s.length > INPUT_MAX ? s.slice(0, INPUT_MAX - 1) + "…" : s;
}

export function logCodeHit({ skill, fn, every = 1, sample = 1 }, { dir = logDir(), now = new Date(), random = Math.random } = {}) {
  if (sample > 1 && random() * sample >= 1) return;
  const w = every * sample;
  append(dir, skill, "calls.jsonl", { t: now.toISOString(), fn, by: "code", ...(w > 1 ? { w } : {}) });
}

export function logFallback({ skill, fn, input, codeResult, modelResult, reason }, { dir = logDir(), now = new Date(), redact = (x) => x } = {}) {
  const safe = (v) => (v == null ? null : clip(redact(typeof v === "string" ? v : JSON.stringify(v))));
  append(dir, skill, "calls.jsonl", { t: now.toISOString(), fn, by: "model", input: safe(input), codeResult: safe(codeResult), modelResult: safe(modelResult), reason: safe(reason) ?? "" });
}

function readLines(f) {
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

export function readCalls(dir, skill) {
  return readLines(join(dir, skill, "calls.jsonl"));
}

export function handledThrough(dir, skill) {
  const marks = {};
  for (const m of readLines(join(dir, skill, "handled.jsonl"))) if (!marks[m.fn] || m.through > marks[m.fn]) marks[m.fn] = m.through;
  return marks;
}

export function isoWeek(t) {
  const src = new Date(t);
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const week = Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  return d.getUTCFullYear() + "-W" + String(week).padStart(2, "0");
}

export function stats(calls) {
  const rows = new Map();
  for (const c of calls) {
    const k = c.fn + "|" + isoWeek(c.t);
    const r = rows.get(k) || { fn: c.fn, week: isoWeek(c.t), calls: 0, code: 0, model: 0, sampled: false };
    const w = c.by === "code" ? Number(c.w) || 1 : 1;
    if (w > 1) r.sampled = true;
    r.calls += w;
    r[c.by === "code" ? "code" : "model"] += w;
    rows.set(k, r);
  }
  return [...rows.values()].map((r) => ({ ...r, codeShare: Math.round((r.code / r.calls) * 1000) / 10 })).sort((a, b) => a.fn.localeCompare(b.fn) || a.week.localeCompare(b.week));
}

export function cases(calls, fn, through = "") {
  const seen = new Set();
  return calls.filter((c) => c.by === "model" && c.fn === fn && c.t > through && !seen.has(c.input) && seen.add(c.input)).map((c) => ({ input: c.input, modelResult: c.modelResult, reason: c.reason, at: c.t }));
}

export function markHandled(dir, skill, fn, through, { now = new Date() } = {}) {
  if (!Number.isFinite(Date.parse(through))) throw new Error("--through must be an ISO time");
  append(dir, skill, "handled.jsonl", { fn, through: new Date(through).toISOString(), at: now.toISOString() });
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--skill") opt.skill = rest[++i];
    else if (rest[i] === "--fn") opt.fn = rest[++i];
    else if (rest[i] === "--through") opt.through = rest[++i];
    else if (rest[i] === "--json") opt.json = true;
    else if (rest[i] === "--all") opt.all = true;
  }
  const dir = logDir();
  if (!opt.skill || !["stats", "cases", "handled"].includes(cmd) || (cmd !== "stats" && !opt.fn) || (cmd === "handled" && !opt.through)) {
    console.error("usage: fallback-log.mjs stats --skill S [--json]\n       fallback-log.mjs cases --skill S --fn F [--all]\n       fallback-log.mjs handled --skill S --fn F --through <ISO time>");
    return 2;
  }
  if (!NAME.test(opt.skill)) { console.error("bad skill name"); return 2; }
  const calls = readCalls(dir, opt.skill);
  if (cmd === "stats") {
    const rows = stats(calls);
    if (opt.json) console.log(JSON.stringify(rows, null, 2));
    else {
      console.log("| Function | Week | Calls | Handled by code | Model fallbacks |");
      console.log("|---|---|---|---|---|");
      for (const r of rows) console.log("| " + [r.fn, r.week, r.calls + (r.sampled ? " (code hits sampled)" : ""), r.codeShare + "%", r.model].join(" | ") + " |");
    }
    return 0;
  }
  if (cmd === "cases") {
    const through = opt.all ? "" : handledThrough(dir, opt.skill)[opt.fn] || "";
    const shown = cases(calls, opt.fn, through);
    const hidden = cases(calls, opt.fn).length - shown.length;
    if (hidden > 0) console.error(hidden + " older cases were marked handled and are not listed; --all lists them too");
    console.log(JSON.stringify(shown, null, 2));
    return 0;
  }
  try { markHandled(dir, opt.skill, opt.fn, opt.through); } catch (err) { console.error(err.message); return 2; }
  console.log("cases for " + opt.fn + " up to " + opt.through + " are marked handled; cases will no longer list them");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

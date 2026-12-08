#!/usr/bin/env node
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const INPUT_MAX = 500;
const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
let ioWarned = false;
let redactWarned = false;

export function expand(p) {
  const s = String(p || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

export function logDir() {
  return expand(process.env.GSKILLS_FALLBACK_LOG_DIR || join(homedir(), ".local", "state", "gskills", "fallbacks"));
}

const REDACT_WINDOW = 4096;

export function defaultRedact(s) {
  // Cap work window before regexes to avoid quadratic backtracking on huge payloads while preserving full context for INPUT_MAX clipping.
  const text = String(s);
  const bounded = text.length > REDACT_WINDOW ? text.slice(0, REDACT_WINDOW) : text;
  // Scrub URL userinfo BEFORE email addresses so passwords containing special chars/emails never lose @host first.
  return bounded
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@([^\s/?#@]+)/gi, "$1[redacted-auth]@$2")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted-email]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [redacted-token]")
    .replace(/\b(?:(?:sk|pk)[-_]|(?:ghp|gho|xoxb|xoxp|AKIA)[-_]?)[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]");
}

function validateSkill(skill) {
  if (typeof skill !== "string" || !NAME.test(skill)) throw new Error("skill name: letters, digits, dots, dashes, underscores");
}

function folder(dir, skill) {
  validateSkill(skill);
  const resolvedDir = expand(dir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(resolvedDir, skill), { recursive: true, mode: 0o700 });
  return join(resolvedDir, skill);
}

function reclaimIfStale(lock, maxAgeMs = 30000) {
  const reclaim = lock + ".reclaim";
  let rfd = null;
  try {
    rfd = openSync(reclaim, "wx", 0o600);
  } catch (e) {
    if (e.code === "EEXIST") {
      try { if (Date.now() - statSync(reclaim).mtimeMs > maxAgeMs) rmSync(reclaim, { force: true }); } catch {}
    }
    return;
  }
  try {
    if (Date.now() - statSync(lock).mtimeMs > maxAgeMs) rmSync(lock, { force: true });
  } catch {} finally {
    closeSync(rfd);
    rmSync(reclaim, { force: true });
  }
}

function withSkillLock(skillDir, fn, { attempts = 40 } = {}) {
  const lock = join(skillDir, ".calls.lock");
  let fd = null;
  for (let i = 0; i < attempts; i++) {
    try { fd = openSync(lock, "wx", 0o600); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 30000) reclaimIfStale(lock, 30000); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (fd === null) throw new Error("could not acquire fallback log lock");
  try {
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

function append(dir, skill, file, rec, { failOpen = false } = {}) {
  validateSkill(skill);
  try {
    const sd = folder(dir, skill);
    // Allow up to ~500ms on fail-open appends so normal prune rewrites do not drop lines, while still failing open if deadlocked.
    withSkillLock(sd, () => {
      appendFileSync(join(sd, file), JSON.stringify(rec) + "\n", { mode: 0o600 });
    }, { attempts: failOpen ? 20 : 40 });
  } catch (err) {
    if (!failOpen) throw err;
    if (!ioWarned) {
      ioWarned = true;
      console.error("fallback-log warning (" + (err?.code || err?.name || "IO") + "): could not write fallback log; continuing pipeline");
    }
  }
}

function safeStringify(v) {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v ?? null, (_k, val) => (typeof val === "bigint" ? val.toString() : val));
  } catch {
    return String(v);
  }
}

function clipWithFlag(v) {
  const s = safeStringify(v);
  if (s.length > INPUT_MAX) return { text: s.slice(0, INPUT_MAX - 1) + "…", truncated: true };
  return { text: s, truncated: false };
}

export function logCodeHit({ skill, fn, every = 1, sample = 1 }, { dir = logDir(), now = new Date(), random = Math.random, failOpen = true } = {}) {
  validateSkill(skill);
  if (typeof every !== "number" || !Number.isFinite(every) || every < 1) throw new Error("every must be a finite number >= 1");
  if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 1) throw new Error("sample must be a finite number >= 1");
  if (sample > 1 && random() * sample >= 1) return;
  const w = every * sample;
  append(dir, skill, "calls.jsonl", { t: now.toISOString(), fn, by: "code", ...(w > 1 ? { w } : {}) }, { failOpen });
}

export function logFallback({ skill, fn, input, codeResult, modelResult, reason }, { dir = logDir(), now = new Date(), redact = defaultRedact, replaceDefault = false, failOpen = true } = {}) {
  validateSkill(skill);
  let truncated = false;
  const safe = (v) => {
    if (v == null) return null;
    const raw = safeStringify(v);
    if (raw.length > INPUT_MAX) truncated = true;
    const bounded = raw.length > REDACT_WINDOW ? raw.slice(0, REDACT_WINDOW) : raw;
    let scrubbed;
    try {
      if (typeof redact !== "function") throw new Error("redact must be a function");
      const customOut = redact(bounded);
      scrubbed = replaceDefault || redact === defaultRedact ? customOut : defaultRedact(safeStringify(customOut));
    } catch {
      if (!redactWarned) {
        redactWarned = true;
        console.error("fallback-log warning: redact() failed; storing placeholder instead of raw value");
      }
      return "[redaction failed]";
    }
    const c = clipWithFlag(scrubbed);
    if (c.truncated) truncated = true;
    return c.text;
  };
  const rec = { t: now.toISOString(), fn, by: "model", input: safe(input), codeResult: safe(codeResult), modelResult: safe(modelResult), reason: safe(reason) ?? "" };
  if (truncated) rec.truncated = true;
  append(dir, skill, "calls.jsonl", rec, { failOpen });
}

function readLinesWithStats(f) {
  if (!existsSync(f)) return { rows: [], malformed: 0 };
  const rows = [];
  let malformed = 0;
  for (const l of readFileSync(f, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try { rows.push(JSON.parse(l)); } catch { malformed++; }
  }
  return { rows, malformed };
}

function readLines(f) {
  return readLinesWithStats(f).rows;
}

export function readCalls(dir, skill) {
  return readLines(join(expand(dir), skill, "calls.jsonl"));
}

export function handledThrough(dir, skill) {
  const marks = {};
  for (const m of readLines(join(expand(dir), skill, "handled.jsonl"))) {
    const ms = Date.parse(m?.through);
    if (!Number.isFinite(ms)) continue;
    if (!marks[m.fn] || ms > Date.parse(marks[m.fn])) marks[m.fn] = new Date(ms).toISOString();
  }
  return marks;
}

export function isoWeek(t) {
  const ms = Date.parse(t);
  if (!Number.isFinite(ms)) return null;
  const src = new Date(ms);
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const week = Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  return d.getUTCFullYear() + "-W" + String(week).padStart(2, "0");
}

export function stats(calls) {
  const rows = new Map();
  for (const c of calls) {
    const week = isoWeek(c?.t);
    if (!week || !c?.fn) continue;
    const k = c.fn + "|" + week;
    const r = rows.get(k) || { fn: c.fn, week, calls: 0, code: 0, model: 0, sampled: false };
    const w = c.by === "code" ? Number(c.w) || 1 : 1;
    if (w > 1) r.sampled = true;
    r.calls += w;
    r[c.by === "code" ? "code" : "model"] += w;
    rows.set(k, r);
  }
  return [...rows.values()].map((r) => ({ ...r, codeShare: Math.round((r.code / r.calls) * 1000) / 10 })).sort((a, b) => a.fn.localeCompare(b.fn) || a.week.localeCompare(b.week));
}

export function cases(calls, fn, through = "", { sort = "count" } = {}) {
  const cutoffMs = through ? Date.parse(through) : -Infinity;
  const byInput = new Map();
  for (const c of calls) {
    if (c?.by !== "model" || c.fn !== fn) continue;
    const ms = Date.parse(c.t);
    if (!Number.isFinite(ms) || !(ms > cutoffMs)) continue;
    const key = c.input;
    const ans = JSON.stringify(c.modelResult ?? null);
    let entry = byInput.get(key);
    if (!entry) {
      entry = { input: c.input, modelResult: c.modelResult, reason: c.reason, firstAt: c.t, firstMs: ms, at: c.t, atMs: ms, count: 1, answers: new Set([ans]), truncated: Boolean(c.truncated) };
      byInput.set(key, entry);
    } else {
      entry.count++;
      if (ms > entry.atMs) { entry.at = c.t; entry.atMs = ms; entry.modelResult = c.modelResult; entry.reason = c.reason; }
      if (ms < entry.firstMs) { entry.firstAt = c.t; entry.firstMs = ms; }
      entry.answers.add(ans);
      if (c.truncated) entry.truncated = true;
    }
  }
  return [...byInput.values()]
    .sort((a, b) => (sort === "time" ? a.atMs - b.atMs || a.firstMs - b.firstMs : b.count - a.count))
    .map(({ answers, atMs, firstMs, ...rest }) => ({ ...rest, conflictingAnswers: answers.size > 1 ? answers.size : 0 }));
}

export function markHandled(dir, skill, fn, through, { now = new Date() } = {}) {
  if (!Number.isFinite(Date.parse(through))) throw new Error("--through must be an ISO time");
  append(dir, skill, "handled.jsonl", { fn, through: new Date(through).toISOString(), at: now.toISOString() });
}

function partitionPruneLines(file, cutoffMs) {
  const keptLines = [];
  let removed = 0;
  let malformed = 0;
  let undated = 0;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    let obj;
    try { obj = JSON.parse(raw); } catch {
      malformed++;
      keptLines.push(raw);
      continue;
    }
    const ms = Date.parse(obj?.t);
    if (!Number.isFinite(ms)) {
      undated++;
      keptLines.push(raw);
      continue;
    }
    if (ms < cutoffMs) removed++;
    else keptLines.push(raw);
  }
  return { keptLines, removed, kept: keptLines.length, malformed, undated };
}

export function pruneCalls(dir, skill, before, { dryRun = false } = {}) {
  validateSkill(skill);
  const cutoffMs = Date.parse(before);
  if (!Number.isFinite(cutoffMs)) throw new Error("--before must be an ISO time");
  const cutoff = new Date(cutoffMs).toISOString();
  const skillDir = join(expand(dir), skill);
  const file = join(skillDir, "calls.jsonl");
  if (!existsSync(file)) return { dryRun, before: cutoff, removed: 0, kept: 0, malformed: 0, undated: 0 };
  if (dryRun) {
    const { removed, kept, malformed, undated } = partitionPruneLines(file, cutoffMs);
    return { dryRun: true, before: cutoff, removed, kept, malformed, undated };
  }
  return withSkillLock(skillDir, () => {
    const { keptLines, removed, kept, malformed, undated } = partitionPruneLines(file, cutoffMs);
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, keptLines.join("\n") + (keptLines.length ? "\n" : ""), { mode: 0o600 });
    renameSync(tmp, file);
    return { dryRun: false, before: cutoff, removed, kept, malformed, undated };
  });
}

function main(argv) {
  const usage = "usage: fallback-log.mjs stats --skill S [--dir D] [--json]\n       fallback-log.mjs cases --skill S --fn F [--dir D] [--all] [--sort count|time]\n       fallback-log.mjs handled --skill S --fn F --through <ISO time> [--dir D]\n       fallback-log.mjs prune --skill S --before <ISO time> [--dry-run] [--dir D]\n       fallback-log.mjs append --skill S --record <JSON> [--dir D]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); return 0; }
  const [cmd, ...rest] = argv;
  const opt = { sort: "count" };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => { if (i + 1 >= rest.length || rest[i + 1].startsWith("--")) throw new Error(a + " needs a value"); return rest[++i]; };
    if (a === "--skill") opt.skill = next();
    else if (a === "--fn") opt.fn = next();
    else if (a === "--through") opt.through = next();
    else if (a === "--before") opt.before = next();
    else if (a === "--dir") opt.dir = next();
    else if (a === "--sort") opt.sort = next();
    else if (a === "--record") opt.record = next();
    else if (a === "--json") opt.json = true;
    else if (a === "--all") opt.all = true;
    else if (a === "--dry-run") opt.dryRun = true;
    else { console.error("unknown option " + a + "\n" + usage); return 2; }
  }
  const dir = opt.dir ? expand(opt.dir) : logDir();
  if (!opt.skill || !["stats", "cases", "handled", "prune", "append"].includes(cmd) || ((cmd === "cases" || cmd === "handled") && !opt.fn) || (cmd === "handled" && !opt.through) || (cmd === "prune" && !opt.before) || (cmd === "append" && !opt.record) || !["count", "time"].includes(opt.sort)) {
    console.error(usage);
    return 2;
  }
  if (!NAME.test(opt.skill)) { console.error("bad skill name"); return 2; }
  if (cmd === "prune") {
    try {
      const r = pruneCalls(dir, opt.skill, opt.before, { dryRun: Boolean(opt.dryRun) });
      console.log(JSON.stringify(r, null, 2));
      return 0;
    } catch (err) { console.error(err.message); return 2; }
  }
  const calls = readCalls(dir, opt.skill);
  if (cmd === "stats") {
    const rows = stats(calls);
    if (opt.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log("No calls logged yet.");
    else {
      console.log("| Function | Week | Calls | Code | Model | Code share |");
      console.log("|---|---|---:|---:|---:|---:|");
      for (const r of rows) console.log("| " + r.fn + " | " + r.week + " | " + r.calls + (r.sampled ? " (est.)" : "") + " | " + r.code + " | " + r.model + " | " + r.codeShare + "% |");
    }
    return 0;
  }
  if (cmd === "append") {
    try {
      const rec = JSON.parse(opt.record);
      if (!rec || typeof rec !== "object" || Array.isArray(rec) || typeof rec.fn !== "string" || !["code", "model"].includes(rec.by)) {
        throw new Error("--record must be a JSON object with fn and by ('code'|'model')");
      }
      if (rec.by === "model") {
        logFallback({ skill: opt.skill, fn: rec.fn, input: rec.input, codeResult: rec.codeResult, modelResult: rec.modelResult, reason: rec.reason }, { dir, now: rec.t && Number.isFinite(Date.parse(rec.t)) ? new Date(rec.t) : new Date(), failOpen: false });
      } else {
        logCodeHit({ skill: opt.skill, fn: rec.fn, every: Number(rec.w) || 1 }, { dir, now: rec.t && Number.isFinite(Date.parse(rec.t)) ? new Date(rec.t) : new Date(), failOpen: false });
      }
      return 0;
    } catch (err) { console.error(err.message); return 2; }
  }
  if (cmd === "cases") {
    const through = opt.all ? "" : handledThrough(dir, opt.skill)[opt.fn] || "";
    const out = cases(calls, opt.fn, through, { sort: opt.sort });
    if (through) {
      const hidden = cases(calls, opt.fn, "").length - out.length;
      if (hidden > 0) console.error("(" + hidden + " older case" + (hidden === 1 ? "" : "s") + " already marked handled; pass --all to include them)");
    }
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  try { markHandled(dir, opt.skill, opt.fn, opt.through); } catch (err) { console.error(err.message); return 2; }
  console.log("Marked " + opt.skill + "/" + opt.fn + " handled through " + opt.through);
  return 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

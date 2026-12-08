#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const SUMMARY_MAX = 200;
export const TEXT_MAX = 500;
const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export function expand(p) {
  const s = String(p || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

export function logDir() {
  return expand(process.env.GSKILLS_RUN_LOG_DIR || join(homedir(), ".local", "state", "gskills", "run-logs"));
}

const SENSITIVE_QP = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|apikey|x-(?:amz|goog)-(?:signature|credential|security-token|expires|date)|password|passwd|pwd|authorization|credentials?|auth|sig|signature|key)$/i;

function scrubParams(params) {
  let changed = false;
  for (const k of [...params.keys()]) {
    if (SENSITIVE_QP.test(k)) { params.set(k, "redacted"); changed = true; }
  }
  return changed;
}

function scrubUrls(s) {
  return s.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+)/gi, (raw) => {
    try {
      const u = new URL(raw);
      let changed = false;
      if (u.username || u.password) { u.username = "redacted"; u.password = ""; changed = true; }
      if (scrubParams(u.searchParams)) changed = true;
      if (u.hash.length > 1 && u.hash.includes("=")) {
        const frag = u.hash.slice(1);
        const fp = new URLSearchParams(frag);
        if (scrubParams(fp)) { u.hash = "#" + fp.toString(); changed = true; }
      }
      return changed ? u.toString() : raw;
    } catch {
      return raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/i, "$1redacted@");
    }
  });
}

function clip(v, max = TEXT_MAX, seen = new WeakSet()) {
  if (typeof v === "string") {
    const clean = scrubUrls(v);
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  }
  if (typeof v === "bigint") return clip(v.toString(), max, seen);
  if (v == null || typeof v !== "object") return v;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : "Invalid Date";
  if (v instanceof URL) return clip(v.toString(), max, seen);
  if (v instanceof RegExp) return clip(v.toString(), max, seen);
  if (v instanceof Error) return { name: v.name, ...(v.code ? { code: String(v.code) } : {}) };
  if (seen.has(v)) return "[Circular]";
  seen.add(v);
  try {
    if (v instanceof Set) return [...v].slice(0, 50).map((x) => clip(x, max, seen));
    if (v instanceof Map) return Object.fromEntries([...v.entries()].slice(0, 50).map(([k, x]) => [String(k), clip(x, max, seen)]));
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => clip(x, max, seen));
    if (typeof v.toJSON === "function") {
      try { const j = v.toJSON(); if (j !== v) return clip(j, max, seen); } catch {}
    }
    return Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k, clip(x, max, seen)]));
  } finally {
    seen.delete(v);
  }
}

export function createRunLog(name, { dir = logDir(), now = () => new Date(), id = randomUUID().slice(0, 8), strictLog = false } = {}) {
  if (!NAME.test(name)) throw new Error("run log name must be the job's name in lower case letters, digits, dots, dashes or underscores: " + name);
  const resolvedDir = expand(dir);
  const started = now();
  const day = started.toISOString().slice(0, 10);
  const runId = started.toISOString().replace(/[:.]/g, "-") + "-" + id;
  const jobDir = join(resolvedDir, name);
  const runDir = join(jobDir, day);
  const file = join(runDir, runId + ".jsonl");
  const index = join(jobDir, "runs.jsonl");
  const counts = { info: 0, debug: 0, reasoning: 0, warn: 0, error: 0 };
  let summary = "", finished = false, disabled = false, warned = false;
  const failIo = (err) => {
    if (strictLog) throw err;
    disabled = true;
    if (!warned) {
      warned = true;
      console.error("run-log warning (" + (err?.code || err?.name || "IO") + "): logging unavailable for " + name + "; continuing job");
    }
  };
  const safeAppend = (target, line) => {
    if (disabled) return;
    try { appendFileSync(target, line, { mode: 0o600 }); } catch (err) { failIo(err); }
  };
  try {
    mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    appendFileSync(index, JSON.stringify({ runId, event: "start", t: started.toISOString() }) + "\n", { mode: 0o600 });
  } catch (err) {
    failIo(err);
  }
  const write = (rec) => safeAppend(file, JSON.stringify({ t: now().toISOString(), ...rec }) + "\n");
  const level = (lv) => (msg, data) => {
    if (finished) return;
    counts[lv]++;
    write({ level: lv, msg: clip(String(msg)), ...(data === undefined ? {} : { data: clip(data) }) });
  };
  return {
    file,
    runId,
    info: level("info"),
    debug: level("debug"),
    reasoning: level("reasoning"),
    warn: level("warn"),
    error: level("error"),
    summary(text) {
      summary = scrubUrls(String(text)).replace(/\s+/g, " ").trim();
      if (summary.length > SUMMARY_MAX) summary = summary.slice(0, SUMMARY_MAX - 1) + "…";
    },
    finish({ ok = counts.error === 0 } = {}) {
      if (finished) return;
      finished = true;
      const end = now();
      const rec = { runId, event: "finish", t: end.toISOString(), ok, seconds: Math.round((end - started) / 100) / 10, summary, warnings: counts.warn, errors: counts.error };
      write({ level: "finish", ...rec });
      safeAppend(index, JSON.stringify(rec) + "\n");
    },
  };
}

export function wrap(name, argv, { dir = logDir(), run = spawnSync, summaryFromOutput = false, strictLog = false } = {}) {
  const log = createRunLog(name, { dir, strictLog });
  const cmdName = basename(argv[0]);
  log.info("Starting", { command: cmdName });
  const spawnOpts = summaryFromOutput
    ? { encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], maxBuffer: 64 << 20 }
    : { stdio: "inherit" };
  const r = run(argv[0], argv.slice(1), spawnOpts);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  const last = String(r.stdout || "").trim().split("\n").pop() || "";
  const overflow = r.error?.code === "ENOBUFS";
  const notStarted = r.error && !overflow;
  if (overflow) log.error("Output passed 64 MiB, so the command was stopped", { code: "ENOBUFS" });
  else if (notStarted) log.error("Could not start the command", { code: r.error.code || r.error.name || "SPAWN_ERROR", command: cmdName });
  else if (r.status !== 0) log.error("Command failed", { exit: r.status ?? r.signal });
  const outcome = !r.error && r.status === 0 ? name + ": ok" : name + ": failed (" + (overflow ? "output over 64 MiB, stopped" : notStarted ? "not started" : "exit " + (r.status ?? r.signal)) + ")";
  log.summary(summaryFromOutput && last && !r.error && r.status === 0 ? last : outcome);
  log.finish({ ok: !r.error && r.status === 0 });
  return notStarted ? 127 : r.error ? 1 : r.status ?? 1;
}

function main(argv) {
  const usage = "usage: run-log.mjs wrap --name <job-name> [--summary-from-output] [--strict-log] -- <command> [args...]";
  const sep = argv.indexOf("--");
  const head = sep < 0 ? argv : argv.slice(0, sep);
  const cmd = sep < 0 ? [] : argv.slice(sep + 1);
  if (head.includes("--help") || head.includes("-h")) { console.log(usage); return 0; }
  if (head[0] !== "wrap" || !cmd.length) { console.error(usage); return 2; }
  let name, summaryFromOutput = false, strictLog = false;
  for (let i = 1; i < head.length; i++) {
    const a = head[i];
    if (a === "--name") {
      if (i + 1 >= head.length || head[i + 1].startsWith("--")) { console.error(usage); return 2; }
      name = head[++i];
    } else if (a === "--summary-from-output") summaryFromOutput = true;
    else if (a === "--strict-log") strictLog = true;
    else { console.error("unknown option " + a + "\n" + usage); return 2; }
  }
  if (!name || !NAME.test(name)) {
    console.error("invalid --name (use lower-case letters, digits, dots, dashes or underscores): " + (name ?? ""));
    return 2;
  }
  return wrap(name, cmd, { summaryFromOutput, strictLog });
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) process.exitCode = main(process.argv.slice(2));

#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const SUMMARY_MAX = 200;
export const TEXT_MAX = 500;
const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export function logDir() {
  return process.env.GSKILLS_RUN_LOG_DIR || join(homedir(), ".local", "state", "gskills", "run-logs");
}

function clip(v, max = TEXT_MAX) {
  if (typeof v === "string") return v.length > max ? v.slice(0, max - 1) + "…" : v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clip(x, max));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k, clip(x, max)]));
  return v;
}

export function createRunLog(name, { dir = logDir(), now = () => new Date(), id = randomUUID().slice(0, 8) } = {}) {
  if (!NAME.test(name)) throw new Error("run log name must be the job's name in lower case letters, digits, dots, dashes or underscores: " + name);
  const started = now();
  const day = started.toISOString().slice(0, 10);
  const runId = started.toISOString().replace(/[:.]/g, "-") + "-" + id;
  const jobDir = join(dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const runDir = join(jobDir, day);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const file = join(runDir, runId + ".jsonl");
  const index = join(jobDir, "runs.jsonl");
  const counts = { info: 0, debug: 0, reasoning: 0, warn: 0, error: 0 };
  let summary = "", finished = false;
  const write = (rec) => appendFileSync(file, JSON.stringify({ t: now().toISOString(), ...rec }) + "\n", { mode: 0o600 });
  appendFileSync(index, JSON.stringify({ runId, event: "start", t: started.toISOString() }) + "\n", { mode: 0o600 });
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
      summary = String(text).replace(/\s+/g, " ").trim();
      if (summary.length > SUMMARY_MAX) summary = summary.slice(0, SUMMARY_MAX - 1) + "…";
    },
    finish({ ok = counts.error === 0 } = {}) {
      if (finished) return;
      finished = true;
      const end = now();
      const rec = { runId, event: "finish", t: end.toISOString(), ok, seconds: Math.round((end - started) / 100) / 10, summary, warnings: counts.warn, errors: counts.error };
      write({ level: "finish", ...rec });
      appendFileSync(index, JSON.stringify(rec) + "\n", { mode: 0o600 });
    },
  };
}

export function wrap(name, argv, { dir = logDir(), run = spawnSync, summaryFromOutput = false } = {}) {
  const log = createRunLog(name, { dir });
  log.info("Starting", { command: basename(argv[0]) });
  const r = run(argv[0], argv.slice(1), { encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], maxBuffer: 64 << 20 });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  const last = String(r.stdout || "").trim().split("\n").pop() || "";
  const overflow = r.error?.code === "ENOBUFS";
  const notStarted = r.error && !overflow;
  if (overflow) log.error("Output passed 64 MiB, so the command was stopped");
  else if (notStarted) log.error("Could not start the command", { err: r.error.message });
  else if (r.status !== 0) log.error("Command failed", { exit: r.status ?? r.signal });
  const outcome = !r.error && r.status === 0 ? name + ": ok" : name + ": failed (" + (overflow ? "output over 64 MiB, stopped" : notStarted ? "not started" : "exit " + (r.status ?? r.signal)) + ")";
  log.summary(summaryFromOutput && last && !r.error ? last : outcome);
  log.finish({ ok: !r.error && r.status === 0 });
  return notStarted ? 127 : r.error ? 1 : r.status ?? 1;
}

function main(argv) {
  const sep = argv.indexOf("--");
  const head = sep < 0 ? argv : argv.slice(0, sep);
  const cmd = sep < 0 ? [] : argv.slice(sep + 1);
  const ni = head.indexOf("--name");
  if (head[0] !== "wrap" || ni < 0 || !head[ni + 1] || !cmd.length) {
    console.error("usage: run-log.mjs wrap --name <job-name> [--summary-from-output] -- <command> [args...]");
    return 2;
  }
  return wrap(head[ni + 1], cmd, { summaryFromOutput: head.includes("--summary-from-output") });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

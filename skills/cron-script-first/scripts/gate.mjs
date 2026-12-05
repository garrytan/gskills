#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REGISTRY = resolve(HERE, "..", "gates.json");
export const DEFAULT_TIMEOUT_SECONDS = 20;
export const MAX_TIMEOUT_SECONDS = 25;

export function loadRegistry(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!data || typeof data.gates !== "object" || Array.isArray(data.gates)) throw new Error(path + ": expected {\"gates\": {...}}");
  for (const [name, g] of Object.entries(data.gates)) {
    if (!Array.isArray(g.command) || !g.command.length || !g.command.every((a) => typeof a === "string")) throw new Error("gate " + name + ": command must be a non-empty array of strings");
    if (g.parse && g.parse !== "json" && g.parse !== "count") throw new Error("gate " + name + ": parse must be json or count");
  }
  return data.gates;
}

export function readVerdict(stdout, parse = "json") {
  const last = String(stdout).trim().split("\n").pop()?.trim() ?? "";
  if (parse === "count") {
    if (!/^\d+$/.test(last)) return null;
    const n = Number(last);
    return { work: n > 0, summary: n + " pending" };
  }
  try {
    const v = JSON.parse(last);
    if (typeof v?.work !== "boolean") return null;
    return { work: v.work, summary: String(v.summary ?? ""), ...(v.key != null ? { key: String(v.key) } : {}) };
  } catch {
    return null;
  }
}

export function runGate(name, gate, { run = spawnSync, cwdBase = process.cwd() } = {}) {
  const timeout = Math.min(Number(gate.timeoutSeconds) || DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS);
  const open = (why) => ({ gate: name, work: true, summary: "gate inconclusive (" + why + "); running the job anyway", failOpen: true });
  let r;
  try {
    r = run(gate.command[0], gate.command.slice(1), { cwd: gate.cwd ? resolve(cwdBase, gate.cwd) : cwdBase, encoding: "utf8", timeout: timeout * 1000, killSignal: "SIGKILL", maxBuffer: 1 << 20 });
  } catch (err) {
    return open(err.message);
  }
  if (r.error) return open(r.error.code === "ETIMEDOUT" ? "timed out after " + timeout + "s" : r.error.message);
  if (r.status !== 0) return open("exit " + (r.status ?? r.signal));
  const v = readVerdict(r.stdout, gate.parse);
  if (!v) return open("last line was not a verdict");
  return { gate: name, ...v };
}

export function applyState(verdict, state = {}) {
  const s = { evals: 0, quiet: 0, fired: 0, failOpen: 0, ...state };
  s.evals++;
  let out = verdict;
  if (verdict.work && !verdict.failOpen && verdict.key && verdict.key === s.lastKey) out = { ...verdict, work: false, summary: "already fired for " + verdict.key + ": " + verdict.summary };
  if (out.failOpen) s.failOpen++;
  if (out.work) { s.fired++; if (out.key) s.lastKey = out.key; else delete s.lastKey; }
  else { s.quiet++; if (!verdict.work) delete s.lastKey; }
  return { verdict: out, state: s };
}

export function line(v) {
  return "CRON_GATE " + JSON.stringify(v);
}

function readState(path) {
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  } catch { return {}; }
}

function writeState(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + ".tmp", JSON.stringify(data, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}

function main(argv) {
  const opt = { registry: process.env.GSKILLS_CRON_GATES || DEFAULT_REGISTRY, names: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--registry") opt.registry = argv[++i];
    else if (a === "--state") opt.state = argv[++i];
    else if (a === "--all") opt.all = true;
    else if (a === "--list") opt.list = true;
    else if (a === "--exit-code") opt.exitCode = true;
    else opt.names.push(a);
  }
  const broken = (msg) => {
    console.error(msg);
    if (!opt.exitCode || opt.list) return 2;
    for (const n of opt.names.length ? opt.names : ["registry"]) console.log(line({ gate: n, work: true, summary: "gate registry unusable; running the job anyway", failOpen: true }));
    return 0;
  };
  if (!existsSync(opt.registry)) return broken("no gate registry at " + opt.registry + " (set GSKILLS_CRON_GATES or pass --registry)");
  let gates;
  try { gates = loadRegistry(opt.registry); } catch (err) { return broken(err.message); }
  if (opt.list) { for (const n of Object.keys(gates)) console.log(n); return 0; }
  const names = opt.all ? Object.keys(gates) : opt.names;
  if (!names.length) { console.error("name a gate, or pass --all or --list"); return 2; }
  const states = opt.state ? readState(opt.state) : null;
  const results = [];
  for (const n of names) {
    const v = gates[n] ? runGate(n, gates[n], { cwdBase: dirname(resolve(opt.registry)) }) : { gate: n, work: true, summary: "no such gate in the registry; running the job anyway", failOpen: true };
    const r = states ? applyState(v, states[n]) : null;
    if (r) states[n] = r.state;
    results.push(r ? [v, r.verdict] : [v, v]);
  }
  let saved = true;
  if (states) { try { writeState(opt.state, states); } catch (err) { saved = false; console.error("could not save gate state: " + err.message + "; repeated alerts were not held back this run"); } }
  let anyWork = false;
  for (const [raw, held] of results) {
    const v = saved ? held : raw;
    anyWork ||= v.work;
    console.log(line(v));
  }
  return opt.exitCode ? (anyWork ? 0 : 1) : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error("gate.mjs crashed: " + err.message + "; the job runs anyway");
    console.log(line({ gate: "?", work: true, summary: "gate crashed (" + err.message + "); running the job anyway", failOpen: true }));
    process.exitCode = 0;
  }
}

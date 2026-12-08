#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function expand(p) {
  const s = String(p || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REGISTRY = resolve(HERE, "..", "gates.json");
export const DEFAULT_TIMEOUT_SECONDS = 20;
export const MAX_TIMEOUT_SECONDS = 25;

export function loadRegistry(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!data || typeof data.gates !== "object" || Array.isArray(data.gates)) throw new Error(path + ': expected {"gates": {...}}');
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
  if (r.error) return open(r.error.code === "ETIMEDOUT" ? "timed out after " + timeout + "s" : (r.error.code || r.error.name || "spawn error"));
  if (r.status !== 0) return open("exit " + (r.status ?? r.signal));
  const v = readVerdict(r.stdout, gate.parse);
  if (!v) return open("last line was not a verdict");
  return { gate: name, ...v };
}

export function applyState(verdict, state = {}) {
  const s = { evals: 0, quiet: 0, fired: 0, confirmedWork: 0, failOpen: 0, ...state };
  s.evals++;
  let out = verdict;
  if (verdict.work && !verdict.failOpen && verdict.key && verdict.key === s.lastKey) out = { ...verdict, work: false, summary: "already fired for " + verdict.key + ": " + verdict.summary };
  if (out.failOpen) s.failOpen++;
  if (out.work) {
    s.fired++;
    if (!out.failOpen) {
      s.confirmedWork++;
      if (out.key) s.lastKey = out.key;
      else delete s.lastKey;
    }
  } else {
    s.quiet++;
    if (!verdict.work) delete s.lastKey;
  }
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

function withStateLock(path, mutator) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock";
  let fd = null;
  for (let i = 0; i < 40; i++) {
    try { fd = openSync(lock, "wx", 0o600); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 30000) reclaimIfStale(lock, 30000); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (fd === null) throw new Error("could not acquire gate state lock");
  try {
    const current = readState(path);
    const { nextState, result } = mutator(current);
    writeFileSync(path + ".tmp", JSON.stringify(nextState, null, 2) + "\n", { mode: 0o600 });
    renameSync(path + ".tmp", path);
    return result;
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

function printStats(statePath) {
  const states = readState(statePath);
  const rows = Object.entries(states).map(([gate, s]) => {
    const evals = Number(s?.evals) || 0;
    const failOpen = Number(s?.failOpen) || 0;
    const fired = Number(s?.fired) || 0;
    const confirmedWork = s?.confirmedWork != null ? Number(s.confirmedWork) : Math.max(0, fired - failOpen);
    const eligible = Math.max(0, evals - failOpen);
    const failOpenShare = evals ? Math.round((failOpen / evals) * 1000) / 10 : 0;
    const confirmedHitRate = eligible ? Math.round((confirmedWork / eligible) * 1000) / 10 : null;
    return { gate, evals, quiet: Number(s?.quiet) || 0, fired, confirmedWork, failOpen, failOpenShare, confirmedHitRate, warn: evals >= 5 && failOpen / evals > 0.2 };
  });
  console.log(JSON.stringify(rows, null, 2));
  return 0;
}

function main(argv) {
  const usage = "usage: gate.mjs [--registry gates.json] [--state state.json] [--exit-code] [--quiet-code N] [--no-commit | --defer-key] [--all | --list | --stats | --ack-key KEY <gate> | <gate>...]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); return 0; }
  const opt = { registry: expand(process.env.GSKILLS_CRON_GATES || DEFAULT_REGISTRY), names: [] };
  const flagErrors = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) { flagErrors.push(a + " needs a value"); return null; }
      return argv[++i];
    };
    if (a === "--registry") { const v = take(); if (v != null) opt.registry = expand(v); }
    else if (a === "--state") { const v = take(); if (v != null) opt.state = expand(v); }
    else if (a === "--all") opt.all = true;
    else if (a === "--list") opt.list = true;
    else if (a === "--stats") opt.stats = true;
    else if (a === "--no-commit") opt.noCommit = true;
    else if (a === "--defer-key") opt.deferKey = true;
    else if (a === "--exit-code") opt.exitCode = true;
    else if (a === "--quiet-code") {
      const v = take();
      if (v != null) {
        const n = Number(v);
        if (!/^\d+$/.test(v) || !Number.isInteger(n) || n < 1 || n > 125) flagErrors.push("--quiet-code must be an integer between 1 and 125");
        else opt.quietCode = n;
      }
    }
    else if (a === "--ack-key") { const v = take(); if (v != null) opt.ackKey = v; }
    else if (a.startsWith("-")) flagErrors.push("unknown option " + a);
    else opt.names.push(a);
  }
  const broken = (msg, reason = "gate configuration unusable") => {
    console.error(msg);
    if (!opt.exitCode || opt.list) return 2;
    for (const n of opt.names.length ? opt.names : ["registry"]) console.log(line({ gate: n, work: true, summary: reason + "; running the job anyway", failOpen: true }));
    return 0;
  };
  if (flagErrors.length) return broken(flagErrors.join("; ") + "\n" + usage, flagErrors[0]);
  if (opt.stats) {
    if (!opt.state) { console.error("--stats requires --state <gates-state.json>"); return 2; }
    return printStats(opt.state);
  }
  if (opt.ackKey !== undefined) {
    if (!opt.state || opt.names.length !== 1) { console.error("--ack-key requires --state <gates-state.json> and exactly one <gate> name"); return 2; }
    try {
      withStateLock(opt.state, (current) => {
        const g = opt.names[0];
        const prev = current[g] || { evals: 0, quiet: 0, fired: 0, confirmedWork: 0, failOpen: 0 };
        current[g] = { ...prev, lastKey: String(opt.ackKey) };
        return { nextState: current, result: current[g] };
      });
      console.log(JSON.stringify({ ok: true, gate: opt.names[0], acknowledgedKey: String(opt.ackKey) }));
      return 0;
    } catch (err) {
      console.error("could not acknowledge key: " + err.message);
      return 1;
    }
  }
  const quietExit = Number.isInteger(opt.quietCode) && opt.quietCode > 0 && opt.quietCode < 126 ? opt.quietCode : 1;
  if (!existsSync(opt.registry)) return broken("no gate registry at " + opt.registry + " (set GSKILLS_CRON_GATES or pass --registry)");
  let gates;
  try { gates = loadRegistry(opt.registry); } catch (err) { return broken(err.message); }
  if (opt.list) { for (const n of Object.keys(gates)) console.log(n); return 0; }
  const names = opt.all ? Object.keys(gates) : opt.names;
  if (!names.length) return broken(opt.all ? "registry has no gates: " + opt.registry : "name a gate, or pass --all or --list", opt.all ? "registry has no gates" : "no gate named");

  // Run every gate check outside the state lock so slow commands never block concurrent ticks.
  const rawVerdicts = names.map((n) => (
    gates[n]
      ? runGate(n, gates[n], { cwdBase: dirname(resolve(opt.registry)) })
      : { gate: n, work: true, summary: "no such gate in the registry; running the job anyway", failOpen: true }
  ));

  let results = rawVerdicts.map((v) => [v, v]);
  if (opt.state) {
    if (opt.noCommit) {
      const snapshot = readState(opt.state);
      results = rawVerdicts.map((v) => [v, applyState(v, snapshot[v.gate]).verdict]);
    } else {
      try {
        results = withStateLock(opt.state, (current) => {
          const applied = rawVerdicts.map((v) => {
            const prev = current[v.gate];
            const r = applyState(v, prev);
            if (opt.deferKey && r.verdict.work && v.key) {
              const deferred = { ...r.state };
              if (prev?.lastKey !== undefined) deferred.lastKey = prev.lastKey;
              else delete deferred.lastKey;
              current[v.gate] = deferred;
            } else {
              current[v.gate] = r.state;
            }
            return [v, r.verdict];
          });
          return { nextState: current, result: applied };
        });
      } catch (err) {
        console.error("could not save gate state: " + err.message + "; repeated alerts were not held back this run");
        results = rawVerdicts.map((v) => [v, v]);
      }
    }
  }
  let anyWork = false;
  for (const [, v] of results) {
    anyWork ||= v.work;
    console.log(line(v));
  }
  return opt.exitCode ? (anyWork ? 0 : quietExit) : 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error("gate.mjs crashed: " + err.message + "; the job runs anyway");
    console.log(line({ gate: "?", work: true, summary: "gate crashed (" + err.message + "); running the job anyway", failOpen: true }));
    process.exitCode = 0;
  }
}

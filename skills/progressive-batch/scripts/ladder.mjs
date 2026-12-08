#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_ERROR_RATE = 0.02;

export function ladder(total, customRungs = null) {
  if (!Number.isInteger(total) || total < 1) throw new Error("total must be a whole number of items, 1 or more");
  if (customRungs) {
    if (!Array.isArray(customRungs) || customRungs.length === 0) throw new Error("--rungs must be a comma-separated list of whole numbers");
    for (let i = 0; i < customRungs.length; i++) {
      const r = customRungs[i];
      if (!Number.isInteger(r) || r < 1 || r > total) throw new Error("every rung must be a whole number between 1 and total (" + total + ")");
      if (i > 0 && r <= customRungs[i - 1]) throw new Error("--rungs must be strictly ascending");
    }
    if (customRungs[0] !== 1) throw new Error("--rungs must start with 1");
    if (customRungs[customRungs.length - 1] !== total) throw new Error("--rungs must end with total (" + total + ")");
    return [...customRungs];
  }
  if (total <= 10) return total <= 1 ? [1] : [1, total];
  const rungs = [1, 10];
  for (let next = 100; next < total; next *= 10) rungs.push(next);
  rungs.push(total);
  return rungs.filter((r, i, a) => r <= total && a.indexOf(r) === i);
}

export function checkpointRung(rungs, { metered = false } = {}) {
  if (!Array.isArray(rungs) || rungs.length <= 1) return null;
  const total = rungs[rungs.length - 1];
  if (total <= 10) return metered ? rungs[0] : null;
  if (rungs.length === 2) return rungs[0];
  const nonFinal = rungs.slice(0, -1);
  if (total > 100) {
    const atOrUnder100 = nonFinal.filter((r) => r <= 100);
    return atOrUnder100.length > 0 ? atOrUnder100[atOrUnder100.length - 1] : nonFinal[0];
  }
  return nonFinal[nonFinal.length - 1];
}

export function newState(total, { rungs: customRungs = null, metered = false } = {}) {
  const rungs = ladder(total, customRungs);
  return { total, rungs, checkpoint: checkpointRung(rungs, { metered }), metered: Boolean(metered), preApproved: !metered, approved: false, receipts: [] };
}

export function validateState(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("damaged state file: root must be a JSON object");
  if (!Number.isInteger(s.total) || s.total < 1) throw new Error("damaged state file: total must be a positive integer");
  if (!Array.isArray(s.rungs) || s.rungs.length === 0) throw new Error("damaged state file: rungs must be a non-empty array");
  for (let i = 0; i < s.rungs.length; i++) {
    const r = s.rungs[i];
    if (!Number.isInteger(r) || r < 1 || r > s.total || (i > 0 && r <= s.rungs[i - 1])) {
      throw new Error("damaged state file: rungs must be strictly ascending integers ending at total");
    }
  }
  if (s.rungs[0] !== 1) throw new Error("damaged state file: first rung must be 1");
  if (s.rungs[s.rungs.length - 1] !== s.total) throw new Error("damaged state file: last rung must equal total");
  if (typeof s.metered !== "boolean" || typeof s.preApproved !== "boolean" || typeof s.approved !== "boolean") {
    throw new Error("damaged state file: metered, preApproved, and approved must be booleans");
  }
  const expectedCheckpoint = checkpointRung(s.rungs, { metered: s.metered });
  if (s.checkpoint !== expectedCheckpoint) {
    throw new Error("damaged state file: checkpoint does not match expected rung (" + expectedCheckpoint + ")");
  }
  if (!Array.isArray(s.receipts)) throw new Error("damaged state file: receipts must be an array");
  for (const rc of s.receipts) {
    if (!rc || typeof rc !== "object" || !Number.isInteger(rc.rung) || !Number.isInteger(rc.processed) || rc.processed < 0 || typeof rc.passed !== "boolean") {
      throw new Error("damaged state file: invalid receipt entry");
    }
  }
  return s;
}

export function judge(r, size = r.processed) {
  const reasons = [];
  const expected = r.processed - r.errors;
  if (r.processed <= 0) reasons.push("nothing was processed");
  if (r.processed !== size) reasons.push("the rung covers " + size + " items but " + r.processed + " were processed; on a retry, count the rung's whole range");
  if (r.errors > r.processed) reasons.push("more errors than items processed");
  if (r.written !== expected) reasons.push("output check found " + r.written + " results for the rung's items, expected " + expected + " (processed minus errors)");
  const rate = r.processed > 0 ? r.errors / r.processed : 0;
  if (rate > MAX_ERROR_RATE) reasons.push("error rate " + (rate * 100).toFixed(1) + "% is above " + MAX_ERROR_RATE * 100 + "%");
  if (r.sampleOk !== true) reasons.push("the sample check did not pass" + (r.sampleOk === false ? "" : " (it was not recorded)"));
  return { passed: reasons.length === 0, reasons, errorRate: rate };
}

export function done(state) {
  return state.receipts.filter((x) => x.passed).reduce((n, x) => n + x.processed, 0);
}

export function next(state) {
  validateState(state);
  if (state.metered && !state.preApproved && state.receipts.length === 0) {
    return { action: "ask", phase: "pre-run", rung: state.rungs[0], size: state.rungs[0], estimate: estimate(state), message: "metered or destructive job: ask the user before running rung 1 (" + state.rungs[0] + " item)" };
  }
  const last = state.receipts[state.receipts.length - 1];
  if (last && !last.passed) return { action: "fix", rung: last.rung, reasons: last.reasons, message: "the last rung failed; fix the cause and run rung " + last.rung + " again before climbing" };
  const passedRungs = state.receipts.filter((x) => x.passed).map((x) => x.rung);
  const rung = state.rungs.find((r) => !passedRungs.includes(r));
  if (rung == null) {
    const processed = done(state);
    if (processed !== state.total) {
      throw new Error("damaged state file: all rungs marked passed but processed (" + processed + ") != total (" + state.total + ")");
    }
    const errored = state.receipts.filter((x) => x.passed).reduce((n, x) => n + (Number(x.errors) || 0), 0);
    return { action: "finished", errored, message: "every rung passed; " + processed + " of " + state.total + " items processed" + (errored ? "; " + errored + " of them errored and have no output: rerun those items or tell the user which ones are missing" : "") };
  }
  const processed = done(state);
  const size = Math.max(0, rung - processed);
  const due = state.checkpoint != null && passedRungs.includes(state.checkpoint) && !state.approved;
  if (due) return { action: "ask", phase: "checkpoint", rung, size, estimate: estimate(state), message: "checkpoint: show the user the receipts so far and the estimate for the remaining " + (state.total - processed) + " items, and ask once whether to run the rest" };
  return { action: "run", rung, size, message: "run the next " + size + " items (up to item " + rung + "), then record the rung" };
}

export function estimate(state) {
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const passed = state.receipts.filter((x) => x.passed);
  const items = passed.reduce((n, x) => n + x.processed, 0);
  const passedRungSet = new Set(passed.map((x) => x.rung));
  const passedRungReceipts = state.receipts.filter((x) => passedRungSet.has(x.rung));
  const passedHaveCost = passed.length > 0 && passed.every((x) => isNum(x.cost));
  const unpricedAttempts = state.receipts.filter((x) => !isNum(x.cost)).length;
  const spentComplete = state.receipts.length > 0 && unpricedAttempts === 0;
  const costKnown = passedHaveCost && spentComplete;
  const allCostReceipts = state.receipts.filter((x) => isNum(x.cost));
  const spentTotal = allCostReceipts.length > 0 ? Math.round(allCostReceipts.reduce((n, x) => n + x.cost, 0) * 100) / 100 : null;
  const passedRungCost = passedHaveCost ? passedRungReceipts.filter((x) => isNum(x.cost)).reduce((n, x) => n + x.cost, 0) : null;
  const secondsComplete = state.receipts.length > 0 && state.receipts.every((x) => isNum(x.seconds));
  const passedRungSeconds = secondsComplete ? passedRungReceipts.reduce((n, x) => n + x.seconds, 0) : null;
  const remaining = Math.max(0, state.total - items);
  return {
    remaining,
    costKnown,
    spentComplete,
    secondsComplete,
    unpricedAttempts,
    spentTotal,
    costPerItem: items && passedHaveCost ? passedRungCost / items : null,
    remainingCost: items && passedHaveCost ? Math.round((passedRungCost / items) * remaining * 100) / 100 : null,
    remainingMinutes: items && secondsComplete ? Math.round(((passedRungSeconds / items) * remaining) / 60) : null,
  };
}

export function rungSize(state, rung) {
  return Math.max(0, rung - done(state));
}

export function record(state, receipt) {
  const want = next(state);
  if (want.action === "finished") throw new Error("every rung has passed; start a new state file for a new job");
  if (want.action === "ask") throw new Error("the checkpoint is due: ask the user, then run approve");
  if (receipt.rung !== want.rung) throw new Error("the next rung is " + want.rung + "; rungs can't be skipped or swapped");
  const verdict = judge(receipt, rungSize(state, want.rung));
  const entry = { ...receipt, passed: verdict.passed, reasons: verdict.reasons, errorRate: verdict.errorRate };
  return { state: { ...state, receipts: [...state.receipts, entry] }, verdict };
}

export function migrateLegacyState(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) return s;
  if (s.metered !== undefined || s.preApproved !== undefined) return s;
  if (!Number.isInteger(s.total) || !Array.isArray(s.rungs) || s.rungs.length === 0 || typeof s.approved !== "boolean" || !Array.isArray(s.receipts)) return s;
  const legacyCheckpoint = s.rungs.length > 2 ? s.rungs[s.rungs.length - 2] : null;
  const expected = checkpointRung(s.rungs, { metered: false });
  const checkpoint = s.checkpoint === expected || s.checkpoint === legacyCheckpoint ? expected : s.checkpoint;
  return { ...s, metered: false, preApproved: true, checkpoint };
}

function load(file) {
  if (!existsSync(file)) throw new Error("no state file at " + file + "; start with: ladder.mjs start --state " + file + " --total <items>");
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new Error("damaged state file " + file + ": " + e.message); }
  return validateState(migrateLegacyState(parsed));
}

function save(file, state) {
  mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function withLock(file, fn) {
  const full = resolve(file);
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  const lock = full + ".lock";
  let held = false;
  for (let i = 0; i < 40 && !held; i++) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); held = true; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > 60_000; } catch {}
      if (stale) throw new Error("stale lock file " + lock + " (>60s old); confirm no other batch is running and remove it");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (!held) throw new Error("another ladder process holds " + lock + "; try again");
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}

const ALLOWED_FLAGS = {
  plan: new Set(["total", "rungs", "metered", "destructive", "help"]),
  start: new Set(["state", "total", "rungs", "metered", "destructive", "help"]),
  next: new Set(["state", "help"]),
  approve: new Set(["state", "help"]),
  record: new Set(["state", "rung", "processed", "written", "errors", "cost", "seconds", "sample-ok", "note", "help"]),
  status: new Set(["state", "help"]),
};
const BOOL_FLAGS = new Set(["metered", "destructive", "help"]);

function parseBoolFlag(val, name) {
  if (val === undefined) return false;
  const s = String(val).trim().toLowerCase();
  if (s === "true" || s === "yes" || s === "1") return true;
  if (s === "false" || s === "no" || s === "0") return false;
  throw new Error("--" + name + " must be a boolean flag (bare --" + name + " or true|false|yes|no|1|0), got " + JSON.stringify(val));
}

function flags(argv, cmd) {
  const allowed = ALLOWED_FLAGS[cmd] ?? null;
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      out.help = "true";
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const k = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (allowed && !allowed.has(k)) throw new Error("unknown option for " + cmd + ": --" + k);
      if (eq >= 0) {
        out[k] = arg.slice(eq + 1);
      } else if (BOOL_FLAGS.has(k)) {
        const peek = argv[i + 1];
        if (peek !== undefined && !peek.startsWith("-")) out[k] = argv[++i];
        else out[k] = "true";
      } else {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error("--" + k + " requires a value");
        out[k] = argv[++i];
      }
    } else if (arg.startsWith("-")) {
      throw new Error("unknown option: " + arg);
    } else {
      throw new Error("unexpected argument: " + arg);
    }
  }
  return out;
}

const num = (v, name) => {
  const n = Number(v);
  if (v == null || v === "" || v === "true" || !Number.isFinite(n) || n < 0) throw new Error("--" + name + " needs a number");
  return n;
};
const whole = (v, name) => {
  const n = num(v, name);
  if (!Number.isInteger(n)) throw new Error("--" + name + " needs a whole number");
  return n;
};
const parseRungs = (raw) => {
  if (raw == null) return null;
  const parts = String(raw).split(",").map((x) => Number(x.trim()));
  if (parts.some((n) => !Number.isInteger(n) || n < 1)) throw new Error("--rungs needs comma-separated positive integers");
  return parts;
};

const USAGE = "usage: ladder.mjs plan --total N [--rungs 1,5,25,...] [--metered] | start --state F --total N [--rungs ...] [--metered] | next --state F | record --state F [--rung N] --processed N --written N [--errors N] [--cost USD] [--seconds S] --sample-ok yes|no [--note text] | approve --state F | status --state F";

export function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
  if (cmd === "-h" || cmd === "--help" || rest.includes("-h") || rest.includes("--help")) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  try {
    if (!ALLOWED_FLAGS[cmd]) throw new Error("unknown command " + cmd);
    const f = flags(rest, cmd);
    if (cmd === "plan") {
      const metered = parseBoolFlag(f.metered, "metered") || parseBoolFlag(f.destructive, "destructive");
      const r = ladder(whole(f.total, "total"), parseRungs(f.rungs));
      return out({ rungs: r, checkpoint: checkpointRung(r, { metered }), metered }), 0;
    }
    if (!f.state) throw new Error("--state <file> is required");
    if (cmd === "start") {
      const metered = parseBoolFlag(f.metered, "metered") || parseBoolFlag(f.destructive, "destructive");
      const s = newState(whole(f.total, "total"), { rungs: parseRungs(f.rungs), metered });
      withLock(f.state, () => {
        if (existsSync(f.state)) throw new Error(f.state + " already exists; use next to resume");
        save(f.state, s);
      });
      return out({ rungs: s.rungs, checkpoint: s.checkpoint, metered: s.metered, next: next(s) }), 0;
    }
    if (cmd === "next") return out(next(load(f.state))), 0;
    if (cmd === "approve") {
      const res = withLock(f.state, () => {
        const state = load(f.state);
        const want = next(state);
        if (want.action !== "ask") throw new Error("approve is only valid when a checkpoint or pre-run gate is due (current action: " + want.action + ")");
        const approved = want.phase === "pre-run" ? { ...state, preApproved: true } : { ...state, approved: true };
        save(f.state, approved);
        return { approved: true, phase: want.phase || "checkpoint", next: next(approved) };
      });
      return out(res), 0;
    }
    if (cmd === "record") {
      if (f["sample-ok"] !== undefined && f["sample-ok"] !== "yes" && f["sample-ok"] !== "no") {
        throw new Error("--sample-ok must be yes or no");
      }
      const res = withLock(f.state, () => {
        const state = load(f.state);
        const rung = f.rung !== undefined ? whole(f.rung, "rung") : next(state).rung;
        const receipt = {
          rung,
          processed: whole(f.processed, "processed"),
          written: whole(f.written, "written"),
          errors: f.errors !== undefined ? whole(f.errors, "errors") : 0,
          cost: f.cost !== undefined ? num(f.cost, "cost") : null,
          seconds: f.seconds !== undefined ? num(f.seconds, "seconds") : null,
          sampleOk: f["sample-ok"] === "yes" ? true : f["sample-ok"] === "no" ? false : null,
          note: f.note || "",
        };
        const r = record(state, receipt);
        save(f.state, r.state);
        return { rung, passed: r.verdict.passed, reasons: r.verdict.reasons, next: next(r.state) };
      });
      out(res);
      return res.passed ? 0 : 1;
    }
    if (cmd === "status") {
      const state = load(f.state);
      return out({ total: state.total, done: done(state), rungs: state.rungs, checkpoint: state.checkpoint, approved: state.approved, receipts: state.receipts, estimate: estimate(state), next: next(state) }), 0;
    }
    throw new Error("unknown command " + cmd);
  } catch (e) {
    process.stderr.write("ladder.mjs: " + e.message + "\n" + USAGE + "\n");
    return 2;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();

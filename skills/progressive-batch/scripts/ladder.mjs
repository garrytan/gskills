#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_ERROR_RATE = 0.02;

export function ladder(total) {
  if (!Number.isInteger(total) || total < 1) throw new Error("total must be a whole number of items, 1 or more");
  if (total <= 10) return total <= 1 ? [1] : [1, total];
  const rungs = [1, 10];
  for (let next = 100; next < total; next *= 10) rungs.push(next);
  rungs.push(total);
  return rungs.filter((r, i, a) => r <= total && a.indexOf(r) === i);
}

export function checkpointRung(rungs) {
  if (rungs.length <= 2) return null;
  return rungs[Math.min(rungs.length - 2, rungs.indexOf(100) === -1 ? rungs.length - 2 : rungs.indexOf(100))];
}

export function newState(total) {
  const rungs = ladder(total);
  return { total, rungs, checkpoint: checkpointRung(rungs), approved: false, receipts: [] };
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
  const last = state.receipts[state.receipts.length - 1];
  if (last && !last.passed) return { action: "fix", rung: last.rung, reasons: last.reasons, message: "the last rung failed; fix the cause and run rung " + last.rung + " again before climbing" };
  const passedRungs = state.receipts.filter((x) => x.passed).map((x) => x.rung);
  const rung = state.rungs.find((r) => !passedRungs.includes(r));
  if (rung == null) {
    const errored = state.receipts.filter((x) => x.passed).reduce((n, x) => n + x.errors, 0);
    return { action: "finished", errored, message: "every rung passed; " + done(state) + " of " + state.total + " items processed" + (errored ? "; " + errored + " of them errored and have no output: rerun those items or tell the user which ones are missing" : "") };
  }
  const processed = done(state);
  const size = Math.max(0, rung - processed);
  const due = state.checkpoint != null && passedRungs.includes(state.checkpoint) && !state.approved;
  if (due) return { action: "ask", rung, size, estimate: estimate(state), message: "checkpoint: show the user the receipts so far and the estimate for the remaining " + (state.total - processed) + " items, and ask once whether to run the rest" };
  return { action: "run", rung, size, message: "run the next " + size + " items (up to item " + rung + "), then record the rung" };
}

export function estimate(state) {
  const passed = state.receipts.filter((x) => x.passed);
  const items = passed.reduce((n, x) => n + x.processed, 0);
  const cost = passed.reduce((n, x) => n + (x.cost || 0), 0);
  const seconds = passed.reduce((n, x) => n + (x.seconds || 0), 0);
  const remaining = state.total - items;
  return {
    remaining,
    costPerItem: items ? cost / items : 0,
    remainingCost: items ? Math.round((cost / items) * remaining * 100) / 100 : null,
    remainingMinutes: items && seconds ? Math.round(((seconds / items) * remaining) / 60) : null,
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

function load(file) {
  if (!existsSync(file)) throw new Error("no state file at " + file + "; start with: ladder.mjs start --state " + file + " --total <items>");
  return JSON.parse(readFileSync(file, "utf8"));
}

function save(file, state) {
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file);
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
  return out;
}

const num = (v, name) => {
  const n = Number(v);
  if (v == null || !Number.isFinite(n) || n < 0) throw new Error("--" + name + " needs a number");
  return n;
};
const whole = (v, name) => {
  const n = num(v, name);
  if (!Number.isInteger(n)) throw new Error("--" + name + " needs a whole number");
  return n;
};

function main(argv) {
  const [cmd, ...rest] = argv;
  const f = flags(rest);
  const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
  try {
    if (cmd === "plan") return out({ rungs: ladder(whole(f.total, "total")), checkpoint: checkpointRung(ladder(whole(f.total, "total"))) }), 0;
    if (!f.state) throw new Error("--state <file> is required");
    if (cmd === "start") {
      if (existsSync(f.state)) throw new Error(f.state + " already exists; use next to resume");
      const s = newState(whole(f.total, "total"));
      save(f.state, s);
      return out({ rungs: s.rungs, checkpoint: s.checkpoint, next: next(s) }), 0;
    }
    const state = load(f.state);
    if (cmd === "next") return out(next(state)), 0;
    if (cmd === "approve") {
      save(f.state, { ...state, approved: true });
      return out({ approved: true, next: next({ ...state, approved: true }) }), 0;
    }
    if (cmd === "record") {
      const rung = f.rung ? whole(f.rung, "rung") : next(state).rung;
      const receipt = {
        rung,
        processed: whole(f.processed, "processed"),
        written: whole(f.written, "written"),
        errors: f.errors ? whole(f.errors, "errors") : 0,
        cost: f.cost ? num(f.cost, "cost") : 0,
        seconds: f.seconds ? num(f.seconds, "seconds") : 0,
        sampleOk: f["sample-ok"] === "yes" ? true : f["sample-ok"] === "no" ? false : null,
        note: f.note || "",
      };
      const r = record(state, receipt);
      save(f.state, r.state);
      out({ rung, passed: r.verdict.passed, reasons: r.verdict.reasons, next: next(r.state) });
      return r.verdict.passed ? 0 : 1;
    }
    if (cmd === "status") return out({ total: state.total, done: done(state), rungs: state.rungs, checkpoint: state.checkpoint, approved: state.approved, receipts: state.receipts, estimate: estimate(state), next: next(state) }), 0;
    throw new Error("unknown command " + cmd);
  } catch (e) {
    process.stderr.write("ladder.mjs: " + e.message + "\nusage: ladder.mjs plan --total N | start --state F --total N | next --state F | record --state F --processed N --written N [--errors N] [--cost USD] [--seconds S] --sample-ok yes|no [--note text] | approve --state F | status --state F\n");
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

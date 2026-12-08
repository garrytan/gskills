import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyState, line, loadRegistry, readVerdict, runGate } from "../../../skills/cron-script-first/scripts/gate.mjs";
import { firesPerDay, isIdle, parseCron, prompts, waste } from "../../../skills/cron-script-first/scripts/audit.mjs";

const GATE = join(import.meta.dir, "../../../skills/cron-script-first/scripts/gate.mjs");
const AUDIT = join(import.meta.dir, "../../../skills/cron-script-first/scripts/audit.mjs");

function registry(gates) {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  writeFileSync(join(dir, "gates.json"), JSON.stringify({ gates }));
  return dir;
}

describe("gate", () => {
  test("the shipped registry is empty and the example parses", () => {
    expect(loadRegistry(join(import.meta.dir, "../../../skills/cron-script-first/gates.json"))).toEqual({});
    const ex = loadRegistry(join(import.meta.dir, "../../../skills/cron-script-first/gates.example.json"));
    expect(Object.keys(ex)).toEqual(["inbox-sweep"]);
  });

  test("reads count and json verdicts from the last line", () => {
    expect(readVerdict("noise\n0\n", "count")).toEqual({ work: false, summary: "0 pending" });
    expect(readVerdict("3", "count").work).toBe(true);
    expect(readVerdict('log\n{"work":true,"summary":"2 new","key":"a1"}')).toEqual({ work: true, summary: "2 new", key: "a1" });
    expect(readVerdict('{"summary":"no work field"}')).toBeNull();
    expect(readVerdict("three", "count")).toBeNull();
  });

  test("quiet and busy gates", () => {
    expect(runGate("q", { command: ["node", "-e", "console.log(0)"], parse: "count" })).toEqual({ gate: "q", work: false, summary: "0 pending" });
    expect(runGate("b", { command: ["node", "-e", "console.log(JSON.stringify({work:true,summary:'1 new'}))"] })).toEqual({ gate: "b", work: true, summary: "1 new" });
  });

  test("fails open on error, bad output, timeout and a missing command", () => {
    for (const g of [
      { command: ["node", "-e", "process.exit(1)"] },
      { command: ["node", "-e", "console.log('hello')"] },
      { command: ["node", "-e", "setTimeout(()=>{}, 5000)"], timeoutSeconds: 1 },
      { command: ["definitely-not-a-command-xyz"] },
    ]) {
      const v = runGate("x", g);
      expect(v.work).toBe(true);
      expect(v.failOpen).toBe(true);
    }
    const thrown = runGate("x", { command: ["a"] }, { run: () => { throw new Error("boom"); } });
    expect(thrown.failOpen).toBe(true);
  });

  test("caps the timeout at 25 seconds", () => {
    let seen;
    runGate("x", { command: ["a"], timeoutSeconds: 600 }, { run: (c, a, o) => { seen = o.timeout; return { status: 0, stdout: "0" }; } });
    expect(seen).toBe(25000);
  });

  test("a repeated key reads as quiet and counts are kept", () => {
    let r = applyState({ gate: "g", work: true, summary: "x", key: "k1" }, undefined);
    expect(r.verdict.work).toBe(true);
    r = applyState({ gate: "g", work: true, summary: "x", key: "k1" }, r.state);
    expect(r.verdict.work).toBe(false);
    r = applyState({ gate: "g", work: true, summary: "x", key: "k2" }, r.state);
    expect(r.verdict.work).toBe(true);
    r = applyState({ gate: "g", work: false, summary: "quiet" }, r.state);
    expect(r.state.lastKey).toBeUndefined();
    r = applyState({ gate: "g", work: true, summary: "x", key: "k2" }, r.state);
    expect(r.verdict.work).toBe(true);
    r = applyState({ gate: "g", work: true, summary: "x", failOpen: true }, r.state);
    expect(r.state).toMatchObject({ evals: 6, fired: 4, quiet: 2, failOpen: 1 });
  });

  test("CLI prints one CRON_GATE line per gate, exit code mode and state", () => {
    const dir = registry({ quiet: { command: ["node", "-e", "console.log(0)"], parse: "count" }, busy: { command: ["node", "-e", "console.log(2)"], parse: "count" } });
    const reg = join(dir, "gates.json");
    const out = execFileSync("node", [GATE, "--registry", reg, "--all", "--state", join(dir, "s.json")], { encoding: "utf8" }).trim().split("\n");
    expect(out).toEqual([line({ gate: "quiet", work: false, summary: "0 pending" }), line({ gate: "busy", work: true, summary: "2 pending" })]);
    expect(JSON.parse(readFileSync(join(dir, "s.json"), "utf8")).busy.fired).toBe(1);
    expect(spawnSync("node", [GATE, "--registry", reg, "quiet", "--exit-code"]).status).toBe(1);
    expect(spawnSync("node", [GATE, "--registry", reg, "busy", "--exit-code"]).status).toBe(0);
    const unknown = execFileSync("node", [GATE, "--registry", reg, "nope"], { encoding: "utf8" });
    expect(unknown).toContain('"failOpen":true');
    writeFileSync(join(dir, "n.json"), "7");
    expect(spawnSync("node", [GATE, "--registry", reg, "busy", "--exit-code", "--state", join(dir, "n.json")]).status).toBe(0);
  });

  test("a gate that ignores SIGTERM is killed at its timeout and the job still runs", () => {
    const dir = registry({ stuck: { command: ["node", "-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], parse: "count", timeoutSeconds: 1 } });
    const t = Date.now();
    const r = spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "stuck", "--exit-code"], { encoding: "utf8", timeout: 20000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"failOpen":true');
    expect(Date.now() - t).toBeLessThan(15000);
  });

  test("rejects a malformed registry", () => {
    const dir = registry({ bad: { command: "node x.mjs" } });
    expect(() => loadRegistry(join(dir, "gates.json"))).toThrow(/array of strings/);
    expect(spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "--all"]).status).toBe(2);
    const open = spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "bad", "--exit-code"], { encoding: "utf8" });
    expect(open.status).toBe(0);
    expect(open.stdout).toContain('"failOpen":true');
    expect(spawnSync("node", [GATE, "--registry", join(dir, "missing.json"), "x", "--exit-code"]).status).toBe(0);
  });
});

describe("audit", () => {
  test("counts scheduled fires per day over a week", () => {
    expect(firesPerDay("*/15 * * * *")).toBe(96);
    expect(firesPerDay("0 9 * * *")).toBe(1);
    expect(firesPerDay("*/30 8-19 * * 1-5")).toBeCloseTo((24 * 5) / 7, 1);
    expect(firesPerDay("0 9 * * mon-fri")).toBeCloseTo(5 / 7, 2);
    expect(firesPerDay("0 6 1 * *")).toBeCloseTo(12 / 365, 5);
    expect(firesPerDay("0 0 * * 1-7")).toBe(1);
    expect(firesPerDay("@hourly")).toBe(24);
    expect(() => parseCron("* * *")).toThrow();
    expect(() => parseCron("61 * * * *")).toThrow();
  });

  test("silent is not idle: delivered or busy runs don't count", () => {
    expect(isIdle({ status: "ok", delivered: false, outputTokens: 200 })).toBe(true);
    expect(isIdle({ status: "ok", delivered: false, outputTokens: 4000 })).toBe(false);
    expect(isIdle({ status: "ok", delivered: true, outputTokens: 100 })).toBe(false);
    expect(isIdle({ status: "error", delivered: false, outputTokens: 10 })).toBe(false);
    expect(isIdle({ status: "ok", delivered: false })).toBeNull();
    expect(isIdle({ status: "ok", outputTokens: 10 })).toBeNull();
  });

  test("ranks jobs by idle runs per day and flags candidates", () => {
    const jobs = [{ name: "sweep", schedule: "*/15 * * * *" }, { name: "daily", schedule: "0 7 * * *" }, { name: "poster", schedule: "*/30 * * * *" }];
    const runs = [
      ...Array.from({ length: 10 }, (_, i) => ({ job: "sweep", status: "ok", delivered: i === 0, outputTokens: 100 })),
      { job: "daily", status: "ok", delivered: false, outputTokens: 50 },
      ...Array.from({ length: 10 }, () => ({ job: "poster", status: "ok", delivered: false, outputTokens: 5000 })),
    ];
    const rows = waste(jobs, runs);
    expect(rows[0]).toMatchObject({ job: "sweep", runsPerDay: 96, idleShare: 0.9, candidate: true });
    expect(rows.find((r) => r.job === "daily").candidate).toBe(false);
    expect(rows.find((r) => r.job === "poster")).toMatchObject({ idleShare: 0, candidate: false });
  });

  test("ranks prompts by length", () => {
    const rows = prompts([{ name: "a", prompt: "x".repeat(3500) }, { name: "b", prompt: "x".repeat(2500) }, { name: "c", prompt: "short" }, { name: "d" }]);
    expect(rows.map((r) => [r.job, r.flag])).toEqual([["a", "priority"], ["b", "candidate"], ["c", ""]]);
  });

  test("CLI prints a table", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: [{ name: "sweep", schedule: "*/15 * * * *" }] }));
    writeFileSync(join(dir, "runs.jsonl"), '{"job":"sweep","status":"ok","delivered":false,"outputTokens":10}\n');
    const out = execFileSync("node", [AUDIT, "waste", "--jobs", join(dir, "jobs.json"), "--runs", join(dir, "runs.jsonl")], { encoding: "utf8" });
    expect(out).toContain("| sweep | 96 | 1 | 100% | 96 | yes |");
  });
});

describe("gate state that can't be saved", () => {
  test("a repeated alert still fires when the gate state can't be saved", () => {
    const dir = registry({ alert: { command: ["node", "-e", "console.log(JSON.stringify({work:true,summary:'disk full',key:'k1'}))"] } });
    const state = join(dir, "s.json");
    writeFileSync(state, JSON.stringify({ alert: { evals: 3, quiet: 2, fired: 1, failOpen: 0, lastKey: "k1" } }));
    mkdirSync(state + ".tmp");
    const r = spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "alert", "--state", state], { encoding: "utf8" });
    expect(r.stdout.trim()).toBe(line({ gate: "alert", work: true, summary: "disk full", key: "k1" }));
    expect(r.stderr).toContain("could not save gate state");
  });

  test("preserves lastKey on failOpen, supports --no-commit and --quiet-code, fails open on empty --all --exit-code, and hardens audit inputs", () => {
    let r = applyState({ gate: "g", work: true, summary: "x", key: "k1" }, undefined);
    r = applyState({ gate: "g", work: true, summary: "timeout", failOpen: true }, r.state);
    expect(r.state.lastKey).toBe("k1");
    r = applyState({ gate: "g", work: true, summary: "x", key: "k1" }, r.state);
    expect(r.verdict.work).toBe(false);
    const emptyDir = registry({});
    const emptyRun = spawnSync("node", [GATE, "--registry", join(emptyDir, "gates.json"), "--all", "--exit-code"], { encoding: "utf8" });
    expect(emptyRun.status).toBe(0);
    expect(emptyRun.stdout).toContain('"failOpen":true');
    const dir = registry({ q: { command: ["node", "-e", "console.log(0)"], parse: "count" }, b: { command: ["node", "-e", "console.log(JSON.stringify({work:true,summary:'hit',key:'k9'}))"] } });
    const stateFile = join(dir, "st.json");
    expect(spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "q", "--exit-code", "--quiet-code", "10"]).status).toBe(10);
    expect(spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "b", "--state", stateFile, "--no-commit"]).status).toBe(0);
    const second = spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "b", "--state", stateFile], { encoding: "utf8" });
    expect(second.stdout).toContain('"work":true');
    expect(() => parseCron("*/15 -8 * * *")).toThrow();
    expect(() => parseCron("0/15/99 * * * *")).toThrow();
    expect(firesPerDay("@yearly")).toBeCloseTo(1 / 365, 5);
    const disabledRows = waste([{ name: "off", enabled: false, schedule: "*/15 * * * *" }], [{ job: "off", status: "ok", delivered: false, outputTokens: 10 }]);
    expect(disabledRows[0].candidate).toBe(false);
    const badFlag = spawnSync("node", [GATE, "--registry", join(dir, "gates.json"), "--no-comit"], { encoding: "utf8" });
    expect(badFlag.status).toBe(2);
    const ackRun = spawnSync("node", [GATE, "--state", stateFile, "--ack-key", "k-ack", "b"], { encoding: "utf8" });
    expect(ackRun.status).toBe(0);
    const statsRun = spawnSync("node", [GATE, "--state", stateFile, "--stats"], { encoding: "utf8" });
    expect(statsRun.status).toBe(0);
    expect(JSON.parse(statsRun.stdout)[0]).toHaveProperty("confirmedWork");
  });
});

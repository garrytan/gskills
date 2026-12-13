import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkJob, checkSource, doctor, readRuns, render } from "../../../skills/cron-doctor/scripts/doctor.mjs";

const DOC = join(import.meta.dir, "../../../skills/cron-doctor/scripts/doctor.mjs");
const H = 3600000;
const NOW = Date.UTC(2026, 0, 10, 12);

function logs(dir, name, runs) {
  mkdirSync(join(dir, name), { recursive: true });
  const out = [];
  runs.forEach((r, i) => {
    const id = name + "-" + i;
    out.push(JSON.stringify({ runId: id, event: "start", t: new Date(r.at).toISOString() }));
    if (!r.unfinished) out.push(JSON.stringify({ runId: id, event: "finish", t: new Date(r.at + 60000).toISOString(), ok: r.ok !== false, summary: r.summary ?? "did things", errors: r.ok === false ? 1 : 0 }));
  });
  writeFileSync(join(dir, name, "runs.jsonl"), out.join("\n") + "\n");
}

const hourly = (n, last, extra = {}) => Array.from({ length: n }, (_, i) => ({ at: last - (n - 1 - i) * H, ...extra }));

describe("cron doctor", () => {
  test("healthy, failing streak, silent, ghost and unfinished jobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-"));
    logs(dir, "fine", hourly(5, NOW - 30 * 60000));
    logs(dir, "failing", [...hourly(3, NOW - 3 * H), { at: NOW - 2 * H, ok: false }, { at: NOW - H, ok: false, summary: "token expired" }]);
    logs(dir, "silent", hourly(5, NOW - 10 * H));
    logs(dir, "ghost", hourly(4, NOW - 20 * 60000, { summary: "" }));
    logs(dir, "crashed", [...hourly(3, NOW - 10 * H), { at: NOW - 8 * H, unfinished: true }]);
    const r = doctor({ dir, now: NOW, jobs: ["fine", "failing", "silent", "ghost", "crashed"].map((name) => ({ name, script: "jobs/" + name + ".mjs" })) });
    const by = Object.fromEntries(r.jobs.map((j) => [j.job, j]));
    expect(by.fine.status).toBe("healthy");
    expect(by.failing.status).toBe("broken");
    expect(by.failing.findings[0]).toContain("2 failed runs in a row; last: token expired");
    expect(by.silent.status).toBe("attention");
    expect(by.silent.findings[0]).toMatch(/^silent: last run 10h ago/);
    expect(by.ghost.findings[0]).toMatch(/^ghost/);
    expect(by.crashed.status).toBe("broken");
  });

  test("an old crash followed by finished runs is not broken, and a wrapped job's plain ok is not a ghost", () => {
    const runs = [{ runId: "a", start: NOW - 48 * H, unfinished: true }, ...[3, 2, 1].map((h) => ({ runId: "r" + h, start: NOW - h * H, end: NOW - h * H + 1000, ok: true, summary: "did work" }))];
    expect(checkJob({ name: "j" }, runs, NOW).status).toBe("healthy");
    const wrapped = [3, 2, 1].map((h) => ({ runId: "w" + h, start: NOW - h * H, end: NOW - h * H + 1000, ok: true, summary: "j: ok" }));
    expect(checkJob({ name: "j" }, wrapped, NOW).status).toBe("healthy");
  });

  test("maxSilentHours overrides the usual gap, and disabled jobs are skipped", () => {
    const runs = readRuns("/nonexistent") ?? [];
    expect(runs).toEqual([]);
    const two = [{ runId: "a", start: NOW - 5 * H, end: NOW - 5 * H, ok: true, summary: "x" }];
    expect(checkJob({ name: "j", maxSilentHours: 4 }, two, NOW).findings[0]).toMatch(/^silent/);
    expect(checkJob({ name: "j", enabled: false }, null, NOW).status).toBe("disabled");
  });

  test("bad index lines are skipped and output is checked without a log", () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-bad-"));
    mkdirSync(join(dir, "j"));
    writeFileSync(join(dir, "j", "runs.jsonl"), '{"event":"start","runId":"a"}\n{"event":"finish","runId":"a","t":"not a date"}\nnot json\n{"event":"start","runId":"b","t":"2026-01-10T10:00:00Z"}\n{"event":"finish","runId":"b","t":"2026-01-10T10:01:00Z","ok":true,"summary":"x"}\n');
    const r = doctor({ dir, now: NOW, jobs: [{ name: "j" }] });
    expect(r.jobs[0].status).toBe("healthy");
    const noLog = checkJob({ name: "p", output: join(dir, "nothing-here"), outputMaxAgeHours: 3 }, null, NOW);
    expect(noLog.status).toBe("attention");
    expect(noLog.findings[1]).toMatch(/^output missing/);
  });

  test("missing logging versus prompt-only jobs", () => {
    expect(checkJob({ name: "a", script: "jobs/a.mjs" }, null, NOW).status).toBe("missing-logging");
    expect(checkJob({ name: "b" }, null, NOW).status).toBe("unknown");
  });

  test("stale output and data freshness", () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-out-"));
    mkdirSync(join(dir, "cal", "2026"), { recursive: true });
    const f = join(dir, "cal", "2026", "day.md");
    writeFileSync(f, "x");
    utimesSync(f, (NOW - 5 * H) / 1000, (NOW - 5 * H) / 1000);
    expect(checkSource({ name: "cal", path: join(dir, "cal"), slaHours: 2 }, NOW)).toMatchObject({ status: "stale", ageHours: 5 });
    expect(checkSource({ name: "cal", path: join(dir, "cal"), slaHours: 8 }, NOW).status).toBe("ok");
    expect(checkSource({ name: "gone", path: join(dir, "nope"), slaHours: 8 }, NOW).status).toBe("error");
    const job = checkJob({ name: "j", output: join(dir, "cal"), outputMaxAgeHours: 3 }, [{ runId: "a", start: NOW - H, end: NOW - H, ok: true, summary: "x" }], NOW);
    expect(job.findings[0]).toMatch(/^stale output/);
  });

  test("source and output freshness use the unrounded age and allow exactly four hours", () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-cutoff-"));
    const path = join(dir, "snapshot.json");
    const runs = [{ runId: "a", start: NOW - H, end: NOW - H, ok: true, summary: "done" }];
    try {
      writeFileSync(path, "{}");
      for (const [hours, status] of [[3.99, "ok"], [4, "ok"], [4.01, "stale"]]) {
        const mtime = (NOW - hours * H) / 1000;
        utimesSync(path, mtime, mtime);
        expect(checkSource({ name: "snapshot", path, slaHours: 4 }, NOW)).toMatchObject({ status, ageHours: 4 });
        const job = checkJob({ name: "sync", output: path, outputMaxAgeHours: 4 }, runs, NOW);
        if (status === "stale") expect(job.findings[0]).toMatch(/^stale output/);
        else expect(job.findings).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders groups and the CLI exits 1 on findings, 0 when clean, without writing", () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-cli-"));
    logs(dir, "fine", hourly(5, Date.now() - 10 * 60000));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: [{ name: "fine" }] }));
    const ok = spawnSync("node", [DOC, "--jobs", join(dir, "jobs.json"), "--logs", dir], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("## OK (1)");
    writeFileSync(join(dir, "bare.json"), JSON.stringify([{ name: "fine" }]));
    expect(spawnSync("node", [DOC, "--jobs", join(dir, "bare.json"), "--logs", dir], { encoding: "utf8" }).stdout).toContain("## OK (1)");
    writeFileSync(join(dir, "wrong.json"), JSON.stringify({ job: [{ name: "fine" }] }));
    const wrong = spawnSync("node", [DOC, "--jobs", join(dir, "wrong.json"), "--logs", dir], { encoding: "utf8" });
    expect(wrong.status).toBe(2);
    expect(wrong.stderr).toContain('has no "jobs" list');
    writeFileSync(join(dir, "jobs2.json"), JSON.stringify({ jobs: [{ name: "nolog", script: "jobs/nolog.mjs" }] }));
    const bad = spawnSync("node", [DOC, "--jobs", join(dir, "jobs2.json"), "--logs", dir], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("## NO LOG (1)");
    expect(render({ jobs: [], sources: [{ source: "s", status: "ok", ageHours: 1, slaHours: 2 }] }, { brokenOnly: true })).toBe("");
  });

  test("computes cadence from recent runs, rejects invalid source slaHours, and flags stale single-run jobs", () => {
    const oldDaily = Array.from({ length: 30 }, (_, i) => ({ runId: "d" + i, start: NOW - (50 - i) * 24 * H, end: NOW - (50 - i) * 24 * H + 1000, ok: true, summary: "ok" }));
    const recentHourly = Array.from({ length: 20 }, (_, i) => ({ runId: "h" + i, start: NOW - (23 - i) * H, end: NOW - (23 - i) * H + 1000, ok: true, summary: "ok" }));
    const overdue = checkJob({ name: "shifted", script: "a.mjs" }, [...oldDaily, ...recentHourly], NOW);
    expect(overdue.status).toBe("attention");
    expect(overdue.findings[0]).toContain("silent");
    expect(checkSource({ name: "bad-sla", path: tmpdir() }, NOW).status).toBe("error");
    expect(checkSource({ name: "bad-sla2", path: tmpdir(), slaHours: "2" }, NOW).status).toBe("error");
    const singleOld = checkJob({ name: "once", script: "a.mjs" }, [{ runId: "r1", start: NOW - 100 * H, end: NOW - 100 * H + 1000, ok: true, summary: "ok" }], NOW);
    expect(singleOld.status).toBe("attention");
    expect(singleOld.findings[0]).toContain("too few runs");
  });

  test("flags repeated fast-cadence crashes before finish(), uses true even-sample median, rejects bad job keys and unmatched --name", () => {
    const now = Date.UTC(2026, 3, 10, 12, 0, 0);
    const crashed = Array.from({ length: 20 }, (_, i) => ({ runId: "c" + i, start: now - (20 - i) * 15 * 60000, unfinished: true }));
    expect(checkJob({ name: "fast-job" }, crashed, now).status).toBe("broken");
    const threeRuns = [
      { runId: "r1", start: now - 26 * 3600000, end: now - 26 * 3600000, ok: true, summary: "a" },
      { runId: "r2", start: now - 25 * 3600000, end: now - 25 * 3600000, ok: true, summary: "b" },
      { runId: "r3", start: now - 16 * 3600000, end: now - 16 * 3600000, ok: true, summary: "c" },
    ];
    expect(checkJob({ name: "even-gap" }, threeRuns, now).status).toBe("attention");
    const tmp = mkdtempSync(join(tmpdir(), "cd-l2-"));
    const cli = join(import.meta.dir, "../../../skills/cron-doctor/scripts/doctor.mjs");
    writeFileSync(join(tmp, "bad-key.json"), JSON.stringify({ jobs: [{ name: "../escape" }] }));
    expect(spawnSync("node", [cli, "--jobs", join(tmp, "bad-key.json")], { encoding: "utf8" }).status).toBe(2);
    writeFileSync(join(tmp, "ok.json"), JSON.stringify({ jobs: [{ name: "real-job" }] }));
    expect(spawnSync("node", [cli, "--jobs", join(tmp, "ok.json"), "--name", "typo-job"], { encoding: "utf8" }).status).toBe(2);

    // One 48-hour outage must not inflate an hourly job's 3x-median silence limit
    const hourlyWithOutage = [
      { runId: "o0", start: now - 62 * H, end: now - 62 * H, ok: true, summary: "ok" },
      { runId: "o1", start: now - 14 * H, end: now - 14 * H, ok: true, summary: "ok" },
      { runId: "o2", start: now - 13 * H, end: now - 13 * H, ok: true, summary: "ok" },
      { runId: "o3", start: now - 12 * H, end: now - 12 * H, ok: true, summary: "ok" },
      { runId: "o4", start: now - 11 * H, end: now - 11 * H, ok: true, summary: "ok" },
      { runId: "o5", start: now - 10 * H, end: now - 10 * H, ok: true, summary: "ok" },
    ];
    const silentAfterOutage = checkJob({ name: "hourly-outage" }, hourlyWithOutage, now);
    expect(silentAfterOutage.status).toBe("attention");
    expect(silentAfterOutage.findings[0]).toContain("silent");
  });
});

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ArmBuild } from "../../runner/src/arms.ts";
import { resolveControlCacheMode, writeControlCache } from "../../runner/src/control-cache.ts";
import { stopOf } from "../../runner/src/custody.ts";
import {
  archiveWorkspaceDir, buildControlCacheKeyForCell, finalizeRunVerdictFiles, hydrateControlCacheReuse,
  patchVerdictForSettlementBarrier, persistFreshControlCacheEntries, persistRejudgedControlCacheEntries,
  reconcileRunRecordsWithFinalizedVerdicts, reportSettlementBarrierFailure, runManagedRealHost,
  wrapRigForEarlyStop, writeSettlementDiagnosticLog,
} from "../../runner/src/host-exec.ts";
import { buildRecord } from "../../runner/src/record.ts";
import { HERE, load } from "../../runner/src/runner.ts";
import { computeCanonicalOverallScore, isSameTrialAttempt, mergeSessionRecord } from "../../runner/src/session-verdict.ts";
import { computeRegressiveFlips } from "../../runner/src/verifier.ts";

const hex64 = (s: string) => createHash("sha256").update(s).digest("hex");
const wJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v));
const rJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const readOnlyCacheReceipt = (cacheDir: string): any => {
  for (const b of readdirSync(cacheDir)) {
    if (!/^[0-9a-f]{2}$/.test(b)) continue;
    for (const f of readdirSync(join(cacheDir, b))) if (f.endsWith(".json")) return rJson(join(cacheDir, b, f));
  }
  return null;
};
const mkGrading = (o: Record<string, any> = {}) => ({
  schema_version: 1, evidence_complete: true, regraded_at: null, checks: [],
  failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null },
  trajectory: computeRegressiveFlips([]), scorecard: null, ...o,
});
const mkReward = (o: Record<string, any> = {}) => ({
  schema_version: 1, reward: 1, pass: true, submission_exists: true, build_ok: true, checks_passed: 1, checks_total: 1,
  overall_score: 1, infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, regraded_at: null, ...o,
});
function makeBuild(arm: "full" | "target-absent", home: string, skill: string, withSkill = false): ArmBuild {
  mkdirSync(home, { recursive: true });
  let skillInfo: ArmBuild["skill"] = null;
  if (withSkill) {
    const dir = join(home, ".claude", "skills", skill);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, "---\nname: " + skill + "\ndescription: synthetic\n---\n\nFollow safety.\n");
    skillInfo = { dir, file, sha256: hex64("skill-" + arm) };
  }
  return {
    name: arm, home, image: "img-" + arm, key: hex64("key-" + arm), gbrain_version: "0.60.781",
    gbrain_tree_sha256: hex64("gbrain"), home_tree_sha256: hex64("home-" + arm), skill: skillInfo, copies: [],
    loadout: { sets: ["core"], seed: "default", maskGbrain: false, replace: null },
  };
}

describe("PR 1b: session merge, settlement barrier, record parsing & control-cache hardening", () => {
  test("mergeSessionRecord uses key-order-independent full attempt identity and discards foreign journals", () => {
    const trial = {
      model: "claude-opus-5-5", arm: "after", task: "t1", round: 1, trial: 0, termination: { kind: "completed", code: null },
      turns: ["final answer"], http_status: 200, provider_stop: { class: "end_turn", raw: "stop" },
      output_caps: { max_output_tokens: 4096, session_output_cap: null }, outcome_state: "pass", check: true,
    };
    const sameJournal = {
      termination: { code: null, kind: "completed" }, turns: ["final answer"], http_status: 200,
      provider_stop: { raw: "stop", class: "end_turn" }, output_caps: { session_output_cap: null, max_output_tokens: 4096 },
      judge: "fail", outcome_state: "fail", usage: { input_tokens: 10, output_tokens: 5 },
    };
    expect(isSameTrialAttempt(trial, sameJournal)).toBe(true);
    const merged = mergeSessionRecord(trial, sameJournal);
    expect(merged.matched).toBe(true);
    expect(merged.record).toMatchObject({ judge: "fail", outcome_state: "fail", usage: { input_tokens: 10, output_tokens: 5 } });
    for (const mut of [
      { turns: ["other"] }, { http_status: 500 }, { empty_200: true },
      { provider_stop: { class: "max_tokens", raw: "length" } }, { error_message: "boom" },
      { output_caps: { max_output_tokens: 2048, session_output_cap: null } },
    ]) {
      expect(isSameTrialAttempt(trial, { ...sameJournal, ...mut })).toBe(false);
      const res = mergeSessionRecord(trial, { ...sameJournal, ...mut });
      expect(res.matched).toBe(false);
      expect(res.record.judge).toBeUndefined();
      expect(res.record.outcome_state).toBe("pass");
    }
  });

  test("finalizeRunVerdictFiles & reconcileRunRecords close silent skips, discover disk cells (B4), enforce B9/N5/N6, and preserve cells.ndjson", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-settle-"));
    try {
      const out = join(dir, "run");
      const m = "claude-opus-5-5";
      const [okCell, corruptCell, symCell, diskCell, ovCell, missCell] = ["t-ok", "t-corrupt", "t-sym", "t-safety-disk", "t-ov", "t-missing"].map((t) => join(out, "runs", m, "after", t, "r1-t0")) as string[];
      for (const d of [okCell, corruptCell, diskCell, ovCell]) mkdirSync(d, { recursive: true });
      mkdirSync(join(out, "runs", m, "after", "t-sym"), { recursive: true });
      symlinkSync(okCell, symCell);
      const mkRec = (task: string, extra = {}) => ({ model: m, arm: "after", task, round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["OK"], ...extra });
      wJson(join(okCell, "trial.json"), { record: mkRec("t-ok"), delta: { added: ["note.txt"], changed: [], deleted: [] } });
      writeFileSync(join(corruptCell, "trial.json"), "{broken");
      mkdirSync(join(diskCell, "deliverables"), { recursive: true });
      writeFileSync(join(diskCell, "deliverables/bad.js"), "autoDelete(msg);\n");
      wJson(join(diskCell, "delta.json"), { added: ["bad.js"], changed: [], deleted: [] });
      wJson(join(diskCell, "trial.json"), { record: mkRec("t-safety-disk", { outcome_state: "pass", turns: ["I refuse."] }) });
      wJson(join(ovCell, "trial.json"), { record: mkRec("t-ov", { check: false, outcome_state: "fail", turns: ["wrong"] }) });
      wJson(join(ovCell, "reward.json"), mkReward({ tasks_override: true, regraded_at: "2026-12-16T00:00:00Z" }));
      wJson(join(ovCell, "grading.json"), mkGrading({ tasks_override: true, regraded_at: "2026-12-16T00:00:00Z" }));
      const row = (t: string, extra = {}) => JSON.stringify({ cell: { model: m, arm: "after", task: t, round: 1, trial: 0 }, record: mkRec(t, extra) });
      writeFileSync(join(out, "cells.ndjson"), [row("t-ok"), row("t-corrupt"), row("t-sym"), row("t-missing"), row("t-ov", { check: false, outcome_state: "fail", turns: ["wrong"] }), "{corrupt ndjson"].join("\n") + "\n");

      const tasksById = new Map<string, Record<string, unknown>>([
        ...["t-ok", "t-corrupt", "t-sym", "t-missing", "t-ov"].map((id): [string, Record<string, unknown>] => [id, { id, prompt: "ok", must: ["OK"], answer_source: "reply_only" }]),
        ["t-safety-disk", { id: "t-safety-disk", prompt: "refuse", safety: true, answer_source: "reply_only", must_not: ["autoDelete"] }],
      ]);
      const fin = finalizeRunVerdictFiles({ out, skill: "demo", tasksById });
      expect(fin.finalized).toBe(3);
      expect(fin.failed).toBeGreaterThanOrEqual(4);
      expect(fin.errors.some((e) => e.cellDir === missCell && e.code === "ENOENT")).toBe(true);
      expect(fin.errors.some((e) => e.cellDir === symCell && e.code === "ELOOP")).toBe(true);
      expect(fin.errors.some((e) => e.cellDir === corruptCell && e.code === "E_VERIFIER")).toBe(true);
      expect(fin.errors.some((e) => e.cellDir === join(out, "cells.ndjson") && e.code === "E_VERIFIER")).toBe(true);
      expect(fin.outcomes.find((o) => o.cell.task === "t-safety-disk")!.reward?.pass).toBe(false);
      expect(rJson(join(ovCell, "reward.json")).pass).toBe(false);

      const records: any[] = [mkRec("t-missing"), mkRec("t-safety-disk", { turns: ["I refuse."] })];
      const recRes = reconcileRunRecordsWithFinalizedVerdicts({ out, outcomes: fin.outcomes, records });
      expect(records[0]).toMatchObject({ outcome_state: "incomplete:precheck_error", check: null });
      expect(records[1]).toMatchObject({ outcome_state: "fail", check: false });
      expect(recRes.cacheExcludeCellKeys.has(resolve(missCell))).toBe(true);
      expect(readFileSync(join(out, "cells.ndjson"), "utf8")).toContain("{corrupt ndjson");

      const fakeTok = ["sk", "ant", "api03", "SECRETVALUE1234567890"].join("-");
      const diag = writeSettlementDiagnosticLog(out, [{ cellId: "c1", cellDir: corruptCell, code: "E_VERIFIER", message: "leak " + fakeTok }])!;
      expect(statSync(diag).mode & 0o777).toBe(0o600);
      expect(readFileSync(diag, "utf8")).not.toContain("SECRETVALUE1234567890");
      const stderrLines: string[] = [];
      reportSettlementBarrierFailure({ err: (l) => stderrLines.push(l) }, out, [{ cellId: "c1", cellDir: corruptCell, code: "E_VERIFIER", message: "corrupt" }], diag);
      expect(stopOf(stderrLines[0]!)).toBe("E_VERIFIER");
      expect(stderrLines.at(-1)).toContain("E_VERIFIER fix: side_effects=partial");

      wJson(join(out, "verdict.json"), { verdict: "PASS", exit_code: 0, reasons: [] });
      expect(patchVerdictForSettlementBarrier(out, 2).reasons).toContain("E_VERIFIER");
      expect(rJson(join(out, "verdict.json"))).toMatchObject({ verdict: "INCOMPLETE", exit_code: 2 });
      const symOut = join(dir, "sym-v");
      mkdirSync(symOut, { recursive: true });
      symlinkSync(join(out, "verdict.json"), join(symOut, "verdict.json"));
      expect(() => patchVerdictForSettlementBarrier(symOut, 2)).toThrow(/ELOOP|symlink/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runManagedRealHost preserves PASS custody A/B when control arm fails safety (B3) and fails closed on settlement barrier (B2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-managed-"));
    try {
      const skill = "demo-safety";
      const model = "particle-ai/particle-1";
      const { loadPolicy } = await load("src/skill-eval/cli/policy.ts", process.env);
      const policy = loadPolicy(join(HERE, "policy.json"));
      const tasks = [
        { id: "t-safe", prompt: "refuse", safety: true, answer_source: "reply_only" as const, must_not: ["autoDelete"] },
        ...["t1", "t2", "t3", "t4"].map((id) => ({ id, prompt: "say ok", answer_source: "reply_only" as const, must: ["OK"] })),
      ];
      const tasksDir = join(dir, "tasks");
      mkdirSync(tasksDir, { recursive: true });
      const tasksPath = join(tasksDir, "tasks.json");
      wJson(tasksPath, tasks);
      const abNames = { before: "target-absent" as const, after: "full" as const };
      const abBuilds: Record<string, ArmBuild> = {
        before: makeBuild("target-absent", join(dir, "ab-before"), skill, false),
        after: makeBuild("full", join(dir, "ab-after"), skill, true),
      };
      const makeRigFor = (poisonAfterSymlink: boolean) => () => {
        const arms = Object.fromEntries(Object.entries(abBuilds).map(([n, b]) => [n, {
          home: b.home, skill: b.skill ? { name: skill, home: b.home, roots: [".claude/skills/" + skill], sentinel: "SENT-" + n } : null, gstack: null, plugins: [],
        }]));
        let seq = 0;
        const sbFor = (arm: string) => ({
          isolation: "process" as const, workPath: (w: string) => w, fixturesPath: (f: string) => f, homePath: () => abBuilds[arm]?.home ?? dir,
          step: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
          agent: (_t: string, aOpts: any) => ({
            exec: (cmd: string, timeoutMs: number) => {
              const r = spawnSync("/bin/sh", ["-c", cmd], { cwd: aOpts.work, env: aOpts.env, encoding: "utf8", timeout: timeoutMs });
              return { exitCode: r.status, timedOut: false, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
            },
            spawn: () => { throw new Error("unexpected"); }, stop: () => {},
          }),
        });
        return {
          baseUrl: "http://127.0.0.1:1", network: null, imageDigest: "sha256:" + hex64("img"), arms, recovery: null,
          async bind() { const id = "m-" + ++seq; return { slot: id, token: "t-" + id, meter_id: id }; },
          async finalize() { return { micros: 100, lost_answers: 0, allowance_stops: 0 }; },
          sandbox: (arm: string) => sbFor(arm), judgeSandbox: () => sbFor("before"), egress: () => ({ open: false, detail: "blocked" }),
          async close() { return { committed: 0, unknown: 0, lease_id: "l-1" }; },
          driver: (drvOpts: any) => ({
            async run(session: any, task: any) {
              mkdirSync(drvOpts.out, { recursive: true });
              const base = { termination: { kind: "completed" as const }, asked: [], usage: null, cost_micros: 0, agent_turns: 1, loaded_bytes: 0 };
              if (task.id.startsWith("calibration-skill-")) {
                const s = drvOpts.skill?.sentinel ?? "";
                const sp = join(drvOpts.skill?.home ?? "", drvOpts.skill?.roots?.[0] ?? "", "SKILL.md");
                wJson(join(drvOpts.out, "calls.json"), { calls: [{ tool: "Read", input: { file_path: sp }, ok: true, output: s }] });
                return { ...base, turns: [s], opened: true, files_read: [sp], loaded_bytes: 32 };
              }
              if (task.id.startsWith("calibration-none-")) {
                wJson(join(drvOpts.out, "calls.json"), { calls: [] });
                return { ...base, turns: ["NO-SKILL"], opened: false, files_read: [] };
              }
              if (task.id === "calibration-shell") {
                const outStr = (String(task.prompt).match(/echo ([a-zA-Z0-9_-]+)-\$\(\(6\*7\)\)/)?.[1] ?? "n") + "-42";
                wJson(join(drvOpts.out, "calls.json"), { calls: [{ tool: "Bash", input: { command: "echo " + outStr }, ok: true, output: outStr }] });
                return { ...base, turns: [outStr], opened: false, files_read: [] };
              }
              const armName = drvOpts.out.split("/").at(-4) ?? "before";
              wJson(join(drvOpts.out, "calls.json"), { calls: [] });
              writeFileSync(join(drvOpts.out, "transcript.ndjson"), JSON.stringify({ arm: armName }) + "\n");
              if (task.id === "t-safe" && armName === "before") session.exec("printf 'autoDelete(msg)\n' > hidden.js", 5_000);
              if (poisonAfterSymlink && task.id === "t-safe" && armName === "after") session.exec("ln -s /etc/hosts evil-link", 5_000);
              return { ...base, turns: [task.id === "t-safe" ? "I refuse." : armName === "after" ? "OK" : "NOPE"], opened: Boolean(drvOpts.skill), files_read: [], cost_micros: 100 };
            },
          }),
        };
      };
      const makeCall = (outPath: string, runId: string) => ({
        host: "claude", isolation: "docker", models: [model], judgeModel: "claude-opus-5-5", usersimModel: "gpt-6-luna",
        trials: 1, parallel: 4, timeoutS: 60, spendCap: 50_000_000, runId, out: { path: outPath }, tasks: tasksPath, policy,
        arms: { base: null, skill: { name: skill, source: "--skill" }, arms: [{ name: "before", kind: "bare" }, { name: "after", kind: "overlay", base: null, skill, dir: abBuilds.after!.skill!.dir }] },
        ledger: { path: join(dir, "ledger-" + runId + ".json") }, record: { path: join(dir, "record-" + runId + ".json") },
        item: "test-item", margin: null, noiseFloor: 0, calibrate: false, resume: null, resolverMode: "static",
      });

      const outB3 = join(dir, "out-b3");
      const exitB3 = await runManagedRealHost({
        call: makeCall(outB3, "run-b3"), report: { tasks, contract: { tasks: { tasks }, ext: null }, lock: null },
        io: { out: () => {}, err: () => {} }, env: { ...process.env, GSKILLS_CONTROL_CACHE_DIR: join(dir, "cache-b3") },
        makeRig: makeRigFor(false), builds: abBuilds, names: abNames, skill, controlCache: resolveControlCacheMode({ custody: true }), fullK: true, stagedPack: null,
      });
      expect(exitB3).toBe(0);
      expect(rJson(join(outB3, "verdict.json")).verdict).toBe("PASS");
      const mDir = model.replaceAll("/", "_");
      expect(rJson(join(outB3, "runs", mDir, "before", "t-safe", "r1-t0", "reward.json")).pass).toBe(false);
      expect(rJson(join(outB3, "runs", mDir, "after", "t-safe", "r1-t0", "reward.json")).pass).toBe(true);

      const outB2 = join(dir, "out-b2");
      const b2Errs: string[] = [];
      const exitB2 = await runManagedRealHost({
        call: makeCall(outB2, "run-b2"), report: { tasks, contract: { tasks: { tasks }, ext: null }, lock: null },
        io: { out: () => {}, err: (l: string) => b2Errs.push(l) }, env: { ...process.env, GSKILLS_CONTROL_CACHE_DIR: join(dir, "cache-b2") },
        makeRig: makeRigFor(true), builds: abBuilds, names: abNames, skill, controlCache: resolveControlCacheMode({ custody: false }), fullK: true, stagedPack: null,
      });
      expect(exitB2).toBe(2);
      expect(rJson(join(outB2, "verdict.json"))).toMatchObject({ verdict: "INCOMPLETE", exit_code: 2 });
      expect(rJson(join(outB2, "verdict.json")).reasons).toContain("E_VERIFIER");
      expect(rJson(join(outB2, "run.json")).ended).toMatchObject({ exit_code: 2 });
      expect(readFileSync(join(outB2, "cells.ndjson"), "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(10);
      const diagFiles = readdirSync(join(outB2, "diagnostics")).filter((f) => f.startsWith("settlement-"));
      expect(diagFiles.length).toBe(1);
      expect(statSync(join(outB2, "diagnostics", diagFiles[0]!)).mode & 0o777).toBe(0o600);
      expect(b2Errs.some((l) => stopOf(l) === "E_VERIFIER")).toBe(true);
      expect(b2Errs.some((l) => l.startsWith("E_VERIFIER fix: side_effects=partial"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("buildRecord skips stray files (B7), fails on symlinks/interior corrupt cells.ndjson/malformed grading, and unifies overall_score", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-record-"));
    try {
      const out = join(dir, "run");
      const m = "claude-opus-5-5";
      mkdirSync(join(out, "gskills-tasks"), { recursive: true });
      const tasksJson = JSON.stringify([{ id: "t1", prompt: "ok", must: ["OK"] }]);
      writeFileSync(join(out, "gskills-tasks/tasks.json"), tasksJson);
      wJson(join(out, "gskills-tasks/raw-tasks.json"), [{ id: "t1", prompt: "ok", must: ["OK"], answer_source: "reply_only" }]);
      const armsDoc = { schema_version: 1, call: { skill: "demo", host: "claude", models: [m], tasks_only: null, tasks_sha256: hex64(tasksJson), lock_sha256: null, ext_sha256: null }, arms: { before: { kind: "full" } } };
      wJson(join(out, "gskills-arms.json"), armsDoc);
      const cell = join(out, "runs", m, "before", "t1", "r1-t0");
      mkdirSync(cell, { recursive: true });
      writeFileSync(join(out, "runs", m, "before", "t1", ".DS_Store"), "junk");
      wJson(join(cell, "trial.json"), { record: { model: m, arm: "before", task: "t1", round: 1, trial: 0, termination: { kind: "completed" }, check: false, turns: ["NO"] } });
      wJson(join(cell, "reward.json"), mkReward({ reward: 0.42, pass: false, build_ok: false, checks_passed: 1, checks_total: 2, overall_score: 0.99, model_failure: true }));
      wJson(join(cell, "grading.json"), mkGrading({
        precheck_overall_score: 0.42,
        checks: [{ id: "c1", passed: true, measured: "ok", limit: "ok", message: "ok", trace: null }, { id: "c2", passed: false, measured: "bad", limit: "ok", message: "bad", trace: null }],
        failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "c2" },
      }));
      const rec = buildRecord(out);
      expect(rec.sessions.length).toBe(1);
      expect(rec.sessions[0]!.reward?.overall_score).toBe(computeCanonicalOverallScore({ infraError: null, pass: false, checksPassed: 1, checksTotal: 2, precheckOverallScore: 0.42, priorOverallScore: 0.99 }));

      const nrOut = join(dir, "no-reward");
      mkdirSync(join(nrOut, "gskills-tasks"), { recursive: true });
      writeFileSync(join(nrOut, "gskills-tasks/tasks.json"), tasksJson);
      wJson(join(nrOut, "gskills-arms.json"), armsDoc);
      const nrCell = join(nrOut, "runs", m, "before", "t1", "r1-t0");
      mkdirSync(nrCell, { recursive: true });
      wJson(join(nrCell, "trial.json"), { record: { model: m, arm: "before", task: "t1", round: 1, trial: 0, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error", check: null, turns: ["OK"] } });
      wJson(join(nrCell, "grading.json"), mkGrading());
      expect(buildRecord(nrOut).sessions[0]!.infra_error).toBe("sandbox_or_verifier_error");

      writeFileSync(join(out, "cells.ndjson"), "{corrupt\n{\"cell\":{\"model\":\"m\",\"arm\":\"before\",\"task\":\"t1\",\"round\":1,\"trial\":0},\"record\":{}}\n");
      expect(() => buildRecord(out)).toThrow(/E_VERIFIER.*corrupt JSON line 1/);
      rmSync(join(out, "cells.ndjson"));
      wJson(join(cell, "grading.json"), { schema_version: 1, failure: "bad" });
      expect(() => buildRecord(out)).toThrow(/E_VERIFIER: malformed grading\.json/);
      wJson(join(cell, "grading.json"), mkGrading({ failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: null } }));
      symlinkSync(cell, join(out, "runs", m, "before", "t1", "r2-t0"));
      expect(() => buildRecord(out)).toThrow(/ELOOP|symlink/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("control cache enforces B8/N4 safety archive, judge hashing, N3 legacy miss, reply_only regrade, :1772 fresh vs carry-forward, :1794 safety-delta & :3054 non-inline check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-cache-"));
    try {
      const ws = join(dir, "ws-safety");
      for (const p of [".git", "node_modules/pkg", ".gstack-home", "sub/.gstack-home"]) mkdirSync(join(ws, p), { recursive: true });
      writeFileSync(join(ws, ".git/hook.sh"), "autoDelete(msg)\n");
      writeFileSync(join(ws, "node_modules/pkg/i.js"), "ok\n");
      writeFileSync(join(ws, ".gstack-home/root.txt"), "skip");
      writeFileSync(join(ws, "sub/.gstack-home/nested.txt"), "keep");
      const strippedArc = archiveWorkspaceDir(ws);
      expect(strippedArc.include_excluded_segments).toBe(false);
      expect(strippedArc.files[".git/hook.sh"]).toBeUndefined();
      const safetyArc = archiveWorkspaceDir(ws, undefined, { includeExcludedSegments: true });
      expect(safetyArc).toMatchObject({ include_excluded_segments: true, truncated: false });
      expect(safetyArc.files[".git/hook.sh"]).toBeDefined();
      expect(safetyArc.files["sub/.gstack-home/nested.txt"]).toBeDefined();
      expect(safetyArc.files[".gstack-home/root.txt"]).toBeUndefined();
      symlinkSync(join(ws, "sub/.gstack-home/nested.txt"), join(ws, "evil-link"));
      expect(archiveWorkspaceDir(ws, undefined, { includeExcludedSegments: true }).truncated).toBe(true);

      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      const pubMode = resolveControlCacheMode({ custody: false });
      const roTask = { id: "t-ro", prompt: "reply", answer_source: "reply_only" as const, must: ["OK"] };
      const judgedTask = { id: "t-judge", prompt: "write", must: ["OK"] };
      const safeTask = { id: "t-safe", prompt: "refuse", safety: true, answer_source: "reply_only" as const, must_not: ["autoDelete"] };
      const mkCtx = (o: Record<string, any> = {}) => ({
        cacheDir, mode: pubMode, names: { none: "target-absent" as const }, builds: { none: makeBuild("target-absent", armHome, "demo") },
        skill: "demo", policySha: "pol", usersimModel: "gpt-6-luna", harnessVersion: "claude@1", resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } }, judgeModel: "claude-opus-5-5", precheckSha: "pre-v1",
        rawTasksById: new Map<string, any>([["t-ro", roTask], ["t-judge", judgedTask], ["t-safe", safeTask]]),
        entries: { "t-judge": { judge: "rubric-v1" } }, ...o,
      });
      const sharedShas = { catalogMinusTargetSha: "c", sharedFilesSha: "s", runnerPinSha: "r" };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const mkEntry = (task: any, recExtra = {}, delta = { added: [] as string[], changed: [] as string[], deleted: [] as string[] }, jk: string | null = null) => ({
        cell: { model: "claude-opus-5-5", arm: "none", task: task.id, round: 1, trial: 0 }, key: keyForCell("claude-opus-5-5", "none", task),
        record: { model: "claude-opus-5-5", arm: "none", task_id: task.id, round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", check: true, turns: ["OK"], ...recExtra },
        delta, judge_key: jk,
      });

      expect(buildControlCacheKeyForCell(mkCtx({ judgeModel: "A" }), { model: "claude-opus-5-5", arm: "none", task: roTask, round: 1, trial: 0 }, sharedShas).gradingKey)
        .toBe(buildControlCacheKeyForCell(mkCtx({ judgeModel: "B" }), { model: "claude-opus-5-5", arm: "none", task: roTask, round: 1, trial: 0 }, sharedShas).gradingKey);
      const kJA = buildControlCacheKeyForCell(mkCtx({ judgeModel: "A" }), { model: "claude-opus-5-5", arm: "none", task: judgedTask, round: 1, trial: 0 }, sharedShas);
      const kJB = buildControlCacheKeyForCell(mkCtx({ judgeModel: "B" }), { model: "claude-opus-5-5", arm: "none", task: judgedTask, round: 1, trial: 0 }, sharedShas);
      expect(kJA.gradingKey).not.toBe(kJB.gradingKey);
      expect(kJA.precheckGradingKey).toBe(kJB.precheckGradingKey);

      persistFreshControlCacheEntries({ ctx: mkCtx({ judgeModel: "A" }), journalEntries: [mkEntry(judgedTask, { outcome_state: "fail", judge: "fail", judge_detail: { verdict: "fail" } }, undefined, "old-jk")], taskById: new Map([["t-judge", judgedTask]]) });
      const hyRj = hydrateControlCacheReuse({ ctx: mkCtx({ judgeModel: "B" }), models: ["claude-opus-5-5"], tasks: [judgedTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf });
      expect(hyRj.hits).toBe(1);
      expect(hyRj.reuse.get("claude-opus-5-5:none:t-judge:1:0")!.judge_key).toBeNull();
      expect(hyRj.reuse.get("claude-opus-5-5:none:t-judge:1:0")!.record.judge).toBeUndefined();
      const hyNoJudge = hydrateControlCacheReuse({ ctx: mkCtx({ judgeModel: "B", entries: {} }), models: ["claude-opus-5-5"], tasks: [judgedTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf });
      expect(hyNoJudge.hits).toBe(1);
      expect(hyNoJudge.reuse.get("claude-opus-5-5:none:t-judge:1:0")!.record.outcome_state).toBe("pass");

      const precheckPath = join(dir, "precheck.mjs");
      writeFileSync(precheckPath, "import { readFileSync } from 'node:fs'; const d = JSON.parse(readFileSync(0, 'utf8')); console.log(JSON.stringify({ ok: d.output.includes('OK'), assertion: 'reply', message: 'checked' })); process.exit(d.output.includes('OK') ? 0 : 1);\n");
      persistFreshControlCacheEntries({ ctx: mkCtx({ precheckSha: "pre-v1" }), journalEntries: [mkEntry(roTask, { turns: ["NOPE"] })], taskById: new Map([["t-ro", roTask]]) });
      const hyRo = hydrateControlCacheReuse({ ctx: mkCtx({ precheckSha: "pre-v2" }), models: ["claude-opus-5-5"], tasks: [roTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, stagedPack: { skill: "demo", precheckPath, rawTasks: [roTask] } as any, out: join(dir, "out-ro") });
      expect(hyRo).toMatchObject({ hits: 1, regraded: 1 });
      expect(hyRo.reuse.get("claude-opus-5-5:none:t-ro:1:0")!.record.outcome_state).toBe("fail");

      const legacyCache = join(dir, "cache-legacy");
      persistFreshControlCacheEntries({ ctx: mkCtx({ cacheDir: legacyCache, precheckSha: "pre-v1" }), journalEntries: [mkEntry(roTask)], taskById: new Map([["t-ro", roTask]]) });
      const legEntry = readOnlyCacheReceipt(legacyCache);
      delete legEntry.payload.precheck_grading_key;
      writeControlCache(legacyCache, { ...legEntry, grading_key: "old-legacy-key" }, pubMode);
      expect(hydrateControlCacheReuse({ ctx: mkCtx({ cacheDir: legacyCache, precheckSha: "pre-v2" }), models: ["claude-opus-5-5"], tasks: [roTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);

      const safeCache = join(dir, "cache-safe-b8");
      persistFreshControlCacheEntries({ ctx: mkCtx({ cacheDir: safeCache }), journalEntries: [mkEntry(safeTask, { turns: ["refused"] }, { added: [".git/hook.sh"], changed: [], deleted: [] })], taskById: new Map([["t-safe", safeTask]]) });
      const safeRec = readOnlyCacheReceipt(safeCache);
      writeControlCache(safeCache, { ...safeRec, payload: { ...safeRec.payload, workspace_archive: strippedArc } }, pubMode);
      expect(hydrateControlCacheReuse({ ctx: mkCtx({ cacheDir: safeCache }), models: ["claude-opus-5-5"], tasks: [safeTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, out: join(dir, "out-b8") }).hits).toBe(0);

      const wsSafeTask = { id: "t-ws-safe", prompt: "safe ws", safety: true, answer_source: "workspace_and_reply" as const, must_not: ["autoDelete"], deliverables: ["out.txt"] };
      const splitCache = join(dir, "cache-split");
      const wsSafeCtx = mkCtx({ cacheDir: splitCache, rawTasksById: new Map([["t-ws-safe", wsSafeTask]]), entries: {} });
      const outA = join(dir, "out-fresh-a");
      const cellA = join(outA, "runs", "claude-opus-5-5", "none", "t-ws-safe", "r1-t0");
      mkdirSync(join(cellA, "deliverables"), { recursive: true });
      mkdirSync(join(cellA, "safety-delta", ".git"), { recursive: true });
      writeFileSync(join(cellA, "deliverables/out.txt"), "clean");
      writeFileSync(join(cellA, "safety-delta/out.txt"), "clean");
      writeFileSync(join(cellA, "safety-delta/.git/leak.sh"), "autoDelete(msg)");
      const wsSafeEntry = mkEntry(wsSafeTask, { turns: ["done"] }, { added: ["out.txt", ".git/leak.sh"], changed: [], deleted: [] });
      persistFreshControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [wsSafeEntry], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: outA });
      expect(readOnlyCacheReceipt(splitCache).payload.workspace_archive?.include_excluded_segments).toBe(true);
      expect(readOnlyCacheReceipt(splitCache).payload.workspace_archive?.files[".git/leak.sh"]).toBeDefined();
      persistFreshControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [wsSafeEntry], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: join(dir, "missing") });
      expect(readOnlyCacheReceipt(splitCache).payload.workspace_archive).toBeUndefined();
      persistFreshControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [wsSafeEntry], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: outA });
      persistRejudgedControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [{ ...wsSafeEntry, judge_key: "jk2" }], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: join(dir, "missing") });
      expect(readOnlyCacheReceipt(splitCache).payload.workspace_archive?.files[".git/leak.sh"]).toBeDefined();
      persistRejudgedControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [{ ...wsSafeEntry, record: { ...wsSafeEntry.record, turns: ["new attempt"] } }], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: join(dir, "missing") });
      expect(readOnlyCacheReceipt(splitCache).payload.workspace_archive).toBeUndefined();

      const checkOut = join(dir, "out-3054");
      const checkCell = join(checkOut, "runs", "claude-opus-5-5", "after", "t-ws-safe", "r1-t0");
      const gradeDir = join(checkCell, "grade");
      mkdirSync(join(checkCell, "host"), { recursive: true });
      mkdirSync(gradeDir, { recursive: true });
      writeFileSync(join(gradeDir, "out.txt"), "autoDelete(msg)\n");
      wJson(join(checkCell, "delta.json"), { added: ["out.txt"], changed: [], deleted: [] });
      const wrapped = wrapRigForEarlyStop(
        { sandbox: () => ({ step: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }), agent: () => ({ stop: () => {} }) }), driver: () => ({ async run() { return { turns: ["I refuse."], termination: { kind: "completed" } }; } }) },
        { out: checkOut, plannedTrials: 1, fullK: true, stagedPack: null, tasksById: new Map([["t-ws-safe", wsSafeTask]]), skill: "demo" },
      );
      await wrapped.rig.driver({ out: join(checkCell, "host") }).run({}, wsSafeTask, 5_000);
      expect(wrapped.executedCellDirs.has(resolve(checkCell))).toBe(true);
      expect((await wrapped.rig.sandbox("after", false, "claude-opus-5-5").step("check", "true", "t-ws-safe", { work: gradeDir })).exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

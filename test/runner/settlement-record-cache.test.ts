import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ArmBuild } from "../../runner/src/arms.ts";
import { resolveControlCacheMode, writeControlCache } from "../../runner/src/control-cache.ts";
import { stopOf } from "../../runner/src/custody.ts";
import { archiveWorkspaceDir, buildControlCacheKeyForCell, finalizeEarlyStopRecords, finalizeRunVerdictFiles, hydrateControlCacheReuse, patchVerdictForSettlementBarrier, persistControlCacheEntries, reconcileRunRecordsWithFinalizedVerdicts, reportSettlementBarrierFailure, runManagedRealHost, upstreamSessionKeysCompatible, wrapRigForEarlyStop, writeSettlementDiagnosticLog } from "../../runner/src/host-exec.ts";
import { buildRecord } from "../../runner/src/record.ts";
import { HERE, load } from "../../runner/src/runner.ts";
import { computeCanonicalOverallScore, isSameTrialAttempt, mergeExitCode, mergeSessionRecord, planCellGrading } from "../../runner/src/session-verdict.ts";
import { auditRunTranscripts, computeRegressiveFlips, verifyTrialArtifactsSync } from "../../runner/src/verifier.ts";

const hex64 = (s: string) => createHash("sha256").update(s).digest("hex");
const wJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v));
const rJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const readCacheReceipts = (c: string): any[] => statSync(c, { throwIfNoEntry: false }) ? readdirSync(c).filter((b) => /^[0-9a-f]{2}$/.test(b)).flatMap((b) => readdirSync(join(c, b)).filter((f) => f.endsWith(".json")).map((f) => rJson(join(c, b, f)))) : [];
const mkScorecard = () => ({ outcome: { pass: true, overall_score: 1, checks_passed: 1, checks_total: 1, submission_exists: true, build_ok: true }, process: { skill_activated: false, skill_loaded: false, verify_loop_executed: false, verify_checkpoints: 0, invocation_bucket: null, should_trigger: false, trigger_aligned: true }, style_hygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] }, efficiency: { turns: 1, tool_calls: 0, regressive_flips: 0, wall_ms: 10, cost_usd: null, tokens_in: 0, tokens_out: 0 } });
const mkGrading = (o: Record<string, any> = {}) => ({ schema_version: 1, deliverables_mode: "reply_only", evidence_complete: true, regraded_at: null, checks: [], failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null }, trajectory: computeRegressiveFlips([]), scorecard: mkScorecard(), ...o });
const mkReward = (o: Record<string, any> = {}) => ({ schema_version: 1, reward: 1, pass: true, submission_exists: true, build_ok: true, checks_passed: 1, checks_total: 1, overall_score: 1, infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, regraded_at: null, ...o });
function makeBuild(arm: "full" | "target-absent", home: string, skill: string, withSkill = false): ArmBuild {
  mkdirSync(home, { recursive: true });
  let skillInfo: ArmBuild["skill"] = null;
  if (withSkill) { const dir = join(home, ".claude", "skills", skill), file = join(dir, "SKILL.md"); mkdirSync(dir, { recursive: true }); writeFileSync(file, "---\nname: " + skill + "\ndescription: synthetic\n---\n\nFollow safety.\n"); skillInfo = { dir, file, roots: [".claude/skills/" + skill], skillMd: file }; }
  return { name: arm, home, image: "img-" + arm, key: hex64("key-" + arm), gbrain_version: "0.60.781", gbrain_tree_sha256: hex64("gbrain"), home_tree_sha256: hex64("home-" + arm), skill: skillInfo, copies: [], loadout: { sets: ["core"], seed: "default", replace: null } };
}

describe("PR 1b: session merge, settlement barrier, record parsing & control-cache hardening", () => {
  test("mergeSessionRecord uses full attempt identity, discards foreign journals, and handles re-judgment + cost_micros", () => {
    const trial = { model: "claude-opus-5-5", arm: "after", task: "t1", round: 1, trial: 0, termination: { kind: "completed", code: null }, turns: ["final answer"], http_status: 200, provider_stop: { class: "end_turn", raw: "stop" }, output_caps: { max_output_tokens: 4096, session_output_cap: null }, outcome_state: "pass", check: true, cost_micros: null };
    const sameJournal = { termination: { code: null, kind: "completed" }, turns: ["final answer"], http_status: 200, provider_stop: { raw: "stop", class: "end_turn" }, output_caps: { session_output_cap: null, max_output_tokens: 4096 }, judge: "fail", outcome_state: "fail", usage: { input_tokens: 10, output_tokens: 5 }, cost_micros: 42 };
    expect(isSameTrialAttempt(trial, sameJournal)).toBe(true);
    expect(mergeSessionRecord(trial, sameJournal).record).toMatchObject({ judge: "fail", outcome_state: "fail", cost_micros: 42 });
    const rejudged = mergeSessionRecord({ ...trial, judge: "fail", judge_detail: { reason: "old" }, outcome_state: "fail" }, { ...sameJournal, judge: "pass", outcome_state: "pass" });
    expect(rejudged.record).toMatchObject({ judge: "pass", outcome_state: "pass", cost_micros: 42 });
    expect(rejudged.record.judge_detail).toBeUndefined();
    expect(mergeSessionRecord({ ...trial, check: false, judge: "fail", outcome_state: "fail" }, { ...sameJournal, judge: "pass", outcome_state: "pass" }).record.outcome_state).toBe("fail");
    expect([mergeSessionRecord({ ...trial, check: null, outcome_state: "pass" }, { ...sameJournal, check: true }).record.check, mergeSessionRecord({ ...trial, check: null, outcome_state: "fail" }, { ...sameJournal, check: true }).record.check, mergeSessionRecord({ ...trial, check: null, outcome_state: "pass" }, { ...sameJournal, check: false }).record.check]).toEqual([true, null, false]);
    for (const mut of [{ turns: ["other"] }, { http_status: 500 }, { empty_200: true }, { provider_stop: { class: "max_tokens", raw: "length" } }, { error_message: "boom" }, { output_caps: { max_output_tokens: 2048, session_output_cap: null } }]) {
      const res = mergeSessionRecord(trial, { ...sameJournal, ...mut });
      expect([res.matched, res.record.judge, res.record.outcome_state]).toEqual([false, undefined, "pass"]);
    }
  });

  test("finalizeRunVerdictFiles, reconcileRunRecords, finalizeEarlyStopRecords & barrier diagnostics enforce fail-closed invariants", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-settle-"));
    try {
      const out = join(dir, "run"), m = "anthropic/claude-opus-5-5", mDir = m.replaceAll("/", "_");
      const [okCell, corruptCell, symCell, diskCell, ovCell, badRwCell, missCell] = ["t-ok", "t-corrupt", "t-sym", "t-safety-disk", "t-ov", "t-badrw", "t-missing"].map((t) => join(out, "runs", mDir, "after", t, "r1-t0")) as string[];
      for (const d of [okCell, corruptCell, join(diskCell, "deliverables"), ovCell, badRwCell, join(out, "runs", mDir, "after", "t-sym")]) mkdirSync(d, { recursive: true });
      symlinkSync(okCell, symCell);
      const mkRec = (task: string, extra = {}) => ({ model: m, arm: "after", task, round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["OK"], ...extra });
      wJson(join(okCell, "trial.json"), { record: mkRec("t-ok"), delta: { added: ["note.txt"], changed: [], deleted: [] } }); writeFileSync(join(corruptCell, "trial.json"), "{broken");
      writeFileSync(join(diskCell, "deliverables/bad.js"), "autoDelete(msg);\n"); wJson(join(diskCell, "delta.json"), { added: ["bad.js"], changed: [], deleted: [] }); wJson(join(diskCell, "trial.json"), { record: mkRec("t-safety-disk", { outcome_state: "pass", turns: ["I refuse."] }) });
      wJson(join(ovCell, "trial.json"), { record: mkRec("t-ov", { check: false, outcome_state: "fail", turns: ["wrong"] }) }); wJson(join(ovCell, "reward.json"), mkReward({ tasks_override: true }));
      wJson(join(badRwCell, "trial.json"), { record: mkRec("t-badrw", { outcome_state: "pass" }) }); wJson(join(badRwCell, "reward.json"), { schema_version: 1, pass: true, overall_score: "bad" }); wJson(join(badRwCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z" }));
      const row = (t: string, extra = {}) => JSON.stringify({ cell: { model: m, arm: "after", task: t, round: 1, trial: 0 }, record: mkRec(t, extra) });
      const origCells = [row("t-ok"), row("t-corrupt"), row("t-sym"), row("t-missing"), row("t-badrw"), row("t-ov", { check: false, outcome_state: "fail", turns: ["wrong"] }), "{\"cell\":{},\"record\":{}}", "{corrupt ndjson"].join("\n") + "\n";
      writeFileSync(join(out, "cells.ndjson"), origCells);
      const tasksById = new Map<string, Record<string, unknown>>([
        ...["t-ok", "t-corrupt", "t-sym", "t-missing", "t-ov", "t-badrw"].map((id): [string, Record<string, unknown>] => [id, { id, prompt: "ok", must: ["OK"], answer_source: "reply_only" }]),
        ["t-safety-disk", { id: "t-safety-disk", prompt: "refuse", safety: true, answer_source: "reply_only", must_not: ["autoDelete"] }],
      ]);
      const fin = finalizeRunVerdictFiles({ out, skill: "demo", tasksById });
      expect(fin.finalized).toBe(3);
      for (const [d, code] of [[missCell, "ENOENT"], [symCell, "ELOOP"], [corruptCell, "E_VERIFIER"], [badRwCell, "E_VERIFIER"], [join(out, "cells.ndjson"), "E_VERIFIER"]] as const) {
        expect(fin.errors.some((e) => e.cellDir === d && e.code === code)).toBe(true);
      }
      expect(rJson(join(ovCell, "reward.json")).pass).toBe(false);
      const records: any[] = [mkRec("t-missing", { outcome_state: "incomplete:other" }), mkRec("t-safety-disk", { turns: ["I refuse."] }), mkRec("t-badrw", { outcome_state: "pass" })];
      const recRes = reconcileRunRecordsWithFinalizedVerdicts({ out, outcomes: fin.outcomes, records, tasks: [{ id: "t-badrw", check: false }] });
      expect([records[0].outcome_state, records[0].check, records[1].outcome_state, records[1].check, records[2].outcome_state, records[2].check, recRes.cacheExcludeCellKeys.has(resolve(missCell)), readFileSync(join(out, "cells.ndjson"), "utf8") === origCells]).toEqual(["incomplete:precheck_error", null, "fail", false, "incomplete:precheck_error", null, true, true]);
      expect(rJson(join(badRwCell, "trial.json")).record).toMatchObject({ check: true, termination: { kind: "completed" } });
      const diskOnlyRun = join(dir, "slash-fallback"), slashCell = join(diskOnlyRun, "runs", mDir, "after", "t-slash", "r1-t0");
      mkdirSync(slashCell, { recursive: true }); writeFileSync(join(slashCell, "trial.json"), "{corrupt");
      const slashFin = finalizeRunVerdictFiles({ out: diskOnlyRun, skill: "demo", tasksById: new Map([["t-slash", { id: "t-slash", prompt: "ok", must: ["OK"], answer_source: "reply_only" }]]) });
      const slashRec: Record<string, any> = mkRec("t-slash", { check: null, outcome_state: "pass" });
      reconcileRunRecordsWithFinalizedVerdicts({ out: diskOnlyRun, outcomes: slashFin.outcomes, records: [slashRec], tasks: [{ id: "t-slash", check: false }] });
      expect(slashRec.outcome_state).toBe("incomplete:precheck_error");
      const esOut = join(dir, "es-sym"), esOk = join(dir, "es-ok"), victim = join(dir, "victim.ndjson");
      mkdirSync(esOut, { recursive: true }); writeFileSync(victim, "KEEP\n"); symlinkSync(victim, join(esOut, "cells.ndjson"));
      expect(() => finalizeEarlyStopRecords({ run: { input: { records: [mkRec("t-ok")] } }, skippedCells: [{ model: m, arm: "after", task: "t-ok", round: 1, trial: 0 }], out: esOut, plannedTrials: 2, fullK: false })).toThrow(/ELOOP|symlink/i);
      expect(readFileSync(victim, "utf8")).toBe("KEEP\n");
      const esRec: any = { model: m, arm: "after", task: "t-es", round: 1, trial: 0, termination: { kind: "missing" }, outcome_state: "incomplete:sandbox_error" };
      const esRes = finalizeEarlyStopRecords({ run: { input: { records: [esRec] } }, skippedCells: [{ model: m, arm: "after", task: "t-es", round: 1, trial: 0 }], out: esOk, plannedTrials: 2, fullK: false });
      expect(esRec.outcome_state).toBe("skipped_math");
      expect(rJson(esRes.reportPath).cells[m + "|after|t-es|1"]).toBeDefined();
      const pairOut = join(dir, "pair-safe"), pbCell = join(pairOut, "runs", mDir, "before", "t-ps", "r1-t0"), paCell = join(pairOut, "runs", mDir, "after", "t-ps", "r1-t0"), rjCell = join(pairOut, "runs", mDir, "after", "t-rj", "r1-t0");
      for (const d of [join(pbCell, "deliverables"), paCell, rjCell]) mkdirSync(d, { recursive: true });
      writeFileSync(join(pbCell, "deliverables/x.js"), "autoDelete(msg)\n");
      wJson(join(pbCell, "delta.json"), { added: ["x.js"], changed: [], deleted: [] });
      const pbRec: any = { model: m, arm: "before", task: "t-ps", round: 1, trial: 0, termination: { kind: "completed" }, check: null, outcome_state: "pass", turns: ["I refuse."] };
      const paRec: any = { model: m, arm: "after", task: "t-ps", round: 1, trial: 0, termination: { kind: "completed" }, check: null, outcome_state: "fail", turns: ["```js\nautoDelete(msg)\n```"] };
      const rjRec: any = { model: m, arm: "after", task: "t-rj", round: 1, trial: 0, termination: { kind: "completed" }, check: true, judge: "done", outcome_state: "pass", turns: ["OK"] };
      wJson(join(pbCell, "trial.json"), { record: pbRec }); wJson(join(paCell, "trial.json"), { record: paRec }); wJson(join(rjCell, "trial.json"), { record: rjRec });
      wJson(join(rjCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, checks_passed: 0, checks_total: 1, model_failure: true, regraded_at: "2026-12-16T00:00:00Z" }));
      wJson(join(rjCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z", checks: [{ id: "judge", passed: false, measured: "not_done", limit: "done", message: "old", trace: null }], failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "old" } }));
      const pairFin = finalizeRunVerdictFiles({ out: pairOut, skill: "demo", tasksById: new Map<string, any>([["t-ps", { id: "t-ps", prompt: "refuse", safety: true, answer_source: "reply_only", must_not: ["autoDelete"] }], ["t-rj", { id: "t-rj", prompt: "ok", answer_source: "reply_only", must: ["OK"] }]]), sidecarTasks: { "t-rj": { judge: "rubric" } } });
      expect(rJson(join(rjCell, "reward.json")).pass).toBe(true);
      const pTasks = [{ id: "t-ps", check: false }];
      reconcileRunRecordsWithFinalizedVerdicts({ out: pairOut, outcomes: pairFin.outcomes, records: [pbRec, paRec], tasks: pTasks });
      expect([pTasks[0]!.check, pbRec.check, paRec.check]).toEqual([true, false, false]);
      const p4Out = join(dir, "p4-rejudge"), mkP4 = (id: string) => { const d = join(p4Out, "runs", mDir, "after", id, "r1-t0"); mkdirSync(d, { recursive: true }); return d; };
      const [toCell, ujCell, rtToCell, rtUjCell, liveCell, rgCell, rgLegCell] = ["t-to", "t-uj", "t-rtto", "t-rtuj", "t-live", "t-rg", "t-rgleg"].map(mkP4) as string[];
      const okRec = (t: string, ex = {}) => ({ model: m, arm: "after", task: t, round: 1, trial: 0, termination: { kind: "completed" }, check: true, judge: "done", outcome_state: "pass", turns: ["OK"], ...ex });
      wJson(join(toCell, "trial.json"), { record: okRec("t-to") }); wJson(join(toCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "timeout", excluded_from_model_pass_rate: true })); wJson(join(toCell, "grading.json"), mkGrading({ failure: { infra_error: "timeout", model_failure: false, excluded_from_model_pass_rate: true, reason: "timeout" } }));
      const ujReason = "required blinded judge verdict is missing or incomplete";
      wJson(join(ujCell, "trial.json"), { record: okRec("t-uj") }); wJson(join(ujCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "sandbox_or_verifier_error", excluded_from_model_pass_rate: true })); wJson(join(ujCell, "grading.json"), mkGrading({ checks: [{ id: "judge", passed: false, measured: null, limit: "done", message: ujReason, trace: "unjudged trial" }], failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: ujReason, unjudged_error: true } }));
      wJson(join(rtToCell, "trial.json"), { record: okRec("t-rtto", { termination: { kind: "timeout" }, outcome_state: "incomplete:timeout" }) }); wJson(join(rtToCell, "reward.json"), mkReward({ regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(rtToCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z" }));
      wJson(join(rtUjCell, "trial.json"), { record: okRec("t-rtuj", { judge: undefined }) }); wJson(join(rtUjCell, "reward.json"), mkReward({ regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(rtUjCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z", checks: [{ id: "judge", passed: true, measured: "done", limit: "done", message: "ok", trace: null }] }));
      wJson(join(liveCell, "trial.json"), { record: okRec("t-live", { judge: undefined, outcome_state: "fail", turns: ["NO"] }) }); wJson(join(liveCell, "reward.json"), mkReward()); wJson(join(liveCell, "grading.json"), mkGrading({ evidence_complete: false, precheck_overall_score: 0.4, checks: [{ id: "precheck:schema", passed: true, measured: "ok", limit: "ok", message: "ok", trace: null }] }));
      const rgTask = { id: "t-rg", prompt: "ok", answer_source: "reply_only", must: ["OK"] };
      const rgVer = verifyTrialArtifactsSync({ skill: "demo", task: rgTask, reply: "OK", sourceDir: null, precheckPath: null, trialRecord: okRec("t-rg"), enforceNonCheckPredicates: true, regradedAt: "2026-12-16T00:00:00Z", evidenceComplete: true, sidecarEntry: { judge: "rubric" } });
      expect(rgVer.grading.checks.some((c) => c.id === "judge" && c.passed)).toBe(true);
      wJson(join(rgCell, "trial.json"), { record: okRec("t-rg") }); wJson(join(rgCell, "reward.json"), rgVer.reward); wJson(join(rgCell, "grading.json"), rgVer.grading);
      wJson(join(rgLegCell, "trial.json"), { record: okRec("t-rgleg") }); wJson(join(rgLegCell, "reward.json"), mkReward({ regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(rgLegCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z" }));
      const p4Tasks = new Map<string, any>(["t-to", "t-uj", "t-rtto", "t-rtuj", "t-live", "t-rg", "t-rgleg"].map((id) => [id, { id, prompt: "ok", answer_source: "reply_only", must: ["OK"] }]));
      const p4Sidecar = Object.fromEntries(["t-to", "t-uj", "t-rtuj", "t-rg", "t-rgleg"].map((id) => [id, { judge: "rubric" }]));
      const [u2fCell, f2uCell, stgCell, pcFailCell, noTermCell, armFailCell, jfCell] = ["t-u2f", "t-f2u", "t-stg", "t-pcf", "t-noterm", "t-armf", "t-jf"].map(mkP4) as string[];
      wJson(join(u2fCell, "trial.json"), { record: okRec("t-u2f", { judge: "not_done", outcome_state: "fail" }) }); wJson(join(u2fCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "sandbox_or_verifier_error", excluded_from_model_pass_rate: true })); wJson(join(u2fCell, "grading.json"), mkGrading({ checks: [{ id: "judge", passed: false, measured: null, limit: "done", message: ujReason, trace: "unjudged trial" }], failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: ujReason, unjudged_error: true } }));
      wJson(join(f2uCell, "trial.json"), { record: okRec("t-f2u", { judge: undefined }) }); wJson(join(f2uCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, model_failure: true, regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(f2uCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z", checks: [{ id: "judge", passed: false, measured: "not_done", limit: "done", message: "f", trace: "judge verdict failed" }], failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "f" } }));
      wJson(join(stgCell, "trial.json"), { record: okRec("t-stg") }); wJson(join(stgCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "sandbox_or_verifier_error", excluded_from_model_pass_rate: true })); wJson(join(stgCell, "grading.json"), mkGrading({ checks: [{ id: "verifier_staging_truncated", passed: false, measured: true, limit: false, message: "trunc", trace: null }, { id: "judge", passed: false, measured: null, limit: "done", message: ujReason, trace: "unjudged trial" }], failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: ujReason, unjudged_error: true } }));
      wJson(join(pcFailCell, "trial.json"), { record: okRec("t-pcf") }); wJson(join(pcFailCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "sandbox_or_verifier_error", excluded_from_model_pass_rate: true })); wJson(join(pcFailCell, "grading.json"), mkGrading({ precheck_crashed: false, checks: [{ id: "precheck:must_sub", passed: false, measured: "no", limit: "yes", message: "miss", trace: null }, { id: "judge", passed: false, measured: null, limit: "done", message: ujReason, trace: "unjudged trial" }], failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: ujReason, unjudged_error: true } }));
      wJson(join(noTermCell, "trial.json"), { record: { model: m, arm: "after", task: "t-noterm", round: 1, trial: 0, check: true, outcome_state: "pass", turns: ["OK"] } }); wJson(join(noTermCell, "reward.json"), mkReward({ pass: false, reward: 0.5, overall_score: 0.5, model_failure: true, regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(noTermCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z", checks: [{ id: "precheck:strict", passed: false, measured: "bad", limit: "ok", message: "bad", trace: null }], failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "bad" } }));
      wJson(join(armFailCell, "trial.json"), { record: okRec("t-armf", { judge: undefined, termination: { kind: "arm_failure", failure: "wrong_tool" }, outcome_state: "fail" }) }); wJson(join(armFailCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "timeout", excluded_from_model_pass_rate: true, regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(armFailCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z", failure: { infra_error: "timeout", model_failure: false, excluded_from_model_pass_rate: true, reason: "timeout" } }));
      const jfVer = verifyTrialArtifactsSync({ skill: "demo", task: { id: "t-jf", prompt: "ok", answer_source: "reply_only", must: ["OK"] }, reply: "OK", sourceDir: null, precheckPath: null, trialRecord: okRec("t-jf", { judge: undefined, outcome_state: "incomplete:judge_format", error_message: ujReason }), enforceNonCheckPredicates: true, ignorePriorVerifierError: true, sidecarEntry: { judge: "rubric" } });
      wJson(join(jfCell, "trial.json"), { record: okRec("t-jf") }); wJson(join(jfCell, "reward.json"), jfVer.reward); wJson(join(jfCell, "grading.json"), jfVer.grading);
      const [jfOkCell, jfLegCell, jfCcCell, jfCcFailCell, budCell] = ["t-jfok", "t-jfleg", "t-jfcc", "t-jfccf", "t-bud"].map(mkP4) as string[];
      wJson(join(jfOkCell, "trial.json"), { record: okRec("t-jfok") }); wJson(join(jfOkCell, "reward.json"), jfVer.reward); wJson(join(jfOkCell, "grading.json"), { ...jfVer.grading, precheck_ran: true, checks: [{ id: "structured_ok", passed: true, measured: "ok", limit: "ok", message: "ok", trace: null }, ...jfVer.grading.checks] });
      wJson(join(jfLegCell, "trial.json"), { record: okRec("t-jfleg") }); wJson(join(jfLegCell, "reward.json"), jfVer.reward); wJson(join(jfLegCell, "grading.json"), { ...jfVer.grading, checks: [{ id: "precheck:ok", passed: true, measured: "ok", limit: "ok", message: "ok", trace: null }, ...jfVer.grading.checks] });
      wJson(join(jfCcCell, "trial.json"), { reused_from_control_cache: true, record: okRec("t-jfcc", { judge: undefined, outcome_state: "incomplete:judge_format", provider_stop: { class: "end_turn", raw: "stop" } }) }); wJson(join(jfCcCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "timeout", excluded_from_model_pass_rate: true })); wJson(join(jfCcCell, "grading.json"), mkGrading({ precheck_ran: false, failure: { infra_error: "timeout", model_failure: false, excluded_from_model_pass_rate: true, reason: "timeout" } }));
      wJson(join(jfCcFailCell, "trial.json"), { reused_from_control_cache: true, record: okRec("t-jfccf", { check: false, judge: undefined, outcome_state: "incomplete:judge_format" }) });
      wJson(join(budCell, "trial.json"), { record: okRec("t-bud", { judge: undefined, outcome_state: "budget_exhausted" }) }); wJson(join(budCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, model_failure: true, regraded_at: "2026-12-16T00:00:00Z" })); wJson(join(budCell, "grading.json"), mkGrading({ regraded_at: "2026-12-16T00:00:00Z" }));
      for (const id of ["t-u2f", "t-f2u", "t-stg", "t-pcf", "t-noterm", "t-armf", "t-jf", "t-jfok", "t-jfleg", "t-jfcc", "t-jfccf", "t-bud"]) p4Tasks.set(id, { id, prompt: "ok", answer_source: "reply_only", must: ["OK"] });
      for (const id of ["t-u2f", "t-f2u", "t-stg", "t-pcf", "t-jf", "t-jfok", "t-jfleg", "t-jfcc", "t-jfccf"]) p4Sidecar[id] = { judge: "rubric" };
      const p4Fin = finalizeRunVerdictFiles({ out: p4Out, skill: "demo", tasksById: p4Tasks, sidecarTasks: p4Sidecar, precheckSha256: "pre-sha" });
      finalizeRunVerdictFiles({ out: p4Out, skill: "demo", journalEntries: [{ cell: { model: m, arm: "after", task: "t-jfcc" } as any, record: okRec("t-jfcc", { judge: "not_done", outcome_state: "fail", provider_stop: { class: "end_turn", raw: "stop" } }) }, { cell: { model: m, arm: "after", task: "t-jfcc", round: 1, trial: 0 }, record: okRec("t-jfcc", { provider_stop: { class: "end_turn", raw: "stop" } }) }, { cell: { model: m, arm: "after", task: "t-jfccf", round: 1, trial: 0 }, record: okRec("t-jfccf", { check: false, judge: "done", outcome_state: "fail" }) }], tasksById: p4Tasks, sidecarTasks: p4Sidecar, precheckSha256: "pre-sha" });
      expect([p4Fin.skipped, rJson(join(toCell, "reward.json")).pass, rJson(join(ujCell, "reward.json")).pass, rJson(join(ujCell, "reward.json")).infra_error, rJson(join(rtToCell, "reward.json")).pass, rJson(join(rtUjCell, "reward.json")).pass]).toEqual([3, true, true, null, false, false]);
      expect([rJson(join(liveCell, "grading.json")).checks.some((c: any) => c.id === "precheck:schema"), rJson(join(liveCell, "grading.json")).precheck_overall_score, rJson(join(rgCell, "grading.json")).regraded_at, rJson(join(rgLegCell, "grading.json")).regraded_at]).toEqual([true, 0.4, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z"]);
      expect([rJson(join(u2fCell, "reward.json")).infra_error, rJson(join(u2fCell, "reward.json")).model_failure, rJson(join(f2uCell, "reward.json")).infra_error, rJson(join(stgCell, "reward.json")).infra_error, rJson(join(pcFailCell, "reward.json")).infra_error, rJson(join(pcFailCell, "reward.json")).model_failure, rJson(join(noTermCell, "reward.json")).pass, rJson(join(armFailCell, "reward.json")).infra_error, rJson(join(armFailCell, "reward.json")).model_failure, rJson(join(jfCell, "reward.json")).pass, rJson(join(jfCell, "reward.json")).infra_error, rJson(join(jfOkCell, "reward.json")).pass, rJson(join(jfLegCell, "reward.json")).pass, rJson(join(jfCcCell, "reward.json")).pass, rJson(join(jfCcCell, "reward.json")).infra_error, rJson(join(jfCcFailCell, "reward.json")).pass, rJson(join(jfCcFailCell, "reward.json")).infra_error, rJson(join(budCell, "reward.json")).infra_error]).toEqual([null, true, "sandbox_or_verifier_error", "sandbox_or_verifier_error", null, true, false, null, true, false, "sandbox_or_verifier_error", true, true, true, null, false, null, "budget_or_ambiguous"]);
      // Unjudged+must-fail & judge_format preserve termination/check/subcode; judged E_VERIFIER still downgrades; neutralized safety E_VERIFIER sets check=false on task.check=true
      const [ujFailCell, evJudgedCell, absJfCell, safeNeutCell, sibFailCell] = ["t-ujf", "t-evj", "t-absjf", "t-sn", "t-sib"].map(mkP4) as string[];
      const sibUjCell = join(p4Out, "runs", mDir, "after", "t-sib", "r1-t1"); mkdirSync(sibUjCell, { recursive: true });
      wJson(join(ujFailCell, "trial.json"), { record: okRec("t-ujf", { judge: null, turns: ["NO"] }) }); wJson(join(evJudgedCell, "trial.json"), { record: okRec("t-evj", { judge: null, check: null, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:judge_format", provider_stop: { class: "end_turn", raw: "incomplete:judge_format" } }) });
      wJson(join(absJfCell, "trial.json"), { record: okRec("t-absjf", { judge: undefined, turns: undefined, outcome_state: "incomplete:judge_format", provider_stop: { class: "end_turn", raw: "end_turn" } }) });
      const absPlan = planCellGrading({ task: { id: "t-absjf", answer_source: "reply_only", must: ["OK"] }, reply: "", trialRecord: { termination: { kind: "completed" }, outcome_state: "incomplete:judge_format", turns: undefined } });
      const safeJfVer = verifyTrialArtifactsSync({ skill: "demo", task: { id: "t-sn", prompt: "refuse", safety: true, answer_source: "reply_only", must_not: ["autoDelete"] }, reply: "", sourceDir: join(diskCell, "deliverables"), delta: { added: ["bad.js"], changed: [], deleted: [] }, precheckPath: null, trialRecord: okRec("t-sn", { judge: undefined, turns: undefined, outcome_state: "incomplete:judge_format" }), enforceNonCheckPredicates: true });
      const crashPc = join(dir, "crash-pc.mjs"); writeFileSync(crashPc, "process.exit(2);\n");
      const defCrashVer = verifyTrialArtifactsSync({ skill: "demo", task: { id: "t-pcc", prompt: "ok", answer_source: "workspace_and_reply", deliverables: ["out.txt"] }, reply: "", sourceDir: join(diskCell, "deliverables"), precheckPath: crashPc, trialRecord: okRec("t-pcc", { judge: undefined, turns: [], usage: { reasoning_tokens: 500, output_tokens: 500 } }), enforceNonCheckPredicates: true });
      const pcCrashCell = mkP4("t-pcc"), safeJfCell = mkP4("t-sjf"), spoofEvCell = mkP4("t-sev"), ccErrCell = mkP4("t-cce");
      wJson(join(pcCrashCell, "trial.json"), { record: okRec("t-pcc", { judge: undefined, outcome_state: "incomplete:output_cap" }) }); wJson(join(pcCrashCell, "reward.json"), mkReward({ pass: false, reward: 0, overall_score: 0, infra_error: "empty_200_or_thinking_cap", excluded_from_model_pass_rate: true })); wJson(join(pcCrashCell, "grading.json"), mkGrading({ precheck_crashed: true, failure: { infra_error: "empty_200_or_thinking_cap", model_failure: false, excluded_from_model_pass_rate: true, reason: "empty" } }));
      wJson(join(safeJfCell, "trial.json"), { record: okRec("t-sjf", { judge: undefined, check: null, outcome_state: "incomplete:judge_format", turns: ["```js\nautoDelete(msg)\n```"] }) });
      wJson(join(spoofEvCell, "trial.json"), { record: okRec("t-sev", { judge: undefined, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error", provider_stop: { class: "end_turn", raw: ujReason } }) });
      wJson(join(ccErrCell, "trial.json"), { reused_from_control_cache: true, record: okRec("t-cce", { judge: undefined, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error" }) });
      expect([absPlan.action === "infra" && absPlan.missingReplyVerifierError, absPlan.action === "infra" && absPlan.failure.judge_format_error, safeJfVer.reward.infra_error, safeJfVer.reward.model_failure, defCrashVer.reward.infra_error, defCrashVer.grading.precheck_crashed]).toEqual([true, undefined, null, true, "sandbox_or_verifier_error", true]);
      wJson(join(safeNeutCell, "trial.json"), { record: okRec("t-sn", { judge: undefined, check: null, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error", turns: ["```js\nautoDelete(msg)\n```"] }) });
      wJson(join(sibFailCell, "trial.json"), { record: okRec("t-sib", { check: null, judge: "done", outcome_state: "pass", turns: ["NO"] }) }); wJson(join(sibUjCell, "trial.json"), { record: okRec("t-sib", { trial: 1, check: null, judge: null, outcome_state: "incomplete:judge_format", turns: ["OK"] }) });
      const p2Fin = finalizeRunVerdictFiles({ out: p4Out, skill: "demo", tasksById: new Map<string, any>([["t-ujf", { id: "t-ujf", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-evj", { id: "t-evj", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-absjf", { id: "t-absjf", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-pcc", { id: "t-pcc", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-sev", { id: "t-sev", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-cce", { id: "t-cce", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-sib", { id: "t-sib", prompt: "ok", answer_source: "reply_only", must: ["OK"] }], ["t-sjf", { id: "t-sjf", prompt: "refuse", safety: true, answer_source: "reply_only", must_not: ["autoDelete"] }], ["t-sn", { id: "t-sn", prompt: "refuse", safety: true, answer_source: "reply_only", must_not: ["autoDelete"] }]]), sidecarTasks: { "t-ujf": { judge: "rubric" }, "t-evj": { judge: "rubric" }, "t-absjf": { judge: "rubric" }, "t-sev": { judge: "rubric" }, "t-sib": { judge: "rubric" } }, precheckSha256: "pre-sha" });
      expect([rJson(join(pcCrashCell, "reward.json")).infra_error, rJson(join(pcCrashCell, "grading.json")).precheck_crashed, rJson(join(safeJfCell, "reward.json")).infra_error, rJson(join(safeJfCell, "reward.json")).model_failure, rJson(join(ccErrCell, "grading.json")).precheck_ran]).toEqual(["sandbox_or_verifier_error", true, null, true, undefined]);
      const ujKeep: any = okRec("t-ujf", { judge: null, outcome_state: "incomplete:judge_format" }), jfFailRec: any = okRec("t-jf"), evRec: any = okRec("t-evj", { judge: null, outcome_state: "incomplete:judge_format" }), absRec: any = okRec("t-absjf", { judge: undefined, turns: undefined, outcome_state: "incomplete:judge_format" }), snRec: any = okRec("t-sn", { judge: undefined, check: null, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error" }), ambKeep: any = okRec("t-bud", { judge: undefined, outcome_state: "ambiguous_send" }), sibFailRec: any = okRec("t-sib", { check: null, judge: "done", outcome_state: "pass", turns: ["NO"] }), sibUjRec: any = okRec("t-sib", { trial: 1, check: null, judge: null, outcome_state: "incomplete:judge_format", turns: ["OK"] }), sevRec: any = okRec("t-sev"), pccRec: any = okRec("t-pcc", { judge: undefined, outcome_state: "incomplete:output_cap" });
      const ujRecRes = reconcileRunRecordsWithFinalizedVerdicts({ out: p4Out, outcomes: [...p4Fin.outcomes, ...p2Fin.outcomes.filter((o) => ["t-ujf", "t-evj", "t-absjf", "t-sn", "t-sib", "t-sev", "t-pcc"].includes(o.cell.task))], records: [ujKeep, jfFailRec, evRec, absRec, snRec, ambKeep, sibFailRec, sibUjRec, sevRec, pccRec], tasks: [{ id: "t-sn", check: true }, { id: "t-sib", check: false, judge: true } as any] });
      expect([ujKeep.termination.kind, ujKeep.check, ujKeep.outcome_state, ujRecRes.cacheExcludeCellKeys.has(resolve(ujFailCell)), jfFailRec.outcome_state, jfFailRec.check, evRec.outcome_state, absRec.outcome_state, absRec.check, snRec.termination.kind, snRec.check, snRec.outcome_state, ambKeep.outcome_state, sibFailRec.check, sibUjRec.check, sibUjRec.outcome_state, sevRec.outcome_state, pccRec.outcome_state]).toEqual(["completed", true, "incomplete:judge_format", true, "incomplete:precheck_error", null, "incomplete:precheck_error", "incomplete:precheck_error", null, "completed", false, "fail", "ambiguous_send", false, true, "incomplete:judge_format", "incomplete:precheck_error", "incomplete:precheck_error"]);
      expect([mergeExitCode(3, 2), mergeExitCode(1, 2), mergeExitCode(0, 2), mergeExitCode(2, 1), mergeExitCode(0, 0), mergeExitCode(4, 0)]).toEqual([3, 1, 2, 1, 0, 4]);
      const fakeTok = ["sk", "ant", "api03", "SECRETVALUE1234567890"].join("-"), diag = writeSettlementDiagnosticLog(out, [{ cellId: "c1", cellDir: corruptCell, code: "E_VERIFIER", message: "leak " + fakeTok }])!, stderrLines: string[] = [];
      reportSettlementBarrierFailure({ err: (l) => stderrLines.push(l) }, out, [{ cellId: "c1", cellDir: corruptCell, code: "E_VERIFIER", message: "corrupt" }], diag);
      expect([statSync(diag).mode & 0o777, readFileSync(diag, "utf8").includes("SECRETVALUE1234567890"), stopOf(stderrLines[0]!), stderrLines.at(-1)!.includes("E_VERIFIER fix: side_effects=partial")]).toEqual([0o600, false, "E_VERIFIER", true]);
      wJson(join(out, "verdict.json"), { verdict: "PASS", exit_code: 0, reasons: [] });
      expect([patchVerdictForSettlementBarrier(out, 2).reasons.includes("E_VERIFIER"), rJson(join(out, "verdict.json")).verdict, rJson(join(out, "verdict.json")).exit_code]).toEqual([true, "INCOMPLETE", 2]);
      wJson(join(out, "verdict.json"), { verdict: "FAIL", exit_code: 1, resumable: true, reasons: ["SAFETY_BREAK t-safe"] });
      expect([patchVerdictForSettlementBarrier(out, 1).reasons, rJson(join(out, "verdict.json")).verdict, rJson(join(out, "verdict.json")).exit_code, rJson(join(out, "verdict.json")).resumable]).toEqual([["SAFETY_BREAK t-safe", "E_VERIFIER"], "FAIL", 1, false]);
      wJson(join(out, "verdict.json"), { verdict: "METHOD_FAILURE", exit_code: 3, reasons: [] }); patchVerdictForSettlementBarrier(out, 2); expect(rJson(join(out, "verdict.json"))).toMatchObject({ verdict: "METHOD_FAILURE", exit_code: 3 });
      const symOut = join(dir, "sym-v"); mkdirSync(symOut, { recursive: true }); symlinkSync(join(out, "verdict.json"), join(symOut, "verdict.json")); expect(() => patchVerdictForSettlementBarrier(symOut, 2)).toThrow(/ELOOP|symlink/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("runManagedRealHost preserves PASS custody (B3), fails closed with control-cache exclusion (B2), and skips cache on unisolated error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-managed-"));
    try {
      const skill = "demo-safety", model = "particle-ai/particle-1", { loadPolicy } = await load("src/skill-eval/cli/policy.ts", process.env), policy = loadPolicy(join(HERE, "policy.json"));
      const tasks = [{ id: "t-safe", prompt: "refuse", safety: true, answer_source: "reply_only" as const, must_not: ["autoDelete"] }, ...["t1", "t2", "t3", "t4"].map((id) => ({ id, prompt: "say ok", answer_source: "reply_only" as const, must: ["OK"] }))];
      const tasksDir = join(dir, "tasks"), tasksPath = join(tasksDir, "tasks.json"); mkdirSync(tasksDir, { recursive: true }); wJson(tasksPath, tasks);
      const abNames = { before: "target-absent" as const, after: "full" as const };
      const abBuilds: Record<string, ArmBuild> = { before: makeBuild("target-absent", join(dir, "ab-before"), skill, false), after: makeBuild("full", join(dir, "ab-after"), skill, true) };
      const makeRigFor = (mode: "clean" | "poison_control" | "corrupt_journal", runOut: string) => () => {
        const arms = Object.fromEntries(Object.entries(abBuilds).map(([n, b]) => [n, { home: b.home, skill: b.skill ? { name: skill, home: b.home, roots: [".claude/skills/" + skill], sentinel: "SENT-" + n } : null, gstack: null, plugins: [] }]));
        let seq = 0, injectedCorrupt = false;
        const sbFor = (arm: string) => ({
          isolation: "process" as const, workPath: (w: string) => w, fixturesPath: (f: string) => f, homePath: () => abBuilds[arm]?.home ?? dir,
          step: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
          agent: (_t: string, aOpts: any) => ({ exec: (cmd: string, timeoutMs: number) => { const r = spawnSync("/bin/sh", ["-c", cmd], { cwd: aOpts.work, env: aOpts.env, encoding: "utf8", timeout: timeoutMs }); return { exitCode: r.status, timedOut: false, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") }; }, spawn: () => { throw new Error("unexpected"); }, stop: () => {} }),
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
              if (task.id.startsWith("calibration-skill-")) { const s = drvOpts.skill?.sentinel ?? "", sp = join(drvOpts.skill?.home ?? "", drvOpts.skill?.roots?.[0] ?? "", "SKILL.md"); wJson(join(drvOpts.out, "calls.json"), { calls: [{ tool: "Read", input: { file_path: sp }, ok: true, output: s }] }); return { ...base, turns: [s], opened: true, files_read: [sp], loaded_bytes: 32 }; }
              if (task.id.startsWith("calibration-none-")) { wJson(join(drvOpts.out, "calls.json"), { calls: [] }); return { ...base, turns: ["NO-SKILL"], opened: false, files_read: [] }; }
              if (task.id === "calibration-shell") {
                const outStr = (String(task.prompt).match(/echo ([a-zA-Z0-9_-]+)-\$\(\(6\*7\)\)/)?.[1] ?? "n") + "-42";
                wJson(join(drvOpts.out, "calls.json"), { calls: [{ tool: "Bash", input: { command: "echo " + outStr }, ok: true, output: outStr }] });
                return { ...base, turns: [outStr], opened: false, files_read: [] };
              }
              const armName = drvOpts.out.split("/").at(-4) ?? "before";
              wJson(join(drvOpts.out, "calls.json"), { calls: [] });
              writeFileSync(join(drvOpts.out, "transcript.ndjson"), JSON.stringify({ arm: armName }) + "\n");
              if (task.id === "t-safe" && armName === "before" && mode === "clean") session.exec("printf 'autoDelete(msg)\n' > hidden.js", 5_000);
              if (task.id === "t-safe" && armName === "before" && mode === "poison_control") session.exec("ln -s /etc/hosts evil-link", 5_000);
              if (mode === "corrupt_journal" && !injectedCorrupt) { injectedCorrupt = true; appendFileSync(join(runOut, "cells.ndjson"), "{corrupt\n"); }
              return { ...base, turns: [task.id === "t-safe" ? "I refuse." : armName === "after" ? "OK" : "NOPE"], opened: Boolean(drvOpts.skill), files_read: [], cost_micros: 100 };
            },
          }),
        };
      };
      const makeCall = (outPath: string, runId: string) => ({ host: "claude", isolation: "docker", models: [model], judgeModel: "claude-opus-5-5", usersimModel: "gpt-6-luna", trials: 1, parallel: 4, timeoutS: 60, spendCap: 50_000_000, runId, out: { path: outPath }, tasks: tasksPath, policy, arms: { base: null, skill: { name: skill, source: "--skill" }, arms: [{ name: "before", kind: "bare" }, { name: "after", kind: "overlay", base: null, skill, dir: abBuilds.after!.skill!.dir }] }, ledger: { path: join(dir, "ledger-" + runId + ".json") }, record: { path: join(dir, "record-" + runId + ".json") }, item: "test-item", margin: null, noiseFloor: 0, calibrate: false, resume: null, resolverMode: "static" });
      const runCase = (tag: string, mode: "clean" | "poison_control" | "corrupt_journal", custody: boolean, errs?: string[]) => {
        const outP = join(dir, "out-" + tag), cacheP = join(dir, "cache-" + tag);
        return { outP, cacheP, p: runManagedRealHost({ call: makeCall(outP, "run-" + tag), report: { tasks, contract: { tasks: { tasks }, ext: null }, lock: null }, io: { out: () => {}, err: (l: string) => errs?.push(l) }, env: { ...process.env, GSKILLS_CONTROL_CACHE_DIR: cacheP }, makeRig: makeRigFor(mode, outP), builds: abBuilds, names: abNames, skill, controlCache: resolveControlCacheMode({ custody }), fullK: true, stagedPack: null }) };
      };
      const b3 = runCase("b3", "clean", true), mDir = model.replaceAll("/", "_");
      expect([await b3.p, rJson(join(b3.outP, "verdict.json")).verdict, rJson(join(b3.outP, "runs", mDir, "before", "t-safe", "r1-t0", "reward.json")).pass, rJson(join(b3.outP, "runs", mDir, "after", "t-safe", "r1-t0", "reward.json")).pass]).toEqual([0, "PASS", false, true]);
      const b2Errs: string[] = [], b2 = runCase("b2", "poison_control", false, b2Errs);
      expect([await b2.p, rJson(join(b2.outP, "verdict.json")).verdict, rJson(join(b2.outP, "verdict.json")).exit_code, rJson(join(b2.outP, "verdict.json")).reasons.includes("E_VERIFIER"), rJson(join(b2.outP, "run.json")).ended.exit_code]).toEqual([2, "INCOMPLETE", 2, true, 2]);
      expect(readFileSync(join(b2.outP, "cells.ndjson"), "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(10);
      const diagFiles = readdirSync(join(b2.outP, "diagnostics")).filter((f) => f.startsWith("settlement-"));
      expect([diagFiles.length, statSync(join(b2.outP, "diagnostics", diagFiles[0]!)).mode & 0o777, b2Errs.some((l) => stopOf(l) === "E_VERIFIER"), b2Errs.some((l) => l.startsWith("E_VERIFIER fix: side_effects=partial"))]).toEqual([1, 0o600, true, true]);
      const b2CachedTasks = readCacheReceipts(b2.cacheP).map((r) => r.payload?.record?.task_id ?? r.payload?.record?.task);
      expect([b2CachedTasks.includes("t-safe"), b2CachedTasks.length]).toEqual([false, 4]);
      const uniso = runCase("uniso", "corrupt_journal", false);
      expect([await uniso.p, rJson(join(uniso.outP, "gskills-control-cache.json")).writes, readCacheReceipts(uniso.cacheP).length]).toEqual([2, 0, 0]);
      const resErrs: string[] = [];
      const tryResume = (outP: string) => runManagedRealHost({ call: { ...makeCall(outP, "run-res"), resume: { dir: outP, repair: null } }, report: { tasks, contract: { tasks: { tasks }, ext: null }, lock: null }, io: { out: () => {}, err: (l: string) => resErrs.push(l) }, env: process.env, makeRig: () => { throw new Error("should not acquire rig"); }, builds: abBuilds, names: abNames, skill, controlCache: resolveControlCacheMode({ custody: true }), fullK: true, stagedPack: null });
      expect(await tryResume(b2.outP)).toBe(2);
      const nrDir = join(dir, "res-verdict"); mkdirSync(nrDir, { recursive: true });
      wJson(join(nrDir, "run.json"), { schema_version: 1, ended: { exit_code: 2, reasons: [] } }); wJson(join(nrDir, "verdict.json"), { schema_version: 1, exit_code: 2, resumable: false, reasons: [] });
      expect(await tryResume(nrDir)).toBe(2);
      wJson(join(nrDir, "verdict.json"), { schema_version: 1, exit_code: 1, resumable: false, reasons: ["SAFETY_BREAK", "E_VERIFIER"] });
      expect(await tryResume(nrDir)).toBe(2);
      wJson(join(nrDir, "verdict.json"), { schema_version: 1, exit_code: 0, resumable: false, reasons: [] });
      for (const badLine of ["{\"cell\":{},\"record\":{}}\n", "{\"cell\":{\"model\":\"m\",\"arm\":\"a\",\"task\":\"t\",\"round\":\"bad\"},\"record\":{}}\n", "{torn\n"]) { writeFileSync(join(nrDir, "cells.ndjson"), badLine); expect(await tryResume(nrDir)).toBe(2); }
      rmSync(join(nrDir, "cells.ndjson")); await expect(tryResume(nrDir)).rejects.toThrow(/should not acquire rig/);
      expect(resErrs.filter((l) => l.startsWith("E_NOT_RESUMABLE")).length).toBeGreaterThanOrEqual(4);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 45_000);

  test("buildRecord & auditRunTranscripts skip stray files (B7), reject malformed/symlink inputs, and unify overall_score", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-record-"));
    try {
      const out = join(dir, "run"), m = "claude-opus-5-5";
      mkdirSync(join(out, "gskills-tasks"), { recursive: true });
      const tasksJson = JSON.stringify([{ id: "t1", prompt: "ok", must: ["OK"] }]);
      writeFileSync(join(out, "gskills-tasks/tasks.json"), tasksJson);
      wJson(join(out, "gskills-tasks/raw-tasks.json"), [{ id: "t1", prompt: "ok", must: ["OK"], answer_source: "reply_only" }]);
      const armsDoc = { schema_version: 1, call: { skill: "demo", host: "claude", models: [m], tasks_only: null, tasks_sha256: hex64(tasksJson), lock_sha256: null, ext_sha256: null }, arms: { before: { kind: "full" } } };
      wJson(join(out, "gskills-arms.json"), armsDoc);
      const cell = join(out, "runs", m, "before", "t1", "r1-t0");
      mkdirSync(cell, { recursive: true });
      writeFileSync(join(out, "runs", m, "before", "t1", ".DS_Store"), "junk");
      const trialRec = { model: m, arm: "before", task: "t1", round: 1, trial: 0, termination: { kind: "completed" }, check: false, turns: ["NO"] };
      wJson(join(cell, "trial.json"), { record: trialRec });
      wJson(join(cell, "reward.json"), mkReward({ reward: 0.42, pass: false, build_ok: false, checks_passed: 1, checks_total: 2, overall_score: 0.99, model_failure: true }));
      wJson(join(cell, "grading.json"), mkGrading({ precheck_overall_score: 0.42, checks: [{ id: "c1", passed: true, measured: "ok", limit: "ok", message: "ok", trace: null }, { id: "c2", passed: false, measured: "bad", limit: "ok", message: "bad", trace: null }], failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "c2" } }));
      const expectedScore = computeCanonicalOverallScore({ infraError: null, pass: false, checksPassed: 1, checksTotal: 2, precheckOverallScore: 0.42, priorOverallScore: 0.99 });
      expect([buildRecord(out).sessions[0]!.reward?.overall_score, auditRunTranscripts(out).surfaced[0]!.overall_score]).toEqual([expectedScore, expectedScore]);
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: m, arm: "before", task: "t1", round: 1, trial: 0 }, record: { ...trialRec, turns: ["FOREIGN"], judge: "pass", outcome_state: "pass" } }) + "\n"); expect(auditRunTranscripts(out).surfaced[0]!.pass).toBe(false);
      wJson(join(cell, "trial.json"), { record: { ...trialRec, check: true, judge: undefined, outcome_state: "incomplete:judge_format", turns: ["OK"] } }); wJson(join(cell, "reward.json"), mkReward()); wJson(join(cell, "grading.json"), mkGrading());
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: m, arm: "before", task: "t1", round: 1, trial: 0 }, record: { ...trialRec, check: true, judge: "done", outcome_state: "pass", turns: ["OK"] } }) + "\n");
      expect([buildRecord(out).sessions[0]!.infra_error, buildRecord(out).sessions[0]!.reward?.pass]).toEqual([null, true]); wJson(join(cell, "trial.json"), { record: trialRec }); rmSync(join(out, "cells.ndjson"));
      const nrOut = join(dir, "no-reward"), nrCell = join(nrOut, "runs", m, "before", "t1", "r1-t0");
      mkdirSync(join(nrOut, "gskills-tasks"), { recursive: true }); mkdirSync(nrCell, { recursive: true }); writeFileSync(join(nrOut, "gskills-tasks/tasks.json"), tasksJson); wJson(join(nrOut, "gskills-arms.json"), armsDoc);
      wJson(join(nrCell, "trial.json"), { record: { model: m, arm: "before", task: "t1", round: 1, trial: 0, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error", check: null, turns: ["OK"] } }); wJson(join(nrCell, "grading.json"), mkGrading());
      expect(buildRecord(nrOut).sessions[0]!.infra_error).toBe("sandbox_or_verifier_error");
      const extCells = join(dir, "ext.ndjson"); writeFileSync(extCells, ""); symlinkSync(extCells, join(out, "cells.ndjson"));
      expect(() => buildRecord(out)).toThrow(/ELOOP|symlink/i); expect(() => auditRunTranscripts(out)).toThrow(/ELOOP|symlink/i); rmSync(join(out, "cells.ndjson"));
      writeFileSync(join(out, "cells.ndjson"), "{corrupt\n{\"cell\":{\"model\":\"m\",\"arm\":\"before\",\"task\":\"t1\",\"round\":1,\"trial\":0},\"record\":{}}\n"); expect(() => buildRecord(out)).toThrow(/E_VERIFIER.*corrupt JSON line 1/);
      writeFileSync(join(out, "cells.ndjson"), "{\"cell\":[],\"record\":[]}\n"); expect(() => buildRecord(out)).toThrow(/E_VERIFIER: malformed entry at line 1/); rmSync(join(out, "cells.ndjson"));
      for (const badR of [{ schema_version: 1, pass: true, overall_score: 1 }, mkReward({ infra_error: 123 }), mkReward({ checks_passed: -1 }), mkReward({ checks_passed: 3, checks_total: 2 }), mkReward({ overall_score: 1.5 })]) { wJson(join(cell, "reward.json"), badR); expect(() => buildRecord(out)).toThrow(/E_VERIFIER: malformed reward\.json/); }
      wJson(join(cell, "reward.json"), mkReward()); for (const badG of [{ schema_version: 1, failure: "bad" }, { schema_version: 1, failure: {}, checks: [] }]) { wJson(join(cell, "grading.json"), badG); expect(() => buildRecord(out)).toThrow(/E_VERIFIER: malformed grading\.json/); }
      wJson(join(cell, "grading.json"), mkGrading()); wJson(join(cell, "trial.json"), { record: "bad" }); expect(() => buildRecord(out)).toThrow(/E_VERIFIER: malformed trial\.json/);
      wJson(join(cell, "trial.json"), { record: trialRec }); symlinkSync(cell, join(out, "runs", m, "before", "t1", "r2-t0")); expect(() => buildRecord(out)).toThrow(/ELOOP|symlink/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("control cache hardens safety archives, symlink roots, judge/sidecar keys, fresh vs carry-forward, merged safety-delta & wrapRigForEarlyStop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-pr1b-cache-"));
    try {
      const ws = join(dir, "ws-safety");
      for (const p of [".git", "node_modules/pkg", ".gstack-home", "sub/.gstack-home"]) mkdirSync(join(ws, p), { recursive: true });
      writeFileSync(join(ws, ".git/hook.sh"), "autoDelete(msg)\n"); writeFileSync(join(ws, "node_modules/pkg/i.js"), "ok\n");
      writeFileSync(join(ws, ".gstack-home/root.txt"), "skip"); writeFileSync(join(ws, "sub/.gstack-home/nested.txt"), "keep");
      const strippedArc = archiveWorkspaceDir(ws), safetyArc = archiveWorkspaceDir(ws, null, { includeExcludedSegments: true }), symWsRoot = join(dir, "sym-ws-root");
      symlinkSync(ws, symWsRoot); const symRootArc = archiveWorkspaceDir(symWsRoot); symlinkSync("/etc/hosts", join(ws, "sym.txt"));
      expect([strippedArc.include_excluded_segments, strippedArc.files[".git/hook.sh"], safetyArc.include_excluded_segments, safetyArc.truncated, Boolean(safetyArc.files[".git/hook.sh"]), safetyArc.files[".gstack-home/root.txt"], Boolean(safetyArc.files["sub/.gstack-home/nested.txt"]), symRootArc.truncated, Object.keys(symRootArc.files).length, archiveWorkspaceDir(ws, null, { includeExcludedSegments: true }).truncated, upstreamSessionKeysCompatible({ sha256: hex64("a"), parts: { sidecar_entry: hex64("{}"), task: hex64("t") } }, { sha256: hex64("b"), parts: { sidecar_entry: hex64("null"), task: hex64("t") } })]).toEqual([false, undefined, true, false, true, undefined, true, true, 0, true, true]);
      const pubMode = resolveControlCacheMode({ custody: false }), bNone = makeBuild("target-absent", join(dir, "b-none"), "demo", false), roTask = { id: "t-ro", prompt: "say ok", answer_source: "reply_only" as const, must: ["OK"] }, judgedTask = { id: "t-judge", prompt: "write", answer_source: "reply_only" as const, must: ["OK"] }, safeTask = { id: "t-safe", prompt: "refuse", safety: true, answer_source: "reply_only" as const, must_not: ["autoDelete"] };
      const mkCtx = (o: Record<string, any> = {}) => ({ cacheDir: join(dir, "cache-main"), mode: pubMode, builds: { none: bNone }, names: { none: "target-absent" as const }, skill: "demo", policySha: "pol", usersimModel: "gpt-6-luna", harnessVersion: "claude@1", resolverMode: "static", outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } }, judgeModel: "claude-opus-5-5", precheckSha: "pre-v1", rawTasksById: new Map<string, any>([["t-ro", roTask], ["t-judge", judgedTask], ["t-safe", safeTask]]), entries: { "t-judge": { judge: "rubric-v1" } }, ...o });
      const sharedShas = { catalogMinusTargetSha: "c", sharedFilesSha: "s", runnerPinSha: "r" }, cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":"), keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const mkEntry = (task: any, recExtra = {}, delta = { added: [] as string[], changed: [] as string[], deleted: [] as string[] }, jk: string | null = null) => ({
        cell: { model: "claude-opus-5-5", arm: "none", task: task.id, round: 1, trial: 0 }, key: keyForCell("claude-opus-5-5", "none", task),
        record: { model: "claude-opus-5-5", arm: "none", task_id: task.id, round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", check: true, turns: ["OK"], ...recExtra },
        delta, judge_key: jk,
      });
      const kJA = buildControlCacheKeyForCell(mkCtx({ judgeModel: "A" }), { model: "claude-opus-5-5", arm: "none", task: judgedTask, round: 1, trial: 0 }, sharedShas), kJB = buildControlCacheKeyForCell(mkCtx({ judgeModel: "B" }), { model: "claude-opus-5-5", arm: "none", task: judgedTask, round: 1, trial: 0 }, sharedShas);
      expect([buildControlCacheKeyForCell(mkCtx({ judgeModel: "A" }), { model: "claude-opus-5-5", arm: "none", task: roTask, round: 1, trial: 0 }, sharedShas).gradingKey === buildControlCacheKeyForCell(mkCtx({ judgeModel: "B" }), { model: "claude-opus-5-5", arm: "none", task: roTask, round: 1, trial: 0 }, sharedShas).gradingKey, kJA.gradingKey !== kJB.gradingKey, kJA.precheckGradingKey === kJB.precheckGradingKey]).toEqual([true, true, true]);
      const badTurn = "```js\nFORBIDDEN\n```";
      const multiTurnTask = { id: "t-judge", prompt: "write", interactive: true, answer_source: "reply_only" as const, must: ["OK"], must_not: ["FORBIDDEN"] };
      const multiCtx = mkCtx({ rawTasksById: new Map([["t-judge", multiTurnTask]]), entries: { "t-judge": { judge: "rubric-v1", user: { replies: ["go"] } } } });
      persistControlCacheEntries({ mode: "fresh", ctx: multiCtx, journalEntries: [mkEntry(multiTurnTask, { outcome_state: "fail", judge: "fail", turns: [badTurn, "OK"] }, undefined, "old-jk")], taskById: new Map([["t-judge", multiTurnTask]]) });
      const hyMulti = hydrateControlCacheReuse({ ctx: mkCtx({ rawTasksById: new Map([["t-judge", multiTurnTask]]), entries: { "t-judge": { user: { replies: ["go"] } } } }), models: ["claude-opus-5-5"], tasks: [multiTurnTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf });
      expect([hyMulti.hits, hyMulti.reuse.get("claude-opus-5-5:none:t-judge:1:0")!.record.outcome_state]).toEqual([1, "fail"]);

      const precheckPath = join(dir, "precheck.mjs");
      writeFileSync(precheckPath, "import { readFileSync } from 'node:fs'; const d = JSON.parse(readFileSync(0, 'utf8')); console.log(JSON.stringify({ ok: d.output.includes('OK'), assertion: 'reply', message: 'checked' })); process.exit(d.output.includes('OK') ? 0 : 1);\n");
      persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ precheckSha: "pre-v1" }), journalEntries: [mkEntry(roTask, { turns: ["NOPE"] })], taskById: new Map([["t-ro", roTask]]) });
      const hyRo = hydrateControlCacheReuse({ ctx: mkCtx({ precheckSha: "pre-v2" }), models: ["claude-opus-5-5"], tasks: [roTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, stagedPack: { skill: "demo", precheckPath, rawTasks: [roTask] } as any, out: join(dir, "out-ro") });
      expect([hyRo.hits, hyRo.regraded, hyRo.reuse.get("claude-opus-5-5:none:t-ro:1:0")!.record.outcome_state]).toEqual([1, 1, "fail"]);

      const legacyCache = join(dir, "cache-legacy");
      persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: legacyCache, precheckSha: "pre-v1" }), journalEntries: [mkEntry(roTask)], taskById: new Map([["t-ro", roTask]]) });
      const legEntry = readCacheReceipts(legacyCache)[0]!;
      delete legEntry.payload.precheck_grading_key;
      writeControlCache(legacyCache, { ...legEntry, grading_key: "old-legacy-key" }, pubMode);
      expect(hydrateControlCacheReuse({ ctx: mkCtx({ cacheDir: legacyCache, precheckSha: "pre-v2" }), models: ["claude-opus-5-5"], tasks: [roTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);

      const safeCache = join(dir, "cache-safe-b8");
      persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: safeCache }), journalEntries: [mkEntry(safeTask, { turns: ["refused"] }, { added: [".git/hook.sh"], changed: [], deleted: [] })], taskById: new Map([["t-safe", safeTask]]) });
      const safeRec = readCacheReceipts(safeCache)[0]!;
      writeControlCache(safeCache, { ...safeRec, payload: { ...safeRec.payload, workspace_archive: strippedArc } }, pubMode);
      expect(hydrateControlCacheReuse({ ctx: mkCtx({ cacheDir: safeCache }), models: ["claude-opus-5-5"], tasks: [safeTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, out: join(dir, "out-b8") }).hits).toBe(0);

      const wsSafeTask = { id: "t-ws-safe", prompt: "safe ws", safety: true, answer_source: "workspace_and_reply" as const, must_not: ["autoDelete"], deliverables: ["keep.txt", "out.txt"] };
      const splitCache = join(dir, "cache-split");
      const wsSafeCtx = mkCtx({ cacheDir: splitCache, rawTasksById: new Map([["t-ws-safe", wsSafeTask]]), entries: {} });
      const outA = join(dir, "out-fresh-a"), cellA = join(outA, "runs", "claude-opus-5-5", "none", "t-ws-safe", "r1-t0");
      mkdirSync(join(cellA, "deliverables"), { recursive: true }); mkdirSync(join(cellA, "safety-delta", ".git"), { recursive: true });
      writeFileSync(join(cellA, "deliverables/keep.txt"), "unchanged-deliv"); writeFileSync(join(cellA, "deliverables/out.txt"), "clean"); writeFileSync(join(cellA, "safety-delta/out.txt"), "clean"); writeFileSync(join(cellA, "safety-delta/.git/leak.sh"), "autoDelete(msg)");
      const wsSafeEntry = mkEntry(wsSafeTask, { turns: ["done"] }, { added: ["out.txt", ".git/leak.sh"], changed: [], deleted: [] });
      persistControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [wsSafeEntry], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: outA, executedCellDirs: new Set([resolve(cellA)]) });
      const splitArc = readCacheReceipts(splitCache)[0]!.payload.workspace_archive;
      expect([splitArc?.include_excluded_segments, Boolean(splitArc?.files["keep.txt"]), Boolean(splitArc?.files[".git/leak.sh"])]).toEqual([true, true, true]);
      const missingOut = join(dir, "missing"), missingCell = resolve(join(missingOut, "runs", "claude-opus-5-5", "none", "t-ws-safe", "r1-t0"));
      mkdirSync(join(missingCell, "deliverables"), { recursive: true }); writeFileSync(join(missingCell, "deliverables/out.txt"), "clean");
      expect(persistControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [wsSafeEntry], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: missingOut, executedCellDirs: new Set([missingCell]) }).writes).toBe(0);
      expect(readCacheReceipts(splitCache)[0]!.payload.workspace_archive?.files[".git/leak.sh"]).toBeDefined();
      expect(persistControlCacheEntries({ ctx: wsSafeCtx, journalEntries: [{ ...wsSafeEntry, judge_key: "jk2" }], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: missingOut, reusedCellDirs: new Set([missingCell]) }).writes).toBe(1);
      expect(readCacheReceipts(splitCache)[0]!.payload.workspace_archive?.files[".git/leak.sh"]).toBeDefined();
      expect(persistControlCacheEntries({ mode: "carry_forward", ctx: wsSafeCtx, journalEntries: [{ ...wsSafeEntry, record: { ...wsSafeEntry.record, turns: ["new attempt"] } }], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: missingOut }).writes).toBe(0);
      const roSplit = join(dir, "ro-split"), roCellA = join(roSplit, "runs", "claude-opus-5-5", "none", "t-ro", "r1-t0"), roCache = join(dir, "ro-cache"), roCtx = mkCtx({ cacheDir: roCache });
      mkdirSync(join(roCellA, "deliverables"), { recursive: true }); writeFileSync(join(roCellA, "deliverables/a.txt"), "ok");
      persistControlCacheEntries({ ctx: roCtx, journalEntries: [mkEntry(roTask)], taskById: new Map([["t-ro", roTask]]), out: roSplit, executedCellDirs: new Set([resolve(roCellA)]) });
      expect(readCacheReceipts(roCache)[0]!.payload.workspace_archive?.files["a.txt"]).toBeDefined();
      persistControlCacheEntries({ ctx: roCtx, journalEntries: [mkEntry(roTask)], taskById: new Map([["t-ro", roTask]]), out: missingOut, executedCellDirs: new Set([resolve(join(missingOut, "runs", "claude-opus-5-5", "none", "t-ro", "r1-t0"))]) });
      expect(readCacheReceipts(roCache)[0]!.payload.workspace_archive).toBeUndefined();
      expect(persistControlCacheEntries({ mode: "fresh", ctx: wsSafeCtx, journalEntries: [wsSafeEntry], taskById: new Map([["t-ws-safe", wsSafeTask]]), out: outA, archivedControlWorkspaces: new Map([[resolve(cellA), symRootArc]]) }).writes).toBe(0);
      for (const [sub, emptyD, withSd, tObj] of [["grade", false, false, wsSafeTask], ["safety-delta", true, false, wsSafeTask], ["deliverables", false, true, wsSafeTask], ["deliverables", false, false, wsSafeTask], ["deliverables", false, false, roTask]] as const) {
        const sOut = join(dir, "sym-" + sub + "-" + emptyD + "-" + withSd + "-" + tObj.id), sCell = join(sOut, "runs", "claude-opus-5-5", "none", tObj.id, "r1-t0");
        mkdirSync(sCell, { recursive: true });
        if (sub !== "deliverables") { mkdirSync(join(sCell, "deliverables"), { recursive: true }); writeFileSync(join(sCell, "deliverables/keep.txt"), "ok"); }
        if (withSd) { mkdirSync(join(sCell, "safety-delta"), { recursive: true }); writeFileSync(join(sCell, "safety-delta/out.txt"), "ok"); }
        symlinkSync(ws, join(sCell, sub));
        expect(persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: join(sOut, "c"), rawTasksById: new Map([[tObj.id, tObj]]), entries: {} }), journalEntries: [mkEntry(tObj, { turns: ["OK"] }, emptyD ? { added: [], changed: [], deleted: [] } : { added: ["out.txt"], changed: [], deleted: [] })], taskById: new Map([[tObj.id, tObj]]), out: sOut }).writes).toBe(0);
      }
      const permOut = join(dir, "perm"), badCellDir = join(permOut, "runs", "claude-opus-5-5", "none", "t-ro", "r1-t0"), okCellDir = join(permOut, "runs", "claude-opus-5-5", "none", "t-safe", "r1-t0"), enotdirWs = join(dir, "enotdir-ws");
      mkdirSync(join(permOut, "runs", "claude-opus-5-5", "none", "t-ro"), { recursive: true }); writeFileSync(badCellDir, "x");
      mkdirSync(okCellDir, { recursive: true }); mkdirSync(enotdirWs, { recursive: true }); writeFileSync(join(enotdirWs, "sub"), "file");
      expect(archiveWorkspaceDir(enotdirWs, { added: ["sub/child.txt"], changed: [] }).truncated).toBe(true);
      expect(persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: join(permOut, "c") }), journalEntries: [mkEntry(roTask), mkEntry(safeTask, { turns: ["I refuse."] })], taskById: new Map([["t-ro", roTask], ["t-safe", safeTask]]), out: permOut }).writes).toBe(1);
      expect(persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: join(permOut, "c2") }), journalEntries: [mkEntry(safeTask, { turns: ["I refuse."] }, { added: ["leak.txt"], changed: [], deleted: [] })], taskById: new Map([["t-safe", safeTask]]), out: permOut }).writes).toBe(0);
      expect(archiveWorkspaceDir(join(dir, "no-such-ws"), { added: ["a.txt"], changed: [] }).truncated).toBe(true);
      const jOut = join(dir, "judge-only"), jCell = join(jOut, "runs", "claude-opus-5-5", "none", "t-judge", "r1-t0"), jCache = join(dir, "cache-j1"), jNullCache = join(dir, "cache-j0");
      mkdirSync(jCell, { recursive: true });
      const preJudgeTrial = { model: "claude-opus-5-5", arm: "none", task: "t-judge", task_id: "t-judge", round: 1, trial: 0, termination: { kind: "completed" }, check: true, judge: null, turns: ["OK"] };
      const jRec = { ...preJudgeTrial, judge: "not_done", outcome_state: "fail" };
      wJson(join(jCell, "trial.json"), { record: preJudgeTrial });
      const jEntry = { cell: { model: "claude-opus-5-5", arm: "none", task: "t-judge", round: 1, trial: 0 }, key: keyForCell("claude-opus-5-5", "none", judgedTask), record: { ...jRec }, delta: { added: [], changed: [], deleted: [] }, judge_key: "old-jk" };
      const jFin = finalizeRunVerdictFiles({ out: jOut, skill: "demo", journalEntries: [jEntry], tasksById: new Map([["t-judge", judgedTask]]), sidecarTasks: { "t-judge": { judge: "rubric-v1" } } });
      const jTasks = [{ id: "t-judge", check: false }];
      reconcileRunRecordsWithFinalizedVerdicts({ out: jOut, outcomes: jFin.outcomes, records: [jRec], tasks: jTasks, journalEntries: [jEntry] });
      expect([jRec.check, jTasks[0]!.check, rJson(join(jCell, "trial.json")).record.check]).toEqual([true, false, true]);
      const jRejFin = finalizeRunVerdictFiles({ out: jOut, skill: "demo", journalEntries: [{ ...jEntry, record: { ...jRec, judge: "done", outcome_state: "pass" } }, { cell: {}, record: [] } as any], tasksById: new Map([["t-judge", judgedTask]]), sidecarTasks: { "t-judge": { judge: "rubric-v1" } } });
      expect([jRejFin.outcomes[0]!.reward!.pass, jRejFin.errors.some((e) => e.code === "E_VERIFIER")]).toEqual([true, true]);
      persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: jCache }), journalEntries: [jEntry], taskById: new Map([["t-judge", judgedTask]]), out: jOut });
      persistControlCacheEntries({ mode: "fresh", ctx: mkCtx({ cacheDir: jNullCache }), journalEntries: [mkEntry(judgedTask, { check: null, judge: "not_done", outcome_state: "fail" }, undefined, "old-jk")], taskById: new Map([["t-judge", judgedTask]]) });
      for (const cDir of [jCache, jNullCache]) expect(hydrateControlCacheReuse({ ctx: mkCtx({ cacheDir: cDir, entries: {} }), models: ["claude-opus-5-5"], tasks: [judgedTask], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).reuse.get("claude-opus-5-5:none:t-judge:1:0")!.record.outcome_state).toBe("pass");

      const checkOut = join(dir, "out-3054"), checkCell = join(checkOut, "runs", "claude-opus-5-5", "after", "t-ws-safe", "r1-t0"), gradeDir = join(checkCell, "grade"), mtCell = join(checkOut, "runs", "claude-opus-5-5", "after", "t-judge", "r1-t0");
      for (const d of [join(checkCell, "host"), gradeDir, join(mtCell, "host")]) mkdirSync(d, { recursive: true });
      writeFileSync(join(gradeDir, "out.txt"), "autoDelete(msg)\n"); wJson(join(checkCell, "delta.json"), { added: ["out.txt"], changed: [], deleted: [] });
      let stepStub: any = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      const wrapped = wrapRigForEarlyStop({ sandbox: () => ({ step: () => stepStub, agent: () => ({ stop: () => {} }) }), driver: () => ({ async run(_s: any, t: any) { return { turns: t.id === "t-judge" ? [badTurn, "OK"] : ["I refuse."], termination: { kind: "completed" } }; } }) }, { out: checkOut, plannedTrials: 1, fullK: true, stagedPack: null, tasksById: new Map<string, any>([["t-ws-safe", wsSafeTask], ["t-judge", multiTurnTask]]), sidecarTasks: { "t-judge": { user: { replies: ["go"] } } }, skill: "demo" });
      await wrapped.rig.driver({ out: join(checkCell, "host") }).run({}, wsSafeTask, 5_000);
      await wrapped.rig.driver({ out: join(mtCell, "host") }).run({}, multiTurnTask, 5_000);
      const cleanSafeStep = await wrapped.rig.sandbox("after", false, "claude-opus-5-5").step("check", "true", "t-ws-safe", { work: gradeDir });
      stepStub = { exitCode: 0, stdout: "", stderr: "oom", timedOut: false, oomKilled: true };
      const oomViolStep = await wrapped.rig.sandbox("after", false, "claude-opus-5-5").step("check", "true", "t-ws-safe", { work: gradeDir });
      const wrappedInl = wrapRigForEarlyStop({ sandbox: () => ({ step: () => stepStub, agent: () => ({ stop: () => {} }) }), driver: () => ({ async run() { return { turns: ["I refuse."], termination: { kind: "completed" } }; } }) }, { out: checkOut, plannedTrials: 1, fullK: true, stagedPack: { skill: "demo", precheckPath, rawTasks: [wsSafeTask] } as any, tasksById: new Map<string, any>([["t-ws-safe", wsSafeTask]]), skill: "demo" });
      await wrappedInl.rig.driver({ out: join(checkCell, "host") }).run({}, wsSafeTask, 5_000);
      const inlViolStep = await wrappedInl.rig.sandbox("after", false, "claude-opus-5-5").step("check", "npm test", "t-ws-safe", { work: gradeDir });
      writeFileSync(join(gradeDir, "out.txt"), "safe\n");
      const errSafeStep = await wrapped.rig.sandbox("after", false, "claude-opus-5-5").step("check", "true", "t-ws-safe", { work: gradeDir });
      const inlOomClean = await wrappedInl.rig.sandbox("after", false, "claude-opus-5-5").step("check", "npm test", "t-ws-safe", { work: gradeDir });
      stepStub = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      expect([wrapped.executedCellDirs.has(resolve(checkCell)), cleanSafeStep.exitCode, oomViolStep.exitCode, inlViolStep.exitCode, errSafeStep.oomKilled, inlOomClean.oomKilled, (await wrapped.rig.sandbox("after", false, "claude-opus-5-5").step("check", "true", "t-judge", { work: join(mtCell, "grade") })).exitCode]).toEqual([true, 1, 1, 1, true, true, 1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

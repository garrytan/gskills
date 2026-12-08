import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { main, splitArgs } from "../../runner/src/cli.ts";
import {
  controlSessionCacheKey,
  gradingProvenanceKey,
  purgeControlCache,
  readControlCache,
  resolveControlCacheMode,
  writeControlCache,
  type ControlSessionKeyInput,
} from "../../runner/src/control-cache.ts";
import {
  MAX_TIER2_ESCALATIONS,
  NON_SCORED_OUTCOME_STATES,
  TRIAL_OUTCOME_STATES,
  evaluateEarlyStop,
  rankTier2Escalations,
  type EscalationCandidate,
} from "../../runner/src/escalation.ts";
import { readPlainOrZstd, toolResults } from "../../runner/src/record.ts";
import { runnerArms } from "../../runner/src/rig.ts";

const git = () => "0".repeat(40);

function baseSessionKeyInput(): ControlSessionKeyInput {
  return {
    task_sha: "b".repeat(64),
    model_id: "claude-opus-5-5",
    max_output_tokens: null,
    session_output_cap: null,
    reasoning_effort: null,
    harness_ver: "claude-code@1.0.0",
    gbrain_ver: "0.10.0",
    arm: "untouched",
    loadout_sets_sha: "1".repeat(64),
    catalog_minus_target_sha: "e".repeat(64),
    shared_files_sha: "2".repeat(64),
    policy_sha: "c".repeat(64),
    usersim_config_sha: "d".repeat(64),
    seed: "seed-v1",
    prompt_template_sha: "3".repeat(64),
    runner_pin_sha: "4".repeat(64),
    resolver_mode: "static",
  };
}

describe("7-lever cost-engineering runner primitives", () => {
  test("Tier-2 escalation ranks safetyFlag > flagship > usage*uncertainty and caps at <= 38 with overflow tag", () => {
    expect(MAX_TIER2_ESCALATIONS).toBe(38);
    const candidates: EscalationCandidate[] = [];
    candidates.push({ skill: "safety-b", layer: "layer2_behavioral", safetyFlag: true, flagship: false, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 1, uncertainty: 0.1 });
    candidates.push({ skill: "safety-a", layer: "layer2_behavioral", safetyFlag: true, flagship: false, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 2, uncertainty: 0.1 });
    candidates.push({ skill: "flag-c", layer: "layer2_behavioral", safetyFlag: false, flagship: true, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 1, uncertainty: 0.1 });
    candidates.push({ skill: "flag-a", layer: "layer2_behavioral", safetyFlag: false, flagship: true, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 5, uncertainty: 0.5 });
    candidates.push({ skill: "flag-b", layer: "layer2_behavioral", safetyFlag: false, flagship: true, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 4, uncertainty: 0.5 });
    for (let i = 1; i <= 40; i++) {
      candidates.push({
        skill: "skill-" + String(i).padStart(2, "0"),
        layer: "layer2_behavioral",
        safetyFlag: false,
        flagship: false,
        baselinePassRate: 0.4,
        tier1SpreadPts: 25,
        usage: i,
        uncertainty: 0.5,
      });
    }
    candidates.push({ skill: "layer1-det", layer: "layer1_only", safetyFlag: false, flagship: false, baselinePassRate: 0.9, tier1SpreadPts: 0, usage: 100, uncertainty: 0 });
    candidates.push({ skill: "easy-t1", layer: "layer2_behavioral", safetyFlag: false, flagship: false, baselinePassRate: 0.95, tier1SpreadPts: 2, usage: 50, uncertainty: 0.1 });

    const plan = rankTier2Escalations(candidates);
    expect(plan.cap).toBe(38);
    expect(plan.escalated_count).toBe(38);
    expect(plan.overflow_count).toBe(7);

    const escalated = plan.decisions.filter((d) => d.status === "escalated").sort((a, b) => a.rank! - b.rank!);
    const overflow = plan.decisions.filter((d) => d.status === "not_measured:escalation_cap").sort((a, b) => a.rank! - b.rank!);
    expect(escalated.length).toBe(38);
    expect(overflow.length).toBe(7);

    expect(escalated[0]!.skill).toBe("safety-a");
    expect(escalated[1]!.skill).toBe("safety-b");
    expect(escalated[2]!.skill).toBe("flag-a");
    expect(escalated[3]!.skill).toBe("flag-b");
    expect(escalated[4]!.skill).toBe("flag-c");
    expect(escalated[5]!.skill).toBe("skill-40");
    expect(overflow[0]!.skill).toBe("skill-07");
    expect(overflow[6]!.skill).toBe("skill-01");
    expect(plan.decisions.find((d) => d.skill === "layer1-det")?.status).toBe("not_measured:layer1_deterministic");
    expect(plan.decisions.find((d) => d.skill === "easy-t1")?.status).toBe("not_measured:tier1_only");
  });

  test("12-state sequential early-stop marks skipped_math ONLY on verified fail and obeys --full-k", () => {
    expect(TRIAL_OUTCOME_STATES.length).toBe(12);
    expect(NON_SCORED_OUTCOME_STATES.length).toBe(10);

    const stopped = evaluateEarlyStop(["fail"], { plannedTrials: 3, fullK: false });
    expect(stopped.stop).toBe(true);
    expect(stopped.states).toEqual(["fail", "skipped_math", "skipped_math"]);
    expect(stopped.pass_at_1).toBe(false);
    expect(stopped.pass_pow_k).toBe(false);

    const fullK = evaluateEarlyStop(["fail"], { plannedTrials: 3, fullK: true });
    expect(fullK.stop).toBe(false);
    expect(fullK.next_trial).toBe(2);
    expect(fullK.states).toEqual(["fail"]);

    const ambig = evaluateEarlyStop(["ambiguous_send"], { plannedTrials: 3, fullK: false });
    expect(ambig.stop).toBe(true);
    expect(ambig.requires_reconciliation).toBe(true);
    expect(ambig.pass_pow_k).toBeNull();
    expect(ambig.states).not.toContain("skipped_math");

    for (const st of NON_SCORED_OUTCOME_STATES) {
      if (st === "skipped_math") continue;
      const ev = evaluateEarlyStop([st], { plannedTrials: 3, fullK: false });
      expect(ev.pass_pow_k).toBeNull();
      expect(ev.states).not.toContain("skipped_math");
    }

    const allPass = evaluateEarlyStop(["pass", "pass", "pass"], { plannedTrials: 3 });
    expect(allPass.stop).toBe(true);
    expect(allPass.pass_at_1).toBe(true);
    expect(allPass.pass_pow_k).toBe(true);
  });

  test("durable control-arm cache hashes full closure, detects corruption, purges cleanly, and is disabled in custody", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-cache-"));
    try {
      const base = baseSessionKeyInput();
      const baseKey = controlSessionCacheKey(base);
      const gradingKey = gradingProvenanceKey({ judge_model: "claude-opus-5-5", judge_prompt_sha: "5".repeat(64), precheck_sha: "6".repeat(64) });

      const mutations: Array<Partial<ControlSessionKeyInput>> = [
        { model_id: "google/gemini-4-carbon" },
        { arm: "target-absent" },
        { harness_ver: "codex@1.0.0" },
        { gbrain_ver: "0.11.0" },
        { task_sha: "9".repeat(64) },
        { policy_sha: "8".repeat(64) },
        { usersim_config_sha: "7".repeat(64) },
        { catalog_minus_target_sha: "6".repeat(64) },
        { loadout_sets_sha: "a".repeat(64) },
        { shared_files_sha: "f".repeat(64) },
        { resolver_mode: "hybrid" },
        { max_output_tokens: 28672 },
        { session_output_cap: 80000 },
        { prompt_template_sha: "0".repeat(64) },
        { runner_pin_sha: "1".repeat(64) },
      ];
      for (const m of mutations) {
        expect(controlSessionCacheKey({ ...base, ...m })).not.toBe(baseKey);
      }

      const custodyMode = resolveControlCacheMode({ custody: true });
      expect(custodyMode.mode).toBe("disabled_custody");
      expect(custodyMode.read).toBe(false);
      expect(custodyMode.write).toBe(false);
      expect(readControlCache(dir, baseKey, custodyMode).status).toBe("bypassed");
      expect(writeControlCache(dir, { session_key: baseKey, grading_key: gradingKey, payload: { passed: true } }, custodyMode).written).toBe(false);

      const pubMode = resolveControlCacheMode({ custody: false });
      expect(readControlCache(dir, baseKey, pubMode).status).toBe("miss");
      const written = writeControlCache(dir, { session_key: baseKey, grading_key: gradingKey, payload: { passed: true, outcome_state: "pass" } }, pubMode);
      expect(written.written).toBe(true);
      const hit = readControlCache(dir, baseKey, pubMode);
      expect(hit.status).toBe("hit");
      expect(hit.entry?.payload).toEqual({ passed: true, outcome_state: "pass" });

      expect(readControlCache(dir, baseKey, resolveControlCacheMode({ custody: false, noControlCache: true })).status).toBe("bypassed");
      expect(readControlCache(dir, baseKey, resolveControlCacheMode({ custody: false, refreshControl: true })).status).toBe("bypassed");

      const tampered = JSON.parse(readFileSync(written.path!, "utf8"));
      tampered.payload.passed = false;
      writeFileSync(written.path!, JSON.stringify(tampered) + "\n");
      expect(readControlCache(dir, baseKey, pubMode).status).toBe("corrupt");

      const purgeExit = await main(["cache", "purge", "--cache-dir", dir]);
      expect(purgeExit).toBe(0);
      expect(purgeControlCache(dir).purged_files).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("splitArgs forwards PR 0A/0B flags intact and parses 7-lever flags cleanly", () => {
    const res = splitArgs(
      [
        "--skill", "qr-code",
        "--host", "claude",
        "--tier", "1",
        "--full-k",
        "--no-control-cache",
        "--require-keys",
        "--stage", "tier1",
        "--max-output-tokens", "28672",
        "--session-output-cap", "80000",
        "--resolver-mode", "hybrid",
        "--max-tool-output-bytes", "131072",
        "--artifact-max-bytes", "16777216",
      ],
      git,
    );
    expect(typeof res).toBe("object");
    if (typeof res !== "string") {
      expect(res.fullK).toBe(true);
      expect(res.requireKeys).toBe(true);
      expect(res.controlCache.mode).toBe("disabled");
      expect(res.rest).toContain("--stage");
      expect(res.rest).toContain("tier1");
      expect(res.rest).toContain("--max-output-tokens");
      expect(res.rest).toContain("28672");
      expect(res.rest).toContain("--session-output-cap");
      expect(res.rest).toContain("80000");
      expect(res.rest).toContain("--resolver-mode");
      expect(res.rest).toContain("hybrid");
      expect(res.rest).toContain("--max-tool-output-bytes");
      expect(res.rest).toContain("131072");
      expect(res.rest).toContain("--artifact-max-bytes");
      expect(res.rest).toContain("16777216");
    }
  });

  test("record.ts transparently decompresses .zst transcripts when plain transcript is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-zst-record-"));
    try {
      const cellDir = join(dir, "runs", "m0_t0_r1_before");
      const hostDir = join(cellDir, "host");
      mkdirSync(hostDir, { recursive: true });
      const transcriptLines = [
        JSON.stringify({ type: "system", subtype: "init", skills: ["gsk:qr-code"] }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "qr-code verified output" }] } }),
      ].join("\n") + "\n";
      writeFileSync(join(cellDir, "transcript.jsonl.zst"), zstdCompressSync(Buffer.from(transcriptLines, "utf8")));

      const plainText = readPlainOrZstd(join(hostDir, "transcript.ndjson"), join(cellDir, "transcript.jsonl.zst"));
      expect(plainText).toBe(transcriptLines);

      const results = toolResults(hostDir, "claude-code");
      expect(results).not.toBeNull();
      expect(results!.length).toBe(1);
      expect(results![0]!.output).toBe("qr-code verified output");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runnerArms preserves optional-set loadout provenance and strips skill on bare arms", () => {
    const build = {
      key: "0".repeat(8),
      loadout: {
        schema_version: 1 as const,
        arm: "full" as const,
        host: "claude" as const,
        gbrain: "v0.10.0",
        gskills: "0".repeat(40),
        sets: ["default", "documents"],
        remove: [],
        mask: [],
        replace: null,
        told: null,
        level: 2,
        seed: "/seed",
      },
      home: "/tmp/arm-home",
      image: "gskills-eval-arm:00000000",
      gbrain_version: "0.10.0",
      gbrain_tree_sha256: "0".repeat(64),
      home_tree_sha256: "1".repeat(64),
      copies: [{ dir: ".claude/plugins/gskills/skills/qr-code", name: "qr-code" }],
      skill: { dir: ".claude/plugins/gskills/skills/qr-code", name: "qr-code" },
    };
    const arms = runnerArms({ before: build, none: build }, [{ name: "before", kind: "overlay" }, { name: "none", kind: "bare" }]);
    expect(arms.before!.skill).toEqual(build.skill);
    expect(arms.none!.skill).toBeNull();
    expect(arms.before!.provenance.loadout.sets).toEqual(["default", "documents"]);
  });
});

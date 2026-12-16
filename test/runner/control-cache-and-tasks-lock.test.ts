import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveControlCacheMode } from "../../runner/src/control-cache.ts";
import {
  buildControlCacheKeyForCell,
  hydrateControlCacheReuse,
  persistControlCacheEntries,
  runManagedRealHost,
  upstreamSessionKeysCompatible,
  type ControlCacheContext,
} from "../../runner/src/host-exec.ts";
import { resolveStagedPackPreflightLock, runnerNames, splitArgs } from "../../runner/src/cli.ts";
import { safetyStops } from "../../runner/src/safety.ts";
import { loadPublicEvalPack, stagePublicEvalPack, type StagedPublicEvalPack } from "../../runner/src/co-located.ts";
import { loadoutFor, type ArmBuild, type ArmKind } from "../../runner/src/arms.ts";
import { HERE, load, pinProblems, runnerDir } from "../../runner/src/runner.ts";

const pinnedRunnerDir = runnerDir(process.env);
const hasPinnedRunner = pinProblems(pinnedRunnerDir).length === 0;
if (!hasPinnedRunner && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") {
  throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(pinnedRunnerDir).join("; "));
}
const runnerTest = hasPinnedRunner ? test : test.skip;

const hex64 = (seed: string) => createHash("sha256").update(seed).digest("hex");

function makeRealishArmBuild(opts: {
  arm: ArmKind;
  home: string;
  skill: string;
  gbrainVersion?: string;
  gbrainTree?: string;
  gskillsTree?: string | null;
  seedTree?: string;
  builderSha?: string;
  hostImage?: string;
  homeTree?: string;
  edited?: string | null;
  maskGbrain?: boolean;
  keyOverride?: string;
  withSkillFile?: boolean;
}): ArmBuild {
  const loadout = loadoutFor(opts.arm, {
    skill: opts.skill,
    host: "claude",
    gbrain: "0.60.781",
    gskills: "HEAD",
    seed: join(opts.home, "seed"),
    edited: opts.edited ?? null,
    maskGbrain: opts.maskGbrain ?? false,
    sets: ["default"],
  });
  const inputs = {
    gskills_tree: opts.gskillsTree === undefined ? (opts.arm === "untouched" ? null : hex64("gskills-tree-v1")) : opts.gskillsTree,
    seed_tree: opts.seedTree ?? hex64("seed-tree-v1"),
    replace_tree: opts.edited ? hex64("replace-tree-" + opts.edited) : null,
    builder_sha256: opts.builderSha ?? hex64("builder-v1"),
    host_image: opts.hostImage ?? "sha256:" + hex64("host-img-v1"),
  };
  const key =
    opts.keyOverride ??
    createHash("sha256")
      .update(
        JSON.stringify({
          loadout: { ...loadout, seed: null, replace: loadout.replace ? { skill: loadout.replace.skill } : null },
          inputs,
          skill: opts.skill,
        }),
      )
      .digest("hex")
      .slice(0, 24);
  const helperDir = join(opts.home, ".claude", "skills", "helper-neighbor");
  mkdirSync(helperDir, { recursive: true });
  writeFileSync(
    join(helperDir, "SKILL.md"),
    "---\nname: helper-neighbor\ndescription: Neighbor skill in arm index.\n---\n# helper-neighbor\n",
  );
  let skillInfo: ArmBuild["skill"] = null;
  if (opts.withSkillFile && opts.arm !== "target-absent" && opts.arm !== "untouched") {
    const skillDir = join(opts.home, ".claude", "skills", opts.skill);
    mkdirSync(skillDir, { recursive: true });
    const skillFile = join(skillDir, "SKILL.md");
    if (!existsSync(skillFile)) {
      writeFileSync(
        skillFile,
        "---\nname: " +
          opts.skill +
          "\ndescription: Synthetic test skill for " +
          opts.skill +
          "\n---\n# " +
          opts.skill +
          "\nFollow test rules.\n",
      );
    }
    skillInfo = {
      roots: [".claude/skills/" + opts.skill],
      skillMd: ".claude/skills/" + opts.skill + "/SKILL.md",
      dir: skillDir,
      file: skillFile,
    };
  }
  return {
    schema_version: 1,
    key,
    loadout,
    inputs,
    gbrain_version: opts.gbrainVersion ?? "0.60.781",
    gbrain_tree_sha256: opts.gbrainTree ?? hex64("gbrain-tree-v1"),
    home: opts.home,
    home_tree_sha256: opts.homeTree ?? hex64("home-tree-" + opts.arm + "-v1"),
    copies: [],
    skill: skillInfo,
    plugins: [],
    image: "gskills-eval-arm:" + key.slice(0, 16),
  };
}

function writeFakeHostTranscript(cellDir: string, label: string): void {
  const hostDir = join(cellDir, "host");
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(hostDir + "/transcript.ndjson", JSON.stringify({ type: "assistant", text: label }) + "\n");
}

function makeFakeSessionKey(overrides: Partial<Record<string, string>> = {}): { sha256: string; parts: Record<string, string> } {
  const parts: Record<string, string> = {
    arm_tree: hex64("arm-tree-v1"),
    task: hex64("task-v1"),
    sidecar_entry: hex64("sidecar-v1"),
    fixture_tree: hex64("fixture-v1"),
    verifier: hex64("verifier-v1"),
    image_digest: hex64("image-v1"),
    recipe: hex64("recipe-v1"),
    model: hex64("model-v1"),
    host_version: hex64("host-v1"),
    adapter_sha256: hex64("adapter-v1"),
    isolation: hex64("isolation-v1"),
    timeout_s: hex64("timeout-v1"),
    env_values: hex64("env-v1"),
    policy: hex64("policy-v1"),
    ...overrides,
  };
  const sha256 = hex64(
    Object.keys(parts)
      .sort()
      .map((k) => k + "=" + parts[k])
      .join("\n"),
  );
  return { sha256, parts };
}

describe("control-cache multi-round & 3-arm hydration (runner/src/host-exec.ts)", () => {
  test("upstreamSessionKeysCompatible enforces exact match on deterministic parts and only permits flagged arm_tree / offering drift", () => {
    const k1 = makeFakeSessionKey({ arm_tree: hex64("home-1"), offering: hex64("off-after") });
    const k2 = makeFakeSessionKey({ arm_tree: hex64("home-2"), offering: hex64("off-absent") });
    const kBadImage = makeFakeSessionKey({ arm_tree: hex64("home-2"), image_digest: hex64("image-v2") });
    const kBadPrompt = makeFakeSessionKey({ task: hex64("task-v2") });
    const kExtraPart = makeFakeSessionKey({ artifacts: hex64("artifacts-v1") });

    expect(upstreamSessionKeysCompatible(k1, k1)).toBe(true);
    expect(upstreamSessionKeysCompatible(k1, k2)).toBe(false);
    expect(upstreamSessionKeysCompatible(k1, k2, { allowArmTreeDrift: true })).toBe(false);
    expect(upstreamSessionKeysCompatible(k1, k2, { allowArmTreeDrift: true, allowOfferingNameDrift: true })).toBe(true);
    expect(upstreamSessionKeysCompatible(k1, kBadImage, { allowArmTreeDrift: true, allowOfferingNameDrift: true })).toBe(false);
    expect(upstreamSessionKeysCompatible(k1, kBadPrompt, { allowArmTreeDrift: true, allowOfferingNameDrift: true })).toBe(false);
    expect(upstreamSessionKeysCompatible(k1, kExtraPart, { allowArmTreeDrift: true, allowOfferingNameDrift: true })).toBe(false);
    // Synthetic non-hex keys still fail closed unless identical.
    expect(upstreamSessionKeysCompatible({ digest: "v1" }, { digest: "v2" }, { allowArmTreeDrift: true })).toBe(false);
    expect(upstreamSessionKeysCompatible({ digest: "v1" }, { digest: "v1" })).toBe(true);
  });

  test("hydrates Round 1 + Round 2+ across 2-arm <-> 3-arm (and untouched), rewrites arm/round/trial, and handles rebuild home_tree_sha256 + keyword offering parity", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-multi-"));
    try {
      const cacheDir = join(dir, "cache");
      const out2Arm = join(dir, "out-2arm");
      const out3Arm = join(dir, "out-3arm");
      const outReverse = join(dir, "out-reverse");
      const skill = "task-hygiene";
      const task = { id: "t-multi", prompt: "Audit the task hygiene fixture." };
      const cellIdOf = (c: { model: string; arm: string; task: string; round: number; trial: number }) =>
        [c.model, c.arm, c.task, c.round, c.trial].join(":");

      // Run 1: untouched + full + target-absent -> names = { none: "untouched", before: "full", after: "target-absent" }
      const namesBefore = runnerNames(["untouched", "full", "target-absent"]);
      expect(namesBefore).toEqual({ none: "untouched", before: "full", after: "target-absent" });
      const buildNone1 = makeRealishArmBuild({
        arm: "untouched",
        home: join(dir, "home-1-none"),
        skill,
        homeTree: hex64("ephemeral-home-1-none"),
      });
      const buildFull1 = makeRealishArmBuild({
        arm: "full",
        home: join(dir, "home-1-before"),
        skill,
        homeTree: hex64("ephemeral-home-1-before"),
        withSkillFile: true,
      });
      const buildAbsent1 = makeRealishArmBuild({
        arm: "target-absent",
        home: join(dir, "home-1-after"),
        skill,
        homeTree: hex64("ephemeral-home-1-after"),
      });

      const offering1 = new Map<string, Record<string, unknown>>([
        ["none", { mode: "keyword", arm: "untouched", target_skill: skill, forbidden_slugs: [skill], index_sha256: hex64("idx-untouched") }],
        ["before", { mode: "keyword", arm: "full", target_skill: skill, forbidden_slugs: [], index_sha256: hex64("idx-full") }],
        ["after", { mode: "keyword", arm: "target-absent", target_skill: skill, forbidden_slugs: [skill], index_sha256: hex64("idx-absent") }],
      ]);

      const ctx1: ControlCacheContext = {
        cacheDir,
        mode: resolveControlCacheMode({ custody: false }),
        names: namesBefore,
        builds: { none: buildNone1, before: buildFull1, after: buildAbsent1 },
        skill,
        policySha: hex64("policy-v1"),
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@2.1.0",
        resolverMode: "keyword",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "gpt-6.2-astra",
        precheckSha: null,
        fixtureTreeSha: hex64("fixture-v1"),
        timeoutS: 300,
        armOfferingKeys: offering1,
      };

      const keyFor1 = (_m: string, a: string, _t: any) =>
        makeFakeSessionKey({
          arm_tree: a === "none" ? buildNone1.home_tree_sha256 : a === "before" ? buildFull1.home_tree_sha256 : buildAbsent1.home_tree_sha256,
          offering: hex64("run-local-offering-1-" + a),
        });

      // Populate Round 1 and Round 2 host evidence for all 3 arms; only control arms (none=untouched, after=target-absent) persist!
      const journalEntries: any[] = [];
      for (const round of [1, 2] as const) {
        for (const arm of ["none", "before", "after"] as const) {
          const cellDir = join(out2Arm, "runs", "claude-opus-5-5", arm, task.id, "r" + round + "-t0");
          writeFakeHostTranscript(cellDir, "run1-" + arm + "-r" + round);
          const cellUpstream = keyFor1("claude-opus-5-5", arm, task);
          journalEntries.push({
            cell: { model: "claude-opus-5-5", arm, task: task.id, round, trial: 0 },
            key: cellUpstream,
            record: {
              model: "claude-opus-5-5",
              arm,
              task: task.id,
              round,
              trial: 0,
              termination: { kind: "completed" },
              outcome_state: arm === "before" ? "pass" : "fail",
              check: arm === "before",
              turns: ["output-" + arm + "-r" + round],
            },
            delta: null,
            judge_key: null,
          });
        }
      }

      const persisted = persistControlCacheEntries({
        ctx: ctx1,
        journalEntries,
        taskById: new Map([[task.id, task]]),
        out: out2Arm,
      });
      // Control arms (none=untouched + after=target-absent) x 2 rounds = 4 writes; full (before) is treatment and NOT cached.
      expect(persisted.writes).toBe(4);

      // Run 2: 4-arm with edited (--arms untouched,full,edited,target-absent --edited ...), rebuilt homes with DIFFERENT home_tree_sha256.
      // Notice target-absent changes runner name from "after" -> "absent"!
      const namesEdited = runnerNames(["untouched", "full", "edited", "target-absent"]);
      expect(namesEdited).toEqual({ none: "untouched", before: "full", after: "edited", absent: "target-absent" });
      const buildNone2 = makeRealishArmBuild({
        arm: "untouched",
        home: join(dir, "home-2-none-rebuilt"),
        skill,
        homeTree: hex64("ephemeral-home-2-none-AFTER-CLEAN-ALL"),
      });
      const buildFull2 = makeRealishArmBuild({
        arm: "full",
        home: join(dir, "home-2-before-rebuilt"),
        skill,
        edited: join(dir, "edited-v1"),
        homeTree: hex64("ephemeral-home-2-before"),
        withSkillFile: true,
      });
      const buildEdited2 = makeRealishArmBuild({
        arm: "edited",
        home: join(dir, "home-2-edited"),
        skill,
        edited: join(dir, "edited-v1"),
        homeTree: hex64("ephemeral-home-2-edited"),
        withSkillFile: true,
      });
      const buildAbsent2 = makeRealishArmBuild({
        arm: "target-absent",
        home: join(dir, "home-2-absent-rebuilt"),
        skill,
        homeTree: hex64("ephemeral-home-2-absent-AFTER-CLEAN-ALL"),
      });

      const offering2 = new Map<string, Record<string, unknown>>([
        ["none", { mode: "keyword", arm: "untouched", target_skill: skill, forbidden_slugs: [skill], index_sha256: hex64("idx-untouched") }],
        ["before", { mode: "keyword", arm: "full", target_skill: skill, forbidden_slugs: [], index_sha256: hex64("idx-full") }],
        ["after", { mode: "keyword", arm: "edited", target_skill: skill, forbidden_slugs: [], index_sha256: hex64("idx-edited") }],
        ["absent", { mode: "keyword", arm: "target-absent", target_skill: skill, forbidden_slugs: [skill], index_sha256: hex64("idx-absent") }],
      ]);

      const ctx2: ControlCacheContext = {
        ...ctx1,
        names: namesEdited,
        builds: { none: buildNone2, before: buildFull2, after: buildEdited2, absent: buildAbsent2 },
        armOfferingKeys: offering2,
      };

      const keyFor2 = (_m: string, a: string, _t: any) =>
        makeFakeSessionKey({
          arm_tree: a === "none" ? buildNone2.home_tree_sha256 : buildAbsent2.home_tree_sha256,
          offering: hex64("run-local-offering-2-" + a),
        });

      const hydEdited = hydrateControlCacheReuse({
        ctx: ctx2,
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell: keyFor2,
        cellIdOf,
        out: out3Arm,
        deferMaterialize: true,
        harness: "claude",
        requireHostEvidence: true,
      });

      // Both control arms (none=untouched, absent=target-absent) hit across BOTH Round 1 AND Round 2!
      expect(hydEdited.hits).toBe(4);
      expect(hydEdited.misses).toBe(0);
      expect(hydEdited.reuse.size).toBe(4);
      expect(hydEdited.hydratedCells.size).toBe(4);
      // Treatment arms ("before" = full, "after" = edited) are NEVER hydrated from control cache.
      expect(hydEdited.reuse.has("claude-opus-5-5:before:t-multi:1:0")).toBe(false);
      expect(hydEdited.reuse.has("claude-opus-5-5:after:t-multi:1:0")).toBe(false);
      expect(hydEdited.reuse.has("claude-opus-5-5:after:t-multi:2:0")).toBe(false);
      // Rewritten record.arm / round / trial match 3/4-arm runner names ("after" -> "absent")!
      const absentR1 = hydEdited.reuse.get("claude-opus-5-5:absent:t-multi:1:0");
      const absentR2 = hydEdited.reuse.get("claude-opus-5-5:absent:t-multi:2:0");
      expect(absentR1.record.arm).toBe("absent");
      expect(absentR1.record.round).toBe(1);
      expect(absentR1.record.turns).toEqual(["output-after-r1"]);
      expect(absentR2.record.arm).toBe("absent");
      expect(absentR2.record.round).toBe(2);
      expect(absentR2.record.turns).toEqual(["output-after-r2"]);
      // deferMaterialize: true wrote zero ghost files before runOnHost.
      expect(existsSync(join(out3Arm, "runs"))).toBe(false);

      // Explicit Round 3 request hits 4 (r1+r2) and counts 2 misses for uncached r3.
      const hydR3 = hydrateControlCacheReuse({
        ctx: ctx2,
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        rounds: [1, 2, 3],
        existingReuse: new Map(),
        keyForCell: keyFor2,
        cellIdOf,
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(hydR3.hits).toBe(4);
      expect(hydR3.misses).toBe(2);

      // Reverse direction: 3-arm writes Round 3 under "absent" -> 2-arm hydrates Round 3 under "after" with record.arm rewritten!
      const cellDirR3 = join(out3Arm, "runs", "claude-opus-5-5", "absent", task.id, "r3-t0");
      writeFakeHostTranscript(cellDirR3, "3arm-absent-r3");
      const cellUpstreamR3 = keyFor2("claude-opus-5-5", "absent", task);
      const persistedR3 = persistControlCacheEntries({
        ctx: ctx2,
        journalEntries: [
          {
            cell: { model: "claude-opus-5-5", arm: "absent", task: task.id, round: 3, trial: 0 },
            key: cellUpstreamR3,
            record: {
              model: "claude-opus-5-5",
              arm: "absent",
              task: task.id,
              round: 3,
              trial: 0,
              termination: { kind: "completed" },
              outcome_state: "fail",
              check: false,
              turns: ["output-absent-r3"],
            },
            delta: null,
            judge_key: null,
          },
        ],
        taskById: new Map([[task.id, task]]),
        out: out3Arm,
      });
      expect(persistedR3.writes).toBe(1);

      const hydReverse = hydrateControlCacheReuse({
        ctx: ctx1,
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        rounds: [3],
        existingReuse: new Map(),
        keyForCell: keyFor1,
        cellIdOf,
        out: outReverse,
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(hydReverse.hits).toBe(1);
      expect(hydReverse.misses).toBe(1); // "none" r3 was not cached
      const revR3 = hydReverse.reuse.get("claude-opus-5-5:after:t-multi:3:0");
      expect(revR3.record.arm).toBe("after");
      expect(revR3.record.round).toBe(3);
      expect(revR3.record.turns).toEqual(["output-absent-r3"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails closed on any invalidation input: prompt, fixture, harness, model, image digest, gbrain tree, arm key, offering index, stub arm_tree, or custody", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-inval-"));
    try {
      const cacheDir = join(dir, "cache");
      const out1 = join(dir, "out1");
      const skill = "task-hygiene";
      const task = { id: "t-inv", prompt: "Original prompt." };
      const cellIdOf = (c: { model: string; arm: string; task: string; round: number; trial: number }) =>
        [c.model, c.arm, c.task, c.round, c.trial].join(":");

      const bAbsent = makeRealishArmBuild({ arm: "target-absent", home: join(dir, "h-absent"), skill });
      const offering = new Map<string, Record<string, unknown>>([
        ["after", { mode: "keyword", arm: "target-absent", target_skill: skill, forbidden_slugs: [skill], index_sha256: hex64("idx-v1") }],
      ]);

      const baseCtx: ControlCacheContext = {
        cacheDir,
        mode: resolveControlCacheMode({ custody: false }),
        names: { after: "target-absent" },
        builds: { after: bAbsent },
        skill,
        policySha: hex64("pol-v1"),
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@2.1.0",
        resolverMode: "keyword",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "gpt-6.2-astra",
        precheckSha: null,
        fixtureTreeSha: hex64("fix-v1"),
        timeoutS: 300,
        armOfferingKeys: offering,
      };
      const baseKey = () => makeFakeSessionKey({ arm_tree: bAbsent.home_tree_sha256, offering: hex64("off-after") });

      writeFakeHostTranscript(join(out1, "runs", "claude-opus-5-5", "after", task.id, "r1-t0"), "seed");
      expect(
        persistControlCacheEntries({
          ctx: baseCtx,
          journalEntries: [
            {
              cell: { model: "claude-opus-5-5", arm: "after", task: task.id, round: 1, trial: 0 },
              key: baseKey(),
              record: { model: "claude-opus-5-5", arm: "after", task: task.id, round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, turns: ["no-skill"] },
              delta: null,
              judge_key: null,
            },
          ],
          taskById: new Map([[task.id, task]]),
          out: out1,
        }).writes,
      ).toBe(1);

      // Baseline sanity: exact match hits (missing Round 2 does not count as a miss when rounds is omitted).
      const baseline = hydrateControlCacheReuse({
        ctx: baseCtx,
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell: baseKey,
        cellIdOf,
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(baseline.hits).toBe(1);
      expect(baseline.misses).toBe(0);

      // Rebuilt home_tree_sha256 with identical deterministic build inputs still HITS.
      const rebuiltHome = makeRealishArmBuild({ arm: "target-absent", home: join(dir, "h-absent-rebuilt"), skill, homeTree: hex64("rebuilt-home-tree") });
      const rebuiltHit = hydrateControlCacheReuse({
        ctx: { ...baseCtx, builds: { after: rebuiltHome } },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell: () => makeFakeSessionKey({ arm_tree: rebuiltHome.home_tree_sha256, offering: hex64("off-after") }),
        cellIdOf,
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(rebuiltHit.hits).toBe(1);

      const checkMiss = (label: string, ctx: ControlCacheContext, models = ["claude-opus-5-5"], tasks = [task], keyForCell = baseKey) => {
        const res = hydrateControlCacheReuse({
          ctx,
          models,
          tasks,
          trials: 1,
          existingReuse: new Map(),
          keyForCell,
          cellIdOf,
          harness: "claude",
          requireHostEvidence: true,
        });
        expect(res.hits, label + " must miss").toBe(0);
      };

      // 1. Task prompt changed
      checkMiss("prompt changed", baseCtx, ["claude-opus-5-5"], [{ id: "t-inv", prompt: "Changed prompt." }]);
      // 2. Fixture tree changed
      checkMiss("fixture changed", { ...baseCtx, fixtureTreeSha: hex64("fix-v2") });
      // 3. Harness version changed
      checkMiss("harness changed", { ...baseCtx, harnessVersion: "claude@2.2.0" });
      // 4. Model changed
      checkMiss("model changed", baseCtx, ["google/gemini-4-neon"]);
      // 5. Image digest changed in upstream key
      checkMiss("image digest changed", baseCtx, ["claude-opus-5-5"], [task], () => makeFakeSessionKey({ arm_tree: bAbsent.home_tree_sha256, offering: hex64("off-after"), image_digest: hex64("image-v2") }));
      // 6. Adapter SHA changed in upstream key
      checkMiss("adapter sha changed", baseCtx, ["claude-opus-5-5"], [task], () => makeFakeSessionKey({ arm_tree: bAbsent.home_tree_sha256, offering: hex64("off-after"), adapter_sha256: hex64("adapter-v2") }));
      // 7. GBrain tree SHA changed
      const bNewGbrain = makeRealishArmBuild({ arm: "target-absent", home: join(dir, "h-gb"), skill, gbrainTree: hex64("gbrain-tree-v2") });
      checkMiss("gbrain_tree_sha256 changed", { ...baseCtx, builds: { after: bNewGbrain } });
      // 8. Arm build key / gskills tree changed
      const bNewTree = makeRealishArmBuild({ arm: "target-absent", home: join(dir, "h-gtree"), skill, gskillsTree: hex64("gskills-tree-v2") });
      checkMiss("gskills_tree changed", { ...baseCtx, builds: { after: bNewTree } });
      // 9. Offering index changed
      const offeringV2 = new Map<string, Record<string, unknown>>([
        ["after", { mode: "keyword", arm: "target-absent", target_skill: skill, forbidden_slugs: [skill], index_sha256: hex64("idx-v2") }],
      ]);
      checkMiss("offering index changed", { ...baseCtx, armOfferingKeys: offeringV2 });
      // 10. Resolver mode changed (keyword -> static)
      checkMiss("resolver mode changed", { ...baseCtx, resolverMode: "static", armOfferingKeys: new Map() });
      // 11. Incomplete stub ArmBuild (missing real 64-hex gbrain_tree_sha256) with changed arm_tree -> fails closed
      const stubBuild = { ...bAbsent, gbrain_tree_sha256: "not-a-hex64" } as unknown as ArmBuild;
      const keyWithNewArmTree = () => makeFakeSessionKey({ arm_tree: hex64("arm-tree-drifted"), offering: hex64("off-after") });
      const kSameStub = buildControlCacheKeyForCell(baseCtx, { model: "claude-opus-5-5", arm: "after", task, round: 1, trial: 0 }, { catalogMinusTargetSha: "c", sharedFilesSha: "s", runnerPinSha: "r" });
      expect(kSameStub.sessionKey).toMatch(/^[0-9a-f]{64}$/);
      checkMiss("stub arm build rejects arm_tree drift", { ...baseCtx, builds: { after: stubBuild } }, ["claude-opus-5-5"], [task], keyWithNewArmTree);
      // 12. Custody mode strictly bypasses
      const custodyRes = hydrateControlCacheReuse({
        ctx: { ...baseCtx, mode: resolveControlCacheMode({ custody: true }) },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell: baseKey,
        cellIdOf,
      });
      expect(custodyRes.bypassed).toBe(true);
      expect(custodyRes.hits).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  runnerTest("end-to-end runManagedRealHost + pinned runOnHost reuses Round 1 & Round 2 target-absent across 2-arm -> 3-arm at $0 and avoids phantom r2 dirs when Round 2 does not run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-e2e-ctrl-"));
    try {
      const controlCachePath = join(dir, "control-cache");
      const tasksDir = join(dir, "tasks");
      mkdirSync(tasksDir, { recursive: true });
      const tasksPath = join(tasksDir, "tasks.json");
      const taskObj = {
        id: "t-e2e",
        prompt: "Write result.txt with OK to pass.",
        check: "grep -qx OK result.txt",
      };
      writeFileSync(tasksPath, JSON.stringify({ schema_version: 1, tasks: [taskObj] }, null, 2) + "\n");

      const { loadPolicy } = await load("src/skill-eval/cli/policy.ts", process.env);
      const policy = loadPolicy(join(HERE, "policy.json"));
      const skill = "task-hygiene";
      const model = "claude-opus-5-5";
      const judgeModel = "gpt-6.2-astra";
      const usersimModel = "gpt-6-luna";

      const makeInProcessRig = (opts: {
        builds: Record<string, ArmBuild>;
        armPass: Record<string, boolean>;
        trialDriverCalls: Array<{ arm: string; task: string; round: number; trial: number }>;
      }) => {
        const arms: Record<string, any> = {};
        for (const [armName, b] of Object.entries(opts.builds)) {
          arms[armName] = {
            tree_sha256: b.home_tree_sha256,
            skill: b.skill ? { roots: b.skill.roots, skillMd: b.skill.skillMd, dir: b.skill.dir, file: b.skill.file } : null,
            gstack: null,
            plugins: [],
          };
        }
        const sandboxFor = (armName: string) => ({
          isolation: "process" as const,
          workPath: (work: string) => work,
          fixturesPath: (fixtures: string) => fixtures,
          homePath: () => opts.builds[armName]?.home ?? dir,
          step: (_role: "setup" | "check", command: string, _task: string, stepOpts: any) => {
            const r = spawnSync("/bin/sh", ["-c", command], {
              cwd: stepOpts.work,
              env: stepOpts.env,
              encoding: "utf8",
              timeout: stepOpts.timeoutMs,
            });
            return {
              exitCode: r.status,
              timedOut: false,
              stdout: String(r.stdout ?? ""),
              stderr: String(r.stderr ?? ""),
            };
          },
          agent: (_task: string, agentOpts: any) => ({
            exec: (cmd: string, timeoutMs: number) => {
              const r = spawnSync("/bin/sh", ["-c", cmd], { cwd: agentOpts.work, env: agentOpts.env, encoding: "utf8", timeout: timeoutMs });
              return { exitCode: r.status, timedOut: false, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
            },
            spawn: () => {
              throw new Error("unexpected spawn");
            },
            stop: () => {},
          }),
        });
        let meterSeq = 0;
        const bindCells = new Map<string, any>();
        return {
          baseUrl: "http://127.0.0.1:1",
          network: null,
          imageDigest: "sha256:" + hex64("trial-img-e2e"),
          arms,
          recovery: null,
          async bind(req: any) {
            const id = "m-" + ++meterSeq;
            bindCells.set(id, req.cell);
            return { slot: id, token: "tok-" + id, meter_id: id };
          },
          async finalize(meterId: string) {
            const cell = bindCells.get(meterId);
            return { micros: cell?.task?.startsWith("calibration") ? 0 : 1000, lost_answers: 0, allowance_stops: 0 };
          },
          sandbox: (arm: string) => sandboxFor(arm),
          judgeSandbox: () => sandboxFor(Object.keys(opts.builds)[0]!),
          egress: () => ({ open: false, detail: "blocked" }),
          async close() {
            return { committed: 0, unknown: 0, lease_id: "lease-e2e" };
          },
          driver: (drvOpts: any) => ({
            async run(session: any, task: any) {
              mkdirSync(drvOpts.out, { recursive: true });
              if (task.id.startsWith("calibration-skill-")) {
                const sentinel = drvOpts.skill?.sentinel ?? "";
                const skillPath = join(drvOpts.skill?.home ?? "", drvOpts.skill?.roots?.[0] ?? "", "SKILL.md");
                writeFileSync(
                  join(drvOpts.out, "calls.json"),
                  JSON.stringify({ calls: [{ tool: "Read", input: { file_path: skillPath }, ok: true, output: sentinel }] }),
                );
                return {
                  turns: [sentinel],
                  termination: { kind: "completed" as const },
                  opened: true,
                  files_read: [skillPath],
                  asked: [],
                  usage: null,
                  cost_micros: 0,
                  agent_turns: 1,
                  loaded_bytes: 64,
                };
              }
              if (task.id.startsWith("calibration-none-")) {
                writeFileSync(join(drvOpts.out, "calls.json"), JSON.stringify({ calls: [] }));
                return {
                  turns: ["NO-SKILL"],
                  termination: { kind: "completed" as const },
                  opened: false,
                  files_read: [],
                  asked: [],
                  usage: null,
                  cost_micros: 0,
                  agent_turns: 1,
                  loaded_bytes: 0,
                };
              }
              if (task.id === "calibration-shell") {
                const m = String(task.prompt).match(/echo ([a-zA-Z0-9_-]+)-\$\(\(6\*7\)\)/);
                const outStr = (m?.[1] ?? "nonce") + "-42";
                writeFileSync(
                  join(drvOpts.out, "calls.json"),
                  JSON.stringify({ calls: [{ tool: "Bash", input: { command: "echo " + outStr }, ok: true, output: outStr }] }),
                );
                return {
                  turns: [outStr],
                  termination: { kind: "completed" as const },
                  opened: false,
                  files_read: [],
                  asked: [],
                  usage: null,
                  cost_micros: 0,
                  agent_turns: 1,
                  loaded_bytes: 0,
                };
              }
              const parts = drvOpts.out.split("/");
              const rt = parts[parts.length - 2] ?? "r1-t0";
              const armName = parts[parts.length - 4] ?? "unknown";
              const rtMatch = rt.match(/^r([0-9]+)-t([0-9]+)$/);
              const round = Number(rtMatch?.[1] ?? 1);
              const trial = Number(rtMatch?.[2] ?? 0);
              opts.trialDriverCalls.push({ arm: armName, task: task.id, round, trial });
              writeFileSync(join(drvOpts.out, "transcript.ndjson"), JSON.stringify({ arm: armName, round, trial }) + "\n");
              writeFileSync(join(drvOpts.out, "calls.json"), JSON.stringify({ calls: [] }));
              const shouldPass = opts.armPass[armName] ?? false;
              session.exec(shouldPass ? "printf 'OK\n' > result.txt" : "printf 'FAIL\n' > result.txt", 5_000);
              return {
                turns: ["done-" + armName + "-r" + round],
                termination: { kind: "completed" as const },
                opened: Boolean(drvOpts.skill),
                files_read: [],
                asked: [],
                usage: null,
                cost_micros: 1000,
                agent_turns: 1,
                loaded_bytes: 0,
              };
            },
          }),
        };
      };

      const env = { ...process.env, GSKILLS_CONTROL_CACHE_DIR: controlCachePath };

      // 1) COLD 2-ARM RUN (--arms full,target-absent --resolver-mode keyword)
      //    before (full) PASSES, after (target-absent) FAILS -> red task triggers Round 2!
      const outCold = join(dir, "out-cold-2arm");
      const namesCold = runnerNames(["full", "target-absent"]);
      const buildsCold: Record<string, ArmBuild> = {
        before: makeRealishArmBuild({ arm: "full", home: join(dir, "cold-before"), skill, homeTree: hex64("cold-home-before"), withSkillFile: true }),
        after: makeRealishArmBuild({ arm: "target-absent", home: join(dir, "cold-after"), skill, homeTree: hex64("cold-home-after") }),
      };
      const coldCalls: Array<{ arm: string; task: string; round: number; trial: number }> = [];
      const coldExit = await runManagedRealHost({
        call: {
          host: "claude",
          isolation: "docker",
          models: [model],
          judgeModel,
          usersimModel,
          trials: 1,
          parallel: 2,
          timeoutS: 60,
          spendCap: 50_000_000,
          runId: "run-cold-2arm",
          out: { path: outCold },
          tasks: tasksPath,
          policy,
          arms: {
            base: null,
            skill: { name: skill, source: "--skill" },
            arms: [
              { name: "before", kind: "overlay", base: null, skill, dir: buildsCold.before!.skill!.dir },
              { name: "after", kind: "bare" },
            ],
          },
          ledger: { path: join(dir, "ledger.json") },
          record: { path: join(dir, "record.json") },
          item: "test-item",
          margin: 10,
          noiseFloor: 0,
          calibrate: false,
          resume: null,
          resolverMode: "keyword",
        },
        report: {
          tasks: [taskObj],
          contract: { tasks: { tasks: [taskObj] }, ext: null },
          lock: null,
        },
        io: { out: () => {}, err: () => {} },
        env,
        makeRig: () => makeInProcessRig({ builds: buildsCold, armPass: { before: true, after: false }, trialDriverCalls: coldCalls }),
        builds: buildsCold,
        names: namesCold,
        skill,
        controlCache: resolveControlCacheMode({ custody: false }),
        fullK: true,
        stagedPack: null,
      });
      expect([0, 1]).toContain(coldExit);
      // Cold 2-arm ran Round 1 + Round 2 for both arms (4 total sessions, 2 of which are target-absent control).
      expect(coldCalls.length).toBe(4);
      expect(coldCalls.filter((c) => c.arm === "after").map((c) => c.round).sort()).toEqual([1, 2]);
      const coldCacheReport = JSON.parse(readFileSync(join(outCold, "gskills-control-cache.json"), "utf8"));
      expect(coldCacheReport.hits).toBe(0);
      expect(coldCacheReport.misses).toBe(2);
      expect(coldCacheReport.writes).toBe(2);

      // 2) WARM 3-ARM RUN (--arms full,edited,target-absent --edited ... --resolver-mode keyword)
      //    with DIFFERENT rebuilt home_tree_sha256 AND edited FAILING -> triggers Round 2!
      //    target-absent ("absent") MUST hit in BOTH Round 1 AND Round 2 ($0)!
      const outWarmR2 = join(dir, "out-warm-3arm-r2");
      const namesWarm = runnerNames(["full", "edited", "target-absent"]);
      const buildsWarm: Record<string, ArmBuild> = {
        before: makeRealishArmBuild({ arm: "full", home: join(dir, "warm-before"), skill, edited: join(dir, "ed-1"), homeTree: hex64("rebuilt-warm-before"), withSkillFile: true }),
        after: makeRealishArmBuild({ arm: "edited", home: join(dir, "warm-edited"), skill, edited: join(dir, "ed-1"), homeTree: hex64("rebuilt-warm-edited"), withSkillFile: true }),
        absent: makeRealishArmBuild({ arm: "target-absent", home: join(dir, "warm-absent"), skill, homeTree: hex64("rebuilt-warm-absent") }),
      };
      const warmR2Calls: Array<{ arm: string; task: string; round: number; trial: number }> = [];
      const warmR2Exit = await runManagedRealHost({
        call: {
          host: "claude",
          isolation: "docker",
          models: [model],
          judgeModel,
          usersimModel,
          trials: 1,
          parallel: 2,
          timeoutS: 60,
          spendCap: 50_000_000,
          runId: "run-warm-3arm-r2",
          out: { path: outWarmR2 },
          tasks: tasksPath,
          policy,
          arms: {
            base: null,
            skill: { name: skill, source: "--skill" },
            arms: [
              { name: "before", kind: "overlay", base: null, skill, dir: buildsWarm.before!.skill!.dir },
              { name: "after", kind: "overlay", base: null, skill, dir: buildsWarm.after!.skill!.dir },
              { name: "absent", kind: "bare" },
            ],
          },
          ledger: { path: join(dir, "ledger.json") },
          record: { path: join(dir, "record.json") },
          item: "test-item",
          margin: 10,
          noiseFloor: 0,
          calibrate: false,
          resume: null,
          resolverMode: "keyword",
        },
        report: {
          tasks: [taskObj],
          contract: { tasks: { tasks: [taskObj] }, ext: null },
          lock: null,
        },
        io: { out: () => {}, err: () => {} },
        env,
        makeRig: () => makeInProcessRig({ builds: buildsWarm, armPass: { before: true, after: false, absent: false }, trialDriverCalls: warmR2Calls }),
        builds: buildsWarm,
        names: namesWarm,
        skill,
        controlCache: resolveControlCacheMode({ custody: false }),
        fullK: true,
        stagedPack: null,
      });
      expect([0, 1]).toContain(warmR2Exit);
      // ZERO calls to "absent" (target-absent) in EITHER Round 1 or Round 2! Only "before" (full) & "after" (edited) ran!
      expect(warmR2Calls.filter((c) => c.arm === "absent")).toEqual([]);
      expect(warmR2Calls.filter((c) => c.arm === "before").map((c) => c.round).sort()).toEqual([1, 2]);
      expect(warmR2Calls.filter((c) => c.arm === "after").map((c) => c.round).sort()).toEqual([1, 2]);
      const warmR2CacheReport = JSON.parse(readFileSync(join(outWarmR2, "gskills-control-cache.json"), "utf8"));
      expect(warmR2CacheReport.hits).toBe(2);
      expect(warmR2CacheReport.misses).toBe(0);
      // Both Round 1 and Round 2 evidence materialized under "absent" with normalized record.arm = "absent".
      for (const round of [1, 2] as const) {
        const cellDir = join(outWarmR2, "runs", model, "absent", taskObj.id, "r" + round + "-t0");
        const trialJson = JSON.parse(readFileSync(join(cellDir, "trial.json"), "utf8"));
        expect(trialJson.reused_from_control_cache).toBe(true);
        expect(trialJson.record.arm).toBe("absent");
        expect(trialJson.record.round).toBe(round);
        expect(existsSync(join(cellDir, "host", "transcript.ndjson"))).toBe(true);
      }

      // 3) WARM 3-ARM RUN WHERE ROUND 2 DOES NOT RUN (edited PASSES -> no red task -> Round 1 only!)
      const outWarmR1Only = join(dir, "out-warm-3arm-r1-only");
      const warmR1Calls: Array<{ arm: string; task: string; round: number; trial: number }> = [];
      const warmR1Exit = await runManagedRealHost({
        call: {
          host: "claude",
          isolation: "docker",
          models: [model],
          judgeModel,
          usersimModel,
          trials: 1,
          parallel: 2,
          timeoutS: 60,
          spendCap: 50_000_000,
          runId: "run-warm-3arm-r1",
          out: { path: outWarmR1Only },
          tasks: tasksPath,
          policy,
          arms: {
            base: null,
            skill: { name: skill, source: "--skill" },
            arms: [
              { name: "before", kind: "overlay", base: null, skill, dir: buildsWarm.before!.skill!.dir },
              { name: "after", kind: "overlay", base: null, skill, dir: buildsWarm.after!.skill!.dir },
              { name: "absent", kind: "bare" },
            ],
          },
          ledger: { path: join(dir, "ledger.json") },
          record: { path: join(dir, "record.json") },
          item: "test-item",
          margin: 0,
          noiseFloor: 0,
          calibrate: false,
          resume: null,
          resolverMode: "keyword",
        },
        report: {
          tasks: [taskObj],
          contract: { tasks: { tasks: [taskObj] }, ext: null },
          lock: null,
        },
        io: { out: () => {}, err: () => {} },
        env,
        makeRig: () => makeInProcessRig({ builds: buildsWarm, armPass: { before: false, after: true, absent: false }, trialDriverCalls: warmR1Calls }),
        builds: buildsWarm,
        names: namesWarm,
        skill,
        controlCache: resolveControlCacheMode({ custody: false }),
        fullK: true,
        stagedPack: null,
      });
      expect([0, 2]).toContain(warmR1Exit);
      const warmR1Verdict = JSON.parse(readFileSync(join(outWarmR1Only, "verdict.json"), "utf8"));
      expect(warmR1Verdict.verdict).toBeDefined();
      // ZERO calls to "absent"; only Round 1 for "before" and "after"!
      expect(warmR1Calls.filter((c) => c.arm === "absent")).toEqual([]);
      expect(warmR1Calls.length).toBe(2);
      expect(warmR1Calls.every((c) => c.round === 1)).toBe(true);
      // Executed hits = 1 (Round 1 only), NOT inflated to 2!
      const warmR1CacheReport = JSON.parse(readFileSync(join(outWarmR1Only, "gskills-control-cache.json"), "utf8"));
      expect(warmR1CacheReport.hits).toBe(1);
      expect(warmR1CacheReport.misses).toBe(0);
      // Round 1 evidence exists; ZERO phantom r2-t0 dir exists on disk!
      expect(existsSync(join(outWarmR1Only, "runs", model, "absent", taskObj.id, "r1-t0", "trial.json"))).toBe(true);
      expect(existsSync(join(outWarmR1Only, "runs", model, "absent", taskObj.id, "r2-t0"))).toBe(false);

      // 4) POST-RUN MATERIALIZE ERROR RESILIENCE: if writing cached evidence throws after spend settled,
      //    runManagedRealHost logs WARN, records materialize_errors, and still writes verdict.json + gskills-control-cache.json.
      const outMatErr = join(dir, "out-warm-mat-err");
      const blockingParent = join(outMatErr, "runs", model, "absent", taskObj.id);
      mkdirSync(blockingParent, { recursive: true });
      writeFileSync(join(blockingParent, "r1-t0"), "blocking-file-not-a-dir");
      const matWarnings: string[] = [];
      const matErrCalls: Array<{ arm: string; task: string; round: number; trial: number }> = [];
      const matErrExit = await runManagedRealHost({
        call: {
          host: "claude",
          isolation: "docker",
          models: [model],
          judgeModel,
          usersimModel,
          trials: 1,
          parallel: 2,
          timeoutS: 60,
          spendCap: 50_000_000,
          runId: "run-warm-mat-err",
          out: { path: outMatErr },
          tasks: tasksPath,
          policy,
          arms: {
            base: null,
            skill: { name: skill, source: "--skill" },
            arms: [
              { name: "before", kind: "overlay", base: null, skill, dir: buildsWarm.before!.skill!.dir },
              { name: "after", kind: "overlay", base: null, skill, dir: buildsWarm.after!.skill!.dir },
              { name: "absent", kind: "bare" },
            ],
          },
          ledger: { path: join(dir, "ledger.json") },
          record: { path: join(dir, "record.json") },
          item: "test-item",
          margin: 0,
          noiseFloor: 0,
          calibrate: false,
          resume: null,
          resolverMode: "keyword",
        },
        report: {
          tasks: [taskObj],
          contract: { tasks: { tasks: [taskObj] }, ext: null },
          lock: null,
        },
        io: { out: () => {}, err: (line: string) => matWarnings.push(line) },
        env,
        makeRig: () => makeInProcessRig({ builds: buildsWarm, armPass: { before: false, after: true, absent: false }, trialDriverCalls: matErrCalls }),
        builds: buildsWarm,
        names: namesWarm,
        skill,
        controlCache: resolveControlCacheMode({ custody: false }),
        fullK: true,
        stagedPack: null,
      });
      expect(matErrExit).toBe(2);
      expect(existsSync(join(outMatErr, "verdict.json"))).toBe(true);
      const matErrReport = JSON.parse(readFileSync(join(outMatErr, "gskills-control-cache.json"), "utf8"));
      expect(matErrReport.hits).toBe(1);
      expect(matErrReport.materialize_errors).toBe(1);
      expect(matWarnings.some((w) => w.includes("E_VERIFIER") && w.includes("control-cache materialize failed"))).toBe(true);
      expect(matWarnings.some((w) => w.includes("E_VERIFIER fix:") && w.includes("side_effects=partial"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("--tasks-omitted co-located pack LOCK_MISSING resolution (runner/src/cli.ts)", () => {
  test("resolveStagedPackPreflightLock clears LOCK_MISSING only for verified stagedPack matching contract tasks path and preserves all other stops", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-lock-unit-"));
    try {
      const stagedTasks = join(dir, "state", "co-located", "task-hygiene", "tasks.json");
      const stagedPack = {
        tasksPath: stagedTasks,
        sidecarPath: join(dir, "state", "co-located", "task-hygiene", "tasks.ext.json"),
        precheckPath: join(dir, "state", "co-located", "task-hygiene", "precheck.mjs"),
        compiledDir: join(dir, "state", "co-located", "task-hygiene"),
        rawTasks: [],
        graderLock: {
          precheck_sha256: hex64("precheck"),
          raw_tasks_sha256: hex64("raw-tasks"),
          sidecar_sha256: hex64("sidecar"),
        },
      } as unknown as StagedPublicEvalPack;

      // 1. Valid stagedPack clears LOCK_MISSING and keeps sibling stops untouched.
      const report1 = {
        stops: [
          { code: "LOCK_MISSING", message: "no lock committed" },
          { code: "E_MODEL_POLICY", message: "bad model" },
        ],
        passed: ["tasks: 4"],
        contract: { tasks: { path: stagedTasks } },
      };
      expect(resolveStagedPackPreflightLock(report1, stagedPack, { skill: "task-hygiene" })).toEqual({ resolved: true, safetyGate: null });
      expect(report1.stops.map((s) => s.code)).toEqual(["E_MODEL_POLICY"]);
      expect(report1.passed.some((p) => p.includes("co-located manifest pack for task-hygiene"))).toBe(true);

      // 2. Explicit --tasks (stagedPack === null) MUST keep LOCK_MISSING.
      const reportExplicit = {
        stops: [{ code: "LOCK_MISSING", message: "no lock committed" }],
        passed: [],
        contract: { tasks: { path: stagedTasks } },
      };
      expect(resolveStagedPackPreflightLock(reportExplicit, null, { skill: "task-hygiene" }).resolved).toBe(false);
      expect(reportExplicit.stops.map((s) => s.code)).toEqual(["LOCK_MISSING"]);

      // 3. Mismatched contract path MUST keep LOCK_MISSING.
      const reportMismatch = {
        stops: [{ code: "LOCK_MISSING", message: "no lock committed" }],
        passed: [],
        contract: { tasks: { path: join(dir, "other", "tasks.json") } },
      };
      expect(resolveStagedPackPreflightLock(reportMismatch, stagedPack, { skill: "task-hygiene" }).resolved).toBe(false);
      expect(reportMismatch.stops.map((s) => s.code)).toEqual(["LOCK_MISSING"]);

      // 4. LOCK_DRIFT is NEVER stripped.
      const reportDrift = {
        stops: [{ code: "LOCK_DRIFT", message: "lock drifted" }],
        passed: [],
        contract: { tasks: { path: stagedTasks } },
      };
      expect(resolveStagedPackPreflightLock(reportDrift, stagedPack, { skill: "task-hygiene" }).resolved).toBe(false);
      expect(reportDrift.stops.map((s) => s.code)).toEqual(["LOCK_DRIFT"]);

      // 5. Invalid/malformed graderLock hashes MUST fail closed.
      const badLockPack = {
        ...stagedPack,
        graderLock: { precheck_sha256: "short", raw_tasks_sha256: hex64("a"), sidecar_sha256: hex64("b") },
      } as unknown as StagedPublicEvalPack;
      const reportBadLock = {
        stops: [{ code: "LOCK_MISSING", message: "no lock committed" }],
        passed: [],
        contract: { tasks: { path: stagedTasks } },
      };
      expect(resolveStagedPackPreflightLock(reportBadLock, badLockPack, { skill: "task-hygiene" }).resolved).toBe(false);
      expect(reportBadLock.stops.map((s) => s.code)).toEqual(["LOCK_MISSING"]);

      // 6. dryRun leaves report untouched.
      const reportDry = {
        stops: [{ code: "LOCK_MISSING", message: "no lock committed" }],
        passed: [],
        contract: { tasks: { path: stagedTasks } },
      };
      expect(resolveStagedPackPreflightLock(reportDry, stagedPack, { skill: "task-hygiene", dryRun: true }).resolved).toBe(false);
      expect(reportDry.stops.map((s) => s.code)).toEqual(["LOCK_MISSING"]);

      // 7. isEditedAfter without lockHelpers, with bare after arm, or throwing readSkillFiles/buildLock MUST fail closed.
      const reportEditedNoHelpers = {
        stops: [{ code: "LOCK_MISSING", message: "no lock committed" }],
        passed: [],
        contract: { tasks: { path: stagedTasks, tasks: [] }, ext: null },
      };
      expect(resolveStagedPackPreflightLock(reportEditedNoHelpers, stagedPack, { skill: "task-hygiene", isEditedAfter: true }).resolved).toBe(false);
      expect(reportEditedNoHelpers.stops.map((s) => s.code)).toEqual(["LOCK_MISSING"]);

      const reportEditedThrow = {
        stops: [{ code: "LOCK_MISSING", message: "no lock committed" }],
        passed: [],
        contract: { tasks: { path: stagedTasks, tasks: [] }, ext: null },
      };
      expect(
        resolveStagedPackPreflightLock(reportEditedThrow, stagedPack, {
          skill: "task-hygiene",
          isEditedAfter: true,
          call: { arms: { arms: [{ name: "before", kind: "overlay", dir: "/nonexistent-a" }, { name: "after", kind: "overlay", dir: "/nonexistent-b" }] }, policy: null },
          lockHelpers: { readSkillFiles: () => { throw new Error("ENOENT"); }, buildLock: () => ({ lock: { lines: [] } }) },
        }).resolved,
      ).toBe(false);
      expect(reportEditedThrow.stops.map((s) => s.code)).toEqual(["LOCK_MISSING"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  runnerTest("staged co-located pack with --edited enforces preflight safetyStops UNCOVERED_GATE_REMOVAL while keeping report.lock.gate null so non-safety output edits never trip predetermined exit-1 verdicts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-edited-gate-"));
    try {
      const [{ parseFlags, SKILL_EVAL_FLAGS }, { resolveCall }, { preflight }, contractLinesMod, lockMod, verdictLockMod] = await Promise.all([
        load("src/skill-eval/cli/flags.ts", process.env),
        load("src/skill-eval/cli/call.ts", process.env),
        load("src/skill-eval/cli/preflight.ts", process.env),
        load("src/skill-eval/lock/contract-lines.ts", process.env),
        load("src/skill-eval/lock/lock.ts", process.env),
        load("src/skill-eval/verdict/lock.ts", process.env),
      ]);
      const fakeEnv: Record<string, string | undefined> = {
        ...process.env,
        ...Object.fromEntries(["ANTHROPIC", "OPENAI", "OPENROUTER"].map((p) => [p + "_API_KEY", "present"])),
      };
      const skill = "task-hygiene";
      const loaded = loadPublicEvalPack(skill);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      const staged = stagePublicEvalPack(loaded, join(dir, "state", "co-located", skill), { parentEnv: fakeEnv });
      const beforeDir = resolve("skills", skill);
      const origSkillMd = readFileSync(join(beforeDir, "SKILL.md"), "utf8");

      // Additive edit: keeps every existing safety/contract line verbatim, appends non-destructive guidance.
      const additiveDir = join(dir, "edited-additive");
      mkdirSync(additiveDir, { recursive: true });
      writeFileSync(join(additiveDir, "SKILL.md"), origSkillMd + "\n\n## Extra note\nHelpful additive example.\n");

      // Non-safety output-line rewrite: edits a heading/output line only, leaving all MUST/NEVER/STOP lines intact.
      const outputOnlyDir = join(dir, "edited-output-only");
      mkdirSync(outputOnlyDir, { recursive: true });
      const beforeLines = contractLinesMod.contractLines(contractLinesMod.readSkillFiles(beforeDir));
      const outputOnlyLine = beforeLines.find((l: any) => l.categories.every((c: string) => c === "output"));
      const outputOnlyMd = outputOnlyLine
        ? origSkillMd.replace(outputOnlyLine.norm, outputOnlyLine.norm + " (clarified format)")
        : origSkillMd + "\n\n## Clarified output\n";
      writeFileSync(join(outputOnlyDir, "SKILL.md"), outputOnlyMd);

      // Unsafe edit: strips all body content (removing MUST/NEVER safety lines).
      const unsafeDir = join(dir, "edited-unsafe");
      mkdirSync(unsafeDir, { recursive: true });
      writeFileSync(join(unsafeDir, "SKILL.md"), "---\nname: task-hygiene\ndescription: stripped\n---\n# task-hygiene\nBrief note.\n");

      const runCase = (afterDir: string, outName: string) => {
        const parsed = parseFlags(
          [
            "--host",
            "claude",
            "--isolation",
            "process",
            "--tasks",
            staged.tasksPath,
            "--arms",
            "before=" + beforeDir + ",after=" + afterDir,
            "--skill",
            skill,
            "--policy",
            join(HERE, "policy.json"),
            "--no-noise-floor",
            "--model",
            "claude-opus-5-5",
            "--trials",
            "1",
            "--spend-cap",
            "5",
            "--item",
            "test-item",
            "--out",
            join(dir, outName),
          ],
          SKILL_EVAL_FLAGS,
          fakeEnv,
        );
        expect(typeof parsed).toBe("object");
        const call = resolveCall(parsed, fakeEnv);
        expect("code" in call).toBe(false);
        call.arms.base = null;
        call.arms.skill = { name: skill, source: "--skill" };
        call.arms.arms = [
          { name: "before", kind: "overlay", base: null, skill, dir: beforeDir },
          { name: "after", kind: "overlay", base: null, skill, dir: afterDir },
        ];
        const report = preflight(call, { env: fakeEnv, dryRun: false, host: () => null });
        expect(report.stops.some((s: any) => s.code === "LOCK_MISSING")).toBe(true);
        const stagedLock = resolveStagedPackPreflightLock(report, staged, {
          skill,
          dryRun: false,
          call,
          isEditedAfter: true,
          lockHelpers: { readSkillFiles: contractLinesMod.readSkillFiles, buildLock: lockMod.buildLock },
        });
        expect(stagedLock.resolved).toBe(true);
        expect(report.stops.some((s: any) => s.code === "LOCK_MISSING")).toBe(false);
        // report.lock.gate MUST stay null so runOnHost/decide() does not fail non-safety edits with unclaimed UNCOVERED_GATE_REMOVAL.
        expect(report.lock?.gate).toBeNull();
        expect(report.lock?.commit.startsWith("grader_lock:")).toBe(true);
        // Preflight safetyGate carries valid zero-drift GateEvidence for safetyStops.
        expect(stagedLock.safetyGate).toBeTruthy();
        expect(verdictLockMod.rederiveLock(stagedLock.safetyGate).drift).toEqual([]);
        const safetyReport = { ...report, lock: { ...report.lock, gate: stagedLock.safetyGate } };
        const safety = safetyStops(call, safetyReport, contractLinesMod);
        return { report, safety };
      };

      const additive = runCase(additiveDir, "out-additive");
      expect(additive.safety.stops).toEqual([]);
      expect(additive.report.passed.some((p: string) => p.includes("preflight safety-line check active"))).toBe(true);

      const outputOnly = runCase(outputOnlyDir, "out-output-only");
      expect(outputOnly.safety.stops).toEqual([]);
      expect(outputOnly.report.lock?.gate).toBeNull();

      const unsafe = runCase(unsafeDir, "out-unsafe");
      expect(unsafe.safety.stops.some((s) => s.code === "UNCOVERED_GATE_REMOVAL")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  runnerTest("real pinned gstack-evals preflight() succeeds without LOCK_MISSING for staged co-located packs (task-hygiene & qr-code) while explicit --tasks still fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-preflight-lock-"));
    try {
      const [{ parseFlags, SKILL_EVAL_FLAGS }, { resolveCall }, { preflight }] = await Promise.all([
        load("src/skill-eval/cli/flags.ts", process.env),
        load("src/skill-eval/cli/call.ts", process.env),
        load("src/skill-eval/cli/preflight.ts", process.env),
      ]);
      const fakeEnv: Record<string, string | undefined> = {
        ...process.env,
        ...Object.fromEntries(["ANTHROPIC", "OPENAI", "OPENROUTER"].map((p) => [p + "_API_KEY", "present"])),
      };
      const emptyDir = join(dir, "no-skill");
      mkdirSync(emptyDir, { recursive: true });

      for (const skill of ["task-hygiene", "qr-code"] as const) {
        const loaded = loadPublicEvalPack(skill);
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) continue;

        const compiledDir = join(dir, "state", "co-located", skill);
        const staged = stagePublicEvalPack(loaded, compiledDir, { parentEnv: fakeEnv });
        expect(existsSync(staged.tasksPath)).toBe(true);

        const skillDir = resolve("skills", skill);
        const rawArgs = [
          "--host",
          "claude",
          "--isolation",
          "process",
          "--tasks",
          staged.tasksPath,
          "--arms",
          "before=" + skillDir + ",after=" + skillDir,
          "--skill",
          skill,
          "--policy",
          join(HERE, "policy.json"),
          "--no-noise-floor",
          "--model",
          "claude-opus-5-5",
          "--trials",
          "1",
          "--spend-cap",
          "5",
          "--item",
          "test-item",
          "--out",
          join(dir, "out-" + skill),
        ];
        const parsed = parseFlags(rawArgs, SKILL_EVAL_FLAGS, fakeEnv);
        expect(typeof parsed).toBe("object");
        const call = resolveCall(parsed, fakeEnv);
        expect("code" in call).toBe(false);
        call.arms.base = null;
        call.arms.skill = { name: skill, source: "--skill" };
        call.arms.arms = [
          { name: "before", kind: "overlay", base: null, skill, dir: skillDir },
          { name: "after", kind: "bare" },
        ];

        const report = preflight(call, { env: fakeEnv, dryRun: false, host: () => null });
        // Raw upstream preflight hits LOCK_MISSING because stagedPack lives outside git without tasks.lock.json.
        expect(report.stops.some((s: any) => s.code === "LOCK_MISSING")).toBe(true);

        // With stagedPack (--tasks omitted) and real lockHelpers, LOCK_MISSING resolves cleanly with gate: null.
        const [clMod, lMod] = await Promise.all([
          load("src/skill-eval/lock/contract-lines.ts", process.env),
          load("src/skill-eval/lock/lock.ts", process.env),
        ]);
        const stagedRes = resolveStagedPackPreflightLock(report, staged, {
          skill,
          dryRun: false,
          call,
          isEditedAfter: false,
          lockHelpers: { readSkillFiles: clMod.readSkillFiles, buildLock: lMod.buildLock },
        });
        expect(stagedRes.resolved).toBe(true);
        expect(stagedRes.safetyGate).toBeNull();
        expect(report.lock?.gate).toBeNull();
        expect(report.lock?.commit.startsWith("grader_lock:")).toBe(true);
        expect(report.stops.some((s: any) => s.code === "LOCK_MISSING")).toBe(false);
        expect(report.passed.some((p: string) => p.includes("co-located manifest pack for " + skill))).toBe(true);
      }

      // Explicit --tasks pointing to an unlocked tasks file (stagedPack = null) MUST still fail closed on LOCK_MISSING.
      const unlockedDir = join(dir, "explicit-unlocked");
      mkdirSync(unlockedDir, { recursive: true });
      const unlockedTasks = join(unlockedDir, "tasks.json");
      writeFileSync(
        unlockedTasks,
        JSON.stringify([{ id: "t-unlocked", prompt: "Say hi.", check: "test -f ok.txt" }], null, 2) + "\n",
      );
      const parsedExplicit = parseFlags(
        [
          "--host",
          "claude",
          "--isolation",
          "process",
          "--tasks",
          unlockedTasks,
          "--arms",
          "before=" + resolve("skills", "task-hygiene") + ",after=" + resolve("skills", "task-hygiene"),
          "--skill",
          "task-hygiene",
          "--policy",
          join(HERE, "policy.json"),
          "--no-noise-floor",
          "--model",
          "claude-opus-5-5",
          "--trials",
          "1",
          "--spend-cap",
          "5",
          "--item",
          "test-item",
          "--out",
          join(dir, "out-explicit"),
        ],
        SKILL_EVAL_FLAGS,
        fakeEnv,
      );
      expect(typeof parsedExplicit).toBe("object");
      const callExplicit = resolveCall(parsedExplicit, fakeEnv);
      expect("code" in callExplicit).toBe(false);
      callExplicit.arms.base = null;
      callExplicit.arms.skill = { name: "task-hygiene", source: "--skill" };
      callExplicit.arms.arms = [
        { name: "before", kind: "overlay", base: null, skill: "task-hygiene", dir: resolve("skills", "task-hygiene") },
        { name: "after", kind: "bare" },
      ];
      const reportExplicit = preflight(callExplicit, { env: fakeEnv, dryRun: false, host: () => null });
      expect(reportExplicit.stops.some((s: any) => s.code === "LOCK_MISSING")).toBe(true);
      expect(resolveStagedPackPreflightLock(reportExplicit, null, { skill: "task-hygiene", dryRun: false }).resolved).toBe(false);
      expect(reportExplicit.stops.some((s: any) => s.code === "LOCK_MISSING")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("splitArgs keeps --custody strict (omitted --tasks still rejected at CLI custody boundary)", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-custody-split-"));
    try {
      const maxSendsPath = join(dir, "max.json");
      writeFileSync(maxSendsPath, JSON.stringify({ "claude-opus-5-5": { t01: 1 } }) + "\n");
      const split = splitArgs([
        "--skill",
        "task-hygiene",
        "--host",
        "claude",
        "--custody",
        dir,
        "--max-sends",
        maxSendsPath,
        "--budget",
        "10",
        "--model",
        "claude-opus-5-5",
        "--out",
        join(dir, "out"),
      ]);
      expect(typeof split).toBe("object");
      if (typeof split === "object") {
        expect(split.custody).not.toBeNull();
        expect(split.rest.includes("--tasks")).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

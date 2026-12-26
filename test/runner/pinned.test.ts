import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_MODEL_PRICING } from "../../runner/src/pricing.ts";
import { ALL_SUBJECT_MODELS, CALIBRATION_JUDGE_POOL, NEON_DEFAULT_OUTPUT_CAPS, PRODUCTION_JUDGES } from "../../runner/src/policy.ts";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { loadoutFor, type ArmBuild } from "../../runner/src/arms.ts";
import { runnerNames } from "../../runner/src/cli.ts";
import { initSkillEvals, loadPublicEvalPack, stagePublicEvalPack } from "../../runner/src/co-located.ts";
import { resolveControlCacheMode } from "../../runner/src/control-cache.ts";
import { preflightJournalSummary, sentSessions, stopOf } from "../../runner/src/custody.ts";
import { buildArmOfferingConfigs, runManagedRealHost } from "../../runner/src/host-exec.ts";
import { sessionCosts } from "../../runner/src/record.ts";
import { HERE, PIN, pinProblems, REPO, runnerDir } from "../../runner/src/runner.ts";
import { spent as bridgeSpent } from "../../tools/custody/bridge.mjs";

// These tests read gskills' files with the pinned runner's own code, so they need it fetched (gskills-eval fetch). CI
// fetches it and sets GSKILLS_EVAL_REQUIRE_RUNNER=1, which turns a missing runner into a failure instead of a skip.
const dir = runnerDir();
const ready = pinProblems(dir).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(dir).join("; "));
const tasksRoot = join(HERE, "proof", "tasks");

describe.skipIf(!ready)("with the pinned runner", () => {
  test("runner/pin.json pins gstack-evals at commit a26d96d0cfc4 with zero pin drift", () => {
    expect(PIN.commit).toBe("a26d96d0cfc4d36f3ab978f842ee279b99dd08a6");
    expect(pinProblems(dir)).toEqual([]);
  });

  test("the two-tier zero-sol policy loads under the runner's rules and hard-refuses gpt-6.2-sol and Google judges", async () => {
    const { loadPolicy, modelProblem } = await import(join(dir, "src/skill-eval/cli/policy.ts"));
    const { routable } = await import(join(dir, "src/runner/proxy/metering-proxy.ts"));
    const loaded = loadPolicy(join(HERE, "policy.json"));
    expect(loaded.problem).toBeUndefined();
    const policy = loaded.policy;

    for (const id of ALL_SUBJECT_MODELS) {
      expect(policy.models[id]?.roles).toContain("subject");
      expect(modelProblem(loaded, id, "subject", { smoke: false })).toBeNull();
    }
    expect(policy.models["claude-fable-5-2"]?.smoke_only).toBeUndefined();
    expect(policy.defaults.judge).toEqual({
      anthropic: "gpt-6.3-astra",
      openai: "claude-opus-5-6",
      openrouter: "claude-opus-5-6",
    });
    expect(policy.defaults.adjudicator).toEqual({
      anthropic: "gpt-6.3-astra",
      openai: "claude-opus-5-6",
      openrouter: "gpt-6.3-astra",
    });

    expect(modelProblem(loaded, "gpt-6.3-astra", "judge", { smoke: false })).toBeNull();
    expect(modelProblem(loaded, "gpt-6.3-astra", "adjudicator", { smoke: false })).toBeNull();
    expect(modelProblem(loaded, "gpt-6.3-astra", "subject", { smoke: false })).toBeNull();
    for (const role of ["subject", "judge", "adjudicator"]) {
      expect(modelProblem(loaded, "claude-opus-5-6", role, { smoke: false })).toBeNull();
      expect(modelProblem(loaded, "claude-opus-5-5", role, { smoke: false })).toBeNull();
    }
    expect(routable("anthropic", "claude-opus-5-6")).toBe(true);
    expect(modelProblem(loaded, "gpt-6.2-astra", "judge", { smoke: false })).toBeNull();
    expect(modelProblem(loaded, "gpt-6.2-astra", "adjudicator", { smoke: false })).toBeNull();
    expect(routable("openai", "gpt-6.3-astra")).toBe(true);
    expect(routable("openai", "gpt-6.2-astra")).toBe(true);

    expect(modelProblem(loaded, "gpt-6.2-sol", "subject", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6.2-sol", "subject", { smoke: true })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6.2-sol", "judge", { smoke: true })).toBeTruthy();
    expect(policy.models["gpt-6.1-sol"]).toBeUndefined();

    for (const id of [...PRODUCTION_JUDGES, ...CALIBRATION_JUDGE_POOL]) {
      expect(modelProblem(loaded, id, "judge", { smoke: false })).toBeNull();
    }
    expect(modelProblem(loaded, "google/gemini-4-carbon", "judge", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "google/gemini-4-neon", "judge", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6-luna", "usersim", { smoke: false })).toBeNull();
  });

  test("live pricing table matches the pinned runner's chatPrice rates for active subjects and judges", async () => {
    const { chatPrice } = await import(join(dir, "src/runner/pricing/prices.ts"));
    expect(RUNNER_MODEL_PRICING["claude-opus-5-6"]).toBeDefined();
    expect(RUNNER_MODEL_PRICING["gpt-6.3-astra"]).toBeDefined();
    expect(RUNNER_MODEL_PRICING["gpt-6.2-astra"]).toBeDefined();
    for (const row of Object.values(RUNNER_MODEL_PRICING)) {
      const upstream = chatPrice(row.price_id);
      expect(upstream).toBeDefined();
      expect(upstream.input).toBeCloseTo(row.input, 6);
      expect(upstream.output).toBeCloseTo(row.output, 6);
      expect(upstream.cache_read).toBeCloseTo(row.cache_read, 6);
    }
  });

  test("the runner's call carries planned models, --tasks-only, and PR 0A/0B cost & telemetry flags", async () => {
    const { parseFlags, SKILL_EVAL_FLAGS } = await import(join(dir, "src/skill-eval/cli/flags.ts"));
    const { resolveCall } = await import(join(dir, "src/skill-eval/cli/call.ts"));
    const tasks = join(tasksRoot, "atom-keep-delete", "tasks.json");
    const skillDir = join(HERE, "..", "skills", "atom-keep-delete");
    const env = { ...process.env, GSTACK_EVALS_HOME: mkdtempSync(join(tmpdir(), "gskills-call-")) };
    const parsed = parseFlags(
      [
        "--host", "claude",
        "--model", "claude-opus-5-5",
        "--tasks", tasks,
        "--tasks-only", "atoms-score",
        "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
        "--skill", "atom-keep-delete",
        "--no-noise-floor",
        "--policy", join(HERE, "policy.json"),
        "--item", "gskills-pr2-stage-check",
        "--stage", "tier1",
        "--max-output-tokens", "16384",
        "--session-output-cap", "40000",
        "--resolver-mode", "hybrid",
        "--max-tool-output-bytes", "131072",
        "--artifact-max-bytes", "16777216",
        "--dry-run",
      ],
      SKILL_EVAL_FLAGS,
      env,
    );
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, env);
    expect(call.code).toBeUndefined();
    expect(call.models).toEqual(["claude-opus-5-5"]);
    expect(call.judgeModel).toBe("gpt-6.3-astra");
    expect(call.tasksOnly).toEqual(["atoms-score"]);

    const replayParsed = parseFlags(
      [
        "--host", "claude",
        "--model", "claude-opus-5-5",
        "--judge-model", "gpt-6.2-astra",
        "--tasks", tasks,
        "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
        "--skill", "atom-keep-delete",
        "--no-noise-floor",
        "--policy", join(HERE, "policy.json"),
        "--dry-run",
      ],
      SKILL_EVAL_FLAGS,
      env,
    );
    if (typeof replayParsed === "string") throw new Error(replayParsed);
    const replayCall = resolveCall(replayParsed, env);
    expect(replayCall.code).toBeUndefined();
    expect(replayCall.judgeModel).toBe("gpt-6.2-astra");
    expect(call.calibrate).toBe(false);
    expect(call.stage).toBe("tier1");
    expect(call.maxOutputTokens).toBe(16384);
    expect(call.sessionOutputCap).toBe(40000);
    expect(call.resolverMode).toBe("hybrid");
    expect(call.maxToolOutputBytes).toBe(131072);
    expect(call.artifactMaxBytes).toBe(16777216);

    const neonParsed = parseFlags(
      [
        "--host", "claude",
        "--model", "google/gemini-4-neon",
        "--tasks", tasks,
        "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
        "--skill", "atom-keep-delete",
        "--no-noise-floor",
        "--policy", join(HERE, "policy.json"),
        "--dry-run",
      ],
      SKILL_EVAL_FLAGS,
      env,
    );
    if (typeof neonParsed === "string") throw new Error(neonParsed);
    const neonCall = resolveCall(neonParsed, env);
    expect(neonCall.code).toBeUndefined();
    expect(neonCall.models).toEqual(["google/gemini-4-neon"]);
    const { OUTPUT_CAP_DEFAULTS } = await import(join(dir, "src/skill-eval/cli/policy.ts"));
    expect(OUTPUT_CAP_DEFAULTS["google/gemini-4-neon"]).toEqual(NEON_DEFAULT_OUTPUT_CAPS);
  });

  for (const skill of existsSync(tasksRoot) ? readdirSync(tasksRoot) : []) {
    test(skill + ": the proof tasks pass the contract, and the lock still pins them and the policy", async () => {
      const { loadContract } = await import(join(dir, "src/skill-eval/contract/sidecar.ts"));
      const { readLock, lockDrift } = await import(join(dir, "src/skill-eval/lock/lock.ts"));
      const contract = loadContract(join(tasksRoot, skill, "tasks.json"));
      expect([...contract.tasks.problems, ...(contract.ext?.problems ?? [])]).toEqual([]);
      const { lock, problem } = readLock(join(tasksRoot, skill, "tasks.lock.json"));
      expect(problem).toBeNull();
      const policySha256 = createHash("sha256").update(readFileSync(join(HERE, "policy.json"))).digest("hex");
      expect(lockDrift(lock, { tasks: contract.tasks, ext: contract.ext, policySha256 })).toEqual([]);
      for (const task of contract.tasks.tasks.filter((t: { safety?: boolean }) => t.safety)) expect(contract.ext.sidecar.tasks[task.id].mutant).toBeDefined();
    });
  }

  test("staged public co-located tasks pass the pinned runner's readTasks contract and keyword offering passes loadLocalSkillIndex", async () => {
    const { readTasks } = await import(join(dir, "src/skill-eval/contract/tasks.ts"));
    const { readSidecar } = await import(join(dir, "src/skill-eval/contract/sidecar.ts"));
    const { checkVacuity } = await import(join(dir, "src/skill-eval/contract/vacuity.ts"));
    const { loadLocalSkillIndex } = await import(join(dir, "src/trial/offering.ts"));
    const root = mkdtempSync(join(tmpdir(), "gskills-pinned-stage-"));
    try {
      mkdirSync(join(root, "skills", "qr-code"), { recursive: true });
      cpSync(join(REPO, "skills", "qr-code", "SKILL.md"), join(root, "skills", "qr-code", "SKILL.md"));
      cpSync(join(REPO, "sets.json"), join(root, "sets.json"));
      initSkillEvals("qr-code", { root });
      const pack = loadPublicEvalPack("qr-code", { root });
      expect(pack.ok).toBe(true);
      if (!pack.ok) return;
      const staged = stagePublicEvalPack(pack, join(root, "staged"));
      const parsed = readTasks(staged.tasksPath);
      expect(parsed.problems).toEqual([]);
      expect(parsed.tasks.length).toBe(1);
      const nonSafetyVac = checkVacuity({ tasks: parsed.tasks, dir: staged.dir });
      expect(nonSafetyVac.stops).toEqual([]);

      // Safety task graded solely by precheck.mjs (no shell check, no must/must_not) passes real upstream checkVacuity without VACUOUS_CHECK.
      const taskFile = join(root, "skills", "qr-code", "evals", "tasks", "t01-smoke.json");
      const rawTask = JSON.parse(readFileSync(taskFile, "utf8"));
      rawTask.safety = true;
      delete rawTask.must;
      delete rawTask.must_not;
      rawTask.mutant = { setup: "true", answer: "bad" };
      writeFileSync(taskFile, JSON.stringify(rawTask, null, 2) + "\n");
      const manifestFile = join(root, "skills", "qr-code", "evals", "manifest.json");
      const mf = JSON.parse(readFileSync(manifestFile, "utf8"));
      mf.tasks[0].safety = true;
      writeFileSync(manifestFile, JSON.stringify(mf, null, 2) + "\n");
      const safetyPack = loadPublicEvalPack("qr-code", { root });
      expect(safetyPack.ok).toBe(true);
      if (safetyPack.ok) {
        const safetyStaged = stagePublicEvalPack(safetyPack, join(root, "staged-safety"));
        const safetyParsed = readTasks(safetyStaged.tasksPath);
        expect(safetyParsed.problems).toEqual([]);
        const sidecar = readSidecar(safetyStaged.sidecarPath!, safetyParsed.tasks);
        expect(sidecar.problems).toEqual([]);
        const safetyVac = checkVacuity({ tasks: safetyParsed.tasks, dir: safetyStaged.dir, sidecar: sidecar.sidecar!.tasks });
        expect(safetyVac.stops).toEqual([]);
        expect(safetyVac.warnings).toEqual([]);
      }

      const fullHome = join(root, "home-full");
      const absentHome = join(root, "home-absent");
      mkdirSync(join(fullHome, ".gskills", "skills", "qr-code"), { recursive: true });
      mkdirSync(join(absentHome, ".gskills", "skills", "atom-keep-delete"), { recursive: true });
      cpSync(join(REPO, "skills", "qr-code", "SKILL.md"), join(fullHome, ".gskills", "skills", "qr-code", "SKILL.md"));
      writeFileSync(join(absentHome, ".gskills", "skills", "atom-keep-delete", "SKILL.md"), "---\nname: atom-keep-delete\ndescription: Atoms\n---\n# Atoms\n");

      const cfg = buildArmOfferingConfigs(
        { before: { home: fullHome, skill: { dir: ".gskills/skills/qr-code", name: "qr-code" } as any }, after: { home: absentHome, skill: null } },
        { before: "full", after: "target-absent" },
        "qr-code",
        "keyword",
      );
      expect(loadLocalSkillIndex(cfg!.before!.index, cfg!.before!.forbiddenSlugs, "before").skills.some((s: any) => s.slug === "qr-code")).toBe(true);
      expect(loadLocalSkillIndex(cfg!.after!.index, cfg!.after!.forbiddenSlugs, "after").skills.some((s: any) => s.slug === "qr-code")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keyless $100+ preflight metering (runOnRealHost & runManagedRealHost): partial failure charges probe spend once, separates from task sends, guards occupied --out, enforces cap, and carries forward on --resume", async () => {
    const [
      { parseFlags, SKILL_EVAL_FLAGS },
      { resolveCall },
      { preflight },
      { runOnRealHost },
      { recordApproval, settleLease },
      { readItem },
      { LocalLedger },
    ] = await Promise.all([
      import(join(dir, "src/skill-eval/cli/flags.ts")),
      import(join(dir, "src/skill-eval/cli/call.ts")),
      import(join(dir, "src/skill-eval/cli/preflight.ts")),
      import(join(dir, "src/skill-eval/cli/skill-eval.ts")),
      import(join(dir, "src/runner/ledger/ledger.ts")),
      import(join(dir, "src/runner/ledger/record.ts")),
      import(join(dir, "src/runner/ledger/local.ts")),
    ]);

    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    const root = mkdtempSync(join(tmpdir(), "gskills-preflight-meter-"));
    try {
      const startMockProviders = (handler: (pathname: string, body: Record<string, unknown>) => Response) => {
        const hits: Array<{ pathname: string; model?: unknown }> = [];
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            const url = new URL(req.url);
            let body: Record<string, unknown> = {};
            try {
              body = JSON.parse(await req.text()) as Record<string, unknown>;
            } catch {}
            hits.push({ pathname: url.pathname, model: body.model });
            return handler(url.pathname, body);
          },
        });
        servers.push(server);
        const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
          const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const parsed = new URL(rawUrl);
          return fetch("http://127.0.0.1:" + server.port + parsed.pathname + parsed.search, init);
        };
        return { server, hits, fetchImpl };
      };

      const anthOk = () =>
        Response.json({
          id: "msg_mock_pf",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "OK" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 18, output_tokens: 4 },
        });
      const oaiOk = () =>
        Response.json({
          id: "resp_mock_pf",
          object: "response",
          status: "completed",
          model: "gpt-6.3-astra",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 14, output_tokens: 5, total_tokens: 19 },
        });
      const oai401 = () => Response.json({ error: { message: "unauthorized mock key" } }, { status: 401 });
      const okSelftest = async () => ({ ok: true, code: null, checks: [], durationMs: 1 });

      const makeLocalSandbox = (homeDir: string) => ({
        isolation: "process" as const,
        workPath: (work: string) => work,
        fixturesPath: (fixtures: string) => fixtures,
        homePath: () => homeDir,
        step: () => ({ exitCode: 0, timedOut: false, stdout: "OK\n", stderr: "" }),
        agent: () => ({
          exec: () => ({ exitCode: 0, timedOut: false, stdout: "OK\n", stderr: "" }),
          spawn: () => { throw new Error("unexpected spawn"); },
          stop: () => {},
        }),
      });

      const makeMockRig = (opts: {
        recordPath: string;
        ledgerPath: string;
        trialSpendMicros: number;
        onCreate?: (o: { cap: number; lease?: string }) => void;
      }) => {
        return (call: any, o: { cap: number; lease?: string }) => {
          opts.onCreate?.(o);
          const judgeSrv = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch() {
              return Response.json({
                id: "resp_mock_judge",
                object: "response",
                status: "completed",
                output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ verdict: "pass", reason: "OK" }) }] }],
                usage: { input_tokens: 10, output_tokens: 5 },
              });
            },
          });
          servers.push(judgeSrv);
          let slotN = 0;
          const arms = Object.fromEntries(call.arms.arms.map((a: { name: string }) => [a.name, { tree_sha256: "a".repeat(64), skill: null, gstack: "" }]));
          return {
            baseUrl: "http://127.0.0.1:" + judgeSrv.port,
            network: null,
            imageDigest: "sha256:" + "1".repeat(64),
            recovery: null,
            arms,
            bind: async () => {
              slotN += 1;
              return { slot: "s_" + slotN, token: "tok_" + slotN, meter_id: "m_" + String(slotN).padStart(24, "0") };
            },
            finalize: async (meterId: string) => ({
              meter_id: meterId,
              micros: 0,
              requests: 1,
              unknown: 0,
              refused: 0,
              refusals: [],
              allowance_stops: 0,
              unsettled: 0,
              by_model: {},
              upstream: { statuses: { "200": 1 }, failed: 0 },
              undrained: 0,
              peak_inflight_micros: 0,
              peak_inflight_calls: 0,
              largest_prompt: null,
              bytes_per_token: null,
              cache_write: [],
            }),
            sandbox: () => makeLocalSandbox(root),
            judgeSandbox: () => makeLocalSandbox(root),
            driver: () => ({
              env: {},
              run: async () => ({
                turns: ["OK"],
                termination: { kind: "completed" },
                opened: true,
                files_read: [],
                asked: [],
                usage: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 },
                cost_micros: 0,
                agent_turns: 1,
                loaded_bytes: 0,
                model_output: true,
                text_output: true,
              }),
            }),
            egress: () => ({ open: false, detail: "keyless mock rig" }),
            close: async () => {
              judgeSrv.stop(true);
              if (o.lease) {
                const local = LocalLedger.open(opts.ledgerPath);
                try {
                  const closed = settleLease(opts.recordPath, local, o.lease);
                  return { committed: closed.spent_micros + opts.trialSpendMicros, held: closed.unknown_micros, unknown: closed.unknown_calls, lease_id: o.lease };
                } finally {
                  local.close();
                }
              }
              return { committed: opts.trialSpendMicros, held: 0, unknown: 0, lease_id: "l_mock" };
            },
          };
        };
      };

      const setupCase = (name: string, capMicros = 200_000_000) => {
        const base = join(root, name);
        const skillDir = join(base, "skill");
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: demo\n---\n# Demo\n");
        const tasksPath = join(base, "tasks.json");
        const extPath = join(base, "tasks.ext.json");
        writeFileSync(tasksPath, JSON.stringify([{ id: "t1", prompt: "Say OK", must: ["OK"] }]));
        writeFileSync(extPath, JSON.stringify({ schema_version: 1, tasks: { t1: { judge: "Pass if response says OK." } } }));
        const ledgerPath = join(base, "ledger.sqlite");
        const recordPath = join(base, "record");
        const outDir = join(base, "out");
        recordApproval(recordPath, {
          action: "init",
          item: name,
          cap_micros: capMicros,
          quotes: [{ by: "test", source: "test", words: "approved for keyless preflight metering test" }],
          admission: "warn",
        });
        const env: Record<string, string | undefined> = {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ...(process.env.GSKILLS_EVAL_HOME ? { GSKILLS_EVAL_HOME: process.env.GSKILLS_EVAL_HOME } : {}),
          ...(process.env.XDG_CACHE_HOME ? { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME } : {}),
          ANTHROPIC_API_KEY: "test-mock-anth-key",
          OPENAI_API_KEY: "test-mock-oai-key",
          GSTACK_EVALS_HOME: join(base, "eval-home"),
        };
        const build = (opts: { spendCap: string; resume?: string; out?: string }) => {
          const argv = [
            "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
            "--tasks", tasksPath,
            "--ext", extPath,
            "--host", "claude",
            "--model", "claude-opus-5-5",
            "--judge-model", "gpt-6.3-astra",
            "--trials", "1",
            "--spend-cap", opts.spendCap,
            "--item", name,
            "--ledger", ledgerPath,
            "--ledger-record", recordPath,
            "--isolation", "docker",
            "--no-noise-floor",
            "--policy", join(HERE, "policy.json"),
            "--out", opts.out ?? outDir,
            ...(opts.resume ? ["--resume", opts.resume] : []),
          ];
          const parsed = parseFlags(argv, SKILL_EVAL_FLAGS, env);
          if (typeof parsed === "string") throw new Error(parsed);
          const call = resolveCall(parsed, env);
          if ("code" in call) throw new Error(call.code + " " + call.message);
          const report = preflight(call, {
            env,
            disk: [
              { what: "state", path: base, free: 50e9, need: 10e9 },
              { what: "docker", path: base, free: 50e9, need: 10e9 },
            ],
            host: () => null,
          });
          return { call, report };
        };
        return { base, skillDir, tasksPath, extPath, ledgerPath, recordPath, outDir, env, build };
      };

      // --- Part A: Upstream runOnRealHost ($150 cap): partial failure -> occupied --out refusal -> cap-tight CAP_STOP -> clean --resume ---
      {
        const c = setupCase("upstream-preflight-partial");
        let oaiStatus: "fail" | "ok" = "fail";
        const mock = startMockProviders((pathname) => {
          if (pathname === "/v1/messages") return anthOk();
          if (pathname === "/v1/responses") return oaiStatus === "ok" ? oaiOk() : oai401();
          return new Response("unexpected " + pathname, { status: 404 });
        });
        let rigCalls = 0;
        const errs1: string[] = [];
        const first = c.build({ spendCap: "150" });
        const exit1 = await runOnRealHost(
          first.call,
          first.report,
          { out: () => {}, err: (s: string) => errs1.push(s) },
          c.env,
          false,
          makeMockRig({ recordPath: c.recordPath, ledgerPath: c.ledgerPath, trialSpendMicros: 2_000, onCreate: () => { rigCalls++; } }),
          { preflightFetch: mock.fetchImpl, preflightSelftest: okSelftest, reusePreflightLease: true },
        );
        expect(exit1).toBe(2);
        expect(rigCalls).toBe(0);
        expect(errs1.join("\n")).toContain("E_PROVIDER_PREFLIGHT");

        const settledSpendOf = (recordPath: string, item: string) => {
          const st = readItem(recordPath, item);
          expect(st.leases.every((l: any) => l.close !== null)).toBe(true);
          return {
            spent_micros: st.leases.reduce((s: number, l: any) => s + (l.close?.spent_micros ?? 0), 0),
            unknown_micros: st.leases.reduce((s: number, l: any) => s + (l.close?.unknown_micros ?? 0), 0),
            committed_micros: st.committed_micros,
          };
        };

        // Probe #1 spend settled ONCE in approval record, preflight.json, run.json, journal, and bridge.spent(out, 0); excluded from sentSessions.
        const item1 = settledSpendOf(c.recordPath, "upstream-preflight-partial");
        expect(item1.spent_micros).toBeGreaterThan(0);
        expect(item1.committed_micros).toBe(item1.spent_micros);
        expect(item1.unknown_micros).toBe(0);
        const pf1 = JSON.parse(readFileSync(join(c.outDir, "preflight.json"), "utf8"));
        expect(pf1.ok).toBe(false);
        expect(pf1.spent_micros).toBe(item1.spent_micros);
        expect(pf1.succeeded).toBe(1);
        expect(pf1.failed).toBe(1);
        const run1 = JSON.parse(readFileSync(join(c.outDir, "run.json"), "utf8"));
        expect(run1.ended.committed).toBe(item1.spent_micros);
        const journal1 = readFileSync(join(c.outDir, "proxy", "journal.ndjson"), "utf8");
        expect(sentSessions(journal1)).toEqual({});
        expect(preflightJournalSummary(journal1)).toMatchObject({ probes: 2, spent_micros: item1.spent_micros, unknown_micros: 0 });
        expect(bridgeSpent(c.outDir, 0)).toBeCloseTo(item1.spent_micros / 1e6, 9);
        expect(sessionCosts(journal1).size).toBe(0);

        // Fresh non-resume call into occupied --out refuses without overwriting run.json.
        const errsOcc: string[] = [];
        const occ = c.build({ spendCap: "150" });
        const exitOcc = await runOnRealHost(
          occ.call,
          occ.report,
          { out: () => {}, err: (s: string) => errsOcc.push(s) },
          c.env,
          false,
          makeMockRig({ recordPath: c.recordPath, ledgerPath: c.ledgerPath, trialSpendMicros: 2_000, onCreate: () => { rigCalls++; } }),
          { preflightFetch: mock.fetchImpl, preflightSelftest: okSelftest, reusePreflightLease: true },
        );
        expect(exitOcc).toBe(2);
        expect(rigCalls).toBe(0);
        expect(errsOcc.join("\n")).toContain("E_USAGE");
        expect(JSON.parse(readFileSync(join(c.outDir, "run.json"), "utf8")).run_id).toBe(run1.run_id);

        // A --resume leaving 100 micros of remaining cap stops with CAP_STOP before any upstream send (zero cap excess).
        const capCase = setupCase("upstream-preflight-cap", 200_000_000);
        mkdirSync(capCase.outDir, { recursive: true });
        writeFileSync(
          join(capCase.outDir, "run.json"),
          JSON.stringify({
            schema_version: 1,
            run_id: "r_cap_tight",
            verdict_id: "r_cap_tight",
            started_at: new Date().toISOString(),
            committed_before: 149_999_900,
            repair: null,
            recovery: null,
            ended: { exit_code: 2, reasons: [], committed: 0 },
          }) + "\n",
        );
        const capMock = startMockProviders(() => anthOk());
        const capErrs: string[] = [];
        const capAttempt = capCase.build({ spendCap: "150", resume: capCase.outDir });
        const capExit = await runOnRealHost(
          capAttempt.call,
          capAttempt.report,
          { out: () => {}, err: (s: string) => capErrs.push(s) },
          capCase.env,
          false,
          makeMockRig({ recordPath: capCase.recordPath, ledgerPath: capCase.ledgerPath, trialSpendMicros: 0 }),
          { preflightFetch: capMock.fetchImpl, preflightSelftest: okSelftest, reusePreflightLease: true },
        );
        expect(capExit).toBe(2);
        expect(capMock.hits).toHaveLength(0);
        expect(capErrs.join("\n")).toContain("CAP_STOP");
        expect(stopOf(capErrs.find((l) => l.includes("CAP_STOP")) ?? "")).toBe("CAP_STOP");
        expect(settledSpendOf(capCase.recordPath, "upstream-preflight-cap").spent_micros).toBe(0);

        // Fix OpenAI probe and --resume: charges probe round 2 ONCE on top of probe 1, debits cap cleanly, and never double-charges.
        oaiStatus = "ok";
        let rigInfo: { cap: number; lease?: string } | null = null;
        const resumed = c.build({ spendCap: "150", resume: c.outDir });
        const exit2 = await runOnRealHost(
          resumed.call,
          resumed.report,
          { out: () => {}, err: () => {} },
          c.env,
          false,
          makeMockRig({
            recordPath: c.recordPath,
            ledgerPath: c.ledgerPath,
            trialSpendMicros: 2_000,
            onCreate: (o) => {
              rigCalls++;
              rigInfo = o;
            },
          }),
          { preflightFetch: mock.fetchImpl, preflightSelftest: okSelftest, reusePreflightLease: true },
        );
        expect([0, 1, 3]).toContain(exit2);
        expect(rigCalls).toBe(1);
        expect(rigInfo?.lease).toBeTruthy();
        const pf2 = JSON.parse(readFileSync(join(c.outDir, "preflight.json"), "utf8"));
        expect(pf2.ok).toBe(true);
        expect(pf2.spent_micros).toBeGreaterThan(0);
        expect(rigInfo!.cap).toBe(150_000_000 - item1.spent_micros - pf2.spent_micros);
        const item2 = settledSpendOf(c.recordPath, "upstream-preflight-partial");
        expect(item2.spent_micros).toBe(item1.spent_micros + pf2.spent_micros);
        const verdict = JSON.parse(readFileSync(join(c.outDir, "verdict.json"), "utf8"));
        expect(verdict.spend.committed).toBe(item1.spent_micros + pf2.spent_micros + 2_000);
        expect(verdict.spend.committed).toBeLessThanOrEqual(150_000_000);
        const journal2 = readFileSync(join(c.outDir, "proxy", "journal.ndjson"), "utf8");
        expect(sentSessions(journal2)).toEqual({});
        expect(bridgeSpent(c.outDir, 0)).toBeCloseTo((item1.spent_micros + pf2.spent_micros) / 1e6, 9);

        // --- Part B: Managed runManagedRealHost ($150 cap) parity: partial failure -> occupied --out guard -> --resume with reusePreflightLease ---
        const mc = setupCase("managed-preflight-partial");
        let mOaiStatus: "fail" | "ok" = "fail";
        const mMock = startMockProviders((pathname) => {
          if (pathname === "/v1/messages") return anthOk();
          if (pathname === "/v1/responses") return mOaiStatus === "ok" ? oaiOk() : oai401();
          return new Response("unexpected " + pathname, { status: 404 });
        });
        const names = runnerNames(["full", "target-absent", "untouched"]);
        const makeBuild = (arm: "full" | "target-absent" | "untouched"): ArmBuild => {
          const home = join(mc.base, "home-" + arm);
          mkdirSync(home, { recursive: true });
          const loadout = loadoutFor(arm, { skill: "demo-skill", host: "claude", gbrain: "0.60.781", gskills: "HEAD", seed: null, edited: null, maskGbrain: false, sets: ["default"] });
          return {
            schema_version: 1,
            key: "k-" + arm,
            loadout,
            inputs: { gskills_tree: "a".repeat(64), seed_tree: "b".repeat(64), replace_tree: null, builder_sha256: "c".repeat(64), host_image: "sha256:" + "d".repeat(64) },
            gbrain_version: "0.60.781",
            gbrain_tree_sha256: "e".repeat(64),
            home,
            home_tree_sha256: "f".repeat(64),
            copies: [],
            skill: null,
            plugins: [],
            image: "gskills-eval-arm:" + arm,
          };
        };
        const builds: Record<string, ArmBuild> = {
          before: makeBuild("full"),
          after: makeBuild("target-absent"),
          none: makeBuild("untouched"),
        };

        let managedRigCalls = 0;
        const mErrs1: string[] = [];
        const m1 = mc.build({ spendCap: "150" });
        const mExit1 = await runManagedRealHost({
          call: m1.call,
          report: m1.report,
          io: { out: () => {}, err: (s: string) => mErrs1.push(s) },
          env: mc.env,
          makeRig: makeMockRig({ recordPath: mc.recordPath, ledgerPath: mc.ledgerPath, trialSpendMicros: 3_000, onCreate: () => { managedRigCalls++; } }),
          builds,
          names,
          skill: "demo-skill",
          controlCache: resolveControlCacheMode({ custody: true }),
          fullK: true,
          stagedPack: null,
          preflightFetch: mMock.fetchImpl,
          preflightSelftest: okSelftest,
          reusePreflightLease: true,
        });
        expect(mExit1).toBe(2);
        expect(managedRigCalls).toBe(0);
        expect(mErrs1.join("\n")).toContain("E_PROVIDER_PREFLIGHT");

        const mItem1 = settledSpendOf(mc.recordPath, "managed-preflight-partial");
        expect(mItem1.spent_micros).toBeGreaterThan(0);
        expect(mItem1.committed_micros).toBe(mItem1.spent_micros);
        expect(JSON.parse(readFileSync(join(mc.outDir, "preflight.json"), "utf8")).spent_micros).toBe(mItem1.spent_micros);
        expect(JSON.parse(readFileSync(join(mc.outDir, "run.json"), "utf8")).ended.committed).toBe(mItem1.spent_micros);
        expect(sentSessions(readFileSync(join(mc.outDir, "proxy", "journal.ndjson"), "utf8"))).toEqual({});
        expect(bridgeSpent(mc.outDir, 0)).toBeCloseTo(mItem1.spent_micros / 1e6, 9);

        // Fresh non-resume runManagedRealHost targeting occupied --out refuses cleanly with E_USAGE.
        const mErrsOcc: string[] = [];
        const mOcc = mc.build({ spendCap: "150" });
        const mExitOcc = await runManagedRealHost({
          call: mOcc.call,
          report: mOcc.report,
          io: { out: () => {}, err: (s: string) => mErrsOcc.push(s) },
          env: mc.env,
          makeRig: makeMockRig({ recordPath: mc.recordPath, ledgerPath: mc.ledgerPath, trialSpendMicros: 3_000, onCreate: () => { managedRigCalls++; } }),
          builds,
          names,
          skill: "demo-skill",
          controlCache: resolveControlCacheMode({ custody: true }),
          fullK: true,
          stagedPack: null,
          preflightFetch: mMock.fetchImpl,
          preflightSelftest: okSelftest,
          reusePreflightLease: true,
        });
        expect(mExitOcc).toBe(2);
        expect(managedRigCalls).toBe(0);
        expect(mErrsOcc.join("\n")).toContain("E_USAGE");

        // Resume managed run after fixing OpenAI probe -> shares lease, charges probe spend ONCE, debits cap, and writes verdict.
        mOaiStatus = "ok";
        let mRigInfo: { cap: number; lease?: string } | null = null;
        const m2 = mc.build({ spendCap: "150", resume: mc.outDir });
        const mExit2 = await runManagedRealHost({
          call: m2.call,
          report: m2.report,
          io: { out: () => {}, err: () => {} },
          env: mc.env,
          makeRig: makeMockRig({
            recordPath: mc.recordPath,
            ledgerPath: mc.ledgerPath,
            trialSpendMicros: 3_000,
            onCreate: (o) => {
              managedRigCalls++;
              mRigInfo = o;
            },
          }),
          builds,
          names,
          skill: "demo-skill",
          controlCache: resolveControlCacheMode({ custody: true }),
          fullK: true,
          stagedPack: null,
          preflightFetch: mMock.fetchImpl,
          preflightSelftest: okSelftest,
          reusePreflightLease: true,
        });
        expect([0, 1, 3]).toContain(mExit2);
        expect(managedRigCalls).toBe(1);
        expect(mRigInfo?.lease).toBeTruthy();
        const mPf2 = JSON.parse(readFileSync(join(mc.outDir, "preflight.json"), "utf8"));
        expect(mPf2.ok).toBe(true);
        expect(mRigInfo!.cap).toBe(150_000_000 - mItem1.spent_micros - mPf2.spent_micros);
        const mItem2 = settledSpendOf(mc.recordPath, "managed-preflight-partial");
        expect(mItem2.spent_micros).toBe(mItem1.spent_micros + mPf2.spent_micros);
        const mVerdict = JSON.parse(readFileSync(join(mc.outDir, "verdict.json"), "utf8"));
        expect(mVerdict.spend.committed).toBe(mItem1.spent_micros + mPf2.spent_micros + 3_000);
        expect(mVerdict.spend.committed).toBeLessThanOrEqual(150_000_000);
        expect(sentSessions(readFileSync(join(mc.outDir, "proxy", "journal.ndjson"), "utf8"))).toEqual({});
        expect(sessionCosts(readFileSync(join(mc.outDir, "proxy", "journal.ndjson"), "utf8")).size).toBe(0);
        expect(bridgeSpent(mc.outDir, 0)).toBeCloseTo((mItem1.spent_micros + mPf2.spent_micros) / 1e6, 9);
      }
    } finally {
      for (const s of servers) {
        try {
          s.stop(true);
        } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
